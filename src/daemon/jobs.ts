import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { McpToolCallResult } from '../config/types.js';

export type JobState = 'running' | 'done' | 'error' | 'cancelled' | 'unknown';

export interface JobMeta {
  mcpName: string;
  toolName: string;
  sessionId?: string;
  cwd?: string;
  /** Shown in status. One short label, for a batch or a macro. */
  label?: string;
}

interface StoredJob {
  id: string;
  state: JobState;
  mcpName: string;
  toolName: string;
  sessionId?: string;
  cwd?: string;
  label?: string;
  startedAt: number;
  finishedAt?: number;
  progress?: string;
  error?: string;
}

interface LiveJob extends StoredJob {
  result?: McpToolCallResult;
  abort?: AbortController;
}

const FILE = 'jobs.json';
const RECENT = 20;

/**
 * Long calls live here, inside agentic_call. A job is not started again after a restart:
 * one that was still running becomes "outcome unknown".
 */
export class JobRegistry {
  private readonly jobs = new Map<string, LiveJob>();
  private maxRunning: number;

  constructor(
    private readonly cacheDir: string,
    maxRunning = 8,
  ) {
    this.maxRunning = Math.max(1, maxRunning);
  }

  public setMax(maxRunning: number): void {
    this.maxRunning = Math.max(1, maxRunning);
  }

  /** Mark jobs a killed daemon left behind. They are not run again. */
  public loadUnknown(): void {
    for (const stored of readStored(this.file())) {
      if (stored.state !== 'running') continue;
      this.jobs.set(stored.id, { ...stored, state: 'unknown', finishedAt: stored.finishedAt ?? Date.now() });
    }
    this.persist();
  }

  public runningCount(): number {
    let n = 0;
    for (const job of this.jobs.values()) if (job.state === 'running') n += 1;
    return n;
  }

  public hasRunning(): boolean {
    return this.runningCount() > 0;
  }

  public canStart(): boolean {
    return this.runningCount() < this.maxRunning;
  }

  /**
   * Start work that already passed every gate. The reply id is returned to the caller at once;
   * `run` keeps going.
   */
  public launch(
    meta: JobMeta,
    run: (signal: AbortSignal, onProgress: (message: string) => void) => Promise<McpToolCallResult>,
  ): { id: string } | { error: string } {
    if (!this.canStart()) {
      return { error: `Too many background jobs (${this.maxRunning}). Wait for one to finish.` };
    }
    const abort = new AbortController();
    const job = this.create(meta, abort);
    void this.settle(job, run(abort.signal, (message) => {
      job.progress = message.slice(0, 200);
    }));
    return { id: job.id };
  }

  /**
   * A foreground call that outlives its short timeout. `onPromote` runs once, from the client,
   * and the promise it wraps keeps going until the tool finishes or the overall limit.
   */
  public adopt(meta: JobMeta, work: Promise<McpToolCallResult>, abort: AbortController): string {
    const job = this.create(meta, abort);
    void this.settle(job, work);
    return job.id;
  }

  public get(id: string): StoredJob | undefined {
    const job = this.jobs.get(id);
    return job ? publicView(job) : undefined;
  }

  public resultOf(id: string): McpToolCallResult | undefined {
    return this.jobs.get(id)?.result;
  }

  public cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.state !== 'running') return false;
    job.abort?.abort();
    return true;
  }

  public async wait(id: string, waitMs: number): Promise<void> {
    const job = this.jobs.get(id);
    if (!job || job.state !== 'running' || waitMs <= 0) return;
    const until = Date.now() + waitMs;
    while (this.jobs.get(id)?.state === 'running' && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** One short line each for what is running and what finished recently. */
  public lines(): string[] {
    const rows = [...this.jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, RECENT);
    return rows.map((job) => {
      const elapsed = Math.max(0, Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000));
      const name = job.label ?? `${job.mcpName}.${job.toolName}`;
      return `${job.id} ${job.state} ${elapsed}s ${name}`;
    });
  }

  private create(meta: JobMeta, abort: AbortController): LiveJob {
    const job: LiveJob = {
      id: `job_${crypto.randomBytes(4).toString('hex')}`,
      state: 'running',
      mcpName: meta.mcpName,
      toolName: meta.toolName,
      sessionId: meta.sessionId,
      cwd: meta.cwd,
      label: meta.label,
      startedAt: Date.now(),
      abort,
    };
    this.jobs.set(job.id, job);
    this.persist();
    return job;
  }

  private async settle(job: LiveJob, work: Promise<McpToolCallResult>): Promise<void> {
    try {
      const result = await work;
      if (job.state === 'cancelled') return;
      job.result = result;
      job.state = result.isError ? 'error' : 'done';
      job.finishedAt = Date.now();
    } catch (err) {
      job.state = job.abort?.signal.aborted ? 'cancelled' : 'error';
      job.error = err instanceof Error ? err.message : String(err);
      job.finishedAt = Date.now();
      job.result = {
        isError: true,
        content: [{ type: 'text', text: job.error }],
        _meta: { jobId: job.id, jobState: job.state },
      };
    } finally {
      this.persist();
    }
  }

  private file(): string {
    return path.join(this.cacheDir, FILE);
  }

  /** Only running jobs are written. A restart must not replay them, and results stay in this process. */
  private persist(): void {
    const running = [...this.jobs.values()].filter((job) => job.state === 'running').map(publicView);
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.file(), JSON.stringify({ jobs: running }), { mode: 0o600 });
    } catch {
      // status still shows the in-memory jobs
    }
  }
}

function publicView(job: LiveJob | StoredJob): StoredJob {
  return {
    id: job.id,
    state: job.state,
    mcpName: job.mcpName,
    toolName: job.toolName,
    sessionId: job.sessionId,
    cwd: job.cwd,
    label: job.label,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    progress: job.progress,
    error: job.error,
  };
}

function readStored(file: string): StoredJob[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { jobs?: StoredJob[] };
    return Array.isArray(parsed.jobs) ? parsed.jobs : [];
  } catch {
    return [];
  }
}

export function jobVisible(job: { sessionId?: string; cwd?: string }, owner: { sessionId?: string; cwd?: string }): boolean {
  if (owner.sessionId && job.sessionId === owner.sessionId) return true;
  if (job.cwd && owner.cwd && path.resolve(job.cwd) === path.resolve(owner.cwd)) return true;
  return false;
}

export function runningJobReply(id: string, promoted: boolean): McpToolCallResult {
  const text = promoted
    ? `still running, do not repeat it. Job ${id}.`
    : `Job ${id} started.`;
  return {
    content: [{ type: 'text', text }],
    structuredContent: { jobId: id, state: 'running' },
    _meta: { jobId: id, jobState: 'running' },
  };
}

export function jobStatusReply(job: StoredJob): McpToolCallResult {
  const elapsedMs = (job.finishedAt ?? Date.now()) - job.startedAt;
  if (job.state === 'unknown') {
    return {
      content: [
        {
          type: 'text',
          text: `Job ${job.id} outcome unknown. It was still running when the daemon stopped and was not repeated.`,
        },
      ],
      structuredContent: { jobId: job.id, state: 'unknown', elapsedMs },
      _meta: { jobId: job.id, jobState: 'unknown' },
    };
  }
  const progress = job.progress ? ` Last progress: ${job.progress}` : '';
  return {
    content: [{ type: 'text', text: `Job ${job.id} is ${job.state} (${Math.round(elapsedMs / 1000)}s).${progress}` }],
    structuredContent: { jobId: job.id, state: job.state, elapsedMs, progress: job.progress },
    _meta: { jobId: job.id, jobState: job.state },
  };
}

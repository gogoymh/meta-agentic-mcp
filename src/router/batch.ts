import { McpContentBlock, McpToolCallResult } from '../config/types.js';
import type { ProgressUpdate } from '../mcp/client-interface.js';
import { getPath } from '../util/json-path.js';
import { beginning, joinText, parseMaxChars, parseSelect, readHint, selectReply, tryParse } from './results.js';

export const MAX_BATCH_STEPS = 50;
const DEFAULT_CONCURRENCY = 8;
const MAX_CONCURRENCY = 16;
const REF_KEY = '$from';

export interface BatchStep {
  id: string;
  mcp?: string;
  tool?: string;
  memory?: string;
  resource?: string;
  prompt?: string;
  arguments: Record<string, unknown>;
  /** Show only these JSON paths of the result. Later steps still see all of it. */
  select?: string[];
  maxChars?: number;
}

export interface BatchPlan {
  steps: BatchStep[];
  mode: 'parallel' | 'sequential';
  concurrency: number;
  stopOnError: boolean;
}

interface StepReport {
  id: string;
  target: string;
  status: 'ok' | 'error' | 'skipped';
  durationMs: number;
  text?: string;
  structuredContent?: unknown;
  error?: string;
  preview?: unknown;
  truncated?: { result: string; totalChars: number };
}

/** How results are shortened for the reply. */
export interface BatchBudget {
  /** For all steps together; 0 = no limit. */
  maxChars: number;
  /** The user chose to see everything from this step's MCP. */
  isRaw: (step: BatchStep) => boolean;
  save: (result: McpToolCallResult) => string;
}

/** Validates the whole batch before anything runs. Throws with a message the agent can act on. */
export function parseBatch(args: Record<string, unknown>): BatchPlan {
  const calls = args.calls as unknown[];
  if (args.mcp !== undefined || args.tool !== undefined || args.memory !== undefined) {
    throw new Error('Pass either `calls` or a single `mcp` + `tool`, not both.');
  }
  if (calls.length === 0) throw new Error('`calls` is empty.');
  if (calls.length > MAX_BATCH_STEPS) {
    throw new Error(`\`calls\` has ${calls.length} steps; the limit is ${MAX_BATCH_STEPS}.`);
  }
  if (args.mode !== undefined && args.mode !== 'parallel' && args.mode !== 'sequential') {
    throw new Error('`mode` must be "parallel" or "sequential".');
  }
  const seen = new Set<string>();
  const steps = calls.map((raw, i): BatchStep => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`calls[${i}] is not an object.`);
    const c = raw as Record<string, unknown>;
    const str = (key: string) => (typeof c[key] === 'string' ? (c[key] as string) : undefined);
    const id = c.id === undefined ? String(i + 1) : String(c.id);
    if (seen.has(id)) throw new Error(`Duplicate step id "${id}".`);
    const step: BatchStep = {
      id,
      mcp: str('mcp'),
      tool: str('tool'),
      memory: str('memory'),
      resource: str('resource'),
      prompt: str('prompt'),
      arguments: parseArguments(c.arguments),
      ...(c.select === undefined ? {} : { select: parseSelect(c.select) }),
      ...(c.maxChars === undefined ? {} : { maxChars: parseMaxChars(c.maxChars) }),
    };
    for (const ref of collectRefs(step.arguments)) {
      if (!seen.has(ref)) {
        throw new Error(`Step "${id}" refers to "${ref}", which is not an earlier step.`);
      }
    }
    seen.add(id);
    return step;
  });
  const mode = args.mode === 'sequential' ? 'sequential' : 'parallel';
  const wanted = typeof args.concurrency === 'number' ? Math.floor(args.concurrency) : DEFAULT_CONCURRENCY;
  return {
    steps,
    mode,
    concurrency: mode === 'sequential' ? 1 : Math.min(MAX_CONCURRENCY, Math.max(1, wanted)),
    stopOnError: args.stopOnError !== false,
  };
}

/** Accepts an object, or the JSON text of one, which some models send. */
export function parseArguments(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return parseArguments(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * Runs the steps through `run`, the same function a single call uses. A step waits for the steps
 * it refers to, so parallel mode stays correct without the agent ordering anything.
 */
export async function runBatch(
  plan: BatchPlan,
  run: (step: BatchStep, onProgress: (update: ProgressUpdate) => void) => Promise<McpToolCallResult>,
  options: {
    signal?: AbortSignal;
    /** `done` counts finished steps and fractions of running ones, and never goes back. */
    onStep?: (done: number, total: number, label: string) => void;
    budget?: BatchBudget;
  } = {},
): Promise<McpToolCallResult> {
  const started = Date.now();
  const results = new Map<string, McpToolCallResult>();
  const reports = new Map<string, StepReport>();
  const media: McpContentBlock[] = [];
  const pending = [...plan.steps];
  const running = new Map<string, number>();
  let reported = 0;
  let stopped = false;
  const tell = (label: string) => {
    let done = reports.size;
    for (const fraction of running.values()) done += fraction;
    if (done <= reported) return;
    reported = done;
    options.onStep?.(Math.round(done * 1_000) / 1_000, plan.steps.length, label);
  };

  const runStep = async (step: BatchStep): Promise<void> => {
    const t0 = Date.now();
    const report = (r: Omit<StepReport, 'id' | 'target' | 'durationMs'>) => {
      running.delete(step.id);
      reports.set(step.id, { id: step.id, target: describeTarget(step), ...r, durationMs: Date.now() - t0 });
      tell(`${describeTarget(step)} ${r.status}`);
    };
    const onProgress = ({ progress, total, message }: ProgressUpdate) => {
      const fraction = total ? Math.min(0.99, Math.max(0, progress / total)) : 0;
      running.set(step.id, Math.max(running.get(step.id) ?? 0, fraction));
      tell(`${describeTarget(step)}${message ? `: ${message}` : ''}`);
    };
    const failedRef = collectRefs(step.arguments).find((ref) => reports.get(ref)?.status !== 'ok');
    if (stopped || failedRef !== undefined) {
      report({ status: 'skipped', error: stopped ? 'An earlier step failed.' : `Step "${failedRef}" did not succeed.` });
      return;
    }
    try {
      const full = await run(
        { ...step, arguments: resolveRefs(step.arguments, results) as Record<string, unknown> },
        onProgress,
      );
      results.set(step.id, full);
      const { budget } = options;
      const result = step.select && budget ? selectReply(full, step.select, () => budget.save(full)) : full;
      const text = joinText(result);
      for (const block of result.content) if (block.type !== 'text') media.push(block);
      const structured = result.structuredContent;
      report({
        status: result.isError ? 'error' : 'ok',
        // Servers repeat structuredContent as JSON text; sending it once is enough.
        text: structured !== undefined && sameJson(text, structured) ? undefined : text,
        structuredContent: structured,
      });
      if (result.isError && plan.mode === 'sequential' && plan.stopOnError) stopped = true;
    } catch (err) {
      if (options.signal?.aborted) throw err;
      report({ status: 'error', error: err instanceof Error ? err.message : String(err) });
      if (plan.mode === 'sequential' && plan.stopOnError) stopped = true;
    }
  };

  await new Promise<void>((resolve, reject) => {
    let active = 0;
    let failed = false;
    const pump = () => {
      if (failed) return;
      if (options.signal?.aborted) {
        failed = true;
        reject(new Error('Request cancelled'));
        return;
      }
      while (active < plan.concurrency) {
        // References only point backwards, so the first waiting step is always runnable eventually.
        const next = pending.findIndex((s) => collectRefs(s.arguments).every((ref) => reports.has(ref)));
        if (next === -1) break;
        const [step] = pending.splice(next, 1);
        active += 1;
        runStep(step).then(
          () => {
            active -= 1;
            pump();
          },
          (err) => {
            failed = true;
            reject(err);
          },
        );
      }
      if (active === 0 && pending.length === 0) resolve();
    };
    pump();
  });

  const steps = plan.steps.map((s) => reports.get(s.id)!);
  const count = (status: StepReport['status']) => steps.filter((s) => s.status === status).length;
  const summary = {
    mode: plan.mode,
    durationMs: Date.now() - started,
    ok: count('ok'),
    failed: count('error'),
    skipped: count('skipped'),
  };
  const shown = options.budget ? fitSteps(plan.steps, steps, results, options.budget) : steps;
  const note =
    shown === steps
      ? {}
      : { note: `Steps with "truncated" show only the beginning. Read the rest: ${readHint('<truncated.result>')}.` };
  return {
    // Partial success is not an error: repeating the whole batch would repeat its side effects.
    ...(summary.ok === 0 ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify({ ...summary, ...note, steps: shown }) }, ...media],
    _meta: { batch: summary },
  };
}

function describeTarget(step: BatchStep): string {
  if (step.memory) return `memory:${step.memory}`;
  const what = step.resource ? `resource:${step.resource}` : step.prompt ? `prompt:${step.prompt}` : step.tool;
  return `${step.mcp ?? '?'}.${what ?? '?'}`;
}

/** Room for the summary, the note and the separators around the steps. */
const BATCH_FRAME_CHARS = 500;
const MIN_STEP_CHARS = 250;

/**
 * Shares the budget between the steps: short ones stay whole, and what they leave over goes to the
 * long ones. Returns `reports` itself when nothing has to be cut.
 */
function fitSteps(
  plan: BatchStep[],
  reports: StepReport[],
  results: Map<string, McpToolCallResult>,
  budget: BatchBudget,
): StepReport[] {
  const sizes = reports.map((r) => JSON.stringify(r).length + 1);
  const allowed = reports.map((_, i) => plan[i].maxChars || Infinity);
  if (budget.maxChars > 0) {
    const counted = reports.map((_, i) => i).filter((i) => plan[i].maxChars !== 0 && !budget.isRaw(plan[i]));
    let room = budget.maxChars - BATCH_FRAME_CHARS;
    if (counted.reduce((n, i) => n + Math.min(sizes[i], allowed[i]), 0) > room) {
      counted
        .sort((a, b) => Math.min(sizes[a], allowed[a]) - Math.min(sizes[b], allowed[b]))
        .forEach((i, done) => {
          const share = Math.max(MIN_STEP_CHARS, Math.floor(room / (counted.length - done)));
          allowed[i] = Math.min(allowed[i], share);
          room -= Math.min(sizes[i], allowed[i]);
        });
    }
  }
  if (sizes.every((size, i) => size <= allowed[i])) return reports;
  return reports.map((report, i) => {
    const full = results.get(report.id);
    if (sizes[i] <= allowed[i] || !full) return report;
    const { text: _text, structuredContent: _structured, ...rest } = report;
    const cut = { ...rest, truncated: { result: budget.save(full), totalChars: sizes[i] } };
    const target = allowed[i] - JSON.stringify(cut).length - 15;
    // Text grows when it is escaped, so shrink until the step fits.
    for (let room = target; room > 20; room = Math.floor(room * 0.75)) {
      const withPreview = { ...cut, preview: beginning(full, room) };
      if (JSON.stringify(withPreview).length <= allowed[i]) return withPreview;
    }
    return cut;
  });
}

function sameJson(text: string, value: unknown): boolean {
  const parsed = tryParse(text);
  return parsed !== undefined && JSON.stringify(parsed) === JSON.stringify(value);
}

/** A reference is an object with `$from` and at most `path`: {"$from": "a", "path": "items[0].id"}. */
function asRef(value: object): { from: string; path?: string } | undefined {
  const obj = value as Record<string, unknown>;
  if (!Object.hasOwn(obj, REF_KEY)) return undefined;
  if (Object.keys(obj).some((k) => k !== REF_KEY && k !== 'path')) return undefined;
  return { from: String(obj[REF_KEY]), path: typeof obj.path === 'string' ? obj.path : undefined };
}

function collectRefs(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  const ref = asRef(value);
  return ref ? [ref.from] : Object.values(value).flatMap(collectRefs);
}

function resolveRefs(value: unknown, results: Map<string, McpToolCallResult>): unknown {
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, results));
  if (!value || typeof value !== 'object') return value;
  const ref = asRef(value);
  if (!ref) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRefs(v, results)]));
  }
  const result = results.get(ref.from)!;
  const text = joinText(result);
  if (!ref.path) return text;
  for (const root of [result.structuredContent, tryParse(text), result]) {
    const found = getPath(root, ref.path);
    if (found !== undefined) return found;
  }
  throw new Error(`Step "${ref.from}" has no value at "${ref.path}".`);
}

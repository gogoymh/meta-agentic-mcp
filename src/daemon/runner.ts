import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ConfigStore } from '../config/store.js';
import { BuildInfo, buildSignature, describeBuild, installedBuild, runningBuild } from '../util/build-info.js';
import { AgenticDaemon } from './daemon.js';
import { sendSingleDaemonRpc } from './ipc-client.js';
import { lastingFolder } from '../util/folders.js';
import { nodeForHub, spawnDaemon, startProblemSuffix } from './launcher.js';

const CHECK_TIMEOUT_MS = 30_000;
const HANDOVER_TIMEOUT_MS = 30_000;
const MAX_LOGGED_FAULTS_PER_MINUTE = 20;

export interface CheckResult {
  ok: boolean;
  version?: string;
  build?: string;
  error?: string;
}

/**
 * `daemon check`: proves that this build loads, reads the user's configuration and serves a client.
 * It runs in a home of its own and changes nothing in the real one.
 */
export async function checkBuild(homeDir: string): Promise<CheckResult> {
  const info = runningBuild();
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mam-check-'));
  const daemon = new AgenticDaemon({ homeDir: tempHome, useKeychain: false });
  try {
    new ConfigStore(homeDir).peek(); // must not crash; an unreadable file has its own fallback
    await daemon.start();
    const reply = (await sendSingleDaemonRpc(daemon.getSocketPath(), 'tools/list')) as { tools: unknown[] };
    if (!Array.isArray(reply?.tools) || reply.tools.length === 0) throw new Error('The daemon offered no tools');
    return { ok: true, ...info };
  } catch (err) {
    return { ok: false, ...info, error: err instanceof Error ? err.message : String(err) };
  } finally {
    await daemon.stop();
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
}

/** Runs `daemon check` of the installed build in a process of its own. */
export async function checkInstalledBuild(entryScript: string, homeDir: string): Promise<CheckResult> {
  const node = nodeForHub(homeDir);
  if ('error' in node) return { ok: false, error: node.error };
  return new Promise((resolve) => {
    const child = spawn(node.path, [path.resolve(entryScript), 'daemon', 'check', '--home', path.resolve(homeDir)], {
      cwd: lastingFolder(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out = (out + d).slice(-10_000)));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (err = (err + d).slice(-2_000)));
    const timer = setTimeout(() => child.kill('SIGKILL'), CHECK_TIMEOUT_MS);
    const fail = (error: string) => resolve({ ok: false, error });
    child.on('error', (e) => {
      clearTimeout(timer);
      fail(e.message);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(out) as CheckResult);
      } catch {
        fail(err.trim().split('\n').slice(-5).join(' ') || `The check ended with ${signal ?? `code ${code}`}`);
      }
    });
  });
}

/** Waits until a daemon other than `oldPid` answers. */
export async function waitForDaemon(
  socketPath: string,
  oldPid: number,
  timeoutMs = HANDOVER_TIMEOUT_MS,
): Promise<{ pid: number; version?: string; build?: string } | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const health = (await sendSingleDaemonRpc(socketPath, 'daemon/health', undefined, 1_000)) as { pid: number };
      if (health.pid !== oldPid) return health;
    } catch {
      // not there yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return undefined;
}

/** The process around the daemon: signals, last-resort error handlers and the handoff to a new build. */
export class DaemonRunner {
  private daemon: AgenticDaemon;
  private readonly running: BuildInfo = runningBuild();
  private timer: NodeJS.Timeout | null = null;
  private seen: { signature: string | undefined; since: number };
  /** Builds that did not pass the check or did not start; they are not tried again. */
  private readonly rejected = new Map<string, string>();
  private approvedBuild: string | undefined;
  private busy = false;
  private signalled = false;
  private handingOver = false;
  private finish: () => void = () => {};
  private faults = { minute: 0, count: 0 };
  private readonly homeDir: string;
  private readonly entryScript: string;

  constructor(homeDir: string, entryScript: string) {
    // Before `run` leaves the folder that relative paths belong to.
    this.homeDir = path.resolve(homeDir);
    this.entryScript = path.resolve(entryScript);
    this.seen = { signature: buildSignature(), since: Date.now() };
    this.daemon = new AgenticDaemon({ homeDir: this.homeDir });
  }

  /** Serves until the daemon has stopped for good. */
  public async run(): Promise<void> {
    // The folder of the session that started the daemon may be deleted while the daemon lives on;
    // every program started without a folder of its own would then fail. A deleted home ends the daemon.
    process.chdir(this.homeDir);
    await this.startDaemon();
    const done = new Promise<void>((resolve) => (this.finish = resolve));
    const onSignal = (signal: NodeJS.Signals) => {
      const again = this.signalled;
      this.signalled = true;
      this.daemon.shutdown({ reason: signal }, again).catch((err: unknown) => this.fault('stopping', err));
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    // A bug in one request must not end the hub for every session.
    process.on('unhandledRejection', (err) => this.fault('unhandled rejection', err));
    process.on('uncaughtException', (err) => this.fault('uncaught exception', err));
    this.scheduleTick();
    await done;
    if (this.timer) clearTimeout(this.timer);
  }

  private async startDaemon(): Promise<void> {
    await this.daemon.start();
    this.daemon.onStopped(() => {
      if (!this.handingOver) this.finish();
    });
  }

  private fault(what: string, err: unknown): void {
    const minute = Math.floor(Date.now() / 60_000);
    if (this.faults.minute !== minute) this.faults = { minute, count: 0 };
    this.faults.count += 1;
    if (this.faults.count > MAX_LOGGED_FAULTS_PER_MINUTE) return;
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    this.log('error', `Kept serving after an ${what}: ${detail.slice(0, 2_000)}`);
  }

  private log(status: 'ok' | 'error', message: string): void {
    this.daemon.auditLogger.log({ event: 'daemon', status, message });
  }

  private scheduleTick(): void {
    this.timer = setTimeout(
      () => {
        this.tick()
          .catch((err: unknown) => this.fault('handoff error', err))
          .finally(() => this.scheduleTick());
      },
      Math.max(50, this.daemon.config.daemon.handoff.checkIntervalMs),
    );
    this.timer.unref();
  }

  /** One look at the installed files. Acts only on a build that is complete, settled and proven. */
  private async tick(): Promise<void> {
    const { enabled, settleMs, idleMs } = this.daemon.config.daemon.handoff;
    if (!enabled || this.busy || this.signalled) return;
    const signature = buildSignature();
    if (signature === undefined || signature !== this.seen.signature) {
      this.seen = { signature, since: Date.now() };
      this.approvedBuild = undefined;
      return;
    }
    if (Date.now() - this.seen.since < settleMs) return;
    const installed = installedBuild();
    if (!installed) return;
    if (installed.build === this.running.build) {
      this.daemon.setHandoffProblem(undefined);
      return;
    }
    if (this.rejected.has(installed.build)) return;
    this.busy = true;
    try {
      if (this.approvedBuild !== installed.build) {
        const result = await checkInstalledBuild(this.entryScript, this.homeDir);
        // Files that changed during the check say nothing about the build that is there now.
        if (buildSignature() !== signature || (result.build && result.build !== installed.build)) return;
        if (!result.ok) {
          this.reject(installed, `it did not pass its check: ${result.error ?? 'unknown error'}`);
          return;
        }
        this.approvedBuild = installed.build;
        this.log('ok', `Build ${describeBuild(installed)} passed its check; it takes over when the hub is idle`);
      }
      if (this.daemon.isIdle(idleMs)) await this.handOver(installed);
    } finally {
      this.busy = false;
    }
  }

  private reject(build: BuildInfo, reason: string): void {
    this.rejected.set(build.build, reason);
    const message = `Build ${describeBuild(build)} is installed but ${describeBuild(this.running)} keeps running, because ${reason}`;
    this.log('error', message);
    this.daemon.setHandoffProblem(message);
  }

  private async handOver(next: BuildInfo): Promise<void> {
    const socketPath = this.daemon.getSocketPath();
    this.handingOver = true;
    await this.daemon.shutdown({ reason: `handing over to build ${describeBuild(next)}` });
    if (!this.signalled) spawnDaemon(this.entryScript, this.homeDir);
    if (this.signalled || (await waitForDaemon(socketPath, process.pid))) {
      this.finish();
      return;
    }
    // The new build does not come up: serve again with the code that is still in memory.
    this.daemon = new AgenticDaemon({ homeDir: this.homeDir });
    this.handingOver = false;
    try {
      await this.startDaemon();
    } catch {
      this.finish(); // it came up after all
      return;
    }
    this.reject(next, `it did not start.${startProblemSuffix(this.homeDir)}`);
  }
}

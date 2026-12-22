import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ConfigStore, createDefaultConfig } from '../config/store.js';
import { SecretStore } from '../config/secrets.js';
import { AuditLogger } from '../logging/audit.js';
import { findNode } from '../util/node-path.js';
import { createExclusive, isProcessAlive } from '../util/file-lock.js';
import { isDaemonStarting, readLockRecord } from './instance-lock.js';

/** Sessions that lose the daemon at the same moment must not all start one. */
const START_CLAIM_MS = 3_000;
/** A daemon that ends later than this had started. */
const START_WINDOW_MS = 20_000;

/** Why the last daemon this process started for a home did not come up. */
const startProblems = new Map<string, string>();
/** What was logged last per home: a session that keeps trying writes one line, not one per try. */
const loggedProblems = new Map<string, string>();

const daemonConfig = (homeDir: string) => (new ConfigStore(homeDir).peek() ?? createDefaultConfig(homeDir)).daemon;

/** The Node.js for another process of this hub; every place that starts one asks here. */
export function nodeForHub(homeDir: string): { path: string } | { error: string } {
  return findNode(daemonConfig(homeDir).capturedPath);
}

export function lastStartProblem(homeDir: string): string | undefined {
  return startProblems.get(path.resolve(homeDir));
}

/** " Reason: ..." for a message about a daemon that did not come up, or nothing. */
export function startProblemSuffix(homeDir: string): string {
  const problem = lastStartProblem(homeDir);
  return problem ? ` Reason: ${problem}` : '';
}

function reportStartProblem(homeDir: string, problem: string): void {
  startProblems.set(homeDir, problem);
  if (loggedProblems.get(homeDir) === problem) return;
  loggedProblems.set(homeDir, problem);
  const { logDir } = daemonConfig(homeDir);
  new AuditLogger({ logDir, secretStore: new SecretStore({ homeDir, useKeychain: false }) }).log({
    event: 'daemon',
    status: 'error',
    message: `Could not start the daemon: ${problem}`,
  });
}

/** Starts a daemon process. Without a pid it did not start, and `lastStartProblem` says why. */
export function spawnDaemon(entryScript: string, home: string): { pid?: number } {
  const homeDir = path.resolve(home);
  const node = nodeForHub(homeDir);
  if ('error' in node) {
    reportStartProblem(homeDir, node.error);
    return {};
  }
  // The daemon outlives the folder it is started from, so it runs in one that lasts as long as it does.
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const child = spawn(node.path, [path.resolve(entryScript), 'daemon', 'run', '--home', homeDir], {
    cwd: homeDir,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, META_AGENTIC_MCP_HOME: homeDir },
  });
  child.on('error', (err) => reportStartProblem(homeDir, `${node.path}: ${err.message}`));
  child.on('spawn', () => startProblems.delete(homeDir));
  const started = Date.now();
  child.on('exit', (code, signal) => {
    if (code === 0 || Date.now() - started > START_WINDOW_MS) return;
    const owner = readLockRecord(daemonConfig(homeDir).lockPath)?.pid;
    if (owner && owner !== child.pid && isProcessAlive(owner)) return; // another daemon was first
    reportStartProblem(homeDir, `the daemon process ended with ${signal ?? `code ${code}`}. Run it in a terminal to see why: meta-agentic-mcp daemon run`);
  });
  child.unref();
  return { pid: child.pid };
}

/** Called by the daemon that came up, so that the next one can be started without a wait. */
export function clearStartClaim(lockPath: string): void {
  fs.rmSync(`${lockPath}.start`, { force: true });
}

/**
 * Starts the daemon unless one is starting already. The claim only saves processes: were two daemons
 * started after all, the instance lock would make one of them exit.
 */
export function startDaemonOnce(entryScript: string, homeDir: string, lockPath: string): boolean {
  if (isDaemonStarting(lockPath)) return false;
  const claim = `${lockPath}.start`;
  try {
    if (Math.abs(Date.now() - fs.statSync(claim).mtimeMs) < START_CLAIM_MS) return false;
    fs.rmSync(claim, { force: true });
  } catch {
    // nobody claimed it
  }
  try {
    if (!createExclusive(claim, String(process.pid))) return false;
  } catch {
    // an unwritable home: let the daemon report it
  }
  spawnDaemon(entryScript, homeDir);
  return true;
}

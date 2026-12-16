import fs from 'node:fs';
import { ChildProcess, spawn } from 'node:child_process';
import { createExclusive } from '../util/file-lock.js';
import { isDaemonStarting } from './instance-lock.js';

/** Sessions that lose the daemon at the same moment must not all start one. */
const START_CLAIM_MS = 3_000;

export function spawnDaemon(entryScript: string, homeDir: string): ChildProcess {
  const child = spawn(process.execPath, [entryScript, 'daemon', 'run', '--home', homeDir], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, META_AGENTIC_MCP_HOME: homeDir },
  });
  child.on('error', () => {}); // the caller notices that no socket appears
  child.unref();
  return child;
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

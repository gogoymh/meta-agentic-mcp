import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const WAIT_STEP_MS = 10;
const DEFAULT_WAIT_MS = 5_000;
/** Critical sections are a few synchronous file operations, so an older lock was left behind. */
const DEFAULT_STALE_MS = 10_000;

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * Creates the file with its whole content in one step, or returns false when it exists.
 * A hard link is the only portable way to do both at once.
 */
export function createExclusive(filePath: string, content: string): boolean {
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, { mode: 0o600 });
  try {
    fs.linkSync(tmpPath, filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    // File systems without hard links: exclusive, but the content appears a moment later.
    try {
      fs.writeFileSync(filePath, content, { mode: 0o600, flag: 'wx' });
      return true;
    } catch (wxErr) {
      if ((wxErr as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw wxErr;
    }
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

function readText(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

/** Removes a lock judged stale, unless another process replaced it in the meantime. */
function breakStaleLock(lockPath: string, judged: string): void {
  const aside = `${lockPath}.stale.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockPath, aside);
  } catch {
    return; // already gone
  }
  if (readText(aside) !== judged) {
    try {
      fs.linkSync(aside, lockPath);
    } catch {
      // someone holds a newer one
    }
  }
  fs.rmSync(aside, { force: true });
}

/**
 * Runs `fn` while holding a lock shared by every process that uses the same path. The holder is
 * synchronous, so the wait is short; a lock whose owner died or that is too old is taken over.
 */
export function withFileLock<T>(
  lockPath: string,
  fn: () => T,
  options: { waitMs?: number; staleMs?: number } = {},
): T {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const mine = JSON.stringify({ pid: process.pid, id: crypto.randomBytes(8).toString('hex') });
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const deadline = Date.now() + (options.waitMs ?? DEFAULT_WAIT_MS);
  while (!createExclusive(lockPath, mine)) {
    const held = readText(lockPath);
    if (held === undefined) continue;
    if (isStale(lockPath, held, staleMs)) {
      breakStaleLock(lockPath, held);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Another process keeps ${path.basename(lockPath)} locked. Try again, or remove ${lockPath}.`);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAIT_STEP_MS);
  }
  try {
    return fn();
  } finally {
    if (readText(lockPath) === mine) fs.rmSync(lockPath, { force: true });
  }
}

function isStale(lockPath: string, held: string, staleMs: number): boolean {
  try {
    if (Math.abs(Date.now() - fs.statSync(lockPath).mtimeMs) > staleMs) return true;
  } catch {
    return false;
  }
  try {
    const { pid } = JSON.parse(held) as { pid?: number };
    return typeof pid === 'number' && !isProcessAlive(pid);
  } catch {
    return false; // being written right now; age decides
  }
}

import fs from 'node:fs';
import crypto from 'node:crypto';
import { atomicWriteFile } from '../config/store.js';
import { createExclusive, isProcessAlive, withFileLock } from '../util/file-lock.js';
import { sendSingleDaemonRpc } from './ipc-client.js';
import { canProbeIpcPath } from './ipc.js';

/** A daemon that just took the lock may not answer on its socket yet. */
const STARTING_MS = 10_000;
/** A daemon that is stopping closes its socket before it lets go of the lock. */
const STOPPING_MS = 10_000;
const PROBE_TIMEOUT_MS = 2_000;
const PROBE_ATTEMPTS = 3;

/** Locks of this process: its own pid in a lock file proves nothing after a restart in a container. */
const heldHere = new Set<string>();

export interface LockRecord {
  pid: number;
  startedAt: string;
  id?: string;
  stoppingAt?: string;
}

export class AlreadyRunningError extends Error {
  constructor(pid: number) {
    super(`Another meta-agentic-mcp daemon is already running (pid=${pid})`);
  }
}

export type SocketState = 'daemon' | 'silent' | 'closed';

/** Asks whoever listens on the socket whether it is the daemon. */
export async function probeDaemon(socketPath: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<SocketState> {
  if (!canProbeIpcPath(socketPath)) return 'closed';
  try {
    await sendSingleDaemonRpc(socketPath, 'daemon/health', undefined, timeoutMs);
    return 'daemon';
  } catch (err) {
    return /timed out/.test((err as Error).message) ? 'silent' : 'closed';
  }
}

export function readLockRecord(lockPath: string): LockRecord | undefined {
  return parseRecord(readText(lockPath));
}

function readText(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function parseRecord(text: string | undefined): LockRecord | undefined {
  try {
    const parsed = JSON.parse(text ?? '') as LockRecord;
    return Number.isInteger(parsed?.pid) && parsed.pid > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const isRecent = (iso: string | undefined, ms: number): boolean => {
  const age = Date.now() - Date.parse(iso ?? '');
  return age >= -1_000 && age < ms;
};

/** True while a daemon holds the lock but may not answer yet, so nobody else needs to start one. */
export function isDaemonStarting(lockPath: string): boolean {
  const owner = readLockRecord(lockPath);
  return Boolean(owner && isProcessAlive(owner.pid) && isRecent(owner.startedAt, STARTING_MS));
}

/**
 * Makes sure one daemon serves a home directory. The lock file appears atomically. A lock left
 * behind is recognized by asking the socket, not by the pid, which may belong to any program now.
 */
export class InstanceLock {
  private record: LockRecord | undefined;

  constructor(
    private readonly lockPath: string,
    private readonly pidPath: string,
    private readonly socketPath: string,
  ) {}

  /** Takes the lock, or throws AlreadyRunningError. */
  public async acquire(startedAt: string): Promise<void> {
    const record: LockRecord = { pid: process.pid, startedAt, id: crypto.randomBytes(8).toString('hex') };
    const content = JSON.stringify(record);
    const stopDeadline = Date.now() + STOPPING_MS;
    while (!createExclusive(this.lockPath, content)) {
      const held = readText(this.lockPath);
      if (held === undefined) continue;
      const owner = parseRecord(held);
      const alive =
        owner !== undefined &&
        (owner.pid === process.pid ? heldHere.has(owner.id ?? '') : isProcessAlive(owner.pid));
      if (alive && isRecent(owner.stoppingAt, STOPPING_MS) && Date.now() < stopDeadline) {
        await sleep(50);
        continue;
      }
      if (await this.daemonAnswers(alive)) throw new AlreadyRunningError(owner?.pid ?? 0);
      if (alive && owner.stoppingAt === undefined && isRecent(owner.startedAt, STARTING_MS)) {
        throw new AlreadyRunningError(owner.pid);
      }
      // Only one contender may replace a stale lock, and only the one that was judged.
      withFileLock(`${this.lockPath}.guard`, () => {
        if (readText(this.lockPath) === held) fs.rmSync(this.lockPath, { force: true });
      });
    }
    this.record = record;
    heldHere.add(record.id!);
    // A daemon whose lock file was deleted still answers.
    if (await this.daemonAnswers(false)) {
      this.release();
      throw new AlreadyRunningError(0);
    }
    if (!this.isOwner()) {
      this.release();
      throw new AlreadyRunningError(readLockRecord(this.lockPath)?.pid ?? 0);
    }
    atomicWriteFile(this.pidPath, `${process.pid}\n`, 0o600);
  }

  private async daemonAnswers(ownerAlive: boolean): Promise<boolean> {
    for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt++) {
      const state = await probeDaemon(this.socketPath);
      if (state !== 'silent') return state === 'daemon';
      if (!ownerAlive) break;
    }
    return false;
  }

  public isOwner(): boolean {
    return this.record !== undefined && readLockRecord(this.lockPath)?.id === this.record.id;
  }

  /** Puts the lock back when someone deleted the file. False when another daemon owns it. */
  public keep(): boolean {
    if (!this.record) return false;
    return this.isOwner() || createExclusive(this.lockPath, JSON.stringify(this.record));
  }

  /** Tells a successor to wait for the release instead of taking over. */
  public markStopping(): void {
    if (!this.isOwner()) return;
    this.record = { ...this.record!, stoppingAt: new Date().toISOString() };
    atomicWriteFile(this.lockPath, JSON.stringify(this.record), 0o600);
  }

  /** Removes the pid and lock files, but only if they are still ours. */
  public release(): void {
    if (this.isOwner()) {
      if (readText(this.pidPath)?.trim() === String(process.pid)) fs.rmSync(this.pidPath, { force: true });
      fs.rmSync(this.lockPath, { force: true });
    }
    if (this.record?.id) heldHere.delete(this.record.id);
    this.record = undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

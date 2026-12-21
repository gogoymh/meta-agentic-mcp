import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const RECORD = 'process-groups.json';

interface GroupRecord {
  pid: number;
  /** `ps` start time (or the Windows creation time), read just after spawn. */
  startedAt: string;
  /** argv joined by NUL. A later daemon kills only when this still matches. */
  command: string;
}

interface LiveProcess {
  pid: number;
  startedAt: string;
  command: string;
  pgid?: number;
}

/**
 * Each stdio sub-MCP gets its own process group so a helper it starts dies with it.
 * On Windows the process tree is ended with taskkill /T instead.
 */
export function spawnInGroup(command: string, args: string[], options: SpawnOptions): ChildProcess {
  return spawn(command, args, {
    ...options,
    detached: process.platform === 'win32' ? false : true,
    stdio: options.stdio ?? ['pipe', 'pipe', 'pipe'],
  });
}

function recordFile(cacheDir: string): string {
  return path.join(cacheDir, RECORD);
}

function readRecords(cacheDir: string): GroupRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(recordFile(cacheDir), 'utf8')) as { groups?: GroupRecord[] };
    return Array.isArray(parsed.groups) ? parsed.groups.filter((g) => g && typeof g.pid === 'number') : [];
  } catch {
    return [];
  }
}

function writeRecords(cacheDir: string, groups: GroupRecord[]): void {
  // Best effort. A cache path that is missing or not a directory must not fail the call or the stop.
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const file = recordFile(cacheDir);
    fs.writeFileSync(file, JSON.stringify({ groups }), { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows has no Unix mode bits, and a blocked cache directory is not fatal.
  }
}

/** Remember a group before initialize, so a start that fails is still cleaned up. */
export async function rememberGroup(cacheDir: string, child: ChildProcess, argv: string[]): Promise<void> {
  const pid = child.pid;
  if (!pid || !cacheDir) return;
  const startedAt = await readStartTime(pid);
  // Without a start time a later daemon cannot prove this is the same process.
  if (!startedAt) return;
  const groups = readRecords(cacheDir).filter((g) => g.pid !== pid);
  groups.push({ pid, startedAt, command: argv.join('\0') });
  writeRecords(cacheDir, groups);
}

export function forgetGroup(cacheDir: string | undefined, pid: number | undefined): void {
  if (!cacheDir || !pid) return;
  writeRecords(cacheDir, readRecords(cacheDir).filter((g) => g.pid !== pid));
}

function delay(ms: number): Promise<void> {
  // Must stay referenced. Reaping runs before the socket is open, and an unref'd timer lets the
  // process exit in the middle of stopping a group.
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function exited(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, ms);
    timer.unref();
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

async function signalGroup(pid: number, kind: 'TERM' | 'KILL'): Promise<void> {
  if (process.platform === 'win32') {
    const args = ['/PID', String(pid), '/T', ...(kind === 'KILL' ? ['/F'] : [])];
    await execFileAsync('taskkill', args, { windowsHide: true }).catch(() => undefined);
    return;
  }
  const sig: NodeJS.Signals = kind === 'KILL' ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // already gone
    }
  }
}

/**
 * Stop as the MCP spec describes: close stdin, a short wait, SIGTERM, then SIGKILL.
 * The signal goes to the whole group, including when the leader has already exited.
 */
export async function stopGroup(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  try {
    child.stdin?.end();
  } catch {
    // already closed
  }
  if (!pid) return;
  if (await exited(child, 400)) {
    await signalGroup(pid, 'TERM');
    await delay(300);
    await signalGroup(pid, 'KILL');
    return;
  }
  await signalGroup(pid, 'TERM');
  if (!(await exited(child, 1500))) {
    await signalGroup(pid, 'KILL');
    await exited(child, 500);
  }
}

function commandMatches(stored: string, live: string): boolean {
  const parts = stored.split('\0').filter((part) => part.length >= 4);
  if (parts.length === 0 || !live) return false;
  return parts.every((part) => live.includes(part));
}

async function readStartTime(pid: number): Promise<string | undefined> {
  const live = await inspect(pid);
  return live?.startedAt;
}

async function inspect(pid: number): Promise<LiveProcess | undefined> {
  if (process.platform === 'win32') {
    const script =
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
      `if ($p) { Write-Output $p.CreationDate.ToUniversalTime().ToString('o'); Write-Output $p.CommandLine }`;
    try {
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script], {
        windowsHide: true,
        timeout: 8000,
      });
      const [startedAt, command] = stdout.split(/\r?\n/);
      if (!startedAt?.trim() || !command?.trim()) return undefined;
      return { pid, startedAt: startedAt.trim(), command: command.trim() };
    } catch {
      return undefined;
    }
  }
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'command='], {
      timeout: 4000,
    });
    const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    // lstart and command are two lines when -o is repeated; some ps prints them on one line.
    if (lines.length >= 2) return { pid, startedAt: lines[0], command: lines.slice(1).join(' ') };
    const one = lines[0] ?? '';
    const match = one.match(/^(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/);
    if (!match) return undefined;
    return { pid, startedAt: match[1], command: match[2] };
  } catch {
    return undefined;
  }
}

/** Output of a process listing can be large on a busy machine: execFile's 1 MB default is not enough. */
const LISTING_MAX_BUFFER = 64 * 1024 * 1024;

/** The processes in a group, or undefined when the listing itself failed (unknown, not empty). */
async function groupMembers(pgid: number): Promise<LiveProcess[] | undefined> {
  if (process.platform === 'win32') {
    const script =
      `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } | ` +
      `ForEach-Object { $_.ProcessId.ToString() + "` + "`t" + `" + $_.CommandLine }`;
    try {
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', script], {
        windowsHide: true,
        timeout: 8000,
        maxBuffer: LISTING_MAX_BUFFER,
      });
      return stdout
        .split(/\r?\n/)
        .map((line) => {
          const tab = line.indexOf('\t');
          if (tab < 0) return undefined;
          const pid = Number(line.slice(0, tab));
          const command = line.slice(tab + 1).trim();
          return pid > 0 && command ? { pid, startedAt: '', command } : undefined;
        })
        .filter((row): row is LiveProcess => Boolean(row));
    } catch {
      return undefined;
    }
  }
  try {
    // Only pid and group: full command lines of every process once overflowed the output buffer.
    const { stdout } = await execFileAsync('ps', ['-ax', '-o', 'pid=,pgid='], { timeout: 4000, maxBuffer: LISTING_MAX_BUFFER });
    const found: LiveProcess[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const match = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (!match || Number(match[2]) !== pgid) continue;
      found.push({ pid: Number(match[1]), pgid, startedAt: '', command: '' });
    }
    return found;
  } catch {
    return undefined;
  }
}

/**
 * A daemon that was killed cannot stop its children. The next one does, only after the pid,
 * start time and command still describe that same process. Anything unverified is left alone.
 */
export async function reapOrphans(cacheDir: string): Promise<number> {
  const records = readRecords(cacheDir);
  let killed = 0;
  // A record whose processes could not be listed is kept for the next start, never dropped unseen.
  const unknown: GroupRecord[] = [];
  for (const rec of records) {
    if (!rec.pid || rec.pid === process.pid || !rec.startedAt || !rec.command) continue;
    const live = await inspect(rec.pid);
    if (live && live.startedAt === rec.startedAt && commandMatches(rec.command, live.command)) {
      await signalGroup(rec.pid, 'TERM');
      await delay(400);
      await signalGroup(rec.pid, 'KILL');
      killed += 1;
      continue;
    }
    if (live) continue; // a different process reused the pid
    // The leader often exits by itself when the daemon's stdin pipe dies, and leaves its helpers
    // in the group. Membership in that group is the check: a reused pid would still be `live`.
    const members = await groupMembers(rec.pid);
    if (!members) {
      unknown.push(rec);
      continue;
    }
    if (members.length === 0 || members.some((member) => member.pid === process.pid)) continue;
    await signalGroup(rec.pid, 'TERM');
    await delay(300);
    await signalGroup(rec.pid, 'KILL');
    killed += 1;
  }
  writeRecords(cacheDir, unknown);
  return killed;
}

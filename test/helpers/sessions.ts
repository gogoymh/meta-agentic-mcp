/** Drives the real program: `serve` sessions and daemons as processes of their own, in temp homes. */
import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { createDefaultConfig, McpToolCallResult, normalizeSubMcpConfig } from '../../src/index.js';
import type { AgenticConfig, SubMcpConfig } from '../../src/index.js';
import { createTempDir } from './test-utils.js';
import { loadAdjusted } from '../../src/util/load.js';

export const CLI = path.resolve(import.meta.dirname, '../../src/cli/main.js');
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface RpcMessage {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: McpToolCallResult & Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Waits until `check` returns something. The budget grows with the machine's load, so a full run
 * next to other work gives the same verdict as a run alone; a passing wait takes no longer.
 */
export async function until<T>(what: string, check: () => T | Promise<T>, timeoutMs = 30_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + loadAdjusted(timeoutMs);
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${what} (load ${os.loadavg()[0].toFixed(1)})`);
    await sleep(25);
  }
}

/** Every process whose command line names this home directory. */
export function processesOf(home: string): number[] {
  if (process.platform === 'win32') return [pidOf(home)].filter((pid) => pid > 0 && isAlive(pid));
  const list = execFileSync('ps', ['-axww', '-o', 'pid=,stat=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return list
    .split('\n')
    .filter((line) => line.includes(home) && line.includes('main.js') && !/^\s*\d+\s+Z/.test(line))
    .map((line) => Number.parseInt(line, 10));
}

export const daemonsOf = (home: string): number[] => {
  if (process.platform === 'win32') return processesOf(home);
  return processesOf(home).filter((pid) => {
    try {
      return execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).includes('daemon run');
    } catch {
      return false;
    }
  });
};

export function pidOf(home: string): number {
  try {
    return Number(fs.readFileSync(path.join(home, 'daemon.pid'), 'utf8').trim());
  } catch {
    return 0;
  }
}

export const socketOf = (home: string): string => createDefaultConfig(home).daemon.socketPath;

/** A home directory that is removed after the test, together with every process that uses it. */
export function createHome(
  t: TestContext,
  mcps: Record<string, Partial<SubMcpConfig>> = {},
  tweak?: (config: AgenticConfig) => void,
): string {
  const home = createTempDir('mam-');
  const config = createDefaultConfig(home);
  config.router.primary = { type: 'heuristic' };
  config.router.fallbacks = [];
  for (const [name, mcp] of Object.entries(mcps)) config.mcps[name] = normalizeSubMcpConfig(name, mcp);
  tweak?.(config);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2));
  t.after(async () => {
    const started = Date.now();
    const remaining = () => {
      const daemon = pidOf(home);
      return daemon > 0 && daemon !== process.pid && isAlive(daemon) ? [daemon, ...processesOf(home)] : processesOf(home);
    };
    for (let left = remaining(); left.length > 0; left = remaining()) {
      for (const pid of left) {
        try {
          process.kill(pid, Date.now() - started > 1_500 ? 'SIGKILL' : 'SIGTERM');
        } catch {
          // gone
        }
      }
      await sleep(100);
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

export interface Session {
  process: ChildProcess;
  request(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<RpcMessage>;
  call(name: string, args: Record<string, unknown>, meta?: Record<string, unknown>): Promise<RpcMessage>;
  notifications: RpcMessage[];
  stderr(): string;
}

const environment = (home: string) => ({ ...process.env, META_AGENTIC_MCP_HOME: home });

/** What an AI client does: starts `serve` and sends `initialize`. */
export async function openSession(home: string, cli = CLI): Promise<Session> {
  const child = spawn(process.execPath, [cli, 'serve', '--home', home], { env: environment(home) });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
  child.stdin.on('error', () => {});
  const session = messageClient(child.stdout, (line) => child.stdin.write(line));
  const init = await session.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  if (!init.result) throw new Error(`initialize failed: ${JSON.stringify(init)} ${stderr}`);
  return { process: child, stderr: () => stderr, ...session };
}

export interface RawConnection extends Omit<Session, 'process' | 'stderr'> {
  socket: net.Socket;
  ended: Promise<void>;
}

/** Talks to the daemon socket directly, like bridges that are not part of this project. */
export async function connectRaw(home: string): Promise<RawConnection> {
  const socket = net.createConnection(socketOf(home));
  await new Promise<void>((resolve, reject) => socket.once('connect', resolve).once('error', reject));
  socket.on('error', () => {});
  const ended = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  return { socket, ended, ...messageClient(socket, (line) => socket.write(line)) };
}

function messageClient(input: NodeJS.ReadableStream, write: (line: string) => void) {
  let buffer = '';
  let nextId = 1;
  const pending = new Map<string | number, (m: RpcMessage) => void>();
  const notifications: RpcMessage[] = [];
  input.setEncoding('utf8');
  input.on('data', (chunk: string) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, end)) as RpcMessage;
      buffer = buffer.slice(end + 1);
      const waiting = message.method === undefined ? pending.get(message.id!) : undefined;
      if (waiting) {
        pending.delete(message.id!);
        waiting(message);
      } else notifications.push(message);
    }
  });
  const request: Session['request'] = (method, params = {}, timeoutMs = 45_000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`No answer to ${method} within ${timeoutMs} ms`)), timeoutMs);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const call: Session['call'] = (name, args, meta) =>
    request('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
  return { request, call, notifications };
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a command the way a coding agent's shell does: no terminal, input from a pipe. */
export function runCommand(home: string, argv: string[], options: { input?: string; cli?: string; cwd?: string } = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [options.cli ?? CLI, ...argv, '--home', home], {
      env: environment(home),
      cwd: options.cwd,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** Starts `daemon run` and waits until it answers. */
export async function startDaemon(home: string, options: { cli?: string; env?: Record<string, string> } = {}): Promise<number> {
  const child = spawn(process.execPath, [options.cli ?? CLI, 'daemon', 'run', '--home', home], {
    env: { ...environment(home), ...options.env },
    stdio: 'ignore',
  });
  await until('the daemon', async () => (await healthOf(home)) !== undefined);
  return child.pid!;
}

export interface Health {
  pid: number;
  version: string;
  build?: string;
  installed?: { version: string; build: string };
  warnings?: string[];
}

export async function healthOf(home: string): Promise<Health | undefined> {
  if (process.platform !== 'win32' && !fs.existsSync(socketOf(home))) return undefined;
  try {
    const raw = await connectRaw(home);
    try {
      return (await raw.request('daemon/health', {}, 3_000)).result as unknown as Health;
    } finally {
      raw.socket.destroy();
    }
  } catch {
    return undefined;
  }
}

export const readConfig = (home: string) =>
  JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')) as AgenticConfig;

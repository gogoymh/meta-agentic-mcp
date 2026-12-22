import fs from 'node:fs';
import path from 'node:path';
import { SubMcpConfig } from '../config/types.js';
import { PACKAGE_ROOT } from '../util/build-info.js';

/** What can be told about a local sub-MCP without starting it. */
export interface LaunchCheck {
  /** Why it cannot start, e.g. "folder /x is missing". The MCP counts as broken. */
  problem?: string;
  /** A path it runs from that other work may replace. It still starts. */
  worktree?: string;
}

const FOLDER_FLAGS = new Set(['--directory', '--cwd']);

function isAbsolute(p: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') : p.startsWith('/');
}

function exists(p: string): boolean {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Finds a program the way spawn does: a path as given, a bare name on PATH. */
export function resolveCommand(
  command: string,
  envPath: string | undefined,
  cwd: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const hasSeparator = command.includes('/') || (platform === 'win32' && command.includes('\\'));
  if (hasSeparator) {
    const full = isAbsolute(command, platform) ? command : path.resolve(cwd ?? process.cwd(), command);
    return exists(full) ? full : undefined;
  }
  const exts =
    platform === 'win32'
      ? ['', ...(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())]
      : [''];
  for (const dir of (envPath ?? '').split(platform === 'win32' ? ';' : ':')) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, command + ext);
      try {
        const stat = fs.statSync(full);
        if (stat.isFile() && (platform === 'win32' || (stat.mode & 0o111) !== 0)) return full;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/**
 * The folder of a linked git worktree or of a worktree pool slot that `p` lies in, or undefined.
 * Both are replaced or removed by other work at any time.
 */
export function findWorktree(p: string): string | undefined {
  let real: string;
  try {
    real = fs.realpathSync(p);
  } catch {
    return undefined;
  }
  const slot = (real + path.sep).match(/^(.*[\\/]\.pool[\\/][^\\/]+)[\\/]/);
  if (slot) return slot[1];
  for (let dir = isDir(real) ? real : path.dirname(real); ; dir = path.dirname(dir)) {
    const marker = path.join(dir, '.git');
    try {
      const stat = fs.statSync(marker);
      if (stat.isDirectory()) return undefined; // the main checkout
      // A linked worktree has a .git file pointing into <main>/.git/worktrees/<name>; a submodule does not.
      const text = fs.readFileSync(marker, 'utf8');
      return /^gitdir:.*[\\/]worktrees[\\/][^\\/]+\s*$/m.test(text) ? dir : undefined;
    } catch {
      // keep looking upwards
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** Checks a stdio sub-MCP: its program, folders and absolute path arguments. Never starts anything. */
export function checkLaunch(
  mcp: SubMcpConfig,
  envPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
  hubRoot: string = PACKAGE_ROOT,
): LaunchCheck {
  if (mcp.transport !== 'stdio' || !mcp.command) return {};
  const local: string[] = [];
  const cwd = mcp.cwd ?? mcp.projectRoot;
  if (mcp.cwd) {
    if (!isDir(mcp.cwd)) return { problem: `folder ${mcp.cwd} is missing` };
    local.push(mcp.cwd);
  }
  const args = mcp.args ?? [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const eq = arg.indexOf('=');
    const flag = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg;
    const inline = flag !== arg ? arg.slice(eq + 1) : undefined;
    if (FOLDER_FLAGS.has(flag)) {
      const dir = inline ?? args[i + 1];
      if (inline === undefined) i += 1;
      if (!dir) continue;
      const full = isAbsolute(dir, platform) ? dir : cwd ? path.resolve(cwd, dir) : undefined;
      if (!full) continue;
      if (!isDir(full)) return { problem: `folder ${full} is missing` };
      local.push(full);
      continue;
    }
    const value = inline ?? arg;
    if (!isAbsolute(value, platform)) continue;
    // An output file may not exist yet; its folder has to.
    if (!exists(value)) {
      if (!isDir(path.dirname(value))) return { problem: `folder ${path.dirname(value)} is missing` };
      if (isScriptArgument(args, i)) return { problem: `file ${value} is missing` };
      continue;
    }
    local.push(value);
  }
  // `./server` is looked up in the folder the sub-MCP starts in, which only the caller decides.
  if (!cwd && !isAbsolute(mcp.command, platform) && /[\\/]/.test(mcp.command)) return {};
  const program = resolveCommand(mcp.command, envPath, cwd, platform);
  if (!program) {
    return {
      problem: isAbsolute(mcp.command, platform) ? `program ${mcp.command} is missing` : `program "${mcp.command}" is not on PATH`,
    };
  }
  if (isAbsolute(mcp.command, platform)) local.unshift(program);
  // A hub that runs from the same worktree is replaced together with the MCP.
  const hub = realpath(hubRoot);
  for (const p of local) {
    const worktree = findWorktree(p);
    if (worktree && !isWithin(hub, worktree)) return { worktree };
  }
  return {};
}

function realpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The first argument that is not a flag: the script an interpreter such as node or python runs. */
function isScriptArgument(args: string[], index: number): boolean {
  return args.findIndex((a) => !a.startsWith('-')) === index;
}

/** One line that says why a sub-MCP cannot start and what to do. */
export function describeLaunchProblem(mcp: Pick<SubMcpConfig, 'name' | 'scope' | 'projectRoot'>, problem: string): string {
  const fix = /\bFix: /.test(problem)
    ? ''
    : mcp.scope === 'project'
      ? `Fix the path in the project file of ${mcp.projectRoot ?? 'this project'}`
      : `Fix the path or remove it: meta-agentic-mcp remove ${mcp.name}`;
  return `${mcp.name} cannot start: ${problem}.${fix ? ` ${fix}` : ''}`;
}

export function describeWorktree(mcp: Pick<SubMcpConfig, 'name'>, worktree: string): string {
  return `${mcp.name} runs from a worktree (${worktree}) that other work may replace`;
}

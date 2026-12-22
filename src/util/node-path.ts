import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT } from './build-info.js';
import { lastingFolder } from './folders.js';
import { loadAdjusted } from './load.js';

const VERSION_TIMEOUT_MS = 5_000;
const DEFAULT_MIN_MAJOR = 20;

/** The lowest Node.js major version that package.json allows. */
function minimumMajor(): number {
  try {
    const { engines } = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { engines?: { node?: string } };
    return Number(/(\d+)/.exec(engines?.node ?? '')?.[1] ?? DEFAULT_MIN_MAJOR);
  } catch {
    return DEFAULT_MIN_MAJOR;
  }
}

function versionOf(program: string): string | undefined {
  try {
    return execFileSync(program, ['--version'], {
      cwd: lastingFolder(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: loadAdjusted(VERSION_TIMEOUT_MS),
      windowsHide: true,
    }).trim();
  } catch {
    return undefined;
  }
}

/**
 * The Node.js to start another process of the hub with: the one that runs this process, or, when a
 * package manager removed it (`brew upgrade node`), the first one on the captured PATH or PATH that
 * is new enough.
 */
export function findNode(capturedPath?: string): { path: string } | { error: string } {
  if (fs.existsSync(process.execPath)) return { path: process.execPath };
  const min = minimumMajor();
  const name = process.platform === 'win32' ? 'node.exe' : 'node';
  const dirs = [capturedPath, process.env.PATH].flatMap((p) => (p ?? '').split(path.delimiter)).filter((d) => path.isAbsolute(d));
  const refused: string[] = [];
  for (const dir of new Set(dirs)) {
    const candidate = path.join(dir, name);
    if (!fs.existsSync(candidate)) continue;
    const version = versionOf(candidate);
    if (Number(/^v(\d+)\./.exec(version ?? '')?.[1] ?? 0) >= min) return { path: candidate };
    refused.push(`${candidate} is ${version || 'not usable'}`);
  }
  return {
    error:
      `Node.js at ${process.execPath} is gone and no Node.js ${min} or newer was found on PATH` +
      `${refused.length > 0 ? ` (${refused.slice(0, 3).join('; ')})` : ''}. Install Node.js ${min}+ or put it on PATH.`,
  };
}

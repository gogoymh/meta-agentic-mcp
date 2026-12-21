import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { atomicWriteFile } from '../config/store.js';

/** The branch and commit a sub-MCP's worktree had when the hub started it. */
export interface SourcePin {
  path: string;
  branch: string;
  commit: string;
  at: string;
}

const GIT_TIMEOUT_MS = 3_000;
const HEAD_CACHE_MS = 5_000;

/** Branch and commit checked out in `dir`, or undefined when it is no git checkout. Never throws. */
export function readGitHead(dir: string): { branch: string; commit: string } | undefined {
  try {
    const out = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .trim()
      .split(/\r?\n/);
    const [commit, branch] = out;
    return branch && commit && /^[0-9a-f]{7,64}$/.test(commit) ? { branch, commit } : undefined;
  } catch {
    return undefined;
  }
}

/** Pins kept in one small file, so a restarted hub still knows which branch a worktree held. */
export class SourcePins {
  private pins: Record<string, SourcePin> | undefined;
  private readonly heads = new Map<string, { at: number; head?: { branch: string; commit: string } }>();

  constructor(private readonly file: string) {}

  private load(): Record<string, SourcePin> {
    if (!this.pins) {
      try {
        this.pins = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Record<string, SourcePin>;
      } catch {
        this.pins = {};
      }
    }
    return this.pins;
  }

  public get(key: string): SourcePin | undefined {
    return this.load()[key];
  }

  public set(key: string, pin: SourcePin): void {
    this.load()[key] = pin;
    try {
      atomicWriteFile(this.file, JSON.stringify(this.pins, null, 2) + '\n', 0o600);
    } catch {
      // kept in memory; the next write tries again
    }
  }

  /** The head of `dir`, read again when `fresh` or after a few seconds. */
  public head(dir: string, fresh = false): { branch: string; commit: string } | undefined {
    const known = this.heads.get(dir);
    if (!fresh && known && Date.now() - known.at < HEAD_CACHE_MS) return known.head;
    const head = readGitHead(dir);
    this.heads.set(dir, { at: Date.now(), head });
    return head;
  }
}

/** Why a sub-MCP does not start after its worktree changed branch, and the ways out. */
export function describeMovedSource(name: string, pin: SourcePin, branch: string): string {
  return (
    `its worktree ${pin.path} moved from branch ${pin.branch} (${pin.commit.slice(0, 7)}) to ${branch}, ` +
    `so it would run code of other work. Fix: switch it back (git -C ${pin.path} checkout ${pin.branch}), ` +
    `point ${name} at a stable checkout, or set "allowMovingSource": true for ${name} in config.json`
  );
}

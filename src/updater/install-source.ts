import fs from 'node:fs';
import { loadAdjusted } from '../util/load.js';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { lastingFolder } from '../util/folders.js';
import { atomicWriteFile } from '../config/store.js';

export const INSTALLED_SOURCE_FILE = 'installed-source.json';
const GIT_TIMEOUT_MS = 5_000;

/** Where the installed build came from. Written by Preconquer and by `self-update --from`. */
export interface InstalledSource {
  commit: string;
  branch?: string;
  repo: string;
  installedAt?: string;
  by?: string;
}

export interface SourceState {
  /** One line for status and doctor; undefined when the hub is current or nothing is known. */
  warning?: string;
  fixCommand?: string;
  /** Why nothing could be told, for the log. */
  error?: string;
  /** Set when the hub is behind its branch: what `self-update --from` would install. */
  update?: { repo: string; branch: string; head: string; behind: number };
}

export function installedSourcePath(homeDir: string): string {
  return path.join(homeDir, INSTALLED_SOURCE_FILE);
}

export function readInstalledSource(homeDir: string): InstalledSource | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(installedSourcePath(homeDir), 'utf8')) as Partial<InstalledSource>;
    if (typeof parsed.commit !== 'string' || typeof parsed.repo !== 'string' || !parsed.commit || !parsed.repo) return undefined;
    return parsed as InstalledSource;
  } catch {
    return undefined;
  }
}

export function writeInstalledSource(homeDir: string, source: InstalledSource): void {
  atomicWriteFile(installedSourcePath(homeDir), JSON.stringify(source, null, 2) + '\n', 0o600);
}

/** Changes when the file is written again; cheap enough to look at every few seconds. */
export function installedSourceSignature(homeDir: string): string {
  try {
    const s = fs.statSync(installedSourcePath(homeDir));
    return `${s.size}:${s.mtimeMs}:${s.ino}`;
  } catch {
    return 'missing';
  }
}

function runGit(args: string[], timeoutMs: number, extraPath?: string): Promise<string> {
  // A daemon started by a desktop app has a short PATH; the one captured at `init` finds git.
  const env = extraPath ? { ...process.env, PATH: [process.env.PATH, extraPath].filter(Boolean).join(path.delimiter) } : process.env;
  return new Promise((resolve, reject) => {
    execFile('git', args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', env, cwd: lastingFolder() }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout.trim());
    });
  });
}

const short = (sha: string) => sha.slice(0, 7);

export { loadAdjusted };

export function updateCommand(repo: string): string {
  return `meta-agentic-mcp self-update --from ${/\s/.test(repo) ? JSON.stringify(repo) : repo}`;
}

/**
 * Compares the installed commit with the head of the branch it was installed from. Never throws;
 * every git call has its own timeout.
 */
export async function checkInstalledSource(
  homeDir: string,
  options: { timeoutMs?: number; extraPath?: string } = {},
): Promise<SourceState> {
  const timeoutMs = options.timeoutMs ?? loadAdjusted(GIT_TIMEOUT_MS);
  const git = (args: string[], ms: number) => runGit(args, ms, options.extraPath);
  const source = readInstalledSource(homeDir);
  if (!source) return {};
  const { repo, commit } = source;
  let isDir = false;
  try {
    isDir = fs.statSync(repo).isDirectory();
  } catch {
    // gone
  }
  if (!isDir) {
    return {
      warning: `Update source folder is missing: ${repo}. Merged changes will not reach this hub.`,
      fixCommand: 'meta-agentic-mcp self-update --from <repo-dir>',
    };
  }
  try {
    const branch = source.branch || (await git(['-C', repo, 'rev-parse', '--abbrev-ref', 'HEAD'], timeoutMs));
    let head: string;
    try {
      head = await git(['-C', repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], timeoutMs);
    } catch {
      return {
        warning: `Update source ${repo} has no branch ${branch}, so this hub cannot tell whether it is current.`,
        fixCommand: updateCommand(repo),
      };
    }
    if (!head || head.startsWith(commit) || commit.startsWith(head)) return {};
    let behind: number | undefined;
    try {
      behind = Number(await git(['-C', repo, 'rev-list', '--count', `${commit}..${head}`], timeoutMs));
    } catch {
      // the installed commit is not in this repository
    }
    if (behind === 0) return {}; // the hub is ahead of the branch
    const fixCommand = updateCommand(repo);
    return {
      ...(behind !== undefined && Number.isFinite(behind) && behind > 0 ? { update: { repo, branch, head, behind } } : {}),
      warning:
        behind !== undefined && Number.isFinite(behind)
          ? `This hub is ${behind} commit${behind === 1 ? '' : 's'} behind ${branch} of ${repo} (installed ${short(commit)}, latest ${short(head)}). Update: ${fixCommand}`
          : `This hub runs ${short(commit)}, but ${branch} of ${repo} is at ${short(head)}. Update: ${fixCommand}`,
      fixCommand,
    };
  } catch (err) {
    return { error: `Could not compare the installed build with ${repo}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PACKAGE_ROOT } from '../util/build-info.js';
import { lastingFolder } from '../util/folders.js';
import { InstalledSource, readInstalledSource, writeInstalledSource, installedSourcePath } from './install-source.js';

export const PACKAGE_NAME = 'meta-agentic-mcp';
const ROLLBACK_PREFIX = 'self-update-rollback-';
const ROLLBACK_SOURCE = 'self-update-rollback.source.json';
const OUTPUT_TAIL_LINES = 20;
const MAX_KEPT_OUTPUT = 64 * 1024;
/** Installing dependencies and running the test suite of a fresh clone can take a while. */
const STEP_TIMEOUT_MS = 30 * 60 * 1000;

export type UpdateOutcome =
  | { ok: true; source: InstalledSource; rollback?: string }
  | { ok: false; step: string; output: string };

export interface SourceUpdateOptions {
  homeDir: string;
  from: string;
  branch?: string;
  /** Progress lines for the terminal. */
  say?: (line: string) => void;
  /** The installed package that is packed for a rollback; the running one by default. */
  installedRoot?: string;
}

class StepFailed extends Error {
  constructor(
    public readonly step: string,
    public readonly output: string,
  ) {
    super(`${step} failed`);
  }
}

/** Runs a program found on PATH, in the user's home folder unless `cwd` names another one; `npm` is `npm.cmd` on Windows and needs a shell there. */
function run(step: string, command: string, args: string[], cwd = lastingFolder()): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = '';
    const keep = (chunk: string) => {
      output = (output + chunk).slice(-MAX_KEPT_OUTPUT);
    };
    const shell = process.platform === 'win32';
    const child = spawn(command, shell ? args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)) : args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell,
      env: { ...process.env, npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' },
    });
    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', keep);
    const timer = setTimeout(() => child.kill('SIGKILL'), STEP_TIMEOUT_MS);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new StepFailed(step, `${command}: ${err.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(output.trim());
      else reject(new StepFailed(step, `${output.trim()}\n(${command} ended with ${signal ?? `code ${code}`})`.trim()));
    });
  });
}

/** Lines that name the cause of a failure: `Error: ...`, `code: 'ENOENT'`, `npm error code E404`. */
const CAUSE = /\b\w*Error:|\bcode:|^npm (?:error|ERR!) code\b/;
const MAX_CAUSES = 3;

/** The last lines, after those further up that name the cause. */
export function lastLines(text: string, count = OUTPUT_TAIL_LINES): string {
  const lines = text.trim().split(/\r?\n/);
  const causes = lines.slice(0, -count).filter((l) => CAUSE.test(l)).slice(-MAX_CAUSES);
  return [...causes, ...lines.slice(-count)].join('\n');
}

/** One line for the log: the lines that name the cause first, then the last three. */
export function failureSummary(output: string, maxChars = 500): string {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const shown = new Set([...lines.filter((l) => CAUSE.test(l)).slice(0, MAX_CAUSES), ...lines.slice(-3)]);
  const text = [...shown].join(' | ');
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function backupsDir(homeDir: string): string {
  return path.join(homeDir, 'backups');
}

/** The saved package of the build before the last self-update, if any. */
export function findRollback(homeDir: string): string | undefined {
  try {
    const newest = fs
      .readdirSync(backupsDir(homeDir))
      .filter((f) => f.startsWith(ROLLBACK_PREFIX) && f.endsWith('.tgz'))
      .sort()
      .at(-1);
    return newest ? path.join(backupsDir(homeDir), newest) : undefined;
  } catch {
    return undefined;
  }
}

async function packInto(step: string, dir: string, dest: string): Promise<string> {
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  const before = new Set(fs.readdirSync(dest));
  await run(step, 'npm', ['pack', dir, '--pack-destination', dest], dir);
  const made = fs.readdirSync(dest).filter((f) => f.endsWith('.tgz') && !before.has(f));
  if (made.length !== 1) throw new StepFailed(step, `npm pack left ${made.length} new package files in ${dest}`);
  return path.join(dest, made[0]);
}

/**
 * Builds, tests and installs the head of a branch of a local repository, the way Preconquer does:
 * a clean clone in a private temp folder, `npm ci`, `npm test`, `npm pack`, a rollback package of
 * what is installed now, then `npm install -g`. Nothing installed changes before the last step.
 */
export async function updateFromSource(options: SourceUpdateOptions): Promise<UpdateOutcome> {
  const say = options.say ?? (() => {});
  const repo = path.resolve(options.from);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mam-self-update-'));
  const clone = path.join(work, 'src');
  try {
    if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) {
      throw new StepFailed('find the source', `${repo} is not a folder`);
    }
    const branch =
      options.branch ?? (await run('read the current branch', 'git', ['-C', repo, 'rev-parse', '--abbrev-ref', 'HEAD']));
    if (!branch || branch === 'HEAD') {
      throw new StepFailed('read the current branch', `${repo} has no branch checked out. Pass --branch <name>.`);
    }
    const commit = await run('find the branch head', 'git', ['-C', repo, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
    say(`Building ${branch} at ${commit.slice(0, 7)} from ${repo}`);

    say('git clone --no-checkout');
    await run('git clone', 'git', ['clone', '--quiet', '--no-checkout', repo, clone]);
    say(`git checkout ${commit.slice(0, 7)}`);
    await run('git checkout', 'git', ['-C', clone, 'checkout', '--quiet', '--detach', commit]);

    let name: unknown;
    try {
      name = (JSON.parse(fs.readFileSync(path.join(clone, 'package.json'), 'utf8')) as { name?: unknown }).name;
    } catch (err) {
      throw new StepFailed('verify package.json', err instanceof Error ? err.message : String(err));
    }
    if (name !== PACKAGE_NAME) {
      throw new StepFailed('verify package.json', `package.json names "${String(name)}", not "${PACKAGE_NAME}"`);
    }

    say('npm ci');
    await run('npm ci', 'npm', ['ci'], clone);
    say('npm test');
    await run('npm test', 'npm', ['test'], clone);
    say('npm pack');
    const tgz = await packInto('npm pack', clone, path.join(work, 'pack'));

    const rollback = await saveRollback(options.homeDir, options.installedRoot ?? PACKAGE_ROOT, path.join(work, 'rollback'));
    if (rollback) say(`Saved the installed build for --rollback: ${rollback}`);

    say('npm install -g');
    await run('npm install -g', 'npm', ['install', '-g', tgz]);

    const source: InstalledSource = { commit, branch, repo, installedAt: new Date().toISOString(), by: PACKAGE_NAME };
    writeInstalledSource(options.homeDir, source);
    return { ok: true, source, rollback };
  } catch (err) {
    if (err instanceof StepFailed) return { ok: false, step: err.step, output: lastLines(err.output) };
    return { ok: false, step: 'self-update', output: err instanceof Error ? err.message : String(err) };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Packs the installed package into <home>/backups, keeping only the newest such package, together
 * with the installed-source record it belongs to.
 */
async function saveRollback(homeDir: string, installedRoot: string, scratch: string): Promise<string | undefined> {
  if (!fs.existsSync(path.join(installedRoot, 'package.json'))) return undefined;
  const packed = await packInto('pack the installed build', installedRoot, scratch);
  const dir = backupsDir(homeDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${ROLLBACK_PREFIX}${new Date().toISOString().replace(/[:.]/g, '-')}.tgz`);
  fs.copyFileSync(packed, target);
  fs.chmodSync(target, 0o600);
  for (const old of fs.readdirSync(dir)) {
    if (old.startsWith(ROLLBACK_PREFIX) && old.endsWith('.tgz') && path.join(dir, old) !== target) {
      fs.rmSync(path.join(dir, old), { force: true });
    }
  }
  const before = readInstalledSource(homeDir);
  const recordPath = path.join(dir, ROLLBACK_SOURCE);
  if (before) fs.writeFileSync(recordPath, JSON.stringify(before, null, 2) + '\n', { mode: 0o600 });
  else fs.rmSync(recordPath, { force: true });
  return target;
}

/** Installs the package saved by the last self-update and restores the record of where it came from. */
export async function rollbackInstall(homeDir: string, say: (line: string) => void = () => {}): Promise<UpdateOutcome> {
  const tgz = findRollback(homeDir);
  if (!tgz) {
    return { ok: false, step: 'find the saved build', output: `Nothing to roll back to: ${backupsDir(homeDir)} holds no ${ROLLBACK_PREFIX}*.tgz` };
  }
  say(`npm install -g ${tgz}`);
  try {
    await run('npm install -g', 'npm', ['install', '-g', tgz]);
  } catch (err) {
    if (err instanceof StepFailed) return { ok: false, step: err.step, output: lastLines(err.output) };
    throw err;
  }
  const recordPath = path.join(backupsDir(homeDir), ROLLBACK_SOURCE);
  let source: InstalledSource | undefined;
  try {
    source = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as InstalledSource;
  } catch {
    // installed before anything recorded its source
  }
  if (source) writeInstalledSource(homeDir, source);
  else fs.rmSync(installedSourcePath(homeDir), { force: true });
  return { ok: true, source: source ?? { commit: 'unknown', repo: 'unknown' }, rollback: tgz };
}

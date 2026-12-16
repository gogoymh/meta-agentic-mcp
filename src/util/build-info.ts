import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

/** dist/src/util -> package root */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export interface BuildInfo {
  version: string;
  /** Short hash of the installed program files. */
  build: string;
}

function programFiles(root: string): string[] {
  const out = [path.join(root, 'package.json')];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) out.push(full);
    }
  };
  walk(path.join(root, 'dist', 'src'));
  return out.sort();
}

/** Cheap sign that the installed files changed. Undefined while the package is missing or half replaced. */
export function buildSignature(root = PACKAGE_ROOT): string | undefined {
  try {
    return programFiles(root)
      .map((file) => {
        const s = fs.statSync(file);
        return `${path.relative(root, file)}:${s.size}:${s.mtimeMs}:${s.ino}`;
      })
      .join('\n');
  } catch {
    return undefined;
  }
}

export function readBuildInfo(root = PACKAGE_ROOT): BuildInfo | undefined {
  try {
    const hash = crypto.createHash('sha256');
    for (const file of programFiles(root)) {
      hash.update(path.relative(root, file).split(path.sep).join('/')).update('\0');
      hash.update(fs.readFileSync(file)).update('\0');
    }
    const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: string };
    if (!version) return undefined;
    return { version, build: hash.digest('hex').slice(0, 12) };
  } catch {
    return undefined;
  }
}

let running: BuildInfo | undefined;

/** The build this process runs: read once, as early as possible, because the files may be replaced later. */
export function runningBuild(): BuildInfo {
  running ??= readBuildInfo() ?? { version: packageVersion(), build: 'unknown' };
  return running;
}

let version: string | undefined;

export function packageVersion(): string {
  if (version === undefined) {
    try {
      const raw = fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8');
      version = (JSON.parse(raw) as { version?: string }).version ?? '0.0.0';
    } catch {
      version = '0.0.0';
    }
  }
  return version;
}

export function describeBuild(info: BuildInfo): string {
  return `${info.version} (${info.build})`;
}

let installed: { signature: string; info: BuildInfo | undefined } | undefined;

/** The build on disk now, which differs from the running one after an update. Cheap to call often. */
export function installedBuild(): BuildInfo | undefined {
  const signature = buildSignature();
  if (signature === undefined) return undefined;
  if (installed?.signature !== signature) installed = { signature, info: readBuildInfo() };
  return installed.info;
}

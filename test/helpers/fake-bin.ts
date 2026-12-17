import fs from 'node:fs';
import path from 'node:path';
import { createTempDir } from './test-utils.js';

/**
 * A folder of stand-ins for git, npm and claude, put first on PATH. Each one is a tiny shell script
 * that runs the matching fake-*.js with this Node, so no real tool is ever run.
 */
export function createFakeBin(tools: Record<string, string>): string {
  const dir = createTempDir('mam-fake-bin-');
  for (const [name, script] of Object.entries(tools)) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${path.resolve(import.meta.dirname, script)}" "$@"\n`, {
      mode: 0o755,
    });
  }
  return dir;
}

/** Puts a folder first on PATH for this test process; returns the undo. */
export function prependPath(dir: string): () => void {
  const before = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${before ?? ''}`;
  return () => {
    process.env.PATH = before;
  };
}

export interface FakeRepo {
  dir: string;
  commits: string[];
  /** Adds a commit on the branch and returns its sha. */
  commit(): string;
}

let counter = 0;
const sha = () => (++counter).toString(16).padStart(8, '0') + 'a'.repeat(32);

/** A folder the fake git treats as a repository with one branch. */
export function createFakeRepo(files: Record<string, string>, branch = 'main', commitCount = 1): FakeRepo {
  const dir = createTempDir('mam-fake-repo-');
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  const commits = Array.from({ length: commitCount }, sha);
  const save = () =>
    fs.writeFileSync(path.join(dir, '.fakegit.json'), JSON.stringify({ head: branch, branches: { [branch]: commits.at(-1) }, commits }));
  save();
  return {
    dir,
    commits,
    commit() {
      commits.push(sha());
      save();
      return commits.at(-1)!;
    },
  };
}

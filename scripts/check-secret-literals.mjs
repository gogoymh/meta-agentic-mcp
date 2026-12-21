#!/usr/bin/env node
// Fails when a provider-shaped secret literal sits in a tracked file or in a commit not yet on origin/main.
// GitHub push protection refuses the whole branch push for one such commit (MAM-33), so this runs before merge.
// Usage: node scripts/check-secret-literals.mjs [repo-dir]   (run `npm run build` first)
// Prints `path:line kind` per hit (commit hits prefixed with the short commit), never the value; exits 1 on any hit.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_BYTES = 2 * 1024 * 1024;
// Commits already refused by push protection that only the repository owner can allow; not rewritten (MAM-33).
const BASELINE_COMMITS = ['e95d5ea5abe76877298efa48bacc1f727681656a'];

const here = path.dirname(fileURLToPath(import.meta.url));
const secretsModule = path.join(here, '..', 'dist', 'src', 'config', 'secrets.js');
if (!fs.existsSync(secretsModule)) {
  console.error(`[secret-literals] ${secretsModule} is missing; run npm run build first`);
  process.exit(2);
}
const { PROVIDER_SECRET_PATTERNS } = await import(pathToFileURL(secretsModule).href);

const repo = path.resolve(process.argv[2] ?? path.join(here, '..'));
const git = (args, opts = {}) =>
  execFileSync('git', ['-C', repo, ...args], { maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
const gitOk = (args) => {
  try {
    git(args);
    return true;
  } catch {
    return false;
  }
};

/** Returns `line kind` for each hit in a buffer; skips binaries (NUL) and files over 2 MB. */
function scan(buf) {
  if (buf.length > MAX_BYTES || buf.includes(0)) return [];
  const text = buf.toString('utf8');
  const hits = [];
  for (const { kind, re } of PROVIDER_SECRET_PATTERNS) {
    for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
      const line = text.slice(0, m.index).split('\n').length;
      hits.push({ line, kind });
    }
  }
  return hits.sort((a, b) => a.line - b.line);
}

const report = [];

// (a) Tracked files as they are on disk now.
const tracked = git(['ls-files', '-z']).toString('utf8').split('\0').filter(Boolean);
for (const rel of tracked) {
  let buf;
  try {
    const abs = path.join(repo, rel);
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.size > MAX_BYTES) continue;
    buf = fs.readFileSync(abs);
  } catch {
    continue; // deleted in the work tree
  }
  for (const h of scan(buf)) report.push(`${rel}:${h.line} ${h.kind}`);
}
const trackedHits = report.length;

// (b) Every file version a push would send: commits on HEAD not yet on origin/main or the baseline.
let commitsScanned = 0;
if (gitOk(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'])) {
  const exclude = ['origin/main', ...BASELINE_COMMITS.filter((c) => gitOk(['cat-file', '-e', `${c}^{commit}`]))];
  const commits = git(['rev-list', 'HEAD', '--not', ...exclude]).toString('utf8').split('\n').filter(Boolean);
  commitsScanned = commits.length;
  const seen = new Set();
  // rev-list --objects names identical blobs under one path only, so walk each commit's own diff instead.
  for (const commit of commits.reverse()) {
    const parents = git(['rev-list', '--parents', '-n', '1', commit]).toString('utf8').trim().split(' ').slice(1);
    const diffArgs = parents.length
      ? ['diff-tree', '--no-commit-id', '-r', '-z', '--no-renames', '--diff-filter=AMT', parents[0], commit]
      : ['diff-tree', '--no-commit-id', '-r', '-z', '--no-renames', '--root', '--diff-filter=AMT', commit];
    const fields = git(diffArgs).toString('utf8').split('\0');
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const meta = fields[i].split(' ');
      const blob = meta[3];
      const file = fields[i + 1];
      if (!blob || !file || /^0+$/.test(blob) || meta[1] === '160000') continue;
      const key = `${blob} ${file}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const size = Number(git(['cat-file', '-s', blob]).toString('utf8').trim());
      if (size > MAX_BYTES) continue;
      const short = commit.slice(0, 7);
      for (const h of scan(git(['cat-file', 'blob', blob]))) report.push(`${short} ${file}:${h.line} ${h.kind}`);
    }
  }
} else {
  console.error('[secret-literals] no origin/main; skipped the commit scan');
}

if (report.length) {
  console.error(`[secret-literals] FAILED: ${report.length} provider-shaped secret literal(s) (${trackedHits} in tracked files)`);
  for (const r of report) console.error(`  ${r}`);
  console.error('[secret-literals] Assemble fixtures with test/helpers/fake-secrets.ts; fix a hit in an unpushed commit of your own branch with amend or rebase.');
  process.exit(1);
}
console.log(`[secret-literals] ok: ${tracked.length} tracked file(s), ${commitsScanned} unpushed commit(s), no provider-shaped secret literals`);

#!/usr/bin/env node
// Fails when a provider-shaped secret literal sits in a tracked file or in a commit not yet on origin/main.
// GitHub push protection refuses the whole branch push for one such commit (MAM-33), so this runs before merge.
// Usage: node scripts/check-secret-literals.mjs [repo-dir]   (run `npm run build` first)
// Prints `path:line kind` per hit (commit hits prefixed with the short commit), never the value; exits 1 on any hit
// and 2 when the unpushed commits cannot be told because origin/main was never fetched.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The full name: a local tag or branch called "origin/main" must not stand in for the remote branch (MAM-37).
const BASE_REF = 'refs/remotes/origin/main';
// Text is scanned in windows of this many characters, so a file of any size is read to its end (MAM-36).
const WINDOW_CHARS = 2 * 1024 * 1024;
// A match that starts this close to the end of a window is left to the next one, which sees all of it.
const OVERLAP_CHARS = 64 * 1024;
// Kept in front of a window, so that a word cut in two does not look like the start of a secret.
const CONTEXT_CHARS = 16;
// No commit is ever exempt: push protection reads every commit behind origin/main (MAM-35).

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

/** Newlines in text[from, to). */
function countLines(text, from, to) {
  let n = 0;
  for (let i = text.indexOf('\n', from); i !== -1 && i < to; i = text.indexOf('\n', i + 1)) n += 1;
  return n;
}

/** Returns {line, kind} for each hit in a stream of buffers; a binary (NUL anywhere) has none. */
async function scan(chunks) {
  const decoder = new StringDecoder('utf8');
  const hits = [];
  let text = '';
  let line = 1; // of text[0]
  let from = 0; // matches that start before it were reported with the window before
  const scanWindow = (last) => {
    const to = last ? text.length + 1 : text.length - OVERLAP_CHARS;
    for (const { kind, re } of PROVIDER_SECRET_PATTERNS) {
      for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
        if (m.index >= from && m.index < to) hits.push({ line: line + countLines(text, 0, m.index), kind });
      }
    }
    if (last) return;
    const cut = to - CONTEXT_CHARS;
    line += countLines(text, 0, cut);
    text = text.slice(cut);
    from = CONTEXT_CHARS;
  };
  for await (const chunk of chunks) {
    if (chunk.includes(0)) return [];
    text += decoder.write(chunk);
    if (text.length >= WINDOW_CHARS + OVERLAP_CHARS) scanWindow(false);
  }
  text += decoder.end();
  scanWindow(true);
  return hits.sort((a, b) => a.line - b.line);
}

/** The content of a blob, streamed: its size has no limit. */
async function* readBlob(blob) {
  const child = spawn('git', ['-C', repo, 'cat-file', 'blob', blob], { stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = once(child, 'close');
  let whole = false;
  try {
    yield* child.stdout;
    whole = true;
  } finally {
    if (!whole) child.kill();
    const [code] = await closed;
    if (whole && code !== 0) throw new Error(`git cat-file blob ${blob} ended with code ${code}`);
  }
}

const report = [];

// (a) Tracked files as they are on disk now.
const tracked = git(['ls-files', '-z']).toString('utf8').split('\0').filter(Boolean);
for (const rel of tracked) {
  const abs = path.join(repo, rel);
  try {
    if (!fs.lstatSync(abs).isFile()) continue;
  } catch {
    continue; // deleted in the work tree
  }
  for (const h of await scan(fs.createReadStream(abs))) report.push(`${rel}:${h.line} ${h.kind}`);
}
const trackedHits = report.length;

// (b) Every file version a push would send: every commit on HEAD not yet on origin/main.
let commitsScanned = 0;
const hasBase = gitOk(['rev-parse', '--verify', '--quiet', `${BASE_REF}^{commit}`]);
if (hasBase) {
  const commits = git(['rev-list', 'HEAD', '--not', BASE_REF]).toString('utf8').split('\n').filter(Boolean);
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
      const short = commit.slice(0, 7);
      for (const h of await scan(readBlob(blob))) report.push(`${short} ${file}:${h.line} ${h.kind}`);
    }
  }
} else {
  console.error(`[secret-literals] FAILED: ${BASE_REF} does not exist, so the unpushed commits cannot be told and were not scanned.`);
  console.error('[secret-literals] Run this and try again: git fetch origin main');
}

if (report.length) {
  console.error(`[secret-literals] FAILED: ${report.length} provider-shaped secret literal(s) (${trackedHits} in tracked files)`);
  for (const r of report) console.error(`  ${r}`);
  console.error('[secret-literals] Assemble fixtures with test/helpers/fake-secrets.ts; rewrite every unpushed commit that holds a hit (amend, rebase or filter-branch); no commit is exempt.');
  process.exit(1);
}
if (!hasBase) process.exit(2);
console.log(`[secret-literals] ok: ${tracked.length} tracked file(s), ${commitsScanned} unpushed commit(s), no provider-shaped secret literals`);

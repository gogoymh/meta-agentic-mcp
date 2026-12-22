import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTempDir } from './helpers/test-utils.js';
import { fakeSecrets } from './helpers/fake-secrets.js';
import { looksLikeSecretValue } from '../src/index.js';

// Compiled to dist/test, so the repository root is two levels up.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = path.join(repoRoot, 'scripts', 'check-secret-literals.mjs');

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'check',
  GIT_AUTHOR_EMAIL: 'check@example.invalid',
  GIT_COMMITTER_NAME: 'check',
  GIT_COMMITTER_EMAIL: 'check@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, '-c', 'commit.gpgsign=false', ...args], { env: gitEnv, stdio: 'ignore' });
}

function runCheck(dir?: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, dir ? [script, dir] : [script], { env: gitEnv }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}` });
    });
  });
}

test('fake-secret fixtures still look like real provider secrets', () => {
  for (const value of [
    fakeSecrets.githubPat(),
    fakeSecrets.githubClassic(),
    fakeSecrets.awsAccessKeyId(),
    fakeSecrets.googleApiKey(),
    fakeSecrets.stripeSecretLive(),
    fakeSecrets.stripeRestrictedLive(),
    fakeSecrets.huggingFace(),
    fakeSecrets.slackWebhook(),
    fakeSecrets.pemPrivateKey(),
    fakeSecrets.anthropic('test-1234567890'),
  ]) {
    assert.equal(looksLikeSecretValue(value), true);
  }
});

test('this repository has no provider-shaped secret literal in tracked files or unpushed commits', async () => {
  const { code, out } = await runCheck();
  assert.equal(code, 0, out);
  assert.match(out, /\[secret-literals\] ok:/);
  // Every commit a push would send is scanned: no commit list is exempt (MAM-35).
  const unpushed = execFileSync('git', ['-C', repoRoot, 'rev-list', '--count', 'HEAD', '--not', 'refs/remotes/origin/main']).toString().trim();
  assert.match(out, new RegExp(` ${unpushed} unpushed commit\\(s\\)`), out);
});

test('the check reports a literal in an old commit buried behind a merge, even after it was removed', async () => {
  // GitHub push protection reads every unpushed commit, so no commit behind origin/main may be skipped (MAM-35).
  const dir = createTempDir('mam-secret-merge-');
  try {
    git(dir, 'init', '-q', '-b', 'work');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'mission');
    fs.writeFileSync(path.join(dir, 'fixture.ts'), `export const hook = '${fakeSecrets.slackWebhook()}';\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'add fixture');
    git(dir, 'checkout', '-q', 'work');
    git(dir, 'merge', '-q', '--no-ff', '-m', 'Merge mission 1: fixture', 'mission');
    fs.writeFileSync(path.join(dir, 'fixture.ts'), 'export const hook = process.env.HOOK;\n');
    git(dir, 'commit', '-q', '-am', 'remove fixture literal');

    const { code, out } = await runCheck(dir);
    assert.equal(code, 1, out);
    assert.match(out, /^ {2}[0-9a-f]{7} fixture\.ts:1 slack-webhook$/m);
    assert.match(out, /\(0 in tracked files\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the check names the file and line of a tracked literal and of one added then removed, never the value', async () => {
  const dir = createTempDir('mam-secret-literals-');
  try {
    git(dir, 'init', '-q');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const webhook = fakeSecrets.slackWebhook();
    const token = fakeSecrets.githubClassic();
    fs.writeFileSync(path.join(dir, 'gone.txt'), `old\n${webhook}\n`);
    // The same content under a second path: each path must be reported, not only the first.
    fs.writeFileSync(path.join(dir, 'twin.txt'), `old\n${webhook}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'add');
    git(dir, 'rm', '-q', 'gone.txt', 'twin.txt');
    git(dir, 'commit', '-q', '-m', 'remove');
    fs.writeFileSync(path.join(dir, 'kept.txt'), `a\nb\ntoken=${token}\n`);
    fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.concat([Buffer.from([0]), Buffer.from(token)]));
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'keep');

    const { code, out } = await runCheck(dir);
    assert.equal(code, 1, out);
    assert.match(out, /^ {2}kept\.txt:3 github-token$/m);
    assert.match(out, /^ {2}[0-9a-f]{7} gone\.txt:2 slack-webhook$/m);
    assert.match(out, /^ {2}[0-9a-f]{7} twin\.txt:2 slack-webhook$/m);
    assert.match(out, /^ {2}[0-9a-f]{7} kept\.txt:3 github-token$/m);
    assert.doesNotMatch(out, /blob\.bin/);
    assert.ok(!out.includes(webhook) && !out.includes('T00000000') && !out.includes(token), out);

    // Once origin/main holds every commit and the file is clean, the check passes.
    fs.writeFileSync(path.join(dir, 'kept.txt'), 'clean\n');
    git(dir, 'commit', '-q', '-am', 'clean');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const clean = await runCheck(dir);
    assert.equal(clean.code, 0, clean.out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A repository whose origin/main is its first, empty commit. */
function createRepo(prefix: string): string {
  const dir = createTempDir(prefix);
  git(dir, 'init', '-q', '-b', 'work');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return dir;
}

test('MAM-37: a local tag named origin/main hides no unpushed commit', async () => {
  const dir = createRepo('mam-secret-tag-');
  fs.writeFileSync(path.join(dir, 'fixture.ts'), `const hook = '${fakeSecrets.slackWebhook()}';\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'add');
  git(dir, 'rm', '-q', 'fixture.ts');
  git(dir, 'commit', '-q', '-m', 'remove');
  git(dir, 'tag', 'origin/main', 'HEAD');
  const { code, out } = await runCheck(dir);
  assert.equal(code, 1, out);
  assert.match(out, /^ {2}[0-9a-f]{7} fixture\.ts:1 slack-webhook$/m);
});

test('MAM-37: without refs/remotes/origin/main the check fails and says what to fetch', async () => {
  const dir = createRepo('mam-secret-noref-');
  git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
  git(dir, 'tag', 'origin/main', 'HEAD');
  const { code, out } = await runCheck(dir);
  assert.notEqual(code, 0, out);
  assert.match(out, /refs\/remotes\/origin\/main/);
  assert.match(out, /git fetch origin main/);
  assert.doesNotMatch(out, /\bok:/);
});

test('MAM-36: text over 2 MiB is scanned to its end, in the work tree and in commits', async () => {
  const dir = createRepo('mam-secret-big-');
  const MIB = 1024 * 1024;
  const token = fakeSecrets.githubClassic();
  const line = `${'x'.repeat(63)}\n`;
  // A multi-byte character keeps byte and character positions apart.
  const lines = (bytes: number) => line.repeat(Math.ceil(bytes / line.length));
  fs.writeFileSync(path.join(dir, 'late.txt'), `한글\n${lines(2.5 * MIB)}${fakeSecrets.slackWebhook()}\n`);
  const lateLine = 2 + Math.ceil((2.5 * MIB) / line.length);
  // One value at every offset around each multiple of 1 MiB, so that some straddle any chunk border.
  const straddle = Array.from({ length: 5 * MIB }, () => ' ');
  const starts = [1, 2, 3, 4].flatMap((m) => [-90, -45, m % 2 ? -12 : 0, 33].map((d) => m * MIB + d));
  for (const at of starts) [...token].forEach((ch, i) => (straddle[at + i] = ch));
  fs.writeFileSync(path.join(dir, 'straddle.txt'), straddle.join(''));
  // Not a secret: the word only looks like one when it is cut in front of the token.
  fs.writeFileSync(path.join(dir, 'word.txt'), `x${token}`.repeat(Math.ceil((3 * MIB) / (token.length + 1))));
  fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.concat([Buffer.from(`${token}\n${lines(3 * MIB)}`), Buffer.from([0])]));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'big files');

  const { code, out } = await runCheck(dir);
  assert.equal(code, 1, out.slice(0, 2_000));
  assert.match(out, new RegExp(`^ {2}late\\.txt:${lateLine} slack-webhook$`, 'm'));
  assert.match(out, new RegExp(`^ {2}[0-9a-f]{7} late\\.txt:${lateLine} slack-webhook$`, 'm'));
  assert.equal(out.match(/^ {2}straddle\.txt:1 github-token$/gm)?.length, starts.length, 'each value once');
  assert.doesNotMatch(out, /big\.bin|word\.txt/);
  assert.ok(!out.includes(token));
});

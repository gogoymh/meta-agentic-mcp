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
  if (out.includes('unpushed commit(s)')) {
    const unpushed = execFileSync('git', ['-C', repoRoot, 'rev-list', '--count', 'HEAD', '--not', 'origin/main']).toString().trim();
    assert.match(out, new RegExp(` ${unpushed} unpushed commit\\(s\\)`), out);
  }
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

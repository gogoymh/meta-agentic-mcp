import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCli } from '../src/index.js';
import { createFakeBin, createFakeRepo, prependPath } from './helpers/fake-bin.js';
import { captureCli } from './helpers/fixtures.js';
import { createTempDir } from './helpers/test-utils.js';

// Only stand-ins run: npm installs into a temp prefix, git copies folders, temp files go to a temp dir.
const restorePath = prependPath(createFakeBin({ git: 'fake-git.js', npm: 'fake-npm.js' }));
const scratch = createTempDir('mam-tmp-');
const prefix = createTempDir('mam-npm-prefix-');
const npmLog = path.join(createTempDir('mam-npm-log-'), 'npm.log');
const saved = { TMPDIR: process.env.TMPDIR, prefix: process.env.FAKE_NPM_PREFIX, log: process.env.FAKE_NPM_LOG };
process.env.TMPDIR = scratch;
process.env.FAKE_NPM_PREFIX = prefix;
process.env.FAKE_NPM_LOG = npmLog;
test.after(() => {
  restorePath();
  for (const [key, value] of [['TMPDIR', saved.TMPDIR], ['FAKE_NPM_PREFIX', saved.prefix], ['FAKE_NPM_LOG', saved.log]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const PKG = JSON.stringify({ name: 'meta-agentic-mcp', version: '9.9.9' });
const installed = () => fs.readFileSync(path.join(prefix, 'installed.txt'), 'utf8');
const npmCalls = () => (fs.existsSync(npmLog) ? fs.readFileSync(npmLog, 'utf8').trim().split('\n') : []);
const record = (home: string) => JSON.parse(fs.readFileSync(path.join(home, 'installed-source.json'), 'utf8'));
const leftovers = () => fs.readdirSync(scratch).filter((f) => f.startsWith('mam-self-update-'));
const rollbacks = (home: string) => fs.readdirSync(path.join(home, 'backups')).filter((f) => f.endsWith('.tgz'));
const selfUpdate = (home: string, ...args: string[]) => captureCli(runCli, ['self-update', ...args, '--home', home]);

test('B: self-update --from builds a clean clone, tests it, keeps one rollback package and records the source', async () => {
  const home = createTempDir('mam-home-');
  const repo = createFakeRepo({ 'package.json': PKG, 'dist/x.js': '' }, 'main', 2);
  fs.writeFileSync(npmLog, '');

  const first = await selfUpdate(home, '--from', repo.dir);
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, new RegExp(`Installed main at ${repo.commits[1].slice(0, 7)}`));
  assert.match(first.out, /No daemon was running/);

  assert.deepEqual(
    npmCalls().map((line) => line.split(' ')[1]),
    ['ci', 'test', 'pack', 'pack', 'install'],
    'tested before packing, installed last',
  );
  assert.match(npmCalls()[4], / install -g .*\.tgz$/);
  const cloneDir = npmCalls()[0].split(' ')[0];
  assert.ok(cloneDir.startsWith(fs.realpathSync(scratch)) || cloneDir.startsWith(scratch), `built in a private temp dir: ${cloneDir}`);
  assert.notEqual(cloneDir, repo.dir, 'never built in the repository itself');
  assert.equal(installed().replace(/^packed:(\/private)?/, ''), cloneDir.replace(/^\/private/, ''), 'the package of the clean clone was installed');

  assert.deepEqual(
    { ...record(home), installedAt: undefined },
    { commit: repo.commits[1], branch: 'main', repo: repo.dir, installedAt: undefined, by: 'meta-agentic-mcp' },
  );
  assert.equal(rollbacks(home).length, 1);
  assert.deepEqual(leftovers(), [], 'the temp clone is removed');

  // A second update still keeps only the newest rollback package.
  const head = repo.commit();
  await new Promise((r) => setTimeout(r, 5));
  const second = await selfUpdate(home, '--from', repo.dir, '--branch', 'main');
  assert.equal(second.code, 0, second.out);
  assert.equal(record(home).commit, head);
  assert.equal(rollbacks(home).length, 1);
});

test('B: a failing npm test leaves the installed hub untouched and shows the step and the last lines', async () => {
  const home = createTempDir('mam-home-');
  const good = createFakeRepo({ 'package.json': PKG }, 'main', 1);
  assert.equal((await selfUpdate(home, '--from', good.dir)).code, 0);
  const before = { installed: installed(), record: fs.readFileSync(path.join(home, 'installed-source.json'), 'utf8'), backups: rollbacks(home) };

  const bad = createFakeRepo({ 'package.json': PKG, FAIL_TESTS: '' }, 'main', 1);
  fs.writeFileSync(npmLog, '');
  const failed = await selfUpdate(home, '--from', bad.dir);
  assert.equal(failed.code, 1);
  assert.match(failed.out, /stopped at step "npm test"\. The installed hub was not changed\./);
  assert.match(failed.out, /not ok 41 - the hub answers status/);
  assert.match(failed.out, /AssertionError: expected the status to load/);
  assert.doesNotMatch(failed.out, /passing case 1\n/, 'only the last lines are shown');
  assert.ok(!npmCalls().some((c) => c.includes('install -g')), 'nothing was installed');
  assert.ok(!npmCalls().some((c) => c.includes('pack')), 'the steps after the failure did not run');
  assert.equal(installed(), before.installed);
  assert.equal(fs.readFileSync(path.join(home, 'installed-source.json'), 'utf8'), before.record);
  assert.deepEqual(rollbacks(home), before.backups);
  assert.deepEqual(leftovers(), []);

  const foreign = createFakeRepo({ 'package.json': JSON.stringify({ name: 'other-package', version: '1.0.0' }) });
  const wrong = await selfUpdate(home, '--from', foreign.dir);
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /step "verify package\.json"[\s\S]*"other-package"/);
  assert.equal(installed(), before.installed);

  const nowhere = await selfUpdate(home, '--from', path.join(scratch, 'missing'));
  assert.equal(nowhere.code, 1);
  assert.match(nowhere.out, /step "find the source"/);
});

test('B: --rollback reinstalls the saved build and its source record', async () => {
  const home = createTempDir('mam-home-');
  const none = await selfUpdate(home, '--rollback');
  assert.equal(none.code, 1);
  assert.match(none.out, /Nothing to roll back to/);

  const repo = createFakeRepo({ 'package.json': PKG }, 'main', 1);
  assert.equal((await selfUpdate(home, '--from', repo.dir)).code, 0);
  const firstRecord = record(home);
  repo.commit();
  assert.equal((await selfUpdate(home, '--from', repo.dir)).code, 0);
  const saved = fs.readFileSync(path.join(home, 'backups', rollbacks(home)[0]), 'utf8');

  fs.writeFileSync(npmLog, '');
  const back = await selfUpdate(home, '--rollback');
  assert.equal(back.code, 0, back.out);
  assert.match(back.out, /Reinstalled the saved build/);
  assert.equal(installed(), saved, 'the saved package was installed again');
  assert.equal(npmCalls().length, 1);
  assert.match(npmCalls()[0], /install -g .*self-update-rollback-.*\.tgz$/);
  assert.deepEqual(record(home), firstRecord, 'the record says where the reinstalled build came from');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { McpToolCallResult } from '../src/index.js';
import type { SelfUpdater } from '../src/daemon/daemon.js';
import { rollbackInstall, updateFromSource } from '../src/updater/self-update.js';
import { createFakeBin, createFakeRepo, prependPath } from './helpers/fake-bin.js';
import { createFixtureMcp, startHarness, textOf, tool } from './helpers/fixtures.js';
import { CLI, connectRaw, createHome, healthOf, until } from './helpers/sessions.js';
import { createTempDir } from './helpers/test-utils.js';

const skip = process.platform === 'win32' ? 'a folder in use cannot be deleted on Windows' : false;
const real = (dir: string) => fs.realpathSync(dir);
const WHERE = [tool('where')];

const restorePath = prependPath(createFakeBin({ git: 'fake-git.js', npm: 'fake-npm.js' }));
process.env.FAKE_NPM_PREFIX = createTempDir('mam-npm-prefix-');
test.after(restorePath);

test('the self-update and its rollback install from a process whose folder was deleted', { skip }, async () => {
  const home = createTempDir('mam-home-');
  const repo = createFakeRepo({ 'package.json': JSON.stringify({ name: 'meta-agentic-mcp', version: '9.9.9' }) });
  const before = process.cwd();
  const doomed = createTempDir('mam-doomed-');
  process.chdir(doomed);
  fs.rmSync(doomed, { recursive: true });
  try {
    const updated = await updateFromSource({ homeDir: home, from: repo.dir });
    assert.ok(updated.ok, JSON.stringify(updated));
    const back = await rollbackInstall(home);
    assert.ok(back.ok, JSON.stringify(back));
  } finally {
    process.chdir(before);
  }
});

test('a daemon started in a folder that is deleted later still starts sub-MCPs', { skip }, async (t) => {
  const fx = createFixtureMcp({ tools: WHERE }, { sessionMode: 'per-session' });
  const home = createHome(t, { fx: fx.config });
  const doomed = createTempDir('mam-doomed-');
  // A relative --home belongs to the folder the command was given in.
  spawn(process.execPath, [path.relative(real(doomed), real(path.dirname(CLI))) + '/main.js', 'daemon', 'run', '--home', path.relative(real(doomed), real(home))], {
    cwd: doomed,
    stdio: 'ignore',
  });
  await until('the daemon', () => healthOf(home));
  fs.rmSync(doomed, { recursive: true });

  const where = async (cwd?: string) => {
    const raw = await connectRaw(home); // a session of its own, so the sub-MCP is started anew
    const reply = await raw.call('agentic_call', { mcp: 'fx', tool: 'where', ...(cwd ? { cwd } : {}) });
    raw.socket.destroy();
    assert.ok(reply.result && !reply.result.isError, JSON.stringify(reply));
    return textOf(reply.result as McpToolCallResult);
  };
  assert.equal(await where(), real(home), 'without a folder: the hub home');
  const project = createTempDir('mam-project-');
  assert.equal(await where(project), real(project));
  assert.equal(await where(doomed), real(home), 'a folder that is gone: the next one that exists');
  const log = fs.readFileSync(path.join(home, 'logs', 'audit.jsonl'), 'utf8');
  assert.match(log, new RegExp(`The caller's folder ${doomed} does not exist; started in `));
});

test('the CLI starts a daemon from a deleted folder', { skip }, async (t) => {
  const home = createHome(t);
  const doomed = createTempDir('mam-doomed-');
  const out = await new Promise<string>((resolve) =>
    execFile('/bin/sh', ['-c', 'cd "$1" && rmdir "$1" && exec "$2" "$3" daemon start --home "$4"', 'sh', doomed, process.execPath, CLI, home], (_e, a, b) => resolve(a + b)),
  );
  assert.match(out, /Started meta-agentic-mcp daemon/);
  await until('the daemon', () => healthOf(home));
});

test('a configured folder that is gone is named, never replaced', async () => {
  const folder = createTempDir('mam-configured-');
  const fx = createFixtureMcp({ tools: WHERE }, { cwd: folder, sessionMode: 'per-session' });
  const h = await startHarness({ fx: fx.config });
  try {
    const first = await h.call('agentic_call', { mcp: 'fx', tool: 'where' });
    assert.equal(textOf(first), real(folder));
    fs.rmSync(folder, { recursive: true });
    // Another session needs a new instance, right after the folder was last seen.
    const other = await h.connect();
    const failed = await h
      .call('agentic_call', { mcp: 'fx', tool: 'where', cwd: createTempDir('mam-project-') }, other)
      .then(textOf, (err: Error) => err.message);
    assert.ok(failed.includes(folder), failed);
    assert.match(failed, /missing/);
  } finally {
    await h.stop();
  }
});

const MINUTE = 60_000;
const NPM_OUTPUT = [
  "Error: ENOENT: no such file or directory, uv_cwd",
  '    at process.wrappedCwd (node:internal/bootstrap/switches/does_own_process_state:142:28)',
  '    at process.cwd (/opt/npm/lib/cli.js:5:1) {',
  '  errno: -2,',
  "  code: 'ENOENT',",
  "  syscall: 'uv_cwd'",
  '}',
  'Node.js v26.13.1',
  '(npm ended with code 7)',
].join('\n');

async function updatingHub(outcome: 'install-fails' | 'health-fails') {
  const home = createTempDir('mam-home-');
  const repo = createFakeRepo({ 'package.json': '{"name":"meta-agentic-mcp"}' });
  const source = { commit: repo.commits[0], branch: 'main', repo: repo.dir };
  fs.writeFileSync(path.join(home, 'installed-source.json'), JSON.stringify(source));
  repo.commit();
  const clock = { now: Date.parse('2026-12-21T15:00:00Z') };
  let updates = 0;
  const updater: SelfUpdater = {
    update: async () => {
      updates += 1;
      return outcome === 'install-fails' ? { ok: false, step: 'npm install -g', output: NPM_OUTPUT } : { ok: true, source };
    },
    healthCheck: async () => ({ ok: false, error: 'SyntaxError' }),
    rollback: async () => ({ ok: true, source }),
  };
  const h = await startHarness(
    {},
    { daemon: { homeDir: home, housekeepingMs: 1_000_000, selfUpdater: updater, now: () => clock.now }, tweak: (c) => (c.selfUpdate = { auto: true }) },
  );
  /** Moves the clock, looks again, and says how many updates have run by then. */
  const after = async (minutes: number) => {
    clock.now += minutes * MINUTE;
    await h.daemon.installSourceSettled();
    return updates;
  };
  /** The branch moves on, and the hub is told to compare again. */
  const newHead = () => {
    repo.commit();
    fs.writeFileSync(path.join(home, 'installed-source.json'), JSON.stringify({ ...source, installedAt: 'again' }));
  };
  return { h, newHead, after };
}

test('a failed self-update of the same head is tried again after 10 minutes, 1 hour and 6 hours, then no more', async () => {
  const { h, newHead, after } = await updatingHub('install-fails');
  try {
    assert.equal(await after(0), 1);
    assert.equal(await after(9), 1);
    assert.equal(await after(1), 2);
    assert.equal(await after(59), 2);
    assert.equal(await after(1), 3);
    assert.equal(await after(359), 3);
    assert.equal(await after(1), 4);
    assert.equal(await after(10_000), 4, 'three retries at most');

    const messages = h.daemon.auditLogger.query({ event: 'update', limit: 100 }).filter((e) => e.status === 'error').map((e) => e.message!);
    assert.equal(messages.length, 4);
    assert.match(messages[0], /step "npm install -g".*Error: ENOENT: no such file or directory, uv_cwd.*code: 'ENOENT'.*npm ended with code 7.*Next try in 10 min/);
    assert.match(messages[3], /not tried again/);

    newHead();
    assert.equal(await after(0), 5, 'a new head starts over');
  } finally {
    await h.stop();
  }
});

test('a head whose build failed the health check is not tried again', async () => {
  const { h, after } = await updatingHub('health-fails');
  try {
    assert.equal(await after(0), 1);
    for (const minutes of [10, 60, 360, 10_000]) assert.equal(await after(minutes), 1);
  } finally {
    await h.stop();
  }
});

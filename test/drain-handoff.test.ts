import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createFixtureMcp, SIMPLE_TOOLS, textOf } from './helpers/fixtures.js';
import {
  connectRaw,
  createHome,
  healthOf,
  isAlive,
  openSession,
  pidOf,
  runCommand,
  sleep,
  startDaemon,
  until,
} from './helpers/sessions.js';
import { createTempDir } from './helpers/test-utils.js';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '../..');

test('A2: SIGTERM lets running calls finish, delivers their replies and serves what arrives meanwhile', async (t) => {
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const home = createHome(t, { fx: fx.config });
  const pid = await startDaemon(home);
  const client = await connectRaw(home);
  await client.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: {} });

  const running = client.call('agentic_call', { mcp: 'fx', tool: 'sleep', arguments: { ms: 2_500 } });
  await until('the call to start', () => fx.log().some((l) => l.startsWith('start sleep')));
  process.kill(pid, 'SIGTERM');
  await sleep(300);
  const late = await client.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { late: true } });
  assert.match(textOf(late.result!), /late/);
  assert.equal(textOf((await running).result!), 'slept');
  // Only now may the connection close, and then the process goes.
  await client.ended;
  await until('the daemon to exit', () => !isAlive(pid));
  assert.equal(fs.existsSync(path.join(home, 'daemon.lock')), false);
});

test('A2: the wait is limited, and a call that is cut off is reported as unknown', async (t) => {
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const home = createHome(t, { fx: fx.config }, (c) => {
    Object.assign(c.daemon, { drainTimeoutMs: 500 });
  });
  const pid = await startDaemon(home);
  const client = await connectRaw(home);
  const running = client.call('agentic_call', { mcp: 'fx', tool: 'sleep', arguments: { ms: 120_000 } });
  await until('the call to start', () => fx.log().some((l) => l.startsWith('start sleep')));
  process.kill(pid, 'SIGTERM');
  const reply = await running;
  assert.match(reply.error!.message, /outcome is unknown/);
  await until('the daemon to exit', () => !isAlive(pid));
});

test('A2: self-update in the middle of a call loses nothing', async (t) => {
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const home = createHome(t, { fx: fx.config });
  const session = await openSession(home);
  await session.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: {} });
  const before = pidOf(home);
  const running = session.call('agentic_call', { mcp: 'fx', tool: 'sleep', arguments: { ms: 4_000 } });
  await until('the call to start', () => fx.log().some((l) => l.startsWith('start sleep')));
  const update = await runCommand(home, ['self-update']);
  assert.equal(update.code, 0, update.stderr);
  assert.equal(textOf((await running).result!), 'slept');
  const next = await session.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { next: 1 } });
  assert.match(textOf(next.result!), /next/);
  assert.notEqual(pidOf(home), before);
  assert.match(update.stdout, new RegExp(`pid=${pidOf(home)}\\b`));
});

/** A copy of the installed package that a test may replace, like `npm install -g` does. */
function installCopy(t: TestContext): { cli: string; write: (file: string, change: (text: string) => string) => void } {
  const root = createTempDir('mam-install-');
  fs.cpSync(path.join(PACKAGE_ROOT, 'dist/src'), path.join(root, 'dist/src'), { recursive: true });
  fs.copyFileSync(path.join(PACKAGE_ROOT, 'package.json'), path.join(root, 'package.json'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    cli: path.join(root, 'dist/src/cli/main.js'),
    write: (file, change) => {
      const full = path.join(root, file);
      fs.writeFileSync(full, change(fs.readFileSync(full, 'utf8')));
    },
  };
}

const setVersion = (version: string) => (text: string) => text.replace(/"version": "[^"]+"/, `"version": "${version}"`);

test('A4: an idle daemon hands over to a new build; a broken one is refused once and the old one stays', async (t) => {
  const install = installCopy(t);
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const home = createHome(t, { fx: fx.config }, (c) => {
    Object.assign(c.daemon, { handoff: { enabled: true, checkIntervalMs: 100, settleMs: 400, idleMs: 0 } });
  });
  const session = await openSession(home, install.cli);
  const first = (await healthOf(home))!;
  assert.deepEqual({ version: first.version, build: first.build }, first.installed);
  const firstReply = await session.call('agentic_status', {});
  assert.doesNotMatch(textOf(firstReply.result!), /installed/);

  // A build that does not load
  install.write('dist/src/daemon/daemon.js', (text) => `this is not javascript\n${text}`);
  const warned = await until('the refusal', async () => (await healthOf(home))?.warnings?.find((w) => /keeps running/.test(w)));
  assert.match(warned, /did not pass its check/);
  assert.equal((await healthOf(home))!.pid, first.pid);
  const status = textOf((await session.call('agentic_status', {})).result!);
  assert.match(status, /running build .* installed/);
  assert.match(status, /WARNING: .*keeps running/);
  await sleep(1_500);
  const log = fs.readFileSync(path.join(home, 'logs/audit.jsonl'), 'utf8');
  assert.equal(log.split('did not pass its check').length - 1, 1, 'a broken build is tried once');

  // The fixed build arrives while a call is running: it waits for it
  const running = session.call('agentic_call', { mcp: 'fx', tool: 'sleep', arguments: { ms: 3_000 } });
  await until('the call to start', () => fx.log().some((l) => l.startsWith('start sleep')));
  install.write('dist/src/daemon/daemon.js', (text) => text.replace('this is not javascript\n', ''));
  install.write('package.json', setVersion('9.9.9'));
  assert.equal(textOf((await running).result!), 'slept');
  const after = await until('the handoff', async () => {
    const health = await healthOf(home);
    return health && health.version === '9.9.9' ? health : undefined;
  });
  assert.notEqual(after.pid, first.pid);
  assert.equal(after.build, after.installed!.build);
  await until('the old daemon to exit', () => !isAlive(first.pid));
  const reply = await session.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { after: 1 } });
  assert.match(textOf(reply.result!), /after/);
});

test('A4: a half-written install is left alone, and with the handoff off the difference is only reported', async (t) => {
  const install = installCopy(t);
  const home = createHome(t, {}, (c) => {
    Object.assign(c.daemon, { handoff: { enabled: true, checkIntervalMs: 50, settleMs: 1_500, idleMs: 0 } });
  });
  const session = await openSession(home, install.cli);
  const { pid } = (await healthOf(home))!;
  for (let i = 0; i < 10; i++) {
    install.write('package.json', setVersion(`8.0.${i}`));
    await sleep(200);
  }
  assert.equal((await healthOf(home))!.pid, pid, 'files that still change are not acted on');

  const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  config.daemon.handoff.enabled = false;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
  const status = textOf((await session.call('agentic_status', {})).result!);
  assert.match(status, /installed 8\.0\.9/);
  const doctor = await runCommand(home, ['doctor'], { cli: install.cli });
  assert.match(doctor.stdout, /The daemon runs .* installed is 8\.0\.9/);
  await sleep(2_000);
  assert.equal((await healthOf(home))!.pid, pid);
});

test('A4: `daemon check` proves a build without touching the home directory', async (t) => {
  const home = createHome(t);
  const before = fs.readdirSync(home);
  const check = await runCommand(home, ['daemon', 'check']);
  assert.equal(check.code, 0, check.stderr);
  const result = JSON.parse(check.stdout) as { ok: boolean; version: string; build: string };
  assert.equal(result.ok, true);
  assert.match(result.build, /^[0-9a-f]{12}$/);
  assert.deepEqual(fs.readdirSync(home), before);
});

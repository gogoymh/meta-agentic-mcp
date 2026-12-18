/**
 * A stdio sub-MCP and the helper it starts die together, including after a killed daemon.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { reapOrphans } from '../src/mcp/process-group.js';
import { createFixtureMcp, startHarness, tool } from './helpers/fixtures.js';
import { createHome, isAlive, socketOf, startDaemon, until } from './helpers/sessions.js';
import { connectTestClient, createTempDir } from './helpers/test-utils.js';

function helperPidFile(): string {
  return path.join(createTempDir('mam-helper-'), 'helper.pid');
}

function readPid(file: string): number {
  try {
    return Number(fs.readFileSync(file, 'utf8'));
  } catch {
    return 0;
  }
}

function killPid(pid: number): void {
  if (!pid || !isAlive(pid)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

test('D1: idle sleep and daemon stop kill the helper, and so does a start that exits', async () => {
  const idleFile = helperPidFile();
  const stopFile = helperPidFile();
  const exitFile = helperPidFile();
  const idleFx = createFixtureMcp({ tools: [tool('echo')], helperPidFile: idleFile });
  const stopFx = createFixtureMcp({ tools: [tool('echo')], helperPidFile: stopFile });
  const exitFx = createFixtureMcp(
    { tools: [tool('echo')], helperPidFile: exitFile, exitOnInitialize: true },
    { callTimeoutMs: 5_000 },
  );
  const idle = await startHarness({ fx: { ...idleFx.config, idleTimeoutMs: 1 } });
  const stopping = await startHarness({ fx: stopFx.config });
  const exiting = await startHarness({ fx: exitFx.config });
  const pids = () => [readPid(idleFile), readPid(stopFile), readPid(exitFile)];
  try {
    await idle.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: {} });
    const idlePid = readPid(idleFile);
    assert.ok(isAlive(idlePid));
    await idle.daemon.pool.reapIdleInstances(Date.now() + 60_000);
    await until('the idle helper to exit', () => !isAlive(idlePid), 10_000);

    await stopping.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: {} });
    const stopPid = readPid(stopFile);
    assert.ok(isAlive(stopPid));
    await stopping.stop();
    await until('the stopped helper to exit', () => !isAlive(stopPid), 10_000);

    // A process that exits during initialize is a JSON-RPC error, same as any other crash.
    let failed = false;
    try {
      const reply = await exiting.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: {} });
      failed = reply.isError === true;
    } catch {
      failed = true;
    }
    assert.equal(failed, true);
    const exitPid = readPid(exitFile);
    assert.ok(exitPid > 0);
    await until('the failed-start helper to exit', () => !isAlive(exitPid), 10_000);
  } finally {
    for (const pid of pids()) killPid(pid);
    await idle.stop().catch(() => undefined);
    await stopping.stop().catch(() => undefined);
    await exiting.stop().catch(() => undefined);
  }
});

test('D1: a killed daemon leaves a group the next daemon can verify and stop', { skip: process.platform === 'win32' }, async (t) => {
  const file = helperPidFile();
  const fx = createFixtureMcp({ tools: [tool('echo')], helperPidFile: file });
  const home = createHome(t, { fx: fx.config });
  let leader = 0;
  t.after(() => {
    killPid(leader);
    killPid(readPid(file));
  });
  const daemonPid = await startDaemon(home);
  const client = await connectTestClient(socketOf(home));
  try {
    await client.request('tools/call', { name: 'agentic_call', arguments: { mcp: 'fx', tool: 'echo', arguments: {} } });
  } finally {
    client.close();
  }
  const record = JSON.parse(fs.readFileSync(path.join(home, 'cache', 'process-groups.json'), 'utf8')) as {
    groups: Array<{ pid: number }>;
  };
  leader = record.groups[0]?.pid ?? 0;
  const hid = readPid(file);
  assert.ok(isAlive(hid));
  assert.ok(isAlive(leader));
  process.kill(daemonPid, 'SIGKILL');
  await until('the daemon to die', () => !isAlive(daemonPid), 10_000);
  assert.ok(isAlive(hid), 'a SIGKILL of the daemon leaves the helper');
  await startDaemon(home);
  await until('the next daemon to reap the helper', () => !isAlive(hid), 15_000);
  assert.equal(isAlive(leader), false);
});

test('D1: a record that does not match the live process is left alone', async () => {
  const stranger = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore' });
  const pid = stranger.pid ?? 0;
  const dir = createTempDir('mam-reap-');
  try {
    fs.writeFileSync(
      path.join(dir, 'process-groups.json'),
      JSON.stringify({ groups: [{ pid, startedAt: 'not-this-process', command: 'definitely-not-the-command' }] }),
    );
    assert.equal(await reapOrphans(dir), 0);
    assert.ok(isAlive(pid));
    fs.writeFileSync(
      path.join(dir, 'process-groups.json'),
      JSON.stringify({ groups: [{ pid: process.pid, startedAt: 'now', command: process.execPath }] }),
    );
    assert.equal(await reapOrphans(dir), 0);
    assert.ok(isAlive(process.pid));
  } finally {
    killPid(pid);
  }
});

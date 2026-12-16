import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { AgenticDaemon } from '../src/index.js';
import { CLI, createHome, daemonsOf, healthOf, isAlive, openSession, pidOf, sleep, socketOf, startDaemon, until } from './helpers/sessions.js';

const posixOnly = { skip: process.platform === 'win32' && 'a named pipe has no file' };

test('A3: of daemons that start at the same moment one stays, the others exit', async (t) => {
  for (let round = 0; round < 3; round++) {
    const home = createHome(t);
    const codes: Array<number | null> = [];
    const all = Array.from({ length: 8 }, () => {
      const child = spawn(process.execPath, [CLI, 'daemon', 'run', '--home', home], { stdio: 'ignore' });
      child.on('exit', (code) => codes.push(code));
      return child.pid!;
    });
    await until('the losers to exit', () => codes.length >= 7);
    const health = await until('the winner to answer', () => healthOf(home));
    assert.deepEqual(all.filter(isAlive), [health.pid]);
    assert.equal(pidOf(home), health.pid);
    assert.deepEqual(codes, Array(7).fill(1));
  }
});

test('A3: eight sessions that start at once share one daemon', async (t) => {
  const home = createHome(t);
  await Promise.all(Array.from({ length: 8 }, () => openSession(home)));
  await until('extra daemons to exit', () => daemonsOf(home).length === 1);
  assert.deepEqual(daemonsOf(home), [pidOf(home)]);
});

test('A3: a lock from before a reboot, whose pid now belongs to another program, is taken over', async (t) => {
  const home = createHome(t);
  const stranger = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => stranger.kill('SIGKILL'));
  fs.writeFileSync(path.join(home, 'daemon.pid'), `${stranger.pid}\n`);
  fs.writeFileSync(
    path.join(home, 'daemon.lock'),
    JSON.stringify({ pid: stranger.pid, startedAt: new Date(Date.now() - 86_400_000).toISOString() }),
  );
  await openSession(home);
  assert.notEqual(pidOf(home), stranger.pid);
  assert.ok(isAlive(stranger.pid!), 'the other program is not touched');
});

test('A3: a loser never removes the files of the daemon that runs', async (t) => {
  const home = createHome(t);
  const pid = await startDaemon(home);
  const loser = new AgenticDaemon({ homeDir: home });
  await assert.rejects(loser.start(), /already running/);
  await loser.stop();
  assert.equal((await healthOf(home))?.pid, pid);
  // Also when the lock file is gone: the daemon still answers.
  fs.rmSync(path.join(home, 'daemon.lock'));
  fs.rmSync(path.join(home, 'daemon.pid'));
  await assert.rejects(new AgenticDaemon({ homeDir: home }).start(), /already running/);
  assert.equal((await healthOf(home))?.pid, pid);
});

test('A3: a daemon whose lock was taken over exits and leaves the new files alone', posixOnly, async (t) => {
  const home = createHome(t);
  const pid = await startDaemon(home);
  const lock = path.join(home, 'daemon.lock');
  const other = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), id: 'someone-else' });
  fs.writeFileSync(`${lock}.new`, other);
  fs.renameSync(`${lock}.new`, lock);
  fs.rmSync(socketOf(home));
  const successor = net.createServer();
  await new Promise<void>((r) => successor.listen(socketOf(home), r));
  t.after(() => successor.close());
  await until('the old daemon to exit', () => !isAlive(pid));
  assert.equal(fs.readFileSync(lock, 'utf8'), other);
  assert.ok(fs.existsSync(socketOf(home)));
});

test('A3: a daemon comes back to its socket path, and ends when its home is deleted', posixOnly, async (t) => {
  const home = createHome(t);
  const pid = await startDaemon(home);
  fs.rmSync(socketOf(home));
  assert.equal((await until('the socket to return', () => healthOf(home))).pid, pid);
  fs.rmSync(home, { recursive: true });
  await until('the daemon to exit', () => !isAlive(pid));
  await sleep(200);
  assert.equal(fs.existsSync(home), false, 'nothing creates the directory again');
});

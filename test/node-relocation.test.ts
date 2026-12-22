import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createDefaultConfig, StdioBridge } from '../src/index.js';
import { ensureDaemon } from '../src/cli/tools.js';
import { checkInstalledBuild } from '../src/daemon/runner.js';
import { CLI, createHome, healthOf, until } from './helpers/sessions.js';
import { createTempDir } from './helpers/test-utils.js';

const skip = process.platform === 'win32' ? 'uses shell scripts as stand-ins for node' : false;
const NODE = process.execPath;

/** This process as it is after `brew upgrade node`: its own node is gone, and PATH holds `dirs` only. */
function relocateNode(t: TestContext, dirs: string[]): string {
  const { PATH } = process.env;
  const gone = path.join(createTempDir('mam-cellar-'), '26.13.1_2', 'bin', 'node');
  process.execPath = gone;
  process.env.PATH = dirs.join(path.delimiter);
  t.after(() => {
    process.execPath = NODE;
    process.env.PATH = PATH;
  });
  return gone;
}

/** A folder with a `node` that reports `version`, and runs the real one when asked for anything else. */
function nodeDir(version: string): string {
  const dir = createTempDir('mam-node-');
  fs.writeFileSync(path.join(dir, 'node'), `#!/bin/sh\n[ "$1" = --version ] && echo ${version} && exit 0\nexec "${NODE}" "$@"\n`, { mode: 0o755 });
  return dir;
}

const hubOf = (homeDir: string, startTimeoutMs?: number) => {
  const { socketPath, lockPath } = createDefaultConfig(homeDir).daemon;
  return { homeDir, socketPath, lockPath, entryScript: CLI, ...(startTimeoutMs ? { startTimeoutMs } : {}) };
};
const auditOf = (home: string) => fs.readFileSync(path.join(home, 'logs', 'audit.jsonl'), 'utf8');

test('the daemon starts with a new enough node from PATH when the one that ran the hub is gone', { skip }, async (t) => {
  const home = createHome(t, {}, (c) => (c.daemon.capturedPath = undefined));
  relocateNode(t, [nodeDir('v18.20.0'), nodeDir('v22.1.0'), '/usr/bin', '/bin']);
  await ensureDaemon(hubOf(home));
  assert.ok(await healthOf(home));
});

test('the PATH captured at init is searched as well, and the check of a build finds the same node', { skip }, async (t) => {
  const captured = nodeDir('v24.0.0');
  const home = createHome(t, {}, (c) => (c.daemon.capturedPath = captured));
  relocateNode(t, ['/usr/bin', '/bin']);
  const check = await checkInstalledBuild(CLI, home);
  assert.equal(check.ok, true, check.error);
  await ensureDaemon(hubOf(home));
  assert.ok(await healthOf(home));
});

test('without a usable node the CLI and the bridge say why, and the log holds it once', { skip }, async (t) => {
  const home = createHome(t, {}, (c) => (c.daemon.capturedPath = undefined));
  const old = nodeDir('v18.20.0');
  const gone = relocateNode(t, [old, '/usr/bin', '/bin']);
  const reason = (err: Error) => {
    assert.ok(err.message.includes(`Node.js at ${gone} is gone`), err.message);
    assert.ok(err.message.includes(`${path.join(old, 'node')} is v18.20.0`), err.message);
    return true;
  };
  await assert.rejects(ensureDaemon(hubOf(home, 300)), reason);
  const bridge = new StdioBridge({ homeDir: home, daemonEntryScript: CLI, input: new PassThrough(), output: new PassThrough(), startTimeoutMs: 300 });
  await assert.rejects(bridge.start(), reason);
  bridge.close();
  assert.equal((await checkInstalledBuild(CLI, home)).ok, false);
  const lines = auditOf(home).trim().split('\n').filter((l) => l.includes('Could not start the daemon'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /"status":"error".*no Node\.js 20 or newer was found on PATH/);
});

test('a daemon that ends right after its start leaves a reason too', async (t) => {
  const home = createHome(t);
  const broken = path.join(createTempDir('mam-broken-'), 'main.js');
  fs.writeFileSync(broken, 'process.exit(3);\n');
  await assert.rejects(ensureDaemon({ ...hubOf(home, 1_500), entryScript: broken }), /does not start\. Reason: the daemon process ended with code 3/);
  await until('the log line', () => auditOf(home).includes('ended with code 3'));
});

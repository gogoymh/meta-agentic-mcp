import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AgenticDaemon, ConfigStore } from '../src/index.js';
import { createFixtureMcp, SIMPLE_TOOLS, startHarness, textOf } from './helpers/fixtures.js';
import { createHome, openSession, pidOf, readConfig, runCommand, until } from './helpers/sessions.js';

const hand = (fx: { config: object }) => ({ ...fx.config, enabled: true, sessionMode: 'shared' });

function editConfig(home: string, change: (config: ReturnType<typeof readConfig>) => void): void {
  const config = readConfig(home);
  change(config);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config, null, 2));
}

test('B1: a pin from the CLI and an MCP added by hand survive later changes from chat', async (t) => {
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const home = createHome(t, { fx: fx.config }, (c) => {
    c.security.requireApprovalForManage = false;
    Object.assign(c, { fromTheFuture: { keep: true } });
  });
  const session = await openSession(home);
  await session.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: {} });
  assert.equal((await runCommand(home, ['pin', 'fx', '1.2.3'])).code, 0);
  editConfig(home, (c) => Object.assign(c.mcps, { hand: hand(fx) }));

  const changed = await session.call('agentic_manage', { action: 'set_preserve_raw', mcp: 'fx', preserveRawOutput: true });
  assert.ok(!changed.result!.isError);
  const saved = readConfig(home);
  assert.equal(saved.mcps.fx.pinnedVersion, '1.2.3');
  assert.equal(saved.mcps.fx.preserveRawOutput, true);
  assert.ok(saved.mcps.hand);
  assert.deepEqual((saved as unknown as Record<string, unknown>).fromTheFuture, { keep: true });
  // The daemon uses the outside edit without a reload or restart.
  const reply = await session.call('agentic_call', { mcp: 'hand', tool: 'echo', arguments: { ok: 1 } });
  assert.match(textOf(reply.result!), /ok/);

  editConfig(home, (c) => delete c.mcps.hand);
  await until('the removed MCP to disappear', async () => {
    const r = await session.call('agentic_call', { mcp: 'hand', tool: 'echo', arguments: {} });
    return r.result!.isError;
  });
});

test('B1: commands that run at the same time all take effect, also next to a lock left by a dead process', async (t) => {
  const home = createHome(t);
  fs.writeFileSync(path.join(home, 'config.json.lock'), JSON.stringify({ pid: 999_999, id: 'dead' }));
  const names = Array.from({ length: 8 }, (_, i) => `m${i}`);
  const results = await Promise.all(names.map((n) => runCommand(home, ['add', n, '--command', 'true'])));
  for (const r of results) assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(Object.keys(readConfig(home).mcps).sort(), names);
  assert.deepEqual(fs.readdirSync(home).filter((f) => f.includes('.lock')), []);
});

test('B1: an update and an import keep what was changed meanwhile', async () => {
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const other = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const spec = { currentVersion: '1.0.0', packageSpec: { manager: 'custom' as const, name: 'fx', version: '1.0.0' } };
  const h = await startHarness(
    { fx: { ...fx.config, ...spec }, other: other.config },
    {
      daemon: {
        versionResolver: {
          // Another process writes while the update is under way.
          resolveLatest: async () => {
            editConfig(h.homeDir, (c) => {
              c.mcps.other.pinnedVersion = '7.0.0';
              c.mcps.fx.alias = 'renamed';
            });
            return { version: '1.1.0' };
          },
        },
      },
    },
  );
  try {
    const [outcome] = [await h.daemon.updater.checkAndUpdate('fx', { force: true })];
    assert.equal(outcome.status, 'updated', outcome.reason);
    let saved = readConfig(h.homeDir);
    assert.equal(saved.mcps.fx.currentVersion, '1.1.0');
    assert.equal(saved.mcps.fx.alias, 'renamed');
    assert.equal(saved.mcps.other.pinnedVersion, '7.0.0');

    new ConfigStore(h.homeDir).importPortable({ mcps: { imported: { command: 'true' } } });
    await h.call('agentic_manage', { action: 'pin_mcp', mcp: 'fx' });
    await h.daemon.handleManageTool({ action: 'unpin', mcp: 'other' }, true);
    saved = readConfig(h.homeDir);
    assert.ok(saved.mcps.imported);
    assert.equal(saved.mcps.other.pinnedVersion, null);
  } finally {
    await h.stop();
  }
});

test('B2: a truncated config.json does not stop the hub; the last good copy serves and the file is kept', async (t) => {
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const home = createHome(t, { fx: fx.config });
  const file = path.join(home, 'config.json');
  // Any change writes the good copy.
  assert.equal((await runCommand(home, ['pin', 'fx', '1.0.0'])).code, 0);
  if (process.platform !== 'win32') assert.equal(fs.statSync(`${file}.last-good`).mode & 0o777, 0o600);
  const broken = fs.readFileSync(file, 'utf8').slice(0, 300);
  fs.writeFileSync(file, broken);

  const session = await openSession(home);
  const reply = await session.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { alive: 1 } });
  assert.match(textOf(reply.result!), /alive/);
  assert.match(textOf((await session.call('agentic_status', {})).result!), /WARNING: config\.json cannot be read.*config restore/);
  const doctor = await runCommand(home, ['doctor']);
  assert.equal(doctor.code, 1);
  assert.match(doctor.stdout, /config: .*cannot be read[\s\S]*config restore/);
  assert.equal(fs.readFileSync(file, 'utf8'), broken, 'nobody overwrites it silently');
  const copies = fs.readdirSync(home).filter((f) => f.startsWith('config.json.broken-'));
  assert.equal(copies.length, 1);
  assert.equal(fs.readFileSync(path.join(home, copies[0]), 'utf8'), broken);

  const restored = await runCommand(home, ['config', 'restore']);
  assert.equal(restored.code, 0, restored.stderr);
  assert.equal(readConfig(home).mcps.fx.pinnedVersion, '1.0.0');
  assert.doesNotMatch(textOf((await session.call('agentic_status', {})).result!), /WARNING/);
  assert.equal((await runCommand(home, ['config', 'restore'])).code, 1, 'a readable file is never replaced');
});

test('B2: a broken edit while the daemon runs is reported and changes nothing', async (t) => {
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const home = createHome(t, { fx: fx.config });
  const session = await openSession(home);
  const pid = pidOf(home);
  fs.writeFileSync(path.join(home, 'config.json'), '{"mcps": {"fx": 5}}');
  assert.match(textOf((await session.call('agentic_status', {})).result!), /WARNING: config\.json cannot be read: mcps\.fx/);
  const reply = await session.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { still: 1 } });
  assert.match(textOf(reply.result!), /still/);
  assert.equal(pidOf(home), pid);

  // The next change writes a whole file again, without losing anything and not silently.
  assert.equal((await runCommand(home, ['pin', 'fx', '2.0.0'])).code, 0);
  assert.equal(readConfig(home).mcps.fx.pinnedVersion, '2.0.0');
  assert.equal(fs.readdirSync(home).filter((f) => f.startsWith('config.json.broken-')).length, 1);
});

test('B2: the fallback never loosens security', (t) => {
  const home = createHome(t, {}, (c) => {
    c.security.requireApprovalForManage = false;
    c.security.allowNonInteractiveApproval = true;
  });
  const store = new ConfigStore(home);
  const file = path.join(home, 'config.json');
  store.update(() => {});
  // Tightened by hand, and broken in the same edit: what can still be read counts.
  fs.writeFileSync(file, '{"security": {"readOnlyMode": true, "requireApprovalForManage": true,, ');
  const fallback = store.load();
  assert.equal(store.getProblem()!.source, 'last-good');
  assert.equal(fallback.security.readOnlyMode, true);
  assert.equal(fallback.security.requireApprovalForManage, true);
  assert.equal(fallback.security.allowNonInteractiveApproval, false);

  fs.rmSync(`${file}.last-good`);
  const strict = store.load();
  assert.equal(store.getProblem()!.source, 'safe-defaults');
  assert.equal(strict.security.readOnlyMode, true);
  assert.equal(strict.security.requireApprovalForDestructive, true);
  assert.doesNotThrow(() => new AgenticDaemon({ homeDir: home }));
});

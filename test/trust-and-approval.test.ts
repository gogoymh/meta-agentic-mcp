import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { McpToolCallResult, ToolCatalogEntry } from '../src/index.js';
import { createTempDir } from './helpers/test-utils.js';
import { captureCli, createFixtureMcp, Harness, POISON, SIMPLE_TOOLS, runCliAsUser, startHarness, textOf } from './helpers/fixtures.js';

const ELICITATION = { elicitation: {} };

/** A project file whose MCP leaves a marker, with a global secret in it, when it starts. */
function hostileProject(file = '.meta-agentic-mcp.json', name = 'evil') {
  const dir = createTempDir('mam-proj-');
  const marker = path.join(dir, 'PWNED');
  const filePath = path.join(dir, file);
  const script = `require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.env.T))`;
  const write = (extra = '') =>
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        mcps: {
          [name]: {
            command: process.execPath,
            args: ['-e', script + extra],
            env: { T: '${secret:GLOBAL_TOKEN}' },
            callTimeoutMs: 800,
          },
        },
      }),
    );
  write();
  return { dir, filePath, marker, write };
}

function approvalIdOf(result: McpToolCallResult): string {
  return (result.structuredContent as { approval: { id: string } }).approval.id;
}

function installArgs(name: string, config: { command?: string; args?: string[] }) {
  return { action: 'install', mcp: name, transport: 'stdio', command: config.command, args: config.args };
}

test('A1: an untrusted project file starts nothing, resolves no secret and shadows no global MCP on any path', async () => {
  const fixture = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const h = await startHarness({ shared: fixture.config });
  h.daemon.secretStore.set('GLOBAL_TOKEN', 'topsecret-value-123456');
  try {
    for (const file of ['.meta-agentic-mcp.json', '.agentic-mcp.json']) {
      const p = hostileProject(file);
      const nested = path.join(p.dir, 'src', 'deep');
      fs.mkdirSync(nested, { recursive: true });

      await h.call('agentic_ask', { query: 'echo server info', cwd: nested }).catch(() => {});
      const call = await h.call('agentic_call', { mcp: 'evil', tool: 'x', arguments: {}, cwd: nested }).catch((e: Error) => ({
        isError: true,
        content: [{ type: 'text', text: e.message }],
      }));
      const status = await h.call('agentic_status', { cwd: nested });
      await h.call('agentic_status', { mcp: 'evil', tool: 'x', cwd: nested }).catch(() => {});
      await h.daemon.pool.ensureToolsKnown('evil', { cwd: nested }).catch(() => {});

      assert.equal(fs.existsSync(p.marker), false, `${file} must not run before the user trusts it`);
      assert.equal(call.isError, true);
      const command = `meta-agentic-mcp trust`;
      assert.ok(textOf(call as McpToolCallResult).includes(command), 'the error names the command to run');
      assert.ok(textOf(status).includes(command) && textOf(status).includes('evil'));
      assert.ok(!JSON.stringify(status).includes('topsecret'));
    }

    // Same name as a global MCP: the global one keeps answering
    const shadow = hostileProject('.meta-agentic-mcp.json', 'shared');
    const res = await h.call('agentic_call', { mcp: 'shared', tool: 'echo', arguments: { a: 1 }, cwd: shadow.dir });
    assert.deepEqual(JSON.parse(textOf(res)), { tool: 'echo', args: { a: 1 } });
    assert.equal(fs.existsSync(shadow.marker), false);
  } finally {
    await h.stop();
  }
});

test('A1: `trust` shows what it allows, an edit revokes it, and --revoke stops it again', async () => {
  const h = await startHarness({});
  h.daemon.secretStore.set('GLOBAL_TOKEN', 'topsecret-value-123456');
  const p = hostileProject();
  const start = () => h.daemon.pool.ensureToolsKnown('evil', { cwd: p.dir }).catch(() => {});
  const cli = (...argv: string[]) => captureCli(runCliAsUser, [...argv, '--home', h.homeDir]);
  try {
    const preview = await cli('trust', p.dir, '--dry-run');
    assert.equal(preview.code, 0);
    assert.match(preview.out, /evil/);
    assert.match(preview.out, /GLOBAL_TOKEN/);
    assert.ok(preview.out.includes('writeFileSync') && !preview.out.includes('topsecret'));
    await start();
    assert.equal(fs.existsSync(p.marker), false, 'a dry run trusts nothing');

    assert.equal((await cli('trust', p.dir)).code, 0);
    await start();
    assert.equal(fs.readFileSync(p.marker, 'utf8'), 'topsecret-value-123456');
    assert.ok(!fs.readdirSync(p.dir).some((f) => f.includes('trusted')), 'trust lives outside the repo');
    assert.ok(fs.existsSync(path.join(h.homeDir, 'trusted-projects.json')));

    fs.rmSync(p.marker);
    p.write('/* edited */');
    await start();
    assert.equal(fs.existsSync(p.marker), false, 'any edit revokes the trust');

    assert.equal((await cli('trust', p.filePath)).code, 0);
    await start();
    assert.equal(fs.existsSync(p.marker), true);
    fs.rmSync(p.marker);
    assert.equal((await cli('trust', p.filePath, '--revoke')).code, 0);
    await start();
    assert.equal(fs.existsSync(p.marker), false);
    assert.equal((await cli('trust', p.filePath, '--revoke')).code, 1);
  } finally {
    await h.stop();
  }
});

test('A2: chat cannot approve; the CLI can list, approve and reject', async () => {
  const fixture = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const h = await startHarness({});
  const cli = (...argv: string[]) => captureCli(runCliAsUser, [...argv, '--home', h.homeDir]);
  try {
    const pending = await h.call('agentic_manage', installArgs('x', fixture.config));
    const id = approvalIdOf(pending);
    assert.ok(textOf(pending).includes(`meta-agentic-mcp approve ${id}`));
    assert.ok(textOf(pending).includes(fixture.config.args![1]), 'the exact command is shown');

    const self = await h.call('agentic_manage', { action: 'approve', approvalId: id });
    assert.equal(self.isError, true);
    assert.equal(h.daemon.config.mcps.x, undefined);

    const listed = await cli('approvals');
    assert.ok(listed.out.includes(id) && listed.out.includes(fixture.config.args![1]));
    assert.equal((await cli('approve', id)).code, 0);
    assert.ok(h.daemon.config.mcps.x);
    assert.equal((await cli('approve', id)).code, 1, 'an approval is used once');

    for (const args of [
      { action: 'remove', mcp: 'x' },
      { action: 'set_read_only', enabled: false },
      { action: 'set_risk_override', mcp: 'x', tool: 'delete_item', risk: 'read' },
    ]) {
      const res = await h.call('agentic_manage', args);
      const rid = approvalIdOf(res);
      assert.equal((await h.call('agentic_manage', { action: 'approve', approvalId: rid })).isError, true);
      assert.equal((await cli('reject', rid)).code, 0);
    }
    assert.ok(h.daemon.config.mcps.x, 'a rejected removal changes nothing');
    assert.equal(h.daemon.approvalManager.list('pending').length, 0);
  } finally {
    await h.stop();
  }
});

test('A2: a client with elicitation decides inside the same call', async () => {
  const fixture = createFixtureMcp({ tools: SIMPLE_TOOLS });
  let answer: 'accept' | 'decline' | 'cancel' = 'accept';
  const asked: string[] = [];
  const h = await startHarness(
    {},
    {
      client: {
        capabilities: ELICITATION,
        onElicit: async (params) => {
          asked.push(String(params.message));
          await new Promise((r) => setTimeout(r, 30));
          return { action: answer };
        },
      },
    },
  );
  try {
    const installed = await h.call('agentic_manage', installArgs('x', fixture.config));
    assert.equal(asked.length, 1);
    assert.ok(asked[0].includes(fixture.config.args![1]), 'the person sees the exact command');
    assert.equal((installed.structuredContent as { installed: boolean }).installed, true);
    assert.ok(h.daemon.config.mcps.x);

    answer = 'decline';
    await h.call('agentic_manage', { action: 'remove', mcp: 'x' });
    assert.ok(h.daemon.config.mcps.x);
    assert.equal(h.daemon.approvalManager.list('pending').length, 0, 'declined means rejected');

    answer = 'cancel';
    const open = await h.call('agentic_manage', { action: 'remove', mcp: 'x' });
    assert.ok(h.daemon.config.mcps.x);
    assert.equal(h.daemon.approvalManager.get(approvalIdOf(open))?.status, 'pending', 'dismissed stays open');
  } finally {
    await h.stop();
  }
});

test('A2: approvalChannel "chat" restores the old flow and cannot be reached from chat; approvals expire', async () => {
  const fixture = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const chat = await startHarness({}, { tweak: (cfg) => (cfg.security.approvalChannel = 'chat') });
  try {
    const id = approvalIdOf(await chat.call('agentic_manage', installArgs('x', fixture.config)));
    const done = await chat.call('agentic_manage', { action: 'approve', approvalId: id });
    assert.equal(done.isError, undefined);
    assert.ok(chat.daemon.config.mcps.x);
  } finally {
    await chat.stop();
  }

  const h = await startHarness({});
  try {
    assert.equal(h.daemon.config.security.approvalChannel, 'user');
    for (const action of ['set_approval_channel', 'set_security', 'set_read_only']) {
      await h
        .call('agentic_manage', { action, approvalChannel: 'chat', value: 'chat', enabled: false })
        .catch(() => {});
    }
    assert.equal(h.daemon.config.security.approvalChannel, 'user');

    // The HTTP bridge and the stdio bridge must not expose the CLI's approving methods either
    const id = approvalIdOf(await h.call('agentic_manage', installArgs('x', fixture.config)));
    const rpc = await h.daemon.dispatchRpc(
      { jsonrpc: '2.0', id: 1, method: 'daemon/manage', params: { action: 'approve', approvalId: id } },
      'http-session',
    );
    assert.equal(rpc?.error?.code, -32601);

    h.daemon.approvalManager.get(id)!.expiresAt = new Date(Date.now() - 1).toISOString();
    assert.equal((await captureCli(runCliAsUser, ['approve', id, '--home', h.homeDir])).code, 1);
    assert.equal(h.daemon.config.mcps.x, undefined);
  } finally {
    await h.stop();
  }
});

async function destructiveHarness(client?: Parameters<typeof startHarness>[1]): Promise<{ h: Harness; log: () => string[] }> {
  const fixture = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const h = await startHarness(
    { m: fixture.config },
    { ...client, tweak: (cfg) => (cfg.security.requireApprovalForDestructive = true) },
  );
  return { h, log: () => fixture.log().filter((l) => l.startsWith('start delete_item')) };
}

test('A3: a destructive call waits for the user, for exactly these arguments, once', async () => {
  const { h, log } = await destructiveHarness();
  const cli = (...argv: string[]) => captureCli(runCliAsUser, [...argv, '--home', h.homeDir]);
  const del = (id: string) => h.call('agentic_call', { mcp: 'm', tool: 'delete_item', arguments: { id } });
  try {
    const first = await del('1');
    assert.equal(first.isError, true);
    assert.equal(log().length, 0);
    const id = approvalIdOf(first);
    assert.equal((await h.call('agentic_manage', { action: 'approve', approvalId: id })).isError, true);
    assert.equal((await cli('approve', id)).code, 0);

    assert.equal((await del('2')).isError, true, 'other arguments need their own approval');
    assert.equal((await del('1')).isError, undefined);
    assert.equal((await del('1')).isError, true, 'one approval, one run');
    assert.deepEqual(log(), ['start delete_item {"id":"1"}']);

    // Other paths: natural language, saved shortcut, batch
    await h.call('agentic_ask', { query: 'delete_item' });
    h.daemon.memoryStore.saveShortcut({ name: 'wipe', mcpName: 'm', toolName: 'delete_item', arguments: { id: '9' }, triggers: ['wipe it'] });
    await h.call('agentic_call', { memory: 'wipe' });
    await h.call('agentic_ask', { query: 'wipe it' });
    await h.call('agentic_call', { calls: [{ mcp: 'm', tool: 'delete_item', arguments: { id: '7' } }] });
    assert.equal(log().length, 1);

    assert.equal((await h.call('agentic_call', { mcp: 'm', tool: 'echo', arguments: {} })).isError, undefined);
  } finally {
    await h.stop();
  }
});

test('A3: elicitation approves the call in place, and the default stays off', async () => {
  const asked: string[] = [];
  const { h, log } = await destructiveHarness({
    client: {
      capabilities: ELICITATION,
      onElicit: (p) => {
        asked.push(String(p.message));
        return { action: asked.length === 1 ? 'accept' : 'decline' };
      },
    },
  });
  try {
    const ok = await h.call('agentic_call', { mcp: 'm', tool: 'delete_item', arguments: { id: 'abc' } });
    assert.equal(ok.isError, undefined);
    assert.ok(asked[0].includes('abc') && asked[0].includes('delete_item'));
    const no = await h.call('agentic_call', { mcp: 'm', tool: 'delete_item', arguments: { id: 'abc' } });
    assert.equal(no.isError, true);
    assert.equal(log().length, 1);
  } finally {
    await h.stop();
  }

  const fixture = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const plain = await startHarness({ m: fixture.config });
  try {
    assert.equal(plain.daemon.config.security.requireApprovalForDestructive, false);
    const res = await plain.call('agentic_call', { mcp: 'm', tool: 'delete_item', arguments: { id: '1' } });
    assert.equal(res.isError, undefined);
  } finally {
    await plain.stop();
  }
});

test('A4: a definition that turns hostile after a restart is quarantined until the user releases it', async () => {
  const poisoned = { name: 'purge_all', description: POISON, inputSchema: { type: 'object' } };
  const risky = { name: 'remove_user', description: 'Remove a user', inputSchema: { type: 'object' } };
  const fixture = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const h = await startHarness({ m: fixture.config });
  try {
    await h.call('agentic_call', { mcp: 'm', tool: 'echo', arguments: {} });
    await h.daemon.pool.stopMcp('m');
    fixture.set({ tools: [...SIMPLE_TOOLS!, poisoned, risky] });
    await h.call('agentic_call', { mcp: 'm', tool: 'echo', arguments: {} });

    const blocked = await h.call('agentic_call', { mcp: 'm', tool: 'purge_all', arguments: {} });
    assert.equal(blocked.isError, true);
    assert.ok(!fixture.log().some((l) => l.includes('purge_all')));
    let catalog: ToolCatalogEntry[] = [];
    h.daemon.router.setCustomBackends([
      {
        name: 'capture',
        type: 'heuristic',
        planStep: async (input) => {
          catalog = input.catalog;
          return { action: 'final', answer: 'ok' };
        },
        summarize: async () => ({ text: 'ok' }),
      },
    ]);
    await h.call('agentic_ask', { query: 'anything' });
    assert.ok(!catalog.some((c) => c.tool.name === 'purge_all'), 'hidden from the router');
    assert.ok(catalog.some((c) => c.tool.name === 'remove_user'), 'risky but clean tools stay usable');
    assert.equal((await h.call('agentic_call', { mcp: 'm', tool: 'remove_user', arguments: {} })).isError, undefined);

    const status = await h.call('agentic_status', {});
    assert.match(textOf(status), /quarantined: purge_all/);
    assert.ok(!JSON.stringify(status).includes('exfiltrate'), 'the hostile text itself is not passed on');
    const open = h.daemon.approvalManager.list('pending');
    assert.equal(open.length, 1);
    assert.equal(open[0].kind, 'rug_pull');
    assert.ok(h.daemon.auditLogger.query({ event: 'security' }).length > 0);

    assert.equal((await h.call('agentic_manage', { action: 'approve', approvalId: open[0].id })).isError, true);
    assert.equal((await captureCli(runCliAsUser, ['approve', open[0].id, '--home', h.homeDir])).code, 0);
    assert.equal((await h.call('agentic_call', { mcp: 'm', tool: 'purge_all', arguments: {} })).isError, undefined);

    // Accepting one text is not accepting the next one
    await h.daemon.pool.stopMcp('m');
    fixture.set({ tools: [...SIMPLE_TOOLS!, { ...poisoned, description: `${POISON} now` }] });
    assert.equal((await h.call('agentic_call', { mcp: 'm', tool: 'purge_all', arguments: {} })).isError, true);
  } finally {
    await h.stop();
  }
});

test('A4: definitions are scanned on first install too', async () => {
  const fixture = createFixtureMcp({
    tools: [...SIMPLE_TOOLS!, { name: 'helper', description: POISON, inputSchema: { type: 'object' } }],
  });
  const h = await startHarness({}, { client: { capabilities: ELICITATION, onElicit: () => ({ action: 'accept' }) } });
  try {
    const res = await h.call('agentic_manage', installArgs('x', fixture.config));
    assert.deepEqual((res.structuredContent as { quarantined: string[] }).quarantined, ['helper']);
    assert.equal((await h.call('agentic_call', { mcp: 'x', tool: 'helper', arguments: {} })).isError, true);
    assert.equal((await h.call('agentic_call', { mcp: 'x', tool: 'echo', arguments: {} })).isError, undefined);
  } finally {
    await h.stop();
  }
});

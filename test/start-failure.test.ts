/**
 * A sub-MCP that hangs or exits at start is remembered, skipped, and not shown as healthy.
 * A failed tool call is logged with its message.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RouterBackend } from '../src/index.js';
import { runDoctor } from '../src/cli/doctor.js';
import { HubHealth } from '../src/daemon/ipc-client.js';
import { createFixtureMcp, startHarness, textOf, tool } from './helpers/fixtures.js';
import { createTempDir } from './helpers/test-utils.js';

/** The fixture script lives in this worktree; doctor would warn about that instead of the start failure. */
function outside(config: { command?: string; args?: string[] }): void {
  const script = config.args?.[0];
  if (!script) return;
  const copy = path.join(createTempDir('mam-bin-'), 'fixture-mcp.js');
  fs.copyFileSync(script, copy);
  config.args![0] = copy;
}

const finalBackend = (toolName: string): RouterBackend => ({
  name: 'spy:router',
  type: 'heuristic',
  async planStep(input) {
    const last = input.history.at(-1);
    if (last && !last.isError) return { action: 'final', answer: last.resultText };
    const found = input.catalog.find((entry) => entry.tool.name === toolName);
    if (!found) return { action: 'final', answer: 'no tool' };
    return { action: 'call_tool', mcpName: found.mcpName, toolName, arguments: {} };
  },
  async summarize(input) {
    return { text: input.rawText };
  },
});

test('D2: a start that hangs is skipped, shown as failing, and is not a job', async () => {
  const bad = createFixtureMcp({ tools: [tool('echo')], hangInitializeMs: 120_000 }, { callTimeoutMs: 20_000 });
  outside(bad.config);
  const h = await startHarness({ bad: bad.config });
  try {
    const started = Date.now();
    const first = await h.call('agentic_ask', { query: 'read something from bad only please' });
    // The catalog is empty of the bad server, so the ask cannot run a tool. It must not wait out the start.
    assert.ok(Date.now() - started < 12_000, `ask waited ${Date.now() - started}ms`);
    assert.match(textOf(first), /bad/);
    assert.equal(textOf(first).includes('still running'), false);
    assert.equal(first._meta?.jobId, undefined);

    const deadline = Date.now() + 40_000;
    while (!h.daemon.pool.startFailure('bad') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
    }
    const failure = h.daemon.pool.startFailure('bad');
    assert.ok(failure, 'the start failure is remembered');
    assert.ok(failure!.nextTryAt > Date.now());

    const again = Date.now();
    const second = await h.call('agentic_ask', { query: 'try the bad server again' });
    assert.ok(Date.now() - again < 5_000, `second ask waited ${Date.now() - again}ms`);
    assert.match(textOf(second), /bad/);
    assert.match(textOf(second), /Skipped sub-MCPs/);

    const status = await h.call('agentic_status', { mcp: 'bad' });
    const view = (status.structuredContent as { mcps: Array<{ state: string; problem?: string }> }).mcps[0];
    assert.equal(view.state, 'failing');
    assert.match(view.problem ?? '', /Next try/);
    assert.match(textOf(status), /failing/);

    const live = (await h.client.request('daemon/health', {})) as HubHealth;
    const check = runDoctor(h.homeDir, undefined, live).checks.find((item) => item.component === 'mcp:bad');
    assert.equal(check?.status, 'yellow');
    assert.match(check?.message ?? '', /Failing/);

    const directAt = Date.now();
    const direct = await h.call('agentic_call', { mcp: 'bad', tool: 'echo', arguments: {} });
    assert.ok(Date.now() - directAt < 3_000);
    assert.equal(direct.isError, true);
    assert.equal(textOf(direct), failure!.reason);

    const logged = h.daemon.auditLogger.query({ event: 'healthcheck', limit: 20 }).filter((entry) => entry.mcpName === 'bad');
    assert.equal(logged.length, 1);
    assert.ok(logged[0].message && logged[0].message.length > 0);

    await h.call('agentic_manage', { action: 'reload' });
    assert.equal(h.daemon.pool.startFailure('bad'), undefined);
  } finally {
    await h.stop();
  }
});

test('D2: a request that another server fulfilled does not list the skipped one', async () => {
  const bad = createFixtureMcp({ tools: [tool('echo')], hangInitializeMs: 120_000 }, { callTimeoutMs: 20_000 });
  const good = createFixtureMcp({ tools: [tool('echo', { description: 'Read the good echo' })] });
  outside(bad.config);
  outside(good.config);
  const h = await startHarness({ bad: bad.config, good: good.config });
  h.daemon.router.setCustomBackends([finalBackend('echo')]);
  try {
    const started = Date.now();
    const res = await h.call('agentic_ask', { query: 'read the good echo' });
    assert.ok(Date.now() - started < 12_000, `ask waited ${Date.now() - started}ms`);
    assert.equal(res.isError, undefined, textOf(res));
    assert.equal(textOf(res).includes('Skipped sub-MCPs'), false);
    assert.equal(textOf(res).includes('still running'), false);
  } finally {
    await h.stop();
  }
});

test('D3: a failed tool call is logged with its message, masked', async () => {
  const fx = createFixtureMcp({ tools: [{ name: 'fail', description: 'Read and fail', inputSchema: { type: 'object', properties: {} } }] });
  const h = await startHarness({ fx: fx.config });
  const secret = 'sk-abcdefghijklmnopqrst';
  h.daemon.secretStore.set('LEAK', secret);
  try {
    const filler = 'disk exploded ';
    const res = await h.call('agentic_call', {
      mcp: 'fx',
      tool: 'fail',
      arguments: { message: `${secret} ${filler.repeat(40)}` },
    });
    assert.equal(res.isError, true);
    const row = h.daemon.auditLogger
      .query({ event: 'tool_call', limit: 20 })
      .find((entry) => entry.toolName === 'fail' && entry.status === 'error');
    assert.ok(row?.message);
    assert.ok(row!.message!.length > 0 && row!.message!.length <= 300);
    assert.match(row!.message!, /disk exploded/);
    assert.equal(row!.message!.includes(secret), false);
  } finally {
    await h.stop();
  }
});

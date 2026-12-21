import test from 'node:test';
import assert from 'node:assert/strict';
import { McpToolCallResult } from '../src/index.js';
import { createFixtureMcp, Harness, startHarness, textOf, tool } from './helpers/fixtures.js';

const history = tool('goa_history', {
  description: 'Read the history of a ref',
  inputSchema: {
    type: 'object',
    properties: { ref: { type: 'string' }, limit: { type: 'number' } },
    required: ['ref'],
  },
});
const TOOLS = [
  tool('goa_ask'),
  history,
  tool('goa_state'),
  tool('update_record', {
    description: 'Write a record to the store',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  }),
  tool('item_list_a'),
  tool('item_list_b'),
];

async function withFixture(run: (h: Harness, log: () => string[]) => Promise<void>): Promise<void> {
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ goa: fx.config });
  try {
    await h.daemon.pool.ensureToolsKnown('goa');
    await run(h, () => fx.log().filter((l) => l.startsWith('start')));
  } finally {
    await h.stop();
  }
}

const failures = (h: Harness) =>
  h.daemon.auditLogger.query({ limit: 100 }).filter((e) => e.event === 'tool_call' && e.status !== 'ok');

test('an unknown name that clearly means one read tool runs that tool and says which one', async () => {
  await withFixture(async (h, log) => {
    const r = await h.call('agentic_call', { mcp: 'goa', tool: 'goa_hist', arguments: { ref: 'main' } });
    assert.ok(!r.isError, textOf(r));
    assert.deepEqual(log(), ['start goa_history {"ref":"main"}']);
    assert.match(textOf(r), /Ran `goa\.goa_history`: "goa_hist" does not exist/);
    assert.equal(r._meta?.correctedTool, 'goa_history');

    // The same inside a batch
    const batch = await h.call('agentic_call', { calls: [{ mcp: 'goa', tool: 'goa_hist', arguments: { ref: 'dev' } }] });
    const steps = JSON.parse(textOf(batch)) as { ok: number };
    assert.equal(steps.ok, 1, textOf(batch));
    assert.equal(log().at(-1), 'start goa_history {"ref":"dev"}');
  });
});

test('a tool that changes anything is never corrected: the reply names it and its arguments', async () => {
  await withFixture(async (h, log) => {
    const r = await h.call('agentic_call', { mcp: 'goa', tool: 'update_recrd', arguments: { id: '1' } });
    assert.equal(r.isError, true);
    assert.deepEqual(log(), [], 'nothing ran');
    const text = textOf(r);
    assert.match(text, /has no tool "update_recrd"\. Closest: update_record/);
    assert.match(text, /update_record \(write\) takes: id\*: string/);
    assert.match(text, /exact name/);
    const logged = failures(h).at(-1)!;
    assert.equal(logged.errorKind, 'unknown-tool');
    assert.match(logged.message ?? '', /Closest: update_record/);
  });
});

test('two equally close names are listed, not guessed', async () => {
  await withFixture(async (h, log) => {
    const r = await h.call('agentic_call', { mcp: 'goa', tool: 'item_list', arguments: {} });
    assert.equal(r.isError, true);
    assert.deepEqual(log(), []);
    assert.match(textOf(r), /Closest: item_list_a, item_list_b|Closest: item_list_b, item_list_a/);
    assert.deepEqual((r._meta?.suggestions as string[]).slice(0, 2).sort(), ['item_list_a', 'item_list_b']);
  });
});

test('a name with nothing close is sent as before, and the hub argument check lists the required ones', async () => {
  await withFixture(async (h, log) => {
    const far = (await h.call('agentic_call', { mcp: 'goa', tool: 'zzzzqqqq', arguments: {} })) as McpToolCallResult;
    assert.equal(far.isError, true);
    assert.deepEqual(log(), []);

    const typo = await h.call('agentic_call', { mcp: 'goa', tool: 'goa_history', arguments: { ref: 'x', limt: 2 } });
    assert.equal(typo.isError, true);
    assert.match(textOf(typo), /"limt" is close to "limit"/);
    assert.match(textOf(typo), /Required: ref\./);
  });
});

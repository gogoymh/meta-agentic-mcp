import test from 'node:test';
import assert from 'node:assert/strict';
import { McpToolCallResult } from '../src/index.js';
import { createFixtureMcp, Harness, startHarness, textOf, tool } from './helpers/fixtures.js';

const TOOLS = [
  tool('echo'),
  tool('nothing', { returns: '{"value":null}' }),
  tool('item', { returns: '{"id":42,"note":"unselected-marker"}' }),
  tool('two', { returns: '[1,2]' }),
];

async function withFixture(run: (h: Harness, log: () => string[]) => Promise<void>): Promise<void> {
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ fx: fx.config });
  try {
    await run(h, () => fx.log().filter((l) => l.startsWith('start')));
  } finally {
    await h.stop();
  }
}

const summary = (r: McpToolCallResult) =>
  JSON.parse(textOf(r)) as { ok: number; steps: Array<{ status: string; text?: string; structuredContent?: unknown }> };

test('legacy batch passes literal objects containing $from', async () => {
  await withFixture(async (h, log) => {
    const literal = { $from: 'not-a-step', kind: 'literal', nested: { $from: 3, label: 'x' } };
    const r = await h.call('agentic_call', { calls: [{ mcp: 'fx', tool: 'echo', arguments: { payload: literal } }] });
    assert.ok(!r.isError, textOf(r));
    assert.equal(summary(r).ok, 1);
    assert.deepEqual(log(), [`start echo ${JSON.stringify({ payload: literal })}`]);

    // A real reference is still a reference, and a bad one is still refused.
    const ref = await h.call('agentic_call', {
      calls: [{ id: 'a', mcp: 'fx', tool: 'item' }, { mcp: 'fx', tool: 'echo', arguments: { id: { $from: 'a', path: 'id' } } }],
    });
    assert.equal(summary(ref).ok, 2);
    assert.match(log().at(-1)!, /"id":42/);
    const bad = await h.call('agentic_call', { calls: [{ mcp: 'fx', tool: 'echo', arguments: { x: { $from: 'later' } } }] });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /not an earlier step/);
  });
});

test('macro when.equals honors explicit null over the parameter default', async () => {
  await withFixture(async (h) => {
    const saved = await h.call('agentic_manage', {
      action: 'remember',
      memoryName: 'gate',
      mode: 'sequential',
      calls: [
        { id: 'a', mcp: 'fx', tool: 'nothing' },
        { id: 'b', mcp: 'fx', tool: 'echo', when: { $from: 'a', path: 'value', equals: { $param: 'expect' } } },
      ],
      parameters: { expect: { default: 'something' } },
    });
    assert.ok(!saved.isError, textOf(saved));
    const withNull = summary(await h.call('agentic_call', { memory: 'gate', arguments: { expect: null } }));
    assert.equal(withNull.steps[1].status, 'ok');
    const withDefault = summary(await h.call('agentic_call', { memory: 'gate', arguments: {} }));
    assert.equal(withDefault.steps[1].status, 'skipped');
  });
});

test('fanout select omits unselected fields from the step report', async () => {
  await withFixture(async (h) => {
    const r = await h.call('agentic_call', {
      calls: [
        { id: 'list', mcp: 'fx', tool: 'two' },
        { id: 'each', mcp: 'fx', tool: 'item', forEach: { $from: 'list' }, select: ['[0].id'] },
        // Later steps still see every field.
        { mcp: 'fx', tool: 'echo', arguments: { note: { $from: 'each', path: '[1].note' } } },
      ],
      mode: 'sequential',
    });
    const s = summary(r);
    assert.equal(s.ok, 3, textOf(r));
    const each = s.steps[1];
    assert.equal(each.text, '42');
    assert.doesNotMatch(JSON.stringify(each), /unselected-marker/);
    assert.match(s.steps[2].text ?? JSON.stringify(s.steps[2].structuredContent), /unselected-marker/);
  });
});

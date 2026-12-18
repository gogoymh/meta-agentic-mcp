/**
 * A near miss of an argument name is refused before the tool runs. Other unknown names are sent, with a note.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFixtureMcp, startHarness, textOf } from './helpers/fixtures.js';

const counted = {
  name: 'echo',
  description: 'Read back the given arguments',
  inputSchema: {
    type: 'object',
    properties: { msg: { type: 'string' }, count: { type: 'number' } },
  },
};
const open = {
  ...counted,
  name: 'echo_open',
  inputSchema: { ...counted.inputSchema, additionalProperties: true },
};

test('G: coutn is refused, an unrelated extra is noted, a wrong type is sent', async () => {
  const fx = createFixtureMcp({ tools: [counted, open] });
  const h = await startHarness({ fx: fx.config });
  try {
    const typo = await h.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { msg: 'hi', coutn: 3 } });
    assert.equal(typo.isError, true);
    assert.match(textOf(typo), /Nothing was run/);
    assert.match(textOf(typo), /coutn/);
    assert.match(textOf(typo), /count/);
    assert.match(textOf(typo), /Input schema/);
    assert.deepEqual(fx.log(), []);

    const extra = await h.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { msg: 'hi', extra: 1 } });
    assert.equal(extra.isError, undefined, textOf(extra));
    assert.match(textOf(extra), /Sent unknown argument\(s\): extra/);
    assert.ok(fx.log().some((line) => line.includes('"extra":1')));

    const typed = await h.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { count: '3' } });
    assert.equal(typed.isError, undefined, textOf(typed));
    assert.ok(fx.log().some((line) => line.includes('"count":"3"')));

    const allowed = await h.call('agentic_call', { mcp: 'fx', tool: 'echo_open', arguments: { coutn: 3 } });
    assert.equal(allowed.isError, undefined, textOf(allowed));
    assert.equal(textOf(allowed).includes('Nothing was run'), false);
    assert.equal(textOf(allowed).includes('Sent unknown argument'), false);
    assert.ok(fx.log().some((line) => line.startsWith('start echo_open') && line.includes('coutn')));
  } finally {
    await h.stop();
  }
});

test('G: a batch and a macro are checked before the first step runs', async () => {
  const fx = createFixtureMcp({ tools: [counted] });
  const h = await startHarness({ fx: fx.config });
  try {
    const batch = await h.call('agentic_call', {
      calls: [
        { id: 'a', mcp: 'fx', tool: 'echo', arguments: { msg: 'first' } },
        { id: 'b', mcp: 'fx', tool: 'echo', arguments: { coutn: 3 } },
      ],
    });
    assert.equal(batch.isError, true);
    assert.match(textOf(batch), /Nothing was run/);
    assert.deepEqual(fx.log(), []);

    const saved = await h.call('agentic_manage', {
      action: 'remember',
      memoryName: 'bad_macro',
      calls: [
        { mcp: 'fx', tool: 'echo', arguments: { msg: 'first' } },
        { mcp: 'fx', tool: 'echo', arguments: { coutn: 1 } },
      ],
    });
    assert.equal(saved.isError, undefined, textOf(saved));
    const macro = await h.call('agentic_call', { memory: 'bad_macro' });
    assert.equal(macro.isError, true);
    assert.match(textOf(macro), /Nothing was run/);
    assert.deepEqual(fx.log(), []);
  } finally {
    await h.stop();
  }
});

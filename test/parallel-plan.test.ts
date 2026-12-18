/**
 * One planning step may run several calls. Reads overlap; anything else stops at the first failure.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { RouterBackend, RouterDecision, RouterPlanInput } from '../src/index.js';
import { createFixtureMcp, startHarness, textOf, tool } from './helpers/fixtures.js';

const counted = {
  name: 'echo',
  description: 'Read back the given arguments',
  inputSchema: { type: 'object', properties: { msg: { type: 'string' }, count: { type: 'number' } } },
};
const sleeper = tool('sleep', { description: 'Read after a delay' });
const breaker = {
  name: 'fail',
  description: 'Delete a record permanently',
  inputSchema: { type: 'object', properties: {} },
};

function backend(plan: (input: RouterPlanInput) => RouterDecision, calls: { n: number }): RouterBackend {
  return {
    name: 'spy:router',
    type: 'heuristic',
    async planStep(input) {
      calls.n += 1;
      return plan(input);
    },
    async summarize(input) {
      return { text: input.rawText };
    },
  };
}

test('E: three independent reads are one plan step and overlap', async () => {
  const fx = createFixtureMcp({ tools: [sleeper] });
  const h = await startHarness({ fx: fx.config });
  const calls = { n: 0 };
  h.daemon.router.setCustomBackends([
    backend((input) => {
      if (input.history.length >= 3) return { action: 'final', answer: input.history.map((item) => item.resultText).join(',') };
      return {
        action: 'call_tools',
        calls: [1, 2, 3].map((n) => ({ mcpName: 'fx', toolName: 'sleep', arguments: { ms: 800, n } })),
      };
    }, calls),
  ]);
  try {
    const res = await h.call('agentic_ask', { query: 'read the three clocks' });
    assert.equal(res.isError, undefined, textOf(res));
    assert.equal(calls.n, 2);
    assert.match(textOf(res), /slept/);
    const log = fx.log();
    const starts = log.map((line, i) => (line.startsWith('start ') ? i : -1)).filter((i) => i >= 0);
    const ends = log.map((line, i) => (line.startsWith('end ') ? i : -1)).filter((i) => i >= 0);
    assert.equal(starts.length, 3);
    assert.ok(starts[starts.length - 1] < ends[0], log.join('\n'));
  } finally {
    await h.stop();
  }
});

test('E: a list that is not all reads runs in order and stops at the first failure', async () => {
  const fx = createFixtureMcp({ tools: [counted, breaker] });
  const h = await startHarness({ fx: fx.config });
  h.daemon.router.setCustomBackends([
    backend(
      () => ({
        action: 'call_tools',
        calls: [
          { mcpName: 'fx', toolName: 'echo', arguments: { msg: 'first' } },
          { mcpName: 'fx', toolName: 'fail', arguments: { message: 'nope' } },
          { mcpName: 'fx', toolName: 'echo', arguments: { msg: 'second' } },
        ],
      }),
      { n: 0 },
    ),
  ]);
  try {
    const res = await h.call('agentic_ask', { query: 'do these in order' });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /nope/);
    const starts = fx.log().filter((line) => line.startsWith('start '));
    assert.equal(starts.length, 2);
    assert.equal(starts.some((line) => line.includes('second')), false);
  } finally {
    await h.stop();
  }
});

test('E: more than 8 calls, a near-miss argument, or a placeholder is refused before anything runs', async () => {
  const fx = createFixtureMcp({ tools: [counted] });
  const h = await startHarness({ fx: fx.config });
  const plans: RouterDecision[] = [
    {
      action: 'call_tools',
      calls: Array.from({ length: 9 }, (_, i) => ({ mcpName: 'fx', toolName: 'echo', arguments: { msg: String(i) } })),
    },
    { action: 'call_tools', calls: [{ mcpName: 'fx', toolName: 'echo', arguments: { coutn: 3 } }] },
    { action: 'call_tools', calls: [{ mcpName: 'fx', toolName: 'echo', arguments: { msg: '[REDACTED]' } }] },
  ];
  let n = 0;
  h.daemon.router.setCustomBackends([
    backend(() => plans[n++] ?? { action: 'final', answer: 'done' }, { n: 0 }),
  ]);
  try {
    const tooMany = await h.call('agentic_ask', { query: 'too many' });
    assert.equal(tooMany.isError, true);
    assert.match(textOf(tooMany), /Nothing was run/);
    assert.deepEqual(fx.log(), []);

    const typo = await h.call('agentic_ask', { query: 'typo' });
    assert.equal(typo.isError, true);
    assert.match(textOf(typo), /Nothing was run/);
    assert.match(textOf(typo), /count/);
    assert.deepEqual(fx.log(), []);

    const hidden = await h.call('agentic_ask', { query: 'hidden' });
    assert.equal(hidden.isError, true);
    assert.match(textOf(hidden), /was not sent/);
    assert.deepEqual(fx.log(), []);
  } finally {
    await h.stop();
  }
});

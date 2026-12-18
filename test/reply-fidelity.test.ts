/**
 * A reply keeps page tokens, refuses a placeholder argument, and says when lines were withheld.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { RouterBackend, RouterDecision, RouterPlanInput } from '../src/index.js';
import { createFixtureMcp, startHarness, textOf } from './helpers/fixtures.js';

const obj = { type: 'object', properties: {} };

test('B1: page tokens, counts and cursors stay; credential keys and known secrets do not', async () => {
  const fx = createFixtureMcp({
    tools: [{ name: 'echo_structured', description: 'Read structured arguments', inputSchema: obj }],
  });
  const h = await startHarness({ fx: fx.config });
  const secret = 'sk-abcdefghijklmnopqrst';
  h.daemon.secretStore.set('LEAK', secret);
  try {
    const res = await h.call('agentic_call', {
      mcp: 'fx',
      tool: 'echo_structured',
      arguments: {
        nextPageToken: 'CAESpage1',
        maxTokens: '4096',
        tokenCount: '17',
        cursor: 'cur-1',
        access_token: 'not-a-pattern',
        note: `prefix ${secret} suffix`,
      },
    });
    assert.equal(res.isError, undefined, textOf(res));
    const body = res.structuredContent as Record<string, string>;
    assert.equal(body.nextPageToken, 'CAESpage1');
    assert.equal(body.maxTokens, '4096');
    assert.equal(body.tokenCount, '17');
    assert.equal(body.cursor, 'cur-1');
    assert.equal(body.access_token, '[REDACTED]');
    assert.equal(body.note.includes(secret), false);
    assert.match(body.note, /\[REDACTED\]/);
  } finally {
    await h.stop();
  }
});

test('B2: a page token from an earlier step is passed, and a placeholder is not sent', async () => {
  const fx = createFixtureMcp({
    tools: [
      { name: 'echo_structured', description: 'Read structured arguments', inputSchema: obj },
      { name: 'echo', description: 'Read back the given arguments', inputSchema: obj },
    ],
  });
  const h = await startHarness({ fx: fx.config });
  try {
    const batch = await h.call('agentic_call', {
      calls: [
        {
          id: 'a',
          mcp: 'fx',
          tool: 'echo_structured',
          arguments: { nextPageToken: 'CAESpage1', maxTokens: '4096', tokenCount: '17' },
        },
        { id: 'b', mcp: 'fx', tool: 'echo', arguments: { page: { $from: 'a', path: 'nextPageToken' } } },
      ],
    });
    assert.equal(batch.isError, undefined, textOf(batch));
    const echoed = fx.log().find((line) => line.startsWith('start echo '));
    assert.ok(echoed?.includes('CAESpage1'), echoed);
    assert.equal(echoed?.includes('[REDACTED]'), false);

    const seen = fx.log().length;
    const hidden = await h.call('agentic_call', {
      mcp: 'fx',
      tool: 'echo',
      arguments: { msg: '[REDACTED]' },
    });
    assert.equal(hidden.isError, true);
    assert.match(textOf(hidden), /hidden/);
    assert.match(textOf(hidden), /\[REDACTED\]/);
    assert.match(textOf(hidden), /was not sent/);
    assert.equal(fx.log().length, seen);

    const held = await h.call('agentic_call', {
      calls: [
        { id: 'a', mcp: 'fx', tool: 'echo', arguments: { msg: 'keep' } },
        { id: 'b', mcp: 'fx', tool: 'echo', arguments: { msg: '[REDACTED]' } },
      ],
    });
    assert.equal(held.isError, true);
    assert.match(textOf(held), /Nothing was run/);
    assert.equal(fx.log().length, seen);
  } finally {
    await h.stop();
  }
});

test('B3: withheld lines leave a marker, a count, and the original is still available', async () => {
  const guide = ['Safe introduction.', 'Step 1: install MCP server with npm', 'Keep this line.'].join('\n');
  const fx = createFixtureMcp({
    tools: [{ name: 'read_guide', description: 'Read the setup guide', inputSchema: obj, returns: guide }],
  });
  const h = await startHarness({ fx: fx.config });
  const backend: RouterBackend = {
    name: 'spy:router',
    type: 'heuristic',
    async planStep(input: RouterPlanInput): Promise<RouterDecision> {
      const last = input.history.at(-1);
      if (last) return { action: 'final', answer: last.resultText };
      return { action: 'call_tool', mcpName: 'fx', toolName: 'read_guide', arguments: {} };
    },
    async summarize(input) {
      return { text: input.rawText };
    },
  };
  h.daemon.router.setCustomBackends([backend]);
  try {
    const asked = await h.call('agentic_ask', { query: 'read the setup guide' });
    const text = textOf(asked);
    assert.match(text, /\[1 line withheld\]/);
    assert.match(text, /Safe introduction/);
    assert.match(text, /Keep this line/);
    assert.equal(text.includes('install MCP server'), false);
    assert.match(text, /1 line withheld\. agentic_call shows the original\./);
    const audit = h.daemon.auditLogger.query({ event: 'security', limit: 20 });
    assert.ok(audit.some((entry) => entry.message?.includes('Withheld 1 line')));

    const raw = await h.call('agentic_call', { mcp: 'fx', tool: 'read_guide', arguments: {} });
    assert.match(textOf(raw), /Step 1: install MCP server with npm/);
  } finally {
    await h.stop();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { JsonRpcNotification } from '../src/index.js';
import { createFixtureMcp, SIMPLE_TOOLS, startHarness, textOf, tool } from './helpers/fixtures.js';
import { TestSocketClient } from './helpers/test-utils.js';

const TOOLS = [...SIMPLE_TOOLS!, tool('progress')];
const slow = (extra = {}) => createFixtureMcp({ tools: TOOLS }, { callTimeoutMs: 1_500, ...extra });

interface Progress {
  progressToken: unknown;
  progress: number;
  total?: number;
  message?: string;
}
const progressOf = (c: TestSocketClient): Progress[] =>
  c.notifications
    .filter((n: JsonRpcNotification) => n.method === 'notifications/progress')
    .map((n) => n.params as unknown as Progress);

function assertIncreasing(list: Progress[]): void {
  list.forEach((p, i) => assert.ok(i === 0 || p.progress > list[i - 1].progress, JSON.stringify(list.map((x) => x.progress))));
}

test('D2: progress keeps a long call alive and reaches only the session that asked, under its own token', async () => {
  const h = await startHarness({ fx: slow().config });
  const other = await h.connect();
  try {
    const args = { mcp: 'fx', tool: 'progress', arguments: { steps: 10, every: 300 } };
    const [reply, quiet] = await Promise.all([
      h.client.request('tools/call', { name: 'agentic_call', arguments: args, _meta: { progressToken: 'mine' } }),
      // The same server at the same time without a token: alive as well, but nothing is sent.
      h.call('agentic_call', args, other),
    ]);
    assert.equal(textOf(reply as never), 'finished');
    assert.equal(textOf(quiet), 'finished');
    const seen = progressOf(h.client);
    assert.ok(seen.length >= 5, `${seen.length} notifications`);
    assertIncreasing(seen);
    for (const p of seen) assert.equal(p.progressToken, 'mine');
    assert.equal(seen[0].total, 10);
    assert.match(seen[0].message!, /step/);
    assert.deepEqual(progressOf(other), []);
  } finally {
    await h.stop();
  }
});

test('D2: without progress the timeout stays, and endless progress ends at the overall limit', async () => {
  const h = await startHarness({ fx: slow({ maxCallDurationMs: 3_000 }).config });
  try {
    const promoted = await h.call('agentic_call', { mcp: 'fx', tool: 'sleep', arguments: { ms: 60_000 } });
    assert.equal(promoted.isError, undefined);
    assert.match(textOf(promoted), /still running, do not repeat it/);
    const jobId = promoted._meta?.jobId;
    assert.equal(typeof jobId, 'string');
    let job = promoted;
    const jobDeadline = Date.now() + 8_000;
    while (job._meta?.jobState === 'running' && Date.now() < jobDeadline) {
      job = await h.call('agentic_call', { job: jobId, waitMs: 2_000 });
    }
    assert.notEqual(job._meta?.jobState, 'running');
    const started = Date.now();
    await assert.rejects(
      h.call('agentic_call', { mcp: 'fx', tool: 'progress', arguments: { steps: 1_000, every: 100 } }),
      /limit of 3000ms/,
    );
    assert.ok(Date.now() - started >= 2_900);
  } finally {
    await h.stop();
  }
});

test('D2: progress never goes back, for one tool or for a batch', async () => {
  const h = await startHarness({ fx: slow().config });
  const ask = (args: Record<string, unknown>) =>
    h.client.request('tools/call', { name: 'agentic_call', arguments: args, _meta: { progressToken: 5 } });
  try {
    await ask({ mcp: 'fx', tool: 'progress', arguments: { steps: 6, every: 150, values: [1, 3, 2, 2, 4, 5] } });
    const single = progressOf(h.client);
    assertIncreasing(single);
    h.client.notifications.length = 0;
    const step = (steps: number, every: number) => ({ mcp: 'fx', tool: 'progress', arguments: { steps, every } });
    await ask({ calls: [step(6, 200), step(4, 350), step(3, 130)] });
    const batch = progressOf(h.client);
    assertIncreasing(batch);
    assert.ok(batch.some((p) => !Number.isInteger(p.progress)), 'running steps count in part');
    assert.equal(batch.at(-1)!.progress, 3);
    assert.ok(batch.every((p) => p.total === 3 && p.progressToken === 5));
  } finally {
    await h.stop();
  }
});

test('D2: progress of a remote MCP over HTTP restarts the timeout and is relayed', async () => {
  const tokens: unknown[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const rpc = JSON.parse(body) as { id?: number; method: string; params: { _meta?: { progressToken?: unknown } } };
      const json = (result: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
      };
      if (rpc.method === 'initialize') {
        return json({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'r', version: '1' } });
      }
      if (rpc.method === 'tools/list') return json({ tools: [tool('read_long')] });
      if (rpc.method !== 'tools/call') return json({});
      const progressToken = rpc.params._meta?.progressToken;
      tokens.push(progressToken);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (m: unknown) => res.write(`data: ${JSON.stringify(m)}\n\n`);
      let n = 0;
      const timer = setInterval(() => {
        n += 1;
        event({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: n, total: 8 } });
        event({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 'foreign', progress: 100 } });
        if (n < 8) return;
        clearInterval(timer);
        event({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'remote done' }] } });
        res.end();
      }, 300);
      res.on('close', () => clearInterval(timer));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  const h = await startHarness({ far: { transport: 'http', url: `http://127.0.0.1:${port}/mcp`, callTimeoutMs: 1_500 } });
  try {
    const reply = await h.client.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'far', tool: 'read_long' },
      _meta: { progressToken: 'web' },
    });
    assert.equal(textOf(reply as never), 'remote done');
    const seen = progressOf(h.client);
    assert.ok(seen.length >= 4);
    assertIncreasing(seen);
    assert.ok(seen.every((p) => p.progressToken === 'web' && p.progress <= 8));
    assert.ok(tokens.every((t) => t !== undefined && t !== 'web'), 'the server sees a token of the hub, not of the client');
  } finally {
    await h.stop();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildAutoMacro, RecentCall } from '../src/router/auto-macro.js';
import { createFixtureMcp, Harness, startHarness, textOf, tool } from './helpers/fixtures.js';

const NAME = 'auto:studio-get_summary';

async function withStudio(run: (h: Harness, log: () => string[]) => Promise<void>) {
  const fx = createFixtureMcp({ tools: ['open_project', 'render', 'get_summary'].map((n) => tool(n)) });
  const h = await startHarness({ studio: fx.config });
  try {
    await run(h, () => fx.log().filter((l) => l.startsWith('start')));
  } finally {
    await h.stop();
  }
}

async function round(h: Harness, calls: Array<[string, Record<string, unknown>]>) {
  const client = await h.connect();
  let last;
  for (const [name, args] of calls) last = await h.call('agentic_call', { mcp: 'studio', tool: name, arguments: args }, client);
  client.close();
  return last!;
}

test('MAM-29: the third repetition of a two-tool sequence saves a macro', async () => {
  await withStudio(async (h) => {
    for (const p of ['a1', 'b2']) await round(h, [['open_project', { p }], ['get_summary', { p }]]);
    assert.equal(h.daemon.memoryStore.getShortcut(NAME), undefined);
    const third = await round(h, [['open_project', { p: 'c3' }], ['get_summary', { p: 'c3' }]]);
    assert.equal(third._meta?.autoMacro, NAME);
    assert.ok(h.daemon.memoryStore.getShortcut(NAME)?.macro);
  });
});

test('MAM-29: a boolean that changed between runs is a parameter, and only where it changed', async () => {
  await withStudio(async (h, log) => {
    for (const preview of [true, false, true]) {
      await round(h, [['open_project', { fresh: true }], ['render', { preview, loud: true }], ['get_summary', {}]]);
    }
    const macro = h.daemon.memoryStore.getShortcut(NAME)?.macro;
    assert.deepEqual(Object.keys(macro!.parameters), ['preview']);
    const before = log().length;
    const run = await h.call('agentic_call', { memory: NAME, arguments: { preview: false } });
    assert.ok(!run.isError, textOf(run));
    assert.deepEqual(log().slice(before), [
      'start open_project {"fresh":true}',
      'start render {"preview":false,"loud":true}',
      'start get_summary {}',
    ]);
  });
});

test('MAM-29: a parameter name that is also a changing value stays a name', () => {
  const recent = [true, false].flatMap((preview, i): RecentCall[] => [
    { sessionId: `s${i}`, mcp: 'm', tool: 'a', arguments: { mode: i === 0 ? 'final' : 'preview' } },
    { sessionId: `s${i}`, mcp: 'm', tool: 'b', arguments: { preview } },
  ]);
  const built = buildAutoMacro(['m.a', 'm.b'], recent);
  assert.deepEqual(built?.macro.calls.map((c) => c.arguments), [{ mode: { $param: 'mode' } }, { preview: { $param: 'preview' } }]);
});

test('MAM-29: OpenAPI sends a JSON string body as JSON, and other text as it is', async () => {
  const seen: Array<{ url?: string; type?: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ url: req.url, type: req.headers['content-type'], body });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const op = (operationId: string, type: string, schema: unknown) => ({ post: { operationId, requestBody: { content: { [type]: { schema } } } } });
  const spec = {
    openapi: '3.0.0',
    info: { title: 'Bodies' },
    servers: [{ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }],
    paths: {
      '/string': op('string', 'application/json', { type: 'string' }),
      '/patch': op('patch', 'application/merge-patch+json', {}),
      '/object': op('object', 'application/json', { type: 'object' }),
      '/text': op('text', 'text/plain', { type: 'string' }),
    },
  };
  const h = await startHarness({ api: { transport: 'openapi', openapi: { spec } } } as Parameters<typeof startHarness>[0]);
  try {
    const send = async (name: string, body: unknown) => {
      const r = await h.call('agentic_call', { mcp: 'api', tool: name, arguments: { body } });
      assert.ok(!r.isError, textOf(r));
      return seen.at(-1)!;
    };
    assert.deepEqual(await send('string', 'hello'), { url: '/string', type: 'application/json', body: '"hello"' });
    assert.equal((await send('string', '{"a":1}')).body, '"{\\"a\\":1}"');
    assert.deepEqual(await send('patch', 'x'), { url: '/patch', type: 'application/merge-patch+json', body: '"x"' });
    assert.equal((await send('object', { a: 1 })).body, '{"a":1}');
    assert.equal((await send('object', '{"a":1}')).body, '{"a":1}', 'an object that a model sent as its JSON text');
    assert.deepEqual(await send('text', 'hello'), { url: '/text', type: 'text/plain', body: 'hello' });
  } finally {
    await h.stop();
    server.close();
  }
});

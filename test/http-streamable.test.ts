import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HttpMcpClient, normalizeSubMcpConfig } from '../src/index.js';
import { createFixtureMcp, startHarness, textOf } from './helpers/fixtures.js';

interface Seen {
  method: string;
  rpc?: string;
  session?: string;
  version?: string;
  params?: Record<string, unknown>;
}
type Rpc = { id?: number; method: string; params?: Record<string, unknown> };
type Handler = (rpc: Rpc, res: http.ServerResponse, server: StrictServer) => boolean | void;

interface StrictServer {
  url: string;
  seen: Seen[];
  session: string;
  count(rpc: string): number;
  close(): Promise<void>;
}

/** A server that insists on the Streamable HTTP rules. `handle` may answer a request first. */
async function startStrictServer(handle: Handler = () => {}): Promise<StrictServer> {
  let sessions = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const rpc = (body ? JSON.parse(body) : { method: '' }) as Rpc;
      self.seen.push({
        method: req.method!,
        rpc: rpc.method,
        session: req.headers['mcp-session-id'] as string,
        version: req.headers['mcp-protocol-version'] as string,
        params: rpc.params,
      });
      const json = (result: unknown, headers = {}) => {
        res.writeHead(200, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
      };
      if (rpc.method === 'initialize') {
        self.session = `S${++sessions}`;
        json(
          { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } },
          { 'mcp-session-id': self.session },
        );
        return;
      }
      if (req.headers['mcp-session-id'] !== self.session) {
        res.writeHead(404).end('Session not found');
        return;
      }
      if (req.method === 'DELETE' || rpc.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (handle(rpc, res, self)) return;
      if (rpc.method === 'tools/list') {
        json(
          rpc.params?.cursor
            ? { tools: [{ name: 'b', inputSchema: { type: 'object' } }] }
            : { tools: [{ name: 'a', inputSchema: { type: 'object' } }], nextCursor: '2' },
        );
      } else if (rpc.method === 'tools/call') json({ content: [{ type: 'text', text: 'REAL' }] });
      else json({});
    });
  });
  const self: StrictServer = {
    url: '',
    seen: [],
    session: '',
    count: (rpc) => self.seen.filter((s) => s.rpc === rpc).length,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  self.url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  return self;
}

const client = (url: string) => new HttpMcpClient(normalizeSubMcpConfig('h', { url, callTimeoutMs: 2_000 }), {});

test('D1: session id, initialized notification, negotiated version and DELETE on close', async () => {
  const s = await startStrictServer();
  try {
    const c = client(s.url);
    await c.connect();
    assert.deepEqual((await c.listTools()).map((t) => t.name), ['a', 'b'], 'all pages');
    await c.close();
    assert.equal(s.seen[1].rpc, 'notifications/initialized');
    for (const req of s.seen.slice(1)) {
      assert.equal(req.session, 'S1', `${req.method} ${req.rpc}`);
      assert.equal(req.version, '2024-11-05', 'the version the server chose');
    }
    assert.equal(s.seen.at(-1)!.method, 'DELETE');
  } finally {
    await s.close();
  }
});

test('D1: an SSE reply may start with other messages and arrive in pieces', async () => {
  const s = await startStrictServer((rpc, res) => {
    if (rpc.method !== 'tools/call') return false;
    const ok = JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: '결과 REAL' }] } });
    const bytes = Buffer.from(
      ': comment\r\n\r\n' +
        `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\r\n\r\n` +
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: 'other', method: 'ping' })}\n\n` +
        `event: message\ndata: ${ok}\n\n`,
    );
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const half = bytes.length - 40; // inside the result, splitting a multi-byte character is fine too
    res.write(bytes.subarray(0, half));
    // The stream stays open: the reply must be used as soon as it is there
    setTimeout(() => res.write(bytes.subarray(half)), 30);
    return true;
  });
  try {
    const c = client(s.url);
    const result = await c.callTool('a', {});
    assert.equal(result.content[0].text, '결과 REAL');
  } finally {
    await s.close();
  }
});

test('D1: an expired session is reopened and the refused call sent again once', async () => {
  const s = await startStrictServer();
  try {
    const c = client(s.url);
    await c.connect();
    s.session = 'expired';
    const result = await c.callTool('a', {});
    assert.equal(result.content[0].text, 'REAL');
    assert.equal(s.count('initialize'), 2);
    assert.equal(s.count('tools/call'), 2);

    // Parallel calls on an expired session share one new handshake
    s.session = 'expired again';
    await Promise.all([c.callTool('a', {}), c.callTool('a', {}), c.callTool('a', {})]);
    assert.equal(s.count('initialize'), 3);
  } finally {
    await s.close();
  }
});

test('D1: a call that may have run is not sent twice', async () => {
  const failures: Record<string, (res: http.ServerResponse) => void> = {
    'broken stream': (res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n');
    },
    'HTTP 500': (res) => void res.writeHead(500).end('boom'),
    'reset connection': (res) => void res.destroy(),
  };
  for (const [label, fail] of Object.entries(failures)) {
    const s = await startStrictServer((rpc, res) => {
      if (rpc.method !== 'tools/call') return false;
      fail(res);
      return true;
    });
    try {
      const c = client(s.url);
      await assert.rejects(() => c.callTool('send_mail', {}), label);
      assert.equal(s.count('tools/call'), 1, label);
    } finally {
      await s.close();
    }
  }
});

test('D1: endless pagination ends, over HTTP and stdio', async () => {
  let n = 0;
  const s = await startStrictServer((rpc, res) => {
    if (rpc.method !== 'tools/list') return false;
    n += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    const result = { tools: [{ name: `t${n}`, inputSchema: {} }], nextCursor: `c${n}` };
    res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    return true;
  });
  try {
    const tools = await client(s.url).listTools(5_000);
    assert.ok(tools.length > 1 && s.count('tools/list') <= 100);
  } finally {
    await s.close();
  }

  const fixture = createFixtureMcp({
    pageSize: 2,
    tools: Array.from({ length: 5 }, (_, i) => ({ name: `tool_${i}`, description: 'Read', inputSchema: { type: 'object' } })),
  });
  const h = await startHarness({ m: fixture.config });
  try {
    const meta = await h.daemon.pool.ensureToolsKnown('m');
    assert.deepEqual(meta.tools.map((t) => t.name), ['tool_0', 'tool_1', 'tool_2', 'tool_3', 'tool_4']);
  } finally {
    await h.stop();
  }
});

test('D1: a strict remote MCP works through agentic_call', async () => {
  const s = await startStrictServer();
  const h = await startHarness({ remote: { transport: 'http', url: s.url } });
  try {
    assert.equal(textOf(await h.call('agentic_call', { mcp: 'remote', tool: 'b', arguments: {} })), 'REAL');
  } finally {
    await h.stop();
    await s.close();
  }
});

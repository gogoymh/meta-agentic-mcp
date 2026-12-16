import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createTempDir } from './helpers/test-utils.js';
import { createFixtureMcp, Harness, SIMPLE_TOOLS, startHarness, textOf } from './helpers/fixtures.js';

const ASK = { name: 'ask', description: 'Read an answer from the user', inputSchema: { type: 'object' } };

test('A5: questions of a shared sub-MCP reach the session that called, or nobody', async () => {
  const fixture = createFixtureMcp({ tools: [...SIMPLE_TOOLS!, ASK] });
  const asked: Record<string, string[]> = { a: [], b: [] };
  const person = (name: string) => ({
    capabilities: { elicitation: {} },
    onElicit: (p: Record<string, unknown>) => {
      asked[name].push(String(p.message));
      return { action: 'accept' as const, content: { from: name } };
    },
  });
  const h = await startHarness({ shared: fixture.config }, { client: person('a') });
  const b = await h.connect(person('b'));
  const ask = (message: string, beforeMs: number, c = h.client) =>
    h.call('agentic_call', { mcp: 'shared', tool: 'ask', arguments: { message, beforeMs } }, c);
  try {
    const alone = JSON.parse(textOf(await ask('only a', 0))) as { content: { from: string } };
    assert.equal(alone.content.from, 'a');

    // While b has a call running the question could be about either, so nobody is asked
    const other = h.call('agentic_call', { mcp: 'shared', tool: 'sleep', arguments: { ms: 700 } }, b);
    while (!fixture.log().some((l) => l.startsWith('start sleep'))) await new Promise((r) => setTimeout(r, 5));
    const unclear = JSON.parse(textOf(await ask('secret of a', 0))) as { action: string };
    assert.equal(unclear.action, 'decline');
    assert.deepEqual(asked, { a: ['only a'], b: [] });
    await other;

    // Two calls of one session are no ambiguity
    await Promise.all([ask('b1', 50, b), ask('b2', 50, b)]);
    assert.deepEqual(asked.b.sort(), ['b1', 'b2']);
  } finally {
    await h.stop();
  }
});

test('A6: the tool cache keeps projects apart and still reads the old file', async () => {
  const homeDir = createTempDir('mam-cache-');
  fs.mkdirSync(path.join(homeDir, 'cache'), { recursive: true });
  const cachePath = path.join(homeDir, 'cache', 'tools-cache.json');
  fs.writeFileSync(
    cachePath,
    JSON.stringify({
      db: {
        mcpName: 'db',
        schemaHash: 'old',
        updatedAt: '2026-01-01T00:00:00.000Z',
        tools: [{ name: 'global_tool', description: 'Read globally' }],
        riskLabels: { global_tool: 'read' },
      },
    }),
  );
  const h = await startHarness({ db: { command: process.execPath, args: ['-e', ''] } }, { daemon: { homeDir } });
  const project = (tool: string) => {
    const dir = createTempDir('mam-cache-proj-');
    const { config } = createFixtureMcp({ tools: [{ name: tool, description: 'Read', inputSchema: { type: 'object' } }] });
    fs.writeFileSync(path.join(dir, '.meta-agentic-mcp.json'), JSON.stringify({ mcps: { db: config } }));
    const loaded = h.daemon.configStore.loadProjectConfig(dir)!;
    h.daemon.configStore.trustStore?.trust(loaded.filePath, loaded.sha256);
    return dir;
  };
  const toolsIn = async (cwd?: string) => {
    const res = await h.call('agentic_status', { mcp: 'db', detail: 'tools', ...(cwd ? { cwd } : {}) });
    return (res.structuredContent as { mcps: Array<{ tools: Array<{ name: string }> }> }).mcps[0].tools.map((t) => t.name);
  };
  try {
    const [one, two] = [project('tool_one'), project('tool_two')];
    await h.daemon.pool.ensureToolsKnown('db', { cwd: one });
    await h.daemon.pool.ensureToolsKnown('db', { cwd: two });
    assert.deepEqual(await toolsIn(), ['global_tool'], 'the old cache file is still used for the global MCP');
    assert.deepEqual(await toolsIn(one), ['tool_one']);
    assert.deepEqual(await toolsIn(two), ['tool_two']);
  } finally {
    await h.stop();
  }
});

function post(
  port: number,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers: { 'content-type': 'application/json', ...headers } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    // The server may stop reading an oversized body and answer early
    req.on('error', (err: NodeJS.ErrnoException) =>
      ['EPIPE', 'ECONNRESET'].includes(err.code ?? '') ? resolve({ status: 413, text: '' }) : reject(err),
    );
    req.end(body);
  });
}

async function bridgeHarness(): Promise<{ h: Harness; port: number; auth: string }> {
  const h = await startHarness(
    { m: createFixtureMcp({ tools: SIMPLE_TOOLS }).config },
    {
      tweak: (cfg) => {
        cfg.daemon.httpBridge = { enabled: true, host: '127.0.0.1', port: 0 };
      },
      daemon: { maxHttpBodyBytes: 20_000, maxIpcLineChars: 20_000 },
    },
  );
  const { port, token } = h.daemon.getHttpInfo();
  return { h, port, auth: `Bearer ${token}` };
}

test('A7: the HTTP bridge accepts only an exact loopback host, the right token and bounded bodies', async () => {
  const { h, port, auth } = await bridgeHarness();
  const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  try {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, 'LOCALHOST', `[::1]:${port}`]) {
      assert.equal((await post(port, { host, authorization: auth }, list)).status, 200, host);
    }
    for (const host of ['127.0.0.1.evil.example', 'localhost.evil.example', `localhostevil:${port}`, 'evil.example', '127.0.0.1:80:80', '[::1].evil']) {
      assert.equal((await post(port, { host, authorization: auth }, list)).status, 403, host);
    }
    const host = `127.0.0.1:${port}`;
    for (const authorization of ['', 'Bearer', auth.slice(0, -1), `${auth}x`]) {
      assert.equal((await post(port, { host, authorization }, list)).status, 401);
    }
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { x: 'a'.repeat(200_000) } });
    assert.equal((await post(port, { host, authorization: auth }, big)).status, 413);
    assert.equal((await post(port, { host, authorization: auth, 'transfer-encoding': 'chunked' }, big)).status, 413);

    // Valid JSON that is no request must not take the daemon down
    for (const body of ['null', '1', '[]', '{']) {
      assert.equal((await post(port, { host, authorization: auth }, body)).status, 400, body);
    }
    const manage = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'daemon/manage', params: { action: 'set_read_only', enabled: true } });
    assert.match((await post(port, { host, authorization: auth }, manage)).text, /-32601/);
    assert.equal((await post(port, { host, authorization: auth }, list)).status, 200);
  } finally {
    await h.stop();
  }
});

test('A7: an endless IPC line closes that client only, and odd JSON is ignored', async () => {
  const { h } = await bridgeHarness();
  try {
    const raw = net.createConnection(h.daemon.getSocketPath());
    const closed = new Promise<void>((resolve) => raw.once('close', () => resolve()));
    raw.on('error', () => {});
    raw.write('null\n1\n"x"\n[]\n{broken\n');
    raw.write('a'.repeat(50_000));
    await closed;
    const res = await h.call('agentic_call', { mcp: 'm', tool: 'echo', arguments: { ok: true } });
    assert.equal(res.isError, undefined, 'other clients keep working');
  } finally {
    await h.stop();
  }
});

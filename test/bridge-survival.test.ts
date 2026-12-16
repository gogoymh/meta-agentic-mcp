import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { StdioBridge } from '../src/index.js';
import { createFixtureMcp, SIMPLE_TOOLS, textOf, tool } from './helpers/fixtures.js';
import { createHome, daemonsOf, isAlive, openSession, pidOf, RpcMessage, socketOf, until } from './helpers/sessions.js';

const TOOLS = [...SIMPLE_TOOLS!, { name: 'write_note', description: 'Write a note', inputSchema: { type: 'object' } }];

test('A1: a killed daemon is started again, and the lost call is answered but never repeated', async (t) => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const home = createHome(t, { fx: fx.config });
  const session = await openSession(home);
  await session.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: {} });
  const before = pidOf(home);

  const lost = session.call('agentic_call', { mcp: 'fx', tool: 'sleep', arguments: { ms: 60_000 } });
  await until('the call to start', () => fx.log().some((l) => l.startsWith('start sleep')));
  process.kill(before, 'SIGKILL');

  const answer = await lost;
  assert.match(answer.error!.message, /outcome is unknown/);
  assert.match(answer.error!.message, /fx\.sleep/);
  assert.equal(answer.error!.data!.outcomeUnknown, true);

  const next = await session.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { again: 1 } });
  assert.match(textOf(next.result!), /again/);
  assert.notEqual(pidOf(home), before);
  assert.ok(isAlive(pidOf(home)));
  assert.equal(fx.log().filter((l) => l.startsWith('start sleep')).length, 1);
});

test('A1: sessions that lose the daemon together end up with one new daemon', async (t) => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const home = createHome(t, { fx: fx.config });
  const sessions = await Promise.all(Array.from({ length: 6 }, () => openSession(home)));
  const before = pidOf(home);
  process.kill(before, 'SIGKILL');
  const replies = await Promise.all(
    sessions.map(async (s, i) => {
      const echo = () => s.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { i } });
      const first = await echo();
      // Sent before the session noticed the crash: answered as lost, and reading again is harmless.
      return first.error?.data?.outcomeUnknown ? echo() : first;
    }),
  );
  for (const [i, reply] of replies.entries()) assert.match(textOf(reply.result!), new RegExp(`"i":${i}`));
  await until('extra daemons to exit', () => daemonsOf(home).length === 1);
  assert.deepEqual(daemonsOf(home), [pidOf(home)]);
});

interface FakeDaemon {
  /** Lines received, per connection. */
  connections: RpcMessage[][];
  drop(): void;
  stopListening(): Promise<void>;
}

async function startFakeDaemon(home: string, answer: (m: RpcMessage) => unknown): Promise<FakeDaemon> {
  const connections: RpcMessage[][] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    const lines: RpcMessage[] = [];
    connections.push(lines);
    sockets.add(socket);
    socket.on('error', () => {});
    socket.setEncoding('utf8').on('data', (chunk) => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const message = JSON.parse(line) as RpcMessage;
        lines.push(message);
        const result = answer(message);
        if (result) socket.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
      }
    });
  });
  await new Promise<void>((r) => server.listen(socketOf(home), r));
  return {
    connections,
    drop: () => sockets.forEach((s) => s.destroy()),
    stopListening: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        sockets.forEach((s) => s.destroy());
      }),
  };
}

async function startBridge(home: string, options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: RpcMessage[] = [];
  let buffer = '';
  output.setEncoding('utf8').on('data', (d: string) => {
    buffer += d;
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    replies.push(...lines.map((l) => JSON.parse(l) as RpcMessage));
  });
  const bridge = new StdioBridge({ homeDir: home, input, output, autoStartDaemon: false, reconnectIntervalMs: 20, ...options });
  await bridge.start();
  const send = (id: number | undefined, method: string, params = {}) =>
    input.write(JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }) + '\n');
  return { bridge, send, replies, replyTo: (id: number) => until(`reply ${id}`, () => replies.find((r) => r.id === id)) };
}

test('A1: after a reconnect initialize comes first, only harmless requests are sent again', async (t) => {
  const home = createHome(t);
  let silent = true;
  const daemon = await startFakeDaemon(home, (m) => (m.method === 'initialize' || !silent ? { from: m.id } : undefined));
  const { bridge, send, replies, replyTo } = await startBridge(home);
  t.after(() => {
    bridge.close();
    return daemon.stopListening();
  });
  send(1, 'initialize', { capabilities: { roots: {} } });
  await replyTo(1);
  send(2, 'tools/list');
  send(3, 'tools/call', { name: 'agentic_call', arguments: { mcp: 'x', tool: 'pay' } });
  send(4, 'tools/call', { name: 'agentic_status', arguments: {} });
  await until('the requests to arrive', () => daemon.connections[0].length === 4);
  silent = false;
  daemon.drop();

  assert.equal((await replyTo(3)).error!.data!.outcomeUnknown, true);
  assert.ok((await replyTo(2)).result);
  assert.ok((await replyTo(4)).result);
  const second = daemon.connections[1];
  assert.equal(second[0].method, 'initialize');
  assert.deepEqual(second[0].params, { capabilities: { roots: {} } });
  assert.deepEqual(second.slice(1).map((m) => m.id), [2, 4]);
  assert.equal(replies.length, 4, 'the client never sees the replayed handshake');
});

test('A1: requests that wait for a daemon are bounded in number and time, and all are answered', async (t) => {
  const home = createHome(t);
  const daemon = await startFakeDaemon(home, (m) => ({ from: m.id }));
  const { bridge, send, replies, replyTo } = await startBridge(home, { queueTimeoutMs: 1_500 });
  t.after(() => bridge.close());
  send(1, 'initialize');
  await replyTo(1);
  await daemon.stopListening();
  await until('the bridge to notice', () => !bridge.isConnectedToDaemon());

  const total = 700;
  for (let id = 2; id < 2 + total; id++) send(id, 'tools/call', { name: 'agentic_call', arguments: { mcp: 'x', tool: 'y' } });
  const refused = await until('the overflow', () => Math.max(0, replies.length - 1));
  assert.ok(refused < total, 'the first ones wait');
  await until('every request to be answered', () => replies.length === 1 + total);
  for (const r of replies.slice(1)) assert.equal(r.error!.data!.notRun, true);
});

test('A6: a result that quotes the bridge marker arrives', async (t) => {
  const fx = createFixtureMcp({ tools: [tool('echo_structured')] });
  const home = createHome(t, { fx: fx.config });
  const session = await openSession(home);
  const quoted = { id: '__bridge_reinit__', note: 'found in a log file' };
  const reply = await session.call('agentic_call', { mcp: 'fx', tool: 'echo_structured', arguments: quoted });
  assert.deepEqual(reply.result!.structuredContent, quoted);
});

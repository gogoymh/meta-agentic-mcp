import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createFixtureMcp, SIMPLE_TOOLS, startHarness, textOf, tool } from './helpers/fixtures.js';
import { connectRaw, createHome, isAlive, sleep, startDaemon, until } from './helpers/sessions.js';

test('A5: an error nobody handled is logged and the daemon keeps serving', { skip: process.platform === 'win32' }, async (t) => {
  const home = createHome(t);
  const preload = path.join(home, 'fault.mjs');
  fs.writeFileSync(
    preload,
    `process.on('SIGUSR2', () => {
       Promise.reject(new Error('rejected by the test'));
       setTimeout(() => { throw new Error('thrown by the test'); }, 20);
     });`,
  );
  const pid = await startDaemon(home, { env: { NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` } });
  const client = await connectRaw(home);
  process.kill(pid, 'SIGUSR2');
  const log = () => fs.readFileSync(path.join(home, 'logs/audit.jsonl'), 'utf8');
  await until('both errors in the log', () => /rejected by the test/.test(log()) && /thrown by the test/.test(log()));
  assert.ok((await client.request('ping')).result);
  assert.ok(isAlive(pid));
  process.kill(pid, 'SIGTERM');
  await until('a normal stop', () => !isAlive(pid));
});

test('B3: a log or memory that cannot be written never changes the result of a call', async () => {
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const h = await startHarness({ fx: fx.config });
  try {
    await h.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: {} });
    for (const dir of ['logs', 'cache']) {
      fs.rmSync(path.join(h.homeDir, dir), { recursive: true });
      fs.writeFileSync(path.join(h.homeDir, dir), 'in the way');
    }
    const reply = await h.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { n: 2 } });
    assert.ok(!reply.isError);
    assert.match(textOf(reply), /"n":2/);
    assert.equal(fx.log().filter((l) => l.startsWith('start echo')).length, 2);
    const status = await until('both warnings', async () => {
      const text = textOf(await h.call('agentic_status', {}));
      return /memory cannot be saved/.test(text) ? text : undefined;
    });
    assert.match(status, /WARNING: The audit log cannot be written/);

    // Once it works again the warning goes
    fs.rmSync(path.join(h.homeDir, 'logs'));
    await h.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: {} });
    assert.doesNotMatch(textOf(await h.call('agentic_status', {})), /audit log cannot/);
  } finally {
    await h.stop();
  }
});

test('B4: malformed content and tool definitions are dropped, the good parts stay usable', async () => {
  const fx = createFixtureMcp({
    tools: [
      null as unknown as Record<string, unknown>,
      { description: 'no name' },
      tool('malformed'),
      tool('malformed_error'),
      tool('echo', { description: { not: 'text' }, inputSchema: 'none' }),
    ],
  });
  const h = await startHarness({ fx: fx.config });
  try {
    const good = await h.call('agentic_call', { mcp: 'fx', tool: 'malformed', arguments: {} });
    assert.ok(!good.isError);
    assert.match(textOf(good), /^good part\n.*dropped 3 malformed content block/);
    const failed = await h.call('agentic_call', { mcp: 'fx', tool: 'malformed_error', arguments: {} });
    assert.equal(failed.isError, true);
    assert.match(textOf(failed), /dropped 1 malformed/);
    assert.match(textOf(await h.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { a: 1 } })), /"a":1/);
    const status = await h.call('agentic_status', { mcp: 'fx' });
    assert.match(textOf(status), /3 tools.*2 malformed definitions ignored/);
    assert.ok((await h.call('agentic_status', { query: 'echo' })).content.length > 0);
  } finally {
    await h.stop();
  }
});

test('B5: usage memory stays small and is written in the background, at the latest on stop', async () => {
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const h = await startHarness({ fx: fx.config });
  const file = path.join(h.homeDir, 'cache/memory.json');
  try {
    await h.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { text: 'x'.repeat(200_000), key: 'kept', token: 'sk-abcdefghijklmnop1234567890' } });
    await until('the background write', () => fs.existsSync(file));
    const first = fs.readFileSync(file, 'utf8');
    assert.ok(first.length < 5_000, `memory.json has ${first.length} characters`);
    assert.match(first, /"key": "kept"/);
    assert.doesNotMatch(first, /abcdefghijklmnop/);

    await sleep(1_200);
    let writes = 0;
    let last = fs.statSync(file).ino;
    const watch = setInterval(() => {
      const { ino } = fs.statSync(file);
      if (ino !== last) writes += 1;
      last = ino;
    }, 5);
    const started = Date.now();
    for (let i = 0; i < 40; i++) await h.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { i } });
    clearInterval(watch);
    assert.ok(writes <= 1 + (Date.now() - started) / 900, `${writes} writes`);

    await h.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { last: 'one' } });
    await h.daemon.stop();
    assert.match(fs.readFileSync(file, 'utf8'), /"last": "one"/);
  } finally {
    await h.stop();
  }
});

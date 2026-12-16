import test from 'node:test';
import assert from 'node:assert/strict';
import { createFixtureMcp, SIMPLE_TOOLS, tool } from './helpers/fixtures.js';
import { createHome, healthOf, openSession, pidOf, runCommand } from './helpers/sessions.js';

const TOOLS = [...SIMPLE_TOOLS!, ...['big', 'fail', 'make_structured', 'picture'].map((n) => tool(n)), tool('write_note', { description: 'Write a note' })];

test('D3: `call` runs a tool from a shell: result on stdout, messages on stderr, exit status tells success', async (t) => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const home = createHome(t, { fx: fx.config });
  const call = (argv: string[], input?: string) => runCommand(home, ['call', ...argv], { input });

  assert.equal(await healthOf(home), undefined);
  const first = await call(['fx', 'echo', '--args-json', '{"a": 1}']);
  assert.deepEqual([first.code, first.stdout, first.stderr], [0, '{"tool":"echo","args":{"a":1}}\n', '']);
  const pid = pidOf(home);
  assert.ok(pid > 0, 'it started the shared daemon');

  const piped = await call(['fx', 'echo', '--args-json', '-'], '{"from": "stdin"}');
  assert.deepEqual([piped.code, JSON.parse(piped.stdout)], [0, { tool: 'echo', args: { from: 'stdin' } }]);
  const failed = await call(['fx', 'fail', '--args-json', '{"message": "no space"}']);
  assert.deepEqual([failed.code, failed.stdout], [1, '']);
  assert.match(failed.stderr, /no space/);
  const asJson = await call(['fx', 'make_structured', '--json']);
  assert.deepEqual(JSON.parse(asJson.stdout).structuredContent, { user: { id: 42 } });
  const big = await call(['fx', 'big']);
  assert.equal(JSON.parse(big.stdout).items.length, 5_000, 'a script gets everything');
  assert.equal((await call(['fx', 'big', '--select', 'items[2].name'])).stdout, '"item 2"\n');
  assert.match((await call(['fx', 'picture'])).stderr, /not text/);
  for (const bad of [['fx'], ['fx', 'echo', '--args-json', '{oops'], ['fx', 'echo', '--args-json', '[1]'], ['fx', 'missing'], ['nope', 'echo']]) {
    const r = await call(bad);
    assert.equal(r.code, 1, bad.join(' '));
    assert.equal(r.stdout, '');
    assert.notEqual(r.stderr, '');
  }
  assert.equal(pidOf(home), pid, 'all through the same daemon');
});

test('D3: the gates are those of the chat, not the bypass of the CLI', async (t) => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const home = createHome(t, { fx: fx.config }, (c) => {
    c.security.requireApprovalForDestructive = true;
  });
  const held = await runCommand(home, ['call', 'fx', 'delete_item', '--args-json', '{"id": "7"}']);
  assert.equal(held.code, 1);
  assert.match(held.stderr, /meta-agentic-mcp approve apr_/);
  assert.equal(held.stdout, '');
  assert.deepEqual(fx.log(), []);

  const readOnlyHome = createHome(t, { fx: fx.config }, (c) => {
    c.security.readOnlyMode = true;
  });
  const blocked = await runCommand(readOnlyHome, ['call', 'fx', 'write_note']);
  assert.equal(blocked.code, 1);
  assert.deepEqual(fx.log(), []);
  assert.equal((await runCommand(readOnlyHome, ['call', 'fx', 'echo'])).code, 0);
});

test('D3: `call --memory` runs shortcuts and macros; a macro that fails in part is no success', async (t) => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const home = createHome(t, { fx: fx.config });
  const session = await openSession(home);
  const save = (memoryName: string, calls: unknown[]) =>
    session.call('agentic_manage', { action: 'remember', memoryName, calls });
  await save('good', [{ mcp: 'fx', tool: 'echo', arguments: { x: { $param: 'x' } } }]);
  await save('partly', [{ mcp: 'fx', tool: 'echo' }, { mcp: 'fx', tool: 'fail' }]);
  const good = await runCommand(home, ['call', '--memory', 'good', '--args-json', '{"x": "y"}']);
  assert.equal(good.code, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).ok, 1);
  const partly = await runCommand(home, ['call', '--memory', 'partly']);
  assert.equal(partly.code, 1);
  assert.equal(JSON.parse(partly.stdout).failed, 1);
  assert.match(partly.stderr, /1 step\(s\) succeeded, 1 failed/);
  const missing = await runCommand(home, ['call', '--memory', 'good']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Missing: x/);
});

test('D3: `tools` lists, searches and shows the schema', async (t) => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const home = createHome(t, { fx: fx.config });
  const tools = (...argv: string[]) => runCommand(home, ['tools', ...argv]);
  await runCommand(home, ['call', 'fx', 'echo']);
  const all = await tools();
  assert.equal(all.code, 0, all.stderr);
  assert.match(all.stdout, /fx .*\n[\s\S]*delete_item\(id\*: string\) \[destructive\]/);
  assert.match((await tools('fx')).stdout, /write_note/);
  assert.match((await tools('write', 'note')).stdout, /^fx\.write_note/);
  const schema = JSON.parse((await tools('fx', 'delete_item')).stdout) as { inputSchema: { required: string[] } };
  assert.deepEqual(schema.inputSchema.required, ['id']);
  assert.deepEqual(JSON.parse((await tools('note', '--json')).stdout).matches[0].tool, 'write_note');
  const unknown = await tools('fx', 'nothing');
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stdout, '');
});

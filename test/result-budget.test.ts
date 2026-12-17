import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { McpToolCallResult } from '../src/index.js';
import { readKept } from '../src/router/results.js';
import { createFixtureMcp, SIMPLE_TOOLS, startHarness, textOf, tool } from './helpers/fixtures.js';

const BUDGET = 40_000;
const TOOLS = [
  ...SIMPLE_TOOLS!,
  ...['big', 'big_structured', 'big_text', 'picture', 'make_json', 'make_structured', 'leak'].map((n) => tool(n)),
];
const fixture = () => createFixtureMcp({ tools: TOOLS });

/** What the reader pays for: text and structuredContent. */
const cost = (r: McpToolCallResult) =>
  textOf(r).length + (r.structuredContent === undefined ? 0 : JSON.stringify(r.structuredContent).length);
const resultId = (r: McpToolCallResult) => (r._meta!.truncated as { result: string }).result;

test('C1: a huge reply is cut to the budget with a useful beginning, and the rest is read in parts', async () => {
  const fx = fixture();
  const h = await startHarness({ fx: fx.config });
  const call = (args: Record<string, unknown>) => h.call('agentic_call', args);
  try {
    const cut = await call({ mcp: 'fx', tool: 'big', arguments: {} });
    assert.ok(cost(cut) <= BUDGET, `${cost(cut)} characters`);
    assert.ok(cost(cut) > BUDGET / 2, 'the budget is used');
    assert.ok(!cut.isError);
    const full = (cut._meta!.truncated as { totalChars: number }).totalChars;
    assert.ok(full > 900_000);
    assert.match(textOf(cut), new RegExp(`^\\[Cut: this reply has ${full} characters`));
    const outline = JSON.parse(cut.content[1].text!) as { items: unknown[]; next: string };
    assert.deepEqual(outline.items[0], { id: 0, name: 'item 0', body: 'x'.repeat(150) });
    assert.match(String(outline.items.at(-1)), /more of 5000 items/);
    assert.equal(outline.next, 'cursor-1', 'what comes after the long list is still visible');

    const result = resultId(cut);
    const selected = await call({ result, select: ['items[4998:].id', 'items[-1].name'] });
    assert.deepEqual(JSON.parse(textOf(selected)), { 'items[4998:].id': [4998, 4999], 'items[-1].name': 'item 4999' });
    const found = await call({ result, search: 'item 4321' });
    assert.match(textOf(found), /items\[4321\]: \{"id":4321/);
    let text = '';
    for (let offset: number | undefined = 0; offset !== undefined; ) {
      const part = await call({ result, offset });
      assert.ok(cost(part) <= BUDGET);
      text += part.content[0].text;
      const next = /Next: "offset": (\d+)/.exec(part.content[1].text!);
      offset = next ? Number(next[1]) : undefined;
    }
    assert.equal(text.length, full);
    assert.equal((JSON.parse(text) as { items: unknown[] }).items.length, 5_000);
    assert.equal(fx.log().filter((l) => l.startsWith('start')).length, 1, 'reading never runs the tool again');
    assert.equal((await call({ result, select: 'nothing.here' })).isError, true);
  } finally {
    await h.stop();
  }
});

test('C1: structuredContent counts too, plain text is cut at a line, media stays, small replies are unchanged', async () => {
  const h = await startHarness({ fx: fixture().config });
  const call = (args: Record<string, unknown>) => h.call('agentic_call', { mcp: 'fx', ...args });
  try {
    const structured = await call({ tool: 'big_structured' });
    assert.ok(cost(structured) <= BUDGET);
    assert.match(textOf(structured), /list follows[\s\S]*"item 0"/);
    const text = await call({ tool: 'big_text' });
    assert.ok(cost(text) <= BUDGET);
    assert.match(textOf(text), /line 0 lorem ipsum\nline 1 .*[\s\S]*ipsum$/);
    const picture = await call({ tool: 'picture', maxChars: 200 });
    assert.equal(picture.content[0].data?.length, 100_000);
    assert.equal(picture._meta?.truncated, undefined);
    assert.deepEqual(await call({ tool: 'make_structured' }), {
      content: [{ type: 'text', text: 'see structured' }],
      structuredContent: { user: { id: 42 } },
    });
  } finally {
    await h.stop();
  }
});

test('C1: the budget holds for a whole batch, and references still see the full result', async () => {
  const h = await startHarness({ fx: fixture().config });
  try {
    const step = (id: string) => ({ id, mcp: 'fx', tool: 'big' });
    const batch = await h.call('agentic_call', {
      calls: [
        step('a'),
        step('b'),
        step('c'),
        step('d'),
        { ...step('e'), select: ['items[0:2].id'] },
        { id: 'use', mcp: 'fx', tool: 'echo', arguments: { last: { $from: 'a', path: 'items[4999].name' }, e: { $from: 'e', path: 'next' } } },
      ],
    });
    assert.ok(cost(batch) <= BUDGET, `${cost(batch)} characters`);
    const { steps, ok } = JSON.parse(batch.content[0].text!) as {
      ok: number;
      steps: Array<{ id: string; text?: string; preview?: { items: unknown[] }; truncated?: { result: string } }>;
    };
    assert.equal(ok, 6);
    const by = Object.fromEntries(steps.map((s) => [s.id, s]));
    for (const id of ['a', 'b', 'c', 'd']) assert.ok(by[id].preview!.items.length > 10, id);
    assert.equal(by.e.text, '[0,1]');
    assert.deepEqual((JSON.parse(by.use.text!) as { args: unknown }).args, { last: 'item 4999', e: 'cursor-1' });
    const rest = await h.call('agentic_call', { result: by.b.truncated!.result, select: 'items[7].name' });
    assert.equal(textOf(rest), '"item 7"');

    const tight = await h.call('agentic_call', { calls: Array.from({ length: 50 }, () => step('x')).map(({ id: _id, ...s }) => ({ ...s, arguments: { n: 20 } })), maxChars: 3_000 });
    assert.ok(cost(tight) <= 3_000, `${cost(tight)} characters`);
  } finally {
    await h.stop();
  }
});

test('C1: a call can ask for less or for everything; preserveRawOutput keeps full output unless the call asks', async () => {
  const fx = fixture();
  const h = await startHarness({ fx: fx.config, raw: { ...fx.config, preserveRawOutput: true } }, {
    tweak: (c) => {
      c.results.maxChars = 5_000;
    },
  });
  const call = (args: Record<string, unknown>) => h.call('agentic_call', args);
  try {
    assert.ok(cost(await call({ mcp: 'fx', tool: 'big' })) <= 5_000, 'the limit is configurable');
    assert.ok(cost(await call({ mcp: 'fx', tool: 'big', maxChars: 1_000 })) <= 1_000);
    assert.ok(cost(await call({ mcp: 'fx', tool: 'big', maxChars: 0 })) > 900_000);
    assert.ok(cost(await call({ mcp: 'raw', tool: 'big' })) > 900_000);
    assert.ok(cost(await call({ mcp: 'raw', tool: 'big', maxChars: 2_000 })) <= 2_000);
    assert.equal(textOf(await call({ mcp: 'raw', tool: 'big', select: 'items[3].id' })), '3');
    const batch = await call({ calls: [{ mcp: 'raw', tool: 'big' }, { mcp: 'fx', tool: 'big' }] });
    const steps = (JSON.parse(batch.content[0].text!) as { steps: Array<{ text?: string; truncated?: unknown }> }).steps;
    assert.ok(steps[0].text!.length > 900_000 && steps[1].truncated);

    const missed = await call({ mcp: 'fx', tool: 'make_json', select: 'users[0]' });
    assert.ok(!missed.isError);
    assert.match(textOf(missed), /Nothing at users\[0\]\. Top level: items\. The call did run/);
    const asked = await h.call('agentic_ask', { query: 'fx big_text read something', returnRaw: true });
    assert.ok(cost(asked) <= 5_000);
  } finally {
    await h.stop();
  }
});

test('C1: kept results are private, masked, bounded and only for the same session or project', async () => {
  const fx = fixture();
  const secret = 'sk-live-abcdefghijklmnopqrstuvwx';
  const h = await startHarness({ fx: { ...fx.config, env: { FIXTURE_TOKEN: secret } } });
  const dir = path.join(h.homeDir, 'cache/results');
  try {
    const own = resultId(await h.call('agentic_call', { mcp: 'fx', tool: 'big' }));
    const project = resultId(await h.call('agentic_call', { mcp: 'fx', tool: 'big', cwd: '/tmp/project-a' }));
    const stranger = await h.connect();
    const read = (result: string, cwd?: string) => h.call('agentic_call', { result, select: 'next', ...(cwd ? { cwd } : {}) }, stranger);
    for (const reply of [await read(own), await read(own, '/tmp/project-a'), await read(project), await read(project, '/tmp/b')]) {
      assert.equal(reply.isError, true);
      assert.match(textOf(reply), /was not found/);
    }
    assert.equal(textOf(await read(project, '/tmp/project-a')), '"cursor-1"');
    if (process.platform !== 'win32') {
      for (const f of fs.readdirSync(dir)) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600);
    }

    const leaked = await h.call('agentic_call', { mcp: 'fx', tool: 'leak', maxChars: 200 });
    assert.doesNotMatch(textOf(leaked), /abcdefghijkl/);
    const batch = { calls: [{ mcp: 'fx', tool: 'leak' }, { mcp: 'fx', tool: 'big' }] };
    await h.call('agentic_call', batch);
    for (const f of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, f), 'utf8').includes(secret));

    h.daemon.config.results.maxStoreMb = 3;
    for (let i = 0; i < 5; i++) await h.call('agentic_call', { mcp: 'fx', tool: 'big' });
    const total = fs.readdirSync(dir).reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0);
    assert.ok(total < 3.1 * 1024 * 1024, `${total} bytes kept`);
    h.daemon.config.results.keepHours = 0;
    assert.equal((await h.call('agentic_call', { result: own })).isError, true);

    // A full disk must not cost the result
    fs.rmSync(dir, { recursive: true });
    fs.writeFileSync(dir, 'in the way');
    h.daemon.config.results.keepHours = 1;
    const kept = resultId(await h.call('agentic_call', { mcp: 'fx', tool: 'big' }));
    assert.equal(textOf(await h.call('agentic_call', { result: kept, select: 'next' })), '"cursor-1"');
  } finally {
    await h.stop();
  }
});

// Counterexamples of issue #18: a match inside a string leaf was answered with the container's first 500 chars.
test('C1: searching a truncated JSON array of strings finds the matching entry instead of returning only the array prefix', () => {
  const files = Array.from({ length: 5000 }, (_, i) => `src/module-${String(i).padStart(4, '0')}/index.ts`);
  files[2000] = 'src/module-2000/needle_target_file.ts';
  const kept: McpToolCallResult = { content: [{ type: 'text', text: JSON.stringify({ files }) }] };
  const out = textOf(readKept('r_test', kept, { search: 'needle_target_file' }, BUDGET));
  assert.match(out, /^1 match\(es\)\./);
  assert.ok(out.includes('files[2000]: src/module-2000/needle_target_file.ts'), `expected the matching entry and its path, got:\n${out.slice(0, 600)}`);
  assert.ok(out.length < 1_000, 'only the match, not the list');
});

test('C1: searching a truncated JSON object with a large string field returns a snippet containing the match', () => {
  const log = 'ok line\n'.repeat(3000) + 'FAIL unique_needle_failure_99 at step 7\n' + 'ok line\n'.repeat(3000) + 'later: unique_needle_failure_99 again\n';
  const kept: McpToolCallResult = { content: [{ type: 'text', text: JSON.stringify({ status: 'failed', log }) }] };
  const out = textOf(readKept('r_test', kept, { search: 'unique_needle_failure_99' }, BUDGET));
  assert.match(out, /^2 match\(es\)\./, 'each place it occurs');
  const [first, second] = out.split('\n').slice(1).join('\n').split(/\n(?=log @)/);
  assert.match(first, /^log @24005: …[a-z ]*\n(ok line\n)+FAIL unique_needle_failure_99 at step 7\n(ok line\n)+/);
  assert.match(second, /^log @\d+: …[\s\S]*later: unique_needle_failure_99 again/);
  // The position is where the match starts in the field.
  assert.equal(log.indexOf('unique_needle_failure_99'), 24005);
});

test('C1: search words spread over a record still find the record, and plain text gives offsets', () => {
  const items = Array.from({ length: 300 }, (_, i) => ({ id: i, owner: i === 123 ? 'alice' : 'bob', title: `task ${i}` }));
  const kept: McpToolCallResult = { content: [{ type: 'text', text: JSON.stringify({ items }) }] };
  assert.match(textOf(readKept('r_test', kept, { search: 'alice task' }, BUDGET)), /items\[123\]: \{"id":123,"owner":"alice","title":"task 123"\}/);

  const text = 'x'.repeat(5000) + ' the needle sits here ' + 'y'.repeat(5000);
  const plain = textOf(readKept('r_test', { content: [{ type: 'text', text }] }, { search: 'needle' }, BUDGET));
  assert.match(plain, /^1 match\(es\)\.\noffset 4755: …x+ the needle sits here y+…$/);
});

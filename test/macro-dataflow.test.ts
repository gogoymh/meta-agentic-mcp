import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildAutoMacro, RecentCall, RecentCalls } from '../src/router/auto-macro.js';
import { stepValues } from '../src/router/step-values.js';
import { fakeSecrets } from './helpers/fake-secrets.js';
import { createFixtureMcp, Harness, startHarness, textOf, tool } from './helpers/fixtures.js';

const json = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
type Step = [tool: string, args: Record<string, unknown>, result?: unknown];

/** The macro learned from `rounds`, or the arguments of its steps. */
function learn(rounds: Step[][]) {
  const recent = rounds.flatMap((steps, i) =>
    steps.map(([name, args, result]): RecentCall => ({ sessionId: `s${i}`, mcp: 'm', tool: name, arguments: args, values: stepValues(json(result ?? {})) })),
  );
  const built = buildAutoMacro(rounds.at(-1)!.map(([name]) => `m.${name}`), recent)!;
  return { params: Object.keys(built.macro.parameters), args: built.macro.calls.map((c) => c.arguments) };
}

const TOOLS = ['upload', 'analyze'].map((n) => tool(n, { description: 'Write to the project' }));
const NAME = 'auto:studio-publish';

async function withStudio(run: (h: Harness, round: (n: string) => Promise<void>, produce: (n: string) => void, log: () => string[]) => Promise<void>, publish = tool('publish')) {
  const tools = [...TOOLS, publish];
  const fx = createFixtureMcp({ tools });
  const h = await startHarness({ studio: fx.config });
  const produce = (n: string) =>
    fx.set({ tools, results: { upload: JSON.stringify({ audioId: `audio-${n}`, revision: 7, trace: `trace-only-${n}` }), analyze: JSON.stringify({ report: { id: `report-${n}` }, score: 5 }) } });
  // The log file belongs to the spec that `set` replaces.
  const log = () => fx.log().filter((l) => l.startsWith('start'));
  const round = async (n: string) => {
    produce(n);
    const client = await h.connect();
    const call = (name: string, args: Record<string, unknown>) => h.call('agentic_call', { mcp: 'studio', tool: name, arguments: args }, client);
    await call('upload', { file: `/takes/${n}.wav` });
    await call('analyze', { audio: `audio-${n}` });
    await call('publish', { options: { report: `report-${n}`, format: 'pdf' } });
    client.close();
  };
  try {
    await run(h, round, produce, log);
  } finally {
    await h.stop();
  }
}

test('a value from an earlier result is taken from that step, so only the real input is left to pass', async () => {
  await withStudio(async (h, round, produce, log) => {
    for (const n of ['1111', '2222', '3333']) await round(n);
    const saved = h.daemon.memoryStore.getShortcut(NAME)!.macro!;
    assert.deepEqual(Object.keys(saved.parameters), ['file']);
    assert.deepEqual(saved.calls.map((c) => c.arguments), [
      { file: { $param: 'file' } },
      { audio: { $from: '1', path: 'audioId' } },
      { options: { report: { $from: '2', path: 'report.id' }, format: 'pdf' } },
    ]);

    produce('4444');
    const before = log().length;
    const run = await h.call('agentic_call', { memory: NAME, arguments: { file: '/takes/new.wav' } });
    assert.ok(!run.isError, textOf(run));
    assert.deepEqual(log().slice(before), [
      'start upload {"file":"/takes/new.wav"}',
      'start analyze {"audio":"audio-4444"}',
      'start publish {"options":{"report":"report-4444","format":"pdf"}}',
    ]);

    // Values of results stay in memory.
    const files = fs.readdirSync(h.homeDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
    for (const f of files) {
      const text = fs.readFileSync(path.join(f.parentPath, f.name), 'utf8');
      assert.doesNotMatch(text, /trace-only/, f.name);
    }
  });
});

test('linked steps pass the approval and read-only gates one by one', async () => {
  await withStudio(async (h, round, _produce, log) => {
    for (const n of ['1111', '2222', '3333']) await round(n);
    assert.ok(h.daemon.memoryStore.getShortcut(NAME)?.macro);
    h.daemon.config.security.requireApprovalForDestructive = true;
    const before = log().length;
    const held = JSON.parse(textOf(await h.call('agentic_call', { memory: NAME, arguments: { file: '/x.wav' } }))) as { ok: number; failed: number };
    assert.deepEqual([held.ok, held.failed], [2, 1]);
    assert.equal(log().length, before + 2, 'the destructive step did not run');
    h.daemon.config.security.readOnlyMode = true;
    await h.call('agentic_call', { memory: NAME, arguments: { file: '/x.wav' } });
    assert.equal(log().length, before + 2, 'nothing ran in read-only mode');
  }, tool('publish', { annotations: { destructiveHint: true } }));
});

test('only values that moved together in every run are linked', () => {
  const two = (values: Array<[result: unknown, arg: unknown]>) => learn(values.map(([result, arg]) => [['make', {}, result], ['use', { ref: arg }]]));
  assert.deepEqual(two([[{ id: 'job-aaa' }, 'job-aaa'], [{ id: 'job-bbb' }, 'job-bbb']]).args[1], { ref: { $from: '1', path: 'id' } });
  assert.deepEqual(two([[{ n: 1234567 }, 1234567], [{ n: 7654321 }, 7654321]]).args[1], { ref: { $from: '1', path: 'n' } });
  for (const [why, values] of [
    ['one run took it from elsewhere', [[{ id: 'job-aaa' }, 'job-zzz'], [{ id: 'job-bbb' }, 'job-bbb']]],
    ['another path in one run', [[{ old: 'job-aaa' }, 'job-aaa'], [{ id: 'job-bbb' }, 'job-bbb']]],
    ['short text', [[{ id: 'aaa' }, 'aaa'], [{ id: 'bbb' }, 'bbb']]],
    ['small numbers', [[{ id: 12 }, 12], [{ id: 34 }, 34]]],
    ['a number is not its text', [[{ id: 1234567 }, '1234567'], [{ id: 7654321 }, '7654321']]],
    ['hidden values', [[{ id: 'a [REDACTED]' }, 'a [REDACTED]'], [{ id: 'b [REDACTED]' }, 'b [REDACTED]']]],
  ] as Array<[string, Array<[unknown, unknown]>]>) assert.deepEqual(two(values).args[1], { ref: { $param: 'ref' } }, why);
  // The same in every run: a constant, not a link.
  assert.deepEqual(two([[{ id: 'job-same' }, 'job-same'], [{ id: 'job-same' }, 'job-same']]).args[1], { ref: 'job-same' });
  // A boolean is a parameter even when a result agrees.
  assert.deepEqual(two([[{ ok: true }, true], [{ ok: false }, false]]).args[1], { ref: { $param: 'ref' } });
});

test('of several sources the nearest step wins, then the shortest path; odd keys and plain text work', () => {
  const near = learn(['aaaaaa', 'bbbbbb'].map((v): Step[] => [
    ['one', {}, { id: v }],
    ['two', {}, { deep: { id: v }, 'odd.key': v, list: [{ id: v }] }],
    ['three', {}, { other: 'nothing' }],
    ['use', { ref: v }],
  ]));
  assert.deepEqual(near.args[3], { ref: { $from: '2', path: '["odd.key"]' } });
  assert.deepEqual(near.params, []);

  const text = ['aaaaaa', 'bbbbbb'].flatMap((v, i): RecentCall[] => [
    { sessionId: `s${i}`, mcp: 'm', tool: 'a', arguments: {}, values: stepValues({ content: [{ type: 'text', text: v }] }) },
    { sessionId: `s${i}`, mcp: 'm', tool: 'b', arguments: { ref: v } },
  ]);
  assert.deepEqual(buildAutoMacro(['m.a', 'm.b'], text)!.macro.calls[1].arguments, { ref: { $from: '1' } });
});

test('what is remembered of results is limited: 100 values a call, 200 characters each, 2 MB together', () => {
  const wide = stepValues(json({ items: Array.from({ length: 500 }, (_, i) => ({ id: `item-${i}-long` })), top: 'top-level-id', long: 'x'.repeat(201), secret: 'a [REDACTED]', no: 5 }));
  assert.equal(wide.size, 100);
  assert.ok(wide.has('top'), 'the shortest paths are kept');
  assert.ok(!wide.has('long') && !wide.has('secret') && !wide.has('no'));

  const recent = new RecentCalls();
  const big = () => stepValues(json({ items: Array.from({ length: 100 }, (_, i) => `${i}-${'y'.repeat(190)}`) }));
  for (let i = 0; i < 100; i++) recent.push({ sessionId: 's', mcp: 'm', tool: 't', arguments: {}, values: big() });
  assert.equal(recent.list().length, 100, 'the calls stay');
  assert.ok(recent.valueBytes() <= 2 * 1024 * 1024 && recent.valueBytes() > 1024 * 1024);
  assert.equal(recent.list()[0].values, undefined, 'the oldest values go first');
  assert.ok(recent.list().at(-1)!.values);
});

test('a credential in a result is neither remembered nor linked', async () => {
  const tools = [tool('login'), tool('use')];
  const fx = createFixtureMcp({ tools });
  const h = await startHarness({ s: fx.config });
  try {
    for (const n of ['1', '2', '3']) {
      const token = fakeSecrets.githubClassic().slice(0, -1) + n;
      fx.set({ tools, results: { login: JSON.stringify({ value: token }) } });
      const client = await h.connect();
      await h.call('agentic_call', { mcp: 's', tool: 'login' }, client);
      await h.call('agentic_call', { mcp: 's', tool: 'use', arguments: { n: `run-${n}-x` } }, client);
    }
    const { recentCalls } = h.daemon as unknown as { recentCalls: RecentCalls };
    assert.equal(recentCalls.list().length, 6);
    for (const c of recentCalls.list()) assert.equal(c.tool === 'login' ? c.values!.size : 0, 0);
  } finally {
    await h.stop();
  }
});

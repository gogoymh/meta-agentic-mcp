import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { McpToolCallResult } from '../src/index.js';
import { parseUntil } from '../src/router/until.js';
import { USAGE } from '../src/cli/main.js';
import { createFixtureMcp, Fixture, Harness, startHarness, textOf, tool } from './helpers/fixtures.js';
import { createHome, runCommand, until } from './helpers/sessions.js';

const TOOLS = [tool('get_state'), tool('echo'), tool('sleep'), tool('fail'), tool('start_build', { description: 'Write: start a build' })];
const POLL = { intervalMs: 500 };

async function withHub(run: (h: Harness, fx: Fixture, state: (value: unknown) => void, polls: (n?: number) => Promise<number>) => Promise<void>) {
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ ci: fx.config });
  const state = (value: unknown) => fx.set({ tools: TOOLS, results: { get_state: JSON.stringify(value) } });
  const count = () => fx.log().filter((l) => l.startsWith('end get_state')).length;
  /** The number of polls so far, after waiting for at least `n`. */
  const polls = async (n = 0) => {
    await until(`${n} polls`, () => count() >= n);
    return count();
  };
  state({ status: 'running' });
  try {
    await run(h, fx, state, polls);
  } finally {
    await h.stop();
  }
}

const lines = (h: Harness, toolName = 'get_state') => h.daemon.auditLogger.query({ event: 'tool_call', limit: 1000 }).filter((e) => e.toolName === toolName);

test('one call polls a read tool until the condition holds: one audit line, one call learned', async () => {
  await withHub(async (h, _fx, state, polls) => {
    const waiting = h.call('agentic_call', { mcp: 'ci', tool: 'get_state', until: { path: 'status', in: ['done', 'failed'], ...POLL } });
    await polls(2);
    state({ status: 'done', url: 'x' });
    const reply = await waiting;
    assert.equal(textOf(reply), '{"status":"done","url":"x"}');
    const attempts = (reply._meta?.until as { attempts: number }).attempts;
    assert.equal(attempts, await polls());
    assert.ok(attempts >= 3);
    const log = lines(h);
    assert.equal(log.length, 1);
    assert.deepEqual([log[0].status, log[0].details], ['ok', { attempts }]);
    assert.equal((h.daemon as unknown as { recentCalls: { list(): unknown[] } }).recentCalls.list().length, 1);
  });
});

test('equals, notEquals and exists compare like `when`; a path that finds nothing is no answer', async () => {
  await withHub(async (h, _fx, state) => {
    const run = (condition: Record<string, unknown>) =>
      h.call('agentic_call', { mcp: 'ci', tool: 'get_state', until: { ...condition, ...POLL, timeoutMs: 300 } });
    state({ status: 'done', n: 0, error: null });
    for (const met of [{ path: 'n', equals: 0 }, { path: 'status', notEquals: 'running' }, { path: 'status', exists: true }, { path: 'error', exists: false }, { path: 'gone', exists: false }, { equals: { status: 'done', n: 0, error: null } }]) {
      assert.ok(!(await run(met)).isError, JSON.stringify(met));
    }
    for (const unmet of [{ path: 'n', equals: '0' }, { path: 'statsu', notEquals: 'running' }, { path: 'error', exists: true }]) {
      assert.equal((await run(unmet)).isError, true, JSON.stringify(unmet));
    }
  });
});

test('a timeout is an error with the last result and the number of attempts', async () => {
  await withHub(async (h) => {
    const reply = await h.call('agentic_call', { mcp: 'ci', tool: 'get_state', until: { path: 'status', equals: 'done', ...POLL, timeoutMs: 700 } });
    assert.equal(reply.isError, true);
    const { attempts, timedOut } = reply._meta?.until as { attempts: number; timedOut: boolean };
    assert.equal(timedOut, true);
    assert.match(textOf(reply), new RegExp(`on "status" was not met after ${attempts} attempt\\(s\\)`));
    assert.match(textOf(reply), /\{"status":"running"\}/);
    const log = lines(h);
    assert.equal(log.length, 1);
    assert.deepEqual([log[0].status, log[0].errorKind, log[0].details], ['error', 'timeout', { attempts }]);

    // A poll that hangs does not outlast the limit.
    const started = Date.now();
    const slow = await h.call('agentic_call', { mcp: 'ci', tool: 'sleep', arguments: { ms: 60_000 }, until: { equals: 'slept', timeoutMs: 300 } });
    assert.match(textOf(slow), /No attempt finished in time/);
    assert.ok(Date.now() - started < 20_000);
  });
});

test('an error of the tool ends the wait at once', async () => {
  await withHub(async (h, fx) => {
    const reply = await h.call('agentic_call', { mcp: 'ci', tool: 'fail', arguments: { message: 'no such build' }, until: { path: 'status', equals: 'done' } });
    assert.equal(reply.isError, true);
    assert.match(textOf(reply), /no such build/);
    assert.equal(fx.log().filter((l) => l.startsWith('start fail')).length, 1);
    assert.deepEqual(lines(h, 'fail').map((e) => [e.status, e.details]), [['error', { attempts: 1 }]]);
  });
});

test('tools that are not read-only are refused before anything runs, alone and as a batch step', async () => {
  await withHub(async (h, fx) => {
    const condition = { path: 'status', equals: 'done' };
    const single = await h.call('agentic_call', { mcp: 'ci', tool: 'start_build', until: condition });
    assert.equal(single.isError, true);
    assert.match(textOf(single), /read tools only\. ci\.start_build is a write tool/);
    const batch = await h.call('agentic_call', { mode: 'sequential', calls: [{ mcp: 'ci', tool: 'echo' }, { mcp: 'ci', tool: 'start_build', until: condition }] });
    assert.match(textOf(batch), /read tools only/);
    const background = await h.call('agentic_call', { mcp: 'ci', tool: 'start_build', until: condition, background: true });
    assert.match(textOf(background), /read tools only/);
    for (const [bad, why] of [
      [{ path: 'status' }, /needs one of/],
      [{ path: 'a[', equals: 1 }, /Cannot read the path/],
      [{ equal: 1 }, /unknown property "equal"/],
      [{ in: [] }, /list of values/],
      ['done', /must be an object/],
    ] as const) {
      assert.match(textOf(await h.call('agentic_call', { mcp: 'ci', tool: 'get_state', until: bad })), why);
      assert.match(textOf(await h.call('agentic_call', { calls: [{ mcp: 'ci', tool: 'get_state', until: bad }] })), why);
    }
    assert.deepEqual(fx.log(), []);
  });
});

test('a batch step waits, and later steps see what it waited for', async () => {
  await withHub(async (h, fx, state, polls) => {
    const running = h.call('agentic_call', {
      mode: 'sequential',
      calls: [
        { mcp: 'ci', tool: 'start_build' },
        { id: 'wait', mcp: 'ci', tool: 'get_state', until: { path: 'status', notEquals: 'running', ...POLL } },
        { mcp: 'ci', tool: 'echo', arguments: { url: { $from: 'wait', path: 'url' } } },
      ],
    });
    await polls(1);
    state({ status: 'done', url: 'https://ci.test/1' });
    const summary = JSON.parse(textOf(await running)) as { ok: number };
    assert.equal(summary.ok, 3);
    assert.ok(fx.log().includes('start echo {"url":"https://ci.test/1"}'));
  });
});

test('cancelling stops the polling, in the foreground and as a background job', async () => {
  await withHub(async (h, _fx, state, polls) => {
    const args = { mcp: 'ci', tool: 'get_state', until: { path: 'status', equals: 'done', ...POLL } };
    const job = await h.call('agentic_call', { ...args, background: true });
    const id = String(job._meta?.jobId);
    await polls(1);
    const cancelled = await h.call('agentic_call', { job: id, cancel: true, waitMs: 5_000 });
    assert.equal(cancelled._meta?.jobState, 'cancelled', textOf(cancelled));
    await until('the audit line', () => lines(h).length === 1);
    assert.equal(lines(h)[0].status, 'cancelled');

    const client = await h.connect();
    const before = await polls();
    void h.call('agentic_call', args, client).catch(() => undefined);
    await polls(before + 1);
    client.close();
    await until('the audit line of the closed session', () => lines(h).length === 2);
    assert.equal(lines(h)[1].status, 'cancelled');

    const again = await h.call('agentic_call', { ...args, background: true });
    state({ status: 'done' });
    let done: McpToolCallResult = again;
    while (done._meta?.jobState === 'running') done = await h.call('agentic_call', { job: String(again._meta?.jobId), waitMs: 1_000 });
    assert.equal(textOf(done), '{"status":"done"}');
  });
});

test('durations have defaults and limits', () => {
  const spec = (extra: object) => {
    const { intervalMs, timeoutMs } = parseUntil({ exists: true, ...extra });
    return [intervalMs, timeoutMs];
  };
  assert.deepEqual(spec({}), [2_000, 120_000]);
  assert.deepEqual(spec({ intervalMs: 1, timeoutMs: 86_400_000 }), [500, 600_000]);
  assert.throws(() => spec({ timeoutMs: -1 }), /positive number/);
});

test('CLI: --calls-json sends a batch from an argument or stdin, --until-json waits', async (t) => {
  const fx = createFixtureMcp({ tools: TOOLS, results: { get_state: '{"status":"done"}' } });
  const home = createHome(t, { ci: fx.config });
  const calls = [
    { id: 's', mcp: 'ci', tool: 'get_state' },
    { mcp: 'ci', tool: 'echo', arguments: { was: { $from: 's', path: 'status' } } },
  ];
  const cli = (argv: string[], input?: string) => runCommand(home, ['call', ...argv], { input });
  const inline = await cli(['--calls-json', JSON.stringify(calls), '--mode', 'sequential']);
  assert.equal(inline.code, 0, inline.stderr);
  const first = JSON.parse(inline.stdout) as { mode: string; steps: Array<{ text: string }> };
  assert.equal(first.mode, 'sequential');
  assert.equal(first.steps[1].text, '{"tool":"echo","args":{"was":"done"}}');
  const piped = await cli(['--calls-json', '-', '--concurrency', '2'], JSON.stringify([...calls, { mcp: 'ci', tool: 'fail' }]));
  assert.equal(piped.code, 1, 'a step that failed is no success');
  const second = JSON.parse(piped.stdout) as { mode: string; ok: number; failed: number };
  assert.deepEqual([second.mode, second.ok, second.failed], ['parallel', 2, 1]);
  assert.match(piped.stderr, /2 step\(s\) succeeded, 1 failed/);

  const waited = await cli(['ci', 'get_state', '--until-json', '{"path":"status","equals":"done"}']);
  assert.deepEqual([waited.code, waited.stdout, waited.stderr], [0, '{"status":"done"}\n', '']);
  const timedOut = await cli(['ci', 'get_state', '--until-json', '{"path":"status","equals":"never","timeoutMs":200}']);
  assert.deepEqual([timedOut.code, timedOut.stdout], [1, '']);
  assert.match(timedOut.stderr, /was not met after 1 attempt/);

  const before = fx.log().length;
  for (const bad of [
    ['--calls-json', '{"mcp":"ci"}'],
    ['--calls-json', '[oops'],
    ['--calls-json', '[]'],
    ['ci', 'echo', '--calls-json', '[]'],
    ['--calls-json', '[]', '--until-json', '{}'],
    ['--calls-json', JSON.stringify(calls), '--mode', 'random'],
    ['--calls-json', JSON.stringify(calls), '--concurrency', 'x'],
    ['ci', 'echo', '--mode', 'parallel'],
    ['ci', 'echo', '--until-json', '{oops'],
  ]) {
    const r = await cli(bad);
    assert.equal(r.code, 1, bad.join(' '));
    assert.equal(r.stdout, '', bad.join(' '));
    assert.notEqual(r.stderr, '', bad.join(' '));
  }
  assert.equal(fx.log().length, before);
  assert.match(USAGE, /--calls-json/);
  assert.match(USAGE, /--until-json/);
  const readme = fs.readFileSync(path.resolve(import.meta.dirname, '../../README.md'), 'utf8');
  assert.match(readme, /--calls-json/);
  assert.match(readme, /--until-json/);
});

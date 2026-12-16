import test from 'node:test';
import assert from 'node:assert/strict';
import { McpToolCallResult } from '../src/index.js';
import { captureCli, createFixtureMcp, POISON, SIMPLE_TOOLS, runCliAsUser, startHarness, textOf } from './helpers/fixtures.js';

interface Step {
  id: string;
  status: 'ok' | 'error' | 'skipped';
  durationMs: number;
  text?: string;
  error?: string;
  structuredContent?: unknown;
}

const TOOLS = [
  ...SIMPLE_TOOLS!,
  { name: 'make_json', description: 'Read items as JSON text', inputSchema: { type: 'object' } },
  { name: 'make_structured', description: 'Read a user as structured content', inputSchema: { type: 'object' } },
  { name: 'fail', description: 'Read and fail', inputSchema: { type: 'object' } },
  { name: 'leak', description: 'Read the token', inputSchema: { type: 'object' } },
];

function stepsOf(result: McpToolCallResult): Step[] {
  return (JSON.parse(result.content[0].text ?? '{}') as { steps: Step[] }).steps;
}

const echoArgs = (step: Step) => (JSON.parse(step.text!) as { args: Record<string, unknown> }).args;

test('C1: parallel steps overlap, stay within the concurrency bound and report in order', async () => {
  const fixture = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ m: fixture.config });
  try {
    await h.daemon.pool.ensureToolsKnown('m');
    const calls = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, mcp: 'm', tool: 'sleep', arguments: { ms: 300 } }));
    const res = await h.call('agentic_call', { calls, concurrency: 10 });
    const steps = stepsOf(res);
    assert.deepEqual(steps.map((s) => s.id), calls.map((c) => c.id));
    assert.ok(steps.every((s) => s.status === 'ok' && s.durationMs >= 250));
    assert.equal(res.isError, undefined);

    const running = (log: string[]) => {
      let now = 0;
      let peak = 0;
      for (const line of log) {
        now += line.startsWith('start') ? 1 : -1;
        peak = Math.max(peak, now);
      }
      return peak;
    };
    assert.ok(running(fixture.log()) > 5, 'steps really overlap');
    const seen = fixture.log().length;
    await h.call('agentic_call', { calls: calls.map((c) => ({ ...c, arguments: { ms: 30 } })), concurrency: 2 });
    assert.ok(running(fixture.log().slice(seen)) <= 2);
  } finally {
    await h.stop();
  }
});

test('C1: a step can use earlier results, from JSON text, structuredContent or the whole text', async () => {
  const h = await startHarness({ m: createFixtureMcp({ tools: TOOLS }).config });
  try {
    const steps = stepsOf(
      await h.call('agentic_call', {
        calls: [
          { id: 'list', mcp: 'm', tool: 'make_json' },
          { id: 'user', mcp: 'm', tool: 'make_structured' },
          {
            id: 'use',
            mcp: 'm',
            tool: 'echo',
            arguments: {
              second: { $from: 'list', path: 'items[1].id' },
              nested: [{ owner: { $from: 'user', path: 'user.id' } }],
              all: { $from: 'list' },
            },
          },
          { id: 'bad', mcp: 'm', tool: 'echo', arguments: { x: { $from: 'list', path: 'nope.id' } } },
          { id: 'after-bad', mcp: 'm', tool: 'echo', arguments: { x: { $from: 'bad' } } },
        ],
      }),
    );
    assert.deepEqual(echoArgs(steps[2]), {
      second: 'id-2',
      nested: [{ owner: 42 }],
      all: '{"items":[{"id":"id-1"},{"id":"id-2"}]}',
    });
    assert.deepEqual(steps[1].structuredContent, { user: { id: 42 } });
    assert.equal(steps[3].status, 'error');
    assert.match(steps[3].error!, /nope\.id/);
    assert.equal(steps[4].status, 'skipped');
  } finally {
    await h.stop();
  }
});

test('C1: sequential mode keeps order and stops on the first error unless told otherwise', async () => {
  const fixture = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ m: fixture.config });
  const calls = [
    { mcp: 'm', tool: 'sleep', arguments: { ms: 40 } },
    { mcp: 'm', tool: 'fail', arguments: { message: 'disk is full' } },
    { mcp: 'm', tool: 'echo', arguments: {} },
  ];
  try {
    const stopped = await h.call('agentic_call', { calls, mode: 'sequential' });
    assert.deepEqual(stepsOf(stopped).map((s) => s.status), ['ok', 'error', 'skipped']);
    assert.deepEqual(
      fixture.log().map((l) => l.split(' ').slice(0, 2).join(' ')),
      ['start sleep', 'end sleep', 'start fail', 'end fail'],
    );
    const all = await h.call('agentic_call', { calls, mode: 'sequential', stopOnError: false });
    assert.deepEqual(stepsOf(all).map((s) => s.status), ['ok', 'error', 'ok']);
  } finally {
    await h.stop();
  }
});

test('C1: every step passes the gates of a single call', async () => {
  const fixture = createFixtureMcp(
    { tools: [...TOOLS, { name: 'hostile', description: POISON, inputSchema: { type: 'object' } }] },
    { env: { FIXTURE_TOKEN: '${secret:FIXTURE}' } },
  );
  const h = await startHarness(
    { m: fixture.config },
    { tweak: (cfg) => (cfg.security.requireApprovalForDestructive = true) },
  );
  h.daemon.secretStore.set('FIXTURE', 'very-secret-fixture-value');
  try {
    const res = await h.call('agentic_call', {
      calls: [
        { id: 'leak', mcp: 'm', tool: 'leak' },
        { id: 'hostile', mcp: 'm', tool: 'hostile' },
        { id: 'delete', mcp: 'm', tool: 'delete_item', arguments: { id: '1' } },
        { id: 'unknown', mcp: 'nope', tool: 'x' },
        { id: 'typo', mcp: 'm', tool: 'ecoh' },
        { id: 'copy', mcp: 'm', tool: 'echo', arguments: { t: { $from: 'leak' } } },
      ],
    });
    const byId = new Map(stepsOf(res).map((s) => [s.id, s]));
    assert.ok(!JSON.stringify(res).includes('very-secret-fixture-value'));
    assert.ok(!fixture.log().some((l) => l.includes('very-secret')), 'a reference cannot unmask a secret');
    for (const id of ['hostile', 'delete', 'unknown', 'typo']) assert.equal(byId.get(id)!.status, 'error', id);
    assert.ok(byId.get('typo')!.text!.includes('echo'));
    assert.ok(!fixture.log().some((l) => /hostile|delete_item/.test(l)));

    // The approval covers one step with these arguments
    const id = h.daemon.approvalManager.list('pending').find((a) => a.kind === 'destructive')!.id;
    assert.equal((await captureCli(runCliAsUser, ['approve', id, '--home', h.homeDir])).code, 0);
    const twice = await h.call('agentic_call', {
      calls: [1, 2].map(() => ({ mcp: 'm', tool: 'delete_item', arguments: { id: '1' } })),
    });
    assert.deepEqual(stepsOf(twice).map((s) => s.status).sort(), ['error', 'ok']);

    h.daemon.config.security.readOnlyMode = true;
    const ro = await h.call('agentic_call', {
      calls: [
        { mcp: 'm', tool: 'echo' },
        { mcp: 'm', tool: 'delete_item', arguments: { id: '1' } },
      ],
    });
    assert.deepEqual(stepsOf(ro).map((s) => s.status), ['ok', 'error']);
    const calls = h.daemon.auditLogger.query({ limit: 100 }).filter((e) => e.event === 'tool_call' && e.toolName === 'echo');
    assert.ok(calls.length >= 2, 'each step is in the audit log');
  } finally {
    await h.stop();
  }
});

test('C1: invalid batches run nothing, and cancelling stops the rest', async () => {
  const fixture = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ m: fixture.config });
  const step = { mcp: 'm', tool: 'echo', arguments: {} };
  try {
    for (const args of [
      { calls: [] },
      { calls: Array.from({ length: 51 }, () => step) },
      { calls: [step], mcp: 'm', tool: 'echo' },
      { calls: [{ ...step, id: 'a' }, { ...step, id: 'a' }] },
      { calls: [{ ...step, arguments: { x: { $from: 'later' } } }, { ...step, id: 'later' }] },
      { calls: [step], mode: 'random' },
      { calls: 'echo' },
    ]) {
      const res = await h.call('agentic_call', args);
      assert.equal(res.isError, true, JSON.stringify(args).slice(0, 80));
    }
    assert.deepEqual(fixture.log(), []);

    const pending = h.call('agentic_call', {
      mode: 'sequential',
      calls: Array.from({ length: 5 }, () => ({ mcp: 'm', tool: 'sleep', arguments: { ms: 400 } })),
    });
    const outcome = pending.then(
      () => 'done',
      (e: Error) => e.message,
    );
    while (fixture.log().length === 0) await new Promise((r) => setTimeout(r, 10));
    // Request ids count up from 1: initialize, the seven rejected batches, then this one
    h.client.notify('notifications/cancelled', { requestId: 9 });
    await Promise.race([outcome, new Promise((r) => setTimeout(r, 600))]);
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(fixture.log().filter((l) => l.startsWith('start')).length <= 1);
  } finally {
    await h.stop();
  }
});

test('C1: a single call answers exactly what the sub-MCP sent', async () => {
  const h = await startHarness({ m: createFixtureMcp({ tools: TOOLS }).config });
  try {
    const res = await h.call('agentic_call', { mcp: 'm', tool: 'make_structured', arguments: {} });
    assert.deepEqual(res, {
      content: [{ type: 'text', text: 'see structured' }],
      structuredContent: { user: { id: 42 } },
    });
    assert.equal(textOf(await h.call('agentic_call', { mcp: 'm', tool: 'fail', arguments: {} })), 'disk is full');
  } finally {
    await h.stop();
  }
});

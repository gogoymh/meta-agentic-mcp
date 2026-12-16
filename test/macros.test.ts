import test from 'node:test';
import assert from 'node:assert/strict';
import { McpToolCallResult } from '../src/index.js';
import { createFixtureMcp, Harness, startHarness, textOf, tool } from './helpers/fixtures.js';

const write = (name: string) => tool(name, { description: 'Write to the project' });
const STUDIO = [
  'project_create',
  'track_manage',
  'track_set_constraints',
  'notes_edit',
  'render_and_listen',
  'export_deliverables',
].map(write);
const TOOLS = [...STUDIO, tool('make_json'), tool('fail'), tool('delete_item', { description: 'Delete an item permanently' })];

/** The sequence found five times in a real audit log. */
const sixteenSteps = (project: string) => {
  const step = (name: string, args: Record<string, unknown>) => ({ mcp: 'studio', tool: name, arguments: { project, ...args } });
  const three = (name: string) => [1, 2, 3].map((n) => step(name, { track: `${project}/track-${n}` }));
  return [
    step('project_create', { bpm: 120 }),
    ...three('track_manage'),
    ...three('track_set_constraints'),
    ...three('notes_edit'),
    ...three('render_and_listen'),
    ...three('export_deliverables'),
  ];
};

async function withStudio(
  run: (h: Harness, log: () => string[]) => Promise<void>,
  options: Parameters<typeof startHarness>[1] = {},
): Promise<void> {
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ studio: fx.config }, options);
  try {
    await run(h, () => fx.log().filter((l) => l.startsWith('start')));
  } finally {
    await h.stop();
  }
}

const summary = (r: McpToolCallResult) =>
  JSON.parse(textOf(r)) as { ok: number; failed: number; skipped: number; steps: Array<{ status: string; text?: string }> };

test('D1: sixteen round trips become one: run it once as a batch, save it, run it with other values', async () => {
  await withStudio(async (h, log) => {
    const first = await h.call('agentic_call', { calls: sixteenSteps('demo'), mode: 'sequential' });
    assert.equal(summary(first).ok, 16);
    const saved = await h.call('agentic_manage', {
      action: 'remember',
      memoryName: 'produce',
      fromLast: true,
      replace: { project: 'demo', bpm: 120 },
      parameters: { bpm: { default: 90, description: 'Tempo' } },
    });
    assert.ok(!saved.isError, textOf(saved));
    assert.match(textOf(saved), /16/);
    assert.match(textOf(saved), /project \(required\)/);

    const before = log().length;
    const run = await h.call('agentic_call', { memory: 'produce', arguments: { project: 'song {2}' } });
    assert.equal(summary(run).ok, 16);
    const ran = log().slice(before);
    const expected = sixteenSteps('song {2}').map((s) => `start ${s.tool} ${JSON.stringify(s.arguments)}`);
    expected[0] = expected[0].replace('120', '90');
    assert.deepEqual(ran, expected, 'the same calls in the same order, with the new values');
    assert.match(textOf(await h.call('agentic_status', {})), /produce → macro of 16 steps/);

    // Single-tool shortcuts are as before
    await h.call('agentic_manage', { action: 'remember', memoryName: 'one', mcp: 'studio', tool: 'notes_edit', arguments: { a: 1 } });
    assert.match(textOf(await h.call('agentic_call', { memory: 'one', arguments: { b: 2 } })), /"a":1,"b":2/);
  });
});

test('D1: wrong parameters stop it before the first step, and say which ones it takes', async () => {
  await withStudio(async (h, log) => {
    const remember = (args: Record<string, unknown>) => h.call('agentic_manage', { action: 'remember', memoryName: 'm', ...args });
    const calls = [
      { id: 'list', mcp: 'studio', tool: 'make_json' },
      {
        mcp: 'studio',
        tool: 'notes_edit',
        arguments: {
          id: { $from: 'list', path: 'items[1].id' },
          file: { $template: 'out/{take}-{{raw}}.wav' },
          options: { $param: 'options' },
        },
      },
    ];
    assert.ok(!(await remember({ calls, parameters: { options: { default: { loud: true } } } })).isError);
    const wrong = await h.call('agentic_call', { memory: 'm', arguments: { tkae: 1 } });
    assert.equal(wrong.isError, true);
    assert.match(textOf(wrong), /not started\. Missing: take\. Unknown: tkae\. Parameters: take \(required\), options = \{"loud":true\}/);
    assert.deepEqual(log(), []);
    const right = summary(await h.call('agentic_call', { memory: 'm', arguments: { take: 7 } }));
    const { args } = JSON.parse(right.steps[1].text!) as { args: unknown };
    assert.deepEqual(args, { id: 'id-2', file: 'out/7-{raw}.wav', options: { loud: true } });

    for (const [args, reason] of [
      [{ calls: [{ mcp: 'studio', tool: 'notes_edit', arguments: { a: { $from: 'later' } } }] }, /not an earlier step/],
      [{ calls, parameters: { nope: {} } }, /No step uses the parameter\(s\): nope/],
      [{ calls: [{ mcp: 'studio', tool: 'notes_edit', arguments: { key: 'sk-abcdefghijklmnopqrstuvwxyz' } }] }, /secret/],
      [{ calls: [{ memory: 'm' }] }, /cannot run another one/],
      [{ fromLast: true }, /has not run a batch/],
    ] as const) {
      const refused = await remember(args as Record<string, unknown>);
      assert.equal(refused.isError, true);
      assert.match(textOf(refused), reason);
    }
    const nested = await h.call('agentic_call', { calls: [{ memory: 'm' }] });
    assert.match(textOf(nested), /is a macro; call it on its own/);
  });
});

test('D1: every step passes the gates of a single call', async () => {
  await withStudio(
    async (h, log) => {
      const save = (memoryName: string, calls: unknown[], extra = {}) =>
        h.call('agentic_manage', { action: 'remember', memoryName, calls, mode: 'sequential', ...extra });
      await save('clean', [
        { mcp: 'studio', tool: 'delete_item', arguments: { id: 1 } },
        { mcp: 'studio', tool: 'notes_edit' },
      ]);
      const held = summary(await h.call('agentic_call', { memory: 'clean' }));
      assert.deepEqual([held.ok, held.failed, held.skipped], [0, 1, 1]);
      assert.deepEqual(log(), [], 'the destructive step waits for the user');
      assert.equal(h.daemon.approvalManager.list('pending').length, 1);

      h.daemon.config.security.readOnlyMode = true;
      await save('edit', [{ mcp: 'studio', tool: 'notes_edit' }, { mcp: 'studio', tool: 'make_json' }], { mode: 'parallel' });
      const readOnly = summary(await h.call('agentic_call', { memory: 'edit' }));
      assert.deepEqual([readOnly.ok, readOnly.failed], [1, 1]);
      assert.equal(log().length, 1);

      const audit = h.daemon.auditLogger.query({ limit: 50 }).filter((e) => e.event === 'tool_call' && e.toolName === 'make_json');
      assert.equal(audit.length, 1, 'steps are in the audit log');
    },
    {
      tweak: (c) => {
        c.security.requireApprovalForDestructive = true;
      },
    },
  );
});

test('D1: status suggests a macro for a sequence that keeps coming back, with tool names only', async () => {
  await withStudio(async (h) => {
    const suggestion = async () => /repeated (\d+)×: .*/.exec(textOf(await h.call('agentic_status', {})));
    for (let i = 0; i < 4; i++) {
      const client = await h.connect();
      // The number of edits differs from run to run
      for (const s of sixteenSteps(`private-${i}`).filter((_, n) => n !== 2 || i % 2 === 0)) {
        await h.call('agentic_call', s, client);
      }
      client.close();
    }
    const found = await suggestion();
    assert.ok(found);
    assert.equal(found[1], '4');
    assert.match(found[0], /studio\.project_create → studio\.track_manage → .* → studio\.export_deliverables/);
    assert.doesNotMatch(found[0], /private/);
    const saved = await h.call('agentic_manage', { action: 'remember', memoryName: 'p', calls: sixteenSteps('x'), mode: 'sequential' });
    assert.ok(!saved.isError);
    assert.equal(await suggestion(), null, 'nothing to suggest once it is saved');
  });
});

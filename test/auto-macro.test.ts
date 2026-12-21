import test from 'node:test';
import assert from 'node:assert/strict';
import { FeatureShortcutMemory, McpToolCallResult } from '../src/index.js';
import { autoMacroToEvict, buildAutoMacro, MAX_AUTO_MACROS, RecentCall } from '../src/router/auto-macro.js';
import { createFixtureMcp, Harness, startHarness, textOf, tool } from './helpers/fixtures.js';

const write = (name: string) => tool(name, { description: 'Write to the project' });
const TOOLS = [
  ...['project_create', 'track_manage', 'notes_edit', 'export_deliverables'].map(write),
  tool('delete_take', { description: 'Delete a take permanently' }),
];
const NAME = 'auto:studio-export_deliverables';

/** One round as an agent makes it, call by call. The number of track edits differs between rounds. */
async function round(h: Harness, project: string, tracks: number, extra: Array<[string, Record<string, unknown>]> = []) {
  const client = await h.connect();
  const replies: McpToolCallResult[] = [];
  const call = async (name: string, args: Record<string, unknown>) =>
    replies.push(await h.call('agentic_call', { mcp: 'studio', tool: name, arguments: args }, client));
  await call('project_create', { project, bpm: 120 });
  for (let t = 1; t <= tracks; t++) await call('track_manage', { project, track: `${project}/track-${t}` });
  await call('notes_edit', { project, notes: 'C D E' });
  for (const [name, args] of extra) await call(name, { project, ...args });
  await call('export_deliverables', { project, format: 'wav' });
  client.close();
  return replies;
}

async function withStudio(run: (h: Harness, log: () => string[]) => Promise<void>): Promise<void> {
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ studio: fx.config });
  try {
    await run(h, () => fx.log().filter((l) => l.startsWith('start')));
  } finally {
    await h.stop();
  }
}

test('the third round saves an auto macro, says so, and one call then runs every step with new values', async () => {
  await withStudio(async (h, log) => {
    const first = await round(h, 'alpha', 2);
    const second = await round(h, 'beta', 3);
    for (const r of [...first, ...second]) assert.doesNotMatch(textOf(r), /saved as macro/);
    assert.equal(h.daemon.memoryStore.getShortcut(NAME), undefined);
    const third = await round(h, 'gamma', 2);
    const last = third.at(-1)!;
    assert.match(textOf(last), new RegExp(`ran 3× \\(4 tools\\)\\. It is saved as macro "${NAME}"`));
    assert.equal(last._meta?.autoMacro, NAME);
    const saved = h.daemon.memoryStore.getShortcut(NAME);
    assert.ok(saved?.macro);
    assert.deepEqual(Object.keys(saved.macro.parameters), ['project'], 'only what changed between rounds');
    assert.equal(saved.macro.mode, 'sequential');

    // Visible in status and in the hub instructions
    const status = textOf(await h.call('agentic_status', {}));
    assert.match(status, new RegExp(`Saved as macro ${NAME}: one call does it`));
    assert.doesNotMatch(status, /gamma|alpha/);
    const instructions = (h.daemon as unknown as { hubInstructions(): string }).hubInstructions();
    assert.match(instructions, new RegExp(`Macros \\(agentic_call with memory=NAME.*${NAME} \\(project \\(required\\)\\)`));

    // One call, the same steps in the same order with the new value
    const before = log().length;
    const run = await h.call('agentic_call', { memory: NAME, arguments: { project: 'delta' } });
    const summary = JSON.parse(textOf(run)) as { ok: number };
    assert.equal(summary.ok, 5);
    assert.deepEqual(log().slice(before), [
      'start project_create {"project":"delta","bpm":120}',
      'start track_manage {"project":"delta","track":"delta/track-1"}',
      'start track_manage {"project":"delta","track":"delta/track-2"}',
      'start notes_edit {"project":"delta","notes":"C D E"}',
      'start export_deliverables {"project":"delta","format":"wav"}',
    ]);
    // A fourth round does not save it again
    await round(h, 'epsilon', 1);
    assert.deepEqual(h.daemon.memoryStore.listShortcuts().filter((s) => s.name.startsWith('auto:')).map((s) => [s.name, JSON.stringify(s.macro?.calls.map((c) => c.tool))]), [[NAME, '["project_create","track_manage","track_manage","notes_edit","export_deliverables"]']]);
  });
});

test('the steps of an auto macro pass the read-only and approval gates', async () => {
  await withStudio(async (h, log) => {
    for (const p of ['a1', 'b2', 'c3']) await round(h, p, 1, [['delete_take', { take: 1 }]]);
    assert.ok(h.daemon.memoryStore.getShortcut(NAME)?.macro);

    h.daemon.config.security.requireApprovalForDestructive = true;
    const before = log().length;
    const held = JSON.parse(textOf(await h.call('agentic_call', { memory: NAME, arguments: { project: 'x' } }))) as {
      ok: number;
      failed: number;
      skipped: number;
    };
    assert.deepEqual([held.ok, held.failed, held.skipped], [3, 1, 1], 'stops at the destructive step');
    assert.ok(!log().slice(before).some((l) => l.startsWith('start delete_take')));
    assert.equal(h.daemon.approvalManager.list('pending').length, 1);

    h.daemon.config.security.requireApprovalForDestructive = false;
    h.daemon.config.security.readOnlyMode = true;
    const readOnly = JSON.parse(textOf(await h.call('agentic_call', { memory: NAME, arguments: { project: 'y' } }))) as {
      ok: number;
    };
    assert.equal(readOnly.ok, 0);
    assert.equal(log().length, before + 3, 'nothing ran in read-only mode');
  });
});

test('arguments that change become parameters, and at most twenty auto macros are kept', () => {
  const call = (sessionId: string, tool: string, args: Record<string, unknown>): RecentCall => ({ sessionId, mcp: 'm', tool, arguments: args });
  const recent = ['s1', 's2'].flatMap((s, i) => [
    call(s, 'open', { id: `doc-${i}`, mode: 'fast' }),
    call(s, 'edit', { id: `doc-${i}`, at: `doc-${i}/p1`, n: i + 1 }),
    call(s, 'save', { id: `doc-${i}` }),
  ]);
  const built = buildAutoMacro(['m.open', 'm.edit', 'm.save'], recent);
  assert.ok(built);
  assert.equal(built.baseName, 'auto:m-save');
  assert.deepEqual(Object.keys(built.macro.parameters).sort(), ['id', 'n']);
  assert.deepEqual(built.macro.calls[1].arguments, { id: { $param: 'id' }, at: { $template: '{id}/p1' }, n: { $param: 'n' } });
  assert.equal(buildAutoMacro(['m.open', 'm.edit', 'm.save'], recent.slice(0, 3)), undefined, 'one run says nothing about what changes');

  const shortcut = (name: string, lastUsedAt: string): FeatureShortcutMemory => ({
    name,
    mcpName: '',
    toolName: '',
    arguments: {},
    triggers: [],
    macro: { calls: [], parameters: {} },
    hits: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastUsedAt,
  });
  const autos = Array.from({ length: MAX_AUTO_MACROS }, (_, i) =>
    shortcut(`auto:m-t${i}`, `2026-02-${String(28 - i).padStart(2, '0')}T00:00:00.000Z`),
  );
  assert.equal(MAX_AUTO_MACROS, 20);
  assert.equal(autoMacroToEvict(autos.slice(0, 19)), undefined);
  assert.equal(autoMacroToEvict([shortcut('mine', '2020-01-01T00:00:00.000Z'), ...autos]), 'auto:m-t19', 'the least recently used auto macro, never a saved one');
});

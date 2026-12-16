import test from 'node:test';
import assert from 'node:assert/strict';
import { McpToolDefinition } from '../src/index.js';
import { createTempDir } from './helpers/test-utils.js';
import { createFixtureMcp, SIMPLE_TOOLS, startHarness, textOf } from './helpers/fixtures.js';

const VERBS = ['get', 'list', 'search', 'create', 'update', 'delete', 'send', 'export'];
const NOUNS = ['calendar_event', 'repository_issue', 'design_component', 'customer_record', 'browser_session'];

/** 157 tools in 5 MCPs with descriptions and schemas as long as real ones. */
function realisticCatalog(): Record<string, McpToolDefinition[]> {
  const perMcp = [40, 38, 31, 28, 20];
  return Object.fromEntries(
    perMcp.map((count, m) => [
      `service-${m + 1}`,
      Array.from({ length: count }, (_, i) => ({
        name: `${VERBS[i % VERBS.length]}_${NOUNS[(i + m) % NOUNS.length]}_${i}`,
        description:
          `${VERBS[i % VERBS.length]} a ${NOUNS[(i + m) % NOUNS.length].replace('_', ' ')} in the workspace. ` +
          'Use this when the user asks about it by name or id. Returns a JSON document with every field. '.repeat(4),
        inputSchema: {
          type: 'object',
          properties: Object.fromEntries(
            ['workspace', 'id', 'filter', 'limit', 'cursor', 'fields'].map((p) => [
              p,
              { type: p === 'limit' ? 'number' : 'string', description: `The ${p} of the request, as shown in the app. `.repeat(3) },
            ]),
          ),
          required: ['workspace'],
        },
      })),
    ]),
  );
}

test('B1: the default status reply stays under 10,000 characters for 5 MCPs and 157 tools', async () => {
  const catalog = realisticCatalog();
  const homeDir = createTempDir('mam-status-');
  const mcps = Object.fromEntries(
    Object.entries(catalog).map(([name, tools]) => [name, createFixtureMcp({ tools: tools as never }).config]),
  );
  const h = await startHarness(mcps, { daemon: { homeDir } });
  try {
    for (const name of Object.keys(catalog)) await h.daemon.pool.ensureToolsKnown(name);
    for (const [name, tools] of Object.entries(catalog)) {
      for (const t of tools.slice(0, 12)) h.daemon.memoryStore.recordToolUsage(name, t.name, { durationMs: 1234 });
    }
    for (let i = 0; i < 12; i++) {
      h.daemon.memoryStore.saveShortcut({
        name: `shortcut ${i}`,
        mcpName: 'service-1',
        toolName: catalog['service-1'][i].name,
        arguments: { workspace: 'w'.repeat(300) },
        triggers: [`trigger ${i}`],
      });
    }
    const before = h.daemon.auditLogger.query({ limit: 500 }).length;
    const res = await h.call('agentic_status', {});
    const size = JSON.stringify(res).length;
    assert.ok(size <= 10_000, `reply is ${size} characters`);
    const text = textOf(res);
    for (const [name, tools] of Object.entries(catalog)) {
      assert.ok(text.includes(name));
      for (const t of tools) assert.ok(text.includes(t.name), `${t.name} is listed`);
    }
    assert.equal((res.structuredContent as { recentLogs?: unknown }).recentLogs, undefined, 'logs are off by default');
    await h.call('agentic_status', {});
    assert.equal(h.daemon.auditLogger.query({ limit: 500 }).length, before, 'looking does not write log lines');

    // More on request
    const full = await h.call('agentic_status', { mcp: 'service-1', detail: 'full' });
    assert.ok(JSON.stringify(full).includes('inputSchema'));
    const logs = await h.call('agentic_status', { includeLogs: true });
    assert.ok(Array.isArray((logs.structuredContent as { recentLogs?: unknown }).recentLogs));
  } finally {
    await h.stop();
  }
});

test('B1: the ceiling also holds for a far larger catalog', async () => {
  const tools = Array.from({ length: 900 }, (_, i) => ({ name: `get_some_long_resource_name_${i}`, description: 'x' }));
  const h = await startHarness({ big: createFixtureMcp({ tools }).config });
  try {
    await h.daemon.pool.ensureToolsKnown('big');
    const res = await h.call('agentic_status', {});
    assert.ok(JSON.stringify(res).length <= 10_000);
    assert.match(textOf(res), /more\)/);
  } finally {
    await h.stop();
  }
});

test('B2: one tool returns its full schema, words find tools across MCPs, also in Korean', async () => {
  const catalog = realisticCatalog();
  const h = await startHarness(
    Object.fromEntries(
      Object.entries(catalog).map(([name, tools]) => [name, createFixtureMcp({ tools: tools as never }).config]),
    ),
  );
  try {
    for (const name of Object.keys(catalog)) await h.daemon.pool.ensureToolsKnown(name);
    const target = catalog['service-2'][3];
    const one = await h.call('agentic_status', { mcp: 'service-2', tool: target.name });
    const shown = JSON.parse(textOf(one)) as { inputSchema: unknown; description: string };
    assert.deepEqual(shown.inputSchema, target.inputSchema);
    assert.equal(shown.description, target.description);

    for (const query of ['delete calendar event', '캘린더 일정 삭제해줘']) {
      const found = await h.call('agentic_status', { query });
      const matches = (found.structuredContent as { matches: Array<{ mcp: string; tool: string }> }).matches;
      assert.match(matches[0].tool, /^delete_calendar_event/, `${query} -> ${matches[0].tool}`);
      assert.ok(new Set(matches.map((m) => m.mcp)).size > 1, 'searches every MCP');
      assert.ok(textOf(found).includes('workspace*: string'), 'arguments are visible');
      assert.ok(JSON.stringify(found).length < 10_000);
    }

    const typo = await h.call('agentic_status', { mcp: 'service-2', tool: target.name.replace('_', '-') });
    assert.equal(typo.isError, true);
    assert.ok(textOf(typo).includes(target.name));

    // The path is written where agents read it
    const { tools } = (await h.client.request('tools/list')) as { tools: McpToolDefinition[] };
    assert.equal(tools.length, 4);
    const status = tools.find((t) => t.name === 'agentic_status')!;
    const call = tools.find((t) => t.name === 'agentic_call')!;
    assert.ok(status.description!.includes('`tool`') && status.description!.includes('`query`'));
    assert.ok(call.description!.includes('agentic_status'));
  } finally {
    await h.stop();
  }
});

test('B2: asking for a tool of an MCP that was never listed starts it', async () => {
  const h = await startHarness({ m: createFixtureMcp({ tools: SIMPLE_TOOLS }).config });
  try {
    const res = await h.call('agentic_status', { mcp: 'm', tool: 'delete_item' });
    assert.deepEqual((JSON.parse(textOf(res)) as { inputSchema: { required: string[] } }).inputSchema.required, ['id']);
  } finally {
    await h.stop();
  }
});

test('B3: argument and unknown-tool failures carry the repair information, others do not', async () => {
  const wide = {
    name: 'wide',
    description: 'Read with a huge schema',
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(
        Array.from({ length: 400 }, (_, i) => [`field_${i}`, { type: 'string', description: 'long text '.repeat(20) }]),
      ),
      required: ['field_0'],
    },
  };
  const fixture = createFixtureMcp({
    tools: [
      ...SIMPLE_TOOLS!,
      wide,
      { name: 'fail', description: 'Read and fail', inputSchema: { type: 'object', properties: { message: { type: 'string' } } } },
    ],
  });
  const h = await startHarness({ m: fixture.config });
  const call = (tool: string, args: Record<string, unknown>) =>
    h.call('agentic_call', { mcp: 'm', tool, arguments: args });
  try {
    const missing = await call('delete_item', {});
    assert.equal(missing.isError, true);
    assert.ok(textOf(missing).includes('"required":["id"]') && textOf(missing).includes('Item id'));

    const asResult = await call('fail', { message: 'Invalid arguments: message must be one of a, b' });
    assert.ok(textOf(asResult).startsWith('Invalid arguments') && textOf(asResult).includes('"properties"'));

    const typo = await call('delete_itme', { id: '1' });
    assert.equal(typo.isError, true);
    assert.ok(textOf(typo).includes('delete_item'));

    const bounded = await call('wide', {});
    assert.ok(textOf(bounded).includes('field_0') && textOf(bounded).length < 5_000);

    const unrelated = await call('fail', { message: 'disk is full' });
    assert.equal(textOf(unrelated), 'disk is full');

    // The hub does not judge arguments itself: what the sub-MCP accepts goes through
    const extra = await call('echo', { anything: [1] });
    assert.deepEqual(JSON.parse(textOf(extra)), { tool: 'echo', args: { anything: [1] } });
  } finally {
    await h.stop();
  }
});

test('A8: arguments of past calls never show up in status', async () => {
  const h = await startHarness({ m: createFixtureMcp({ tools: SIMPLE_TOOLS }).config });
  try {
    await h.call('agentic_call', { mcp: 'm', tool: 'echo', arguments: { customer: 'ACME-private-project' } });
    h.daemon.memoryStore.saveShortcut({
      name: 's',
      mcpName: 'm',
      toolName: 'echo',
      arguments: { customer: 'ACME-private-project' },
      triggers: ['s'],
    });
    for (const args of [{}, { detail: 'full' }, { includeMemory: true }, { includeMemory: true, detail: 'full', mcp: 'm' }]) {
      const res = JSON.stringify(await h.call('agentic_status', args));
      assert.ok(!res.includes('ACME-private-project'), JSON.stringify(args));
      assert.ok(!res.includes('lastArgs'));
    }
  } finally {
    await h.stop();
  }
});

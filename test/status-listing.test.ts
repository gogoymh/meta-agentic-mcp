import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AgenticDaemon, McpToolCallResult } from '../src/index.js';
import { connectTestClient, createTempDir, getMockStdioScriptPath } from './helpers/test-utils.js';

interface StatusMcpEntry {
  name?: string;
  state: string;
  activeInstances: number;
  toolsSource: 'live' | 'cache' | 'none';
  tools: Array<{ name: string; risk: string }>;
}

test('agentic_status lists sub-MCP names and cached tools for idle MCPs without leaking secrets', async () => {
  const homeDir = createTempDir('agentic-status-list-');
  const mockScript = getMockStdioScriptPath();
  const HEADER_SECRET = 'Bearer sk-status-header-secret-9999999';
  const ENV_SECRET = 'env-status-secret-value-8888888';

  // Hand-written config.json without `name` fields, exactly like a real ~/.agentic-mcp/config.json.
  fs.mkdirSync(path.join(homeDir, 'cache'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, 'config.json'),
    JSON.stringify({
      mcps: {
        'drawing-mcp': {
          transport: 'stdio',
          command: process.execPath,
          args: [mockScript, '--version', '1.0.0'],
          env: { DRAWING_TOKEN: ENV_SECRET },
          enabled: true,
          sessionMode: 'shared',
        },
        'git-ontology-agent': {
          transport: 'stdio',
          command: process.execPath,
          args: [mockScript, '--version', '1.0.0'],
          enabled: true,
          sessionMode: 'shared',
        },
        'auto-ontology': {
          transport: 'http',
          url: 'http://127.0.0.1:9/mcp',
          headers: { Authorization: HEADER_SECRET },
          enabled: true,
          sessionMode: 'shared',
        },
      },
    }),
    'utf8',
  );
  // Previously persisted tool list for the idle remote MCP (unreachable URL proves it is not contacted).
  fs.writeFileSync(
    path.join(homeDir, 'cache', 'tools-cache.json'),
    JSON.stringify({
      'auto-ontology': {
        mcpName: 'auto-ontology',
        schemaHash: 'seeded',
        updatedAt: '2026-12-01T00:00:00.000Z',
        tools: [{ name: 'ontology_query', description: 'Query the ontology' }],
        riskLabels: { ontology_query: 'read' },
      },
    }),
    'utf8',
  );

  const daemon = new AgenticDaemon({ homeDir, useKeychain: false });
  await daemon.start();
  try {
    const client = await connectTestClient(daemon.getSocketPath());
    const getStatus = async () => {
      const res = (await client.request('tools/call', {
        name: 'agentic_status',
        arguments: { detail: 'tools', includeLogs: true, includeMemory: false },
      })) as McpToolCallResult;
      const text = res.content[0].text ?? '';
      const mcps = (res.structuredContent as { mcps: StatusMcpEntry[] }).mcps;
      return { text, byName: new Map(mcps.map((m) => [m.name, m])), mcps };
    };

    // 1. Every entry carries its config key as `name`; nothing is spawned to answer status.
    const first = await getStatus();
    assert.deepEqual(
      first.mcps.map((m) => m.name).sort(),
      ['auto-ontology', 'drawing-mcp', 'git-ontology-agent'],
    );
    assert.equal(daemon.pool.getStatusSnapshots().length, 0, 'agentic_status must not spawn idle MCPs');

    // 2. Idle MCP with a persisted cache returns its last known tools marked as cached.
    const remote = first.byName.get('auto-ontology')!;
    assert.equal(remote.state, 'idle');
    assert.equal(remote.toolsSource, 'cache');
    assert.deepEqual(remote.tools.map((t) => t.name), ['ontology_query']);
    assert.equal(remote.tools[0].risk, 'read');
    const neverListed = first.byName.get('git-ontology-agent')!;
    assert.equal(neverListed.toolsSource, 'none');
    assert.deepEqual(neverListed.tools, []);

    // Once tools are listed they are live while running, persisted, and served from cache after idling.
    const call = (await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'drawing-mcp', tool: 'read_info', arguments: {} },
    })) as McpToolCallResult;
    assert.equal(call.isError, undefined);
    const live = (await getStatus()).byName.get('drawing-mcp')!;
    assert.equal(live.toolsSource, 'live');
    assert.ok(live.tools.some((t) => t.name === 'read_info'));
    const persisted = JSON.parse(fs.readFileSync(path.join(homeDir, 'cache', 'tools-cache.json'), 'utf8'));
    assert.ok(persisted['drawing-mcp'], 'tool list must be persisted under the config key');

    await daemon.pool.stopMcp('drawing-mcp');
    assert.equal(daemon.pool.getStatusSnapshots().length, 0);
    const idled = (await getStatus()).byName.get('drawing-mcp')!;
    assert.equal(idled.state, 'idle');
    assert.equal(idled.toolsSource, 'cache');
    assert.ok(idled.tools.some((t) => t.name === 'read_info'));

    // 3. No header or env secrets anywhere in the status output.
    const final = await getStatus();
    for (const secret of [HEADER_SECRET, 'sk-status-header-secret-9999999', ENV_SECRET]) {
      assert.ok(!final.text.includes(secret), `status output must not contain secret ${secret}`);
    }
    for (const m of final.mcps as unknown as Array<Record<string, unknown>>) {
      assert.equal(m.headers, undefined);
      assert.equal(m.env, undefined);
    }

    client.close();
  } finally {
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

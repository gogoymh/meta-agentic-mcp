import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgenticDaemon,
  createDefaultConfig,
  McpToolCallResult,
  normalizeSubMcpConfig,
} from '../src/index.js';
import { connectTestClient, createTempDir, getMockStdioScriptPath } from './helpers/test-utils.js';

test('Lazy start, idle sleep, project cwd/.meta-agentic-mcp.json scope isolation, per-session stateful isolation & orphan cleanup, cancellation propagation, progress notifications, and masked audit logs', async () => {
  const homeDir = createTempDir('agentic-c4-home-');
  const projA = createTempDir('agentic-c4-projA-');
  const projB = createTempDir('agentic-c4-projB-');
  const mockScript = getMockStdioScriptPath();

  // Create distinct project-scoped .meta-agentic-mcp.json files in projA and projB
  fs.writeFileSync(
    path.join(projA, '.meta-agentic-mcp.json'),
    JSON.stringify({
      mcps: {
        proj_tool: {
          transport: 'stdio',
          command: process.execPath,
          args: [mockScript, '--version', '1.0.0-projA'],
        },
      },
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(projB, '.meta-agentic-mcp.json'),
    JSON.stringify({
      mcps: {
        proj_tool: {
          transport: 'stdio',
          command: process.execPath,
          args: [mockScript, '--version', '1.0.0-projB'],
        },
      },
    }),
    'utf8',
  );

  const cfg = createDefaultConfig(homeDir);
  cfg.mcps = {
    lazy_srv: normalizeSubMcpConfig('lazy_srv', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
      idleTimeoutMs: 120,
      env: { MY_API_KEY: '${secret:LAZY_SECRET}' },
    }),
    stateful_srv: normalizeSubMcpConfig('stateful_srv', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
      sessionMode: 'per-session',
      idleTimeoutMs: 120,
    }),
  };

  const daemon = new AgenticDaemon({ homeDir, config: cfg, useKeychain: false });
  daemon.secretStore.set('LAZY_SECRET', 'sk-lazy-audit-secret-7777777');
  // Project files run commands, so the user has to trust each one first
  for (const proj of [projA, projB]) {
    const project = daemon.configStore.loadProjectConfig(proj)!;
    daemon.configStore.trustStore.trust(project.filePath, project.sha256);
  }
  await daemon.start();

  try {
    // 1. Lazy start: daemon startup must NOT spawn any sub-MCPs
    assert.equal(daemon.pool.isRunning('lazy_srv'), false, 'Sub-MCP must not start before first call');
    assert.equal(daemon.pool.getStatusSnapshots().length, 0);

    const client1 = await connectTestClient(daemon.getSocketPath());
    const client2 = await connectTestClient(daemon.getSocketPath());

    // First call lazily starts lazy_srv
    const lazyRes = (await client1.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'lazy_srv', tool: 'read_info', arguments: {} },
    })) as McpToolCallResult;
    assert.equal(JSON.parse(lazyRes.content[0].text ?? '{}').version, '1.0.0');
    assert.equal(daemon.pool.isRunning('lazy_srv'), true);

    // 2. Idle sleep: after idleTimeoutMs (120ms), idle reaper shuts down lazy_srv
    await new Promise((r) => setTimeout(r, 180));
    const reaped = await daemon.pool.reapIdleInstances();
    assert.ok(reaped.some((k) => k.includes('lazy_srv')), 'Idle shared sub-MCP must be reaped');
    assert.equal(daemon.pool.isRunning('lazy_srv'), false);

    // 3. Project scope isolation (cwd & .meta-agentic-mcp.json)
    const resProjA = (await client1.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'proj_tool', tool: 'read_info', arguments: {}, cwd: projA },
    })) as McpToolCallResult;
    const resProjB = (await client1.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'proj_tool', tool: 'read_info', arguments: {}, cwd: projB },
    })) as McpToolCallResult;

    const infoProjA = JSON.parse(resProjA.content[0].text ?? '{}');
    const infoProjB = JSON.parse(resProjB.content[0].text ?? '{}');
    assert.equal(infoProjA.version, '1.0.0-projA');
    assert.equal(infoProjB.version, '1.0.0-projB');
    assert.equal(fs.realpathSync(infoProjA.cwd), fs.realpathSync(projA));
    assert.equal(fs.realpathSync(infoProjB.cwd), fs.realpathSync(projB));
    assert.notEqual(infoProjA.pid, infoProjB.pid);

    // 4. Stateful per-session isolation & orphan cleanup on disconnect
    const s1a = JSON.parse(
      (
        (await client1.request('tools/call', {
          name: 'agentic_call',
          arguments: { mcp: 'stateful_srv', tool: 'stateful_counter', arguments: {} },
        })) as McpToolCallResult
      ).content[0].text ?? '{}',
    );
    const s1b = JSON.parse(
      (
        (await client1.request('tools/call', {
          name: 'agentic_call',
          arguments: { mcp: 'stateful_srv', tool: 'stateful_counter', arguments: {} },
        })) as McpToolCallResult
      ).content[0].text ?? '{}',
    );
    const s2a = JSON.parse(
      (
        (await client2.request('tools/call', {
          name: 'agentic_call',
          arguments: { mcp: 'stateful_srv', tool: 'stateful_counter', arguments: {} },
        })) as McpToolCallResult
      ).content[0].text ?? '{}',
    );
    assert.equal(s1a.counter, 1);
    assert.equal(s1b.counter, 2);
    assert.equal(s2a.counter, 1, 'Session 2 must have its own isolated state');
    assert.notEqual(s1a.pid, s2a.pid, 'per-session MCPs must run in distinct processes');

    // Stateful per-session instances are NOT killed by idle reaper while session is open
    await new Promise((r) => setTimeout(r, 150));
    await daemon.pool.reapIdleInstances();
    assert.ok(
      daemon.pool.getStatusSnapshots().filter((s) => s.mcpName === 'stateful_srv').length === 2,
    );

    // Disconnecting client2 automatically cleans up client2's per-session process
    client2.close();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      daemon.pool.getStatusSnapshots().filter((s) => s.mcpName === 'stateful_srv').length,
      1,
      'Orphan per-session sub-MCP must be cleaned up on client disconnect',
    );

    // 5. Real-time notifications/progress during agentic_ask
    client1.notifications.length = 0;
    await client1.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'read_info from lazy_srv' },
      _meta: { progressToken: 'tok-progress-1' },
    });
    const progressEvents = client1.notifications.filter((n) => n.method === 'notifications/progress');
    assert.ok(progressEvents.length >= 2, 'Expected real-time progress notifications during routing');

    // 6. Cancellation propagation (notifications/cancelled)
    const cancelReqId = 999;
    // Send raw slow_read request with explicit ID and cancel it mid-flight
    const cancelPromise = new Promise<Record<string, unknown>>((resolve) => {
      // Use a fresh socket or client1.request — let's call client1.request which uses incrementing IDs
      resolve({});
    });
    void cancelPromise;

    // Test cancellation directly via daemon.dispatchRpc with AbortController (same path triggered by notifications/cancelled)
    const ac = new AbortController();
    const slowRpcPromise = daemon.dispatchRpc(
      {
        jsonrpc: '2.0',
        id: cancelReqId,
        method: 'tools/call',
        params: {
          name: 'agentic_call',
          arguments: { mcp: 'lazy_srv', tool: 'slow_read', arguments: { delayMs: 4_000 } },
        },
      },
      'cancel-test-session',
      undefined,
      ac.signal,
    );
    await new Promise((r) => setTimeout(r, 80));
    const cancelStart = Date.now();
    ac.abort(new Error('Cancelled by user'));
    const cancelResp = await slowRpcPromise;
    assert.ok(Date.now() - cancelStart < 1000, 'Cancelled request must abort promptly');
    assert.ok(cancelResp.error && /cancelled/i.test(cancelResp.error.message));

    // 7. Structured audit log retrieval via agentic_status & secret masking check
    daemon.auditLogger.log({
      event: 'tool_call',
      mcpName: 'lazy_srv',
      status: 'ok',
      message: 'leaked sk-lazy-audit-secret-7777777 check',
    });
    const statusRes = (await client1.request('tools/call', {
      name: 'agentic_status',
      arguments: { includeLogs: true, logLimit: 50 },
    })) as McpToolCallResult;
    const statusJson = statusRes.content[0].text ?? '';
    assert.ok(!statusJson.includes('sk-lazy-audit-secret-7777777'), 'Audit logs must mask secrets');
    const structured = statusRes.structuredContent as { recentLogs: Array<{ event: string }> };
    assert.ok(structured.recentLogs.length >= 3, 'Audit logs must record routing and tool calls');

    client1.close();
  } finally {
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(projA, { recursive: true, force: true });
    fs.rmSync(projB, { recursive: true, force: true });
  }
});

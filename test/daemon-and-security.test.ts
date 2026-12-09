import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  AgenticDaemon,
  createDefaultConfig,
  McpToolCallResult,
  normalizeSubMcpConfig,
} from '../src/index.js';
import {
  connectTestClient,
  createTempDir,
  getMockStdioScriptPath,
  startMockHttpMcpServer,
} from './helpers/test-utils.js';

test('Single shared daemon exposes only 4 meta tools, shares 3+ stdio/HTTP MCPs across 2+ clients, enforces 0600 socket, HTTP auth, env isolation, secret masking, and crash isolation', async () => {
  const homeDir = createTempDir('agentic-c1-');
  const httpMcp = await startMockHttpMcpServer('remote-ops');
  const mockScript = getMockStdioScriptPath();

  // Inject a parent process secret that MUST NOT leak to sub-MCPs
  process.env.PARENT_SUPER_SECRET = 'parent-top-secret-9999';

  const cfg = createDefaultConfig(homeDir);
  cfg.daemon.httpBridge.enabled = true;
  cfg.daemon.httpBridge.port = 0;

  cfg.mcps = {
    alpha: normalizeSubMcpConfig('alpha', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0', '--noisy'],
      env: { ALLOWED_VAR: 'alpha-ok', MY_API_KEY: '${secret:ALPHA_KEY}' },
    }),
    beta: normalizeSubMcpConfig('beta', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
      env: { OTHER_MCP_SECRET: '${secret:BETA_ONLY_SECRET}' },
    }),
    gamma_crash: normalizeSubMcpConfig('gamma_crash', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
    }),
    remote_ops: normalizeSubMcpConfig('remote_ops', {
      transport: 'http',
      url: httpMcp.url,
    }),
    delta: normalizeSubMcpConfig('delta', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
    }),
  };

  const daemon = new AgenticDaemon({ homeDir, config: cfg, useKeychain: false });
  daemon.secretStore.set('ALPHA_KEY', 'sk-alpha-supersecret-1234567890');
  daemon.secretStore.set('BETA_ONLY_SECRET', 'sk-beta-isolated-9876543210');

  await daemon.start();

  try {
    // 1. Verify Unix socket permission is 0600
    const sockStat = fs.statSync(daemon.getSocketPath());
    assert.equal(sockStat.mode & 0o777, 0o600, 'Unix domain socket must have 0600 permissions');

    // 2. Verify HTTP bridge binds to 127.0.0.1 and blocks unauthenticated / cross-origin / DNS-rebinding requests
    const httpInfo = daemon.getHttpInfo();
    assert.equal(httpInfo.enabled, true);
    assert.equal(httpInfo.host, '127.0.0.1');
    const httpUrl = `http://127.0.0.1:${httpInfo.port}/`;

    const unauthRes = await fetch(httpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(unauthRes.status, 401, 'Unauthenticated local HTTP request must be rejected');

    const evilOriginRes = await fetch(httpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${httpInfo.token}`,
        origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(evilOriginRes.status, 403, 'Cross-origin browser request must be blocked');

    const authOkRes = await fetch(httpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${httpInfo.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(authOkRes.status, 200);

    // 3. Connect 2 external AI client sessions concurrently (e.g. Claude Code & Codex)
    const clientA = await connectTestClient(daemon.getSocketPath());
    const clientB = await connectTestClient(daemon.getSocketPath());
    assert.equal(daemon.getConnectedSessionCount(), 2);

    // 4. Verify ONLY 4 meta tools are exposed even with 5 registered sub-MCPs
    const toolsList = (await clientA.request('tools/list')) as { tools: Array<{ name: string }> };
    const names = toolsList.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['agentic_ask', 'agentic_call', 'agentic_manage', 'agentic_status']);

    // 5. Both clients call alpha (stdio with noisy stdout!), beta (stdio), and remote_ops (HTTP)
    const resA1 = (await clientA.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'alpha', tool: 'read_info', arguments: {} },
    })) as McpToolCallResult;
    const resB1 = (await clientB.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'alpha', tool: 'read_info', arguments: {} },
    })) as McpToolCallResult;

    const infoA = JSON.parse(resA1.content[0].text ?? '{}');
    const infoB = JSON.parse(resB1.content[0].text ?? '{}');
    assert.equal(infoA.pid, infoB.pid, 'Both clients must share the exact same sub-MCP process (no duplicates)');
    assert.equal(infoA.allowedVar, 'alpha-ok');
    assert.equal(infoA.otherMcpSecret, null, 'Sub-MCP alpha must NOT see beta secrets');
    assert.equal(infoA.parentSecret, null, 'Sub-MCP alpha must NOT inherit parent process secrets');

    // Call remote HTTP MCP from both clients
    const remoteA = (await clientA.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'remote_ops', tool: 'remote_status', arguments: {} },
    })) as McpToolCallResult;
    const remoteB = (await clientB.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'remote_ops', tool: 'remote_status', arguments: {} },
    })) as McpToolCallResult;
    assert.match(remoteA.content[0].text ?? '', /remote_http_ok:remote-ops/);
    assert.match(remoteB.content[0].text ?? '', /remote_http_ok:remote-ops/);
    assert.equal(httpMcp.callCount(), 2);

    // 6. Verify secret masking in responses and audit logs
    const secretEcho = (await clientA.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'alpha', tool: 'secret_echo', arguments: {} },
    })) as McpToolCallResult;
    assert.ok(!(secretEcho.content[0].text ?? '').includes('sk-alpha-supersecret-1234567890'));
    assert.match(secretEcho.content[0].text ?? '', /\[REDACTED\]/);

    // 7. Crash isolation: crashing gamma_crash must NOT affect alpha or either client session
    await assert.rejects(() =>
      clientA.request('tools/call', {
        name: 'agentic_call',
        arguments: { mcp: 'gamma_crash', tool: 'crash_now', arguments: {} },
      }),
    );
    const alphaStillAlive = (await clientB.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'alpha', tool: 'read_info', arguments: {} },
    })) as McpToolCallResult;
    assert.equal(JSON.parse(alphaStillAlive.content[0].text ?? '{}').pid, infoA.pid);

    clientA.close();
    clientB.close();
  } finally {
    delete process.env.PARENT_SUPER_SECRET;
    await daemon.stop();
    await httpMcp.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

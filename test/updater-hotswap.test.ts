import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import {
  AgenticDaemon,
  createDefaultConfig,
  McpToolCallResult,
  normalizeSubMcpConfig,
  PackageReleaseInfo,
  StdioBridge,
  SubMcpConfig,
  VersionResolver,
} from '../src/index.js';
import { connectTestClient, createTempDir, getMockStdioScriptPath } from './helpers/test-utils.js';

test('Auto-updater hot-swaps without restarting session, defers while in-flight, respects opt-out/pinning/grace-period, rolls back on broken version, gates major/rug-pull updates, and self-update reconnects bridge', async () => {
  const homeDir = createTempDir('agentic-c3-');
  const mockScript = getMockStdioScriptPath();

  const releaseMap: Record<string, PackageReleaseInfo> = {};
  const mockResolver: VersionResolver = {
    async resolveLatest(mcp: SubMcpConfig): Promise<PackageReleaseInfo | null> {
      return releaseMap[mcp.name] ?? null;
    },
  };

  const cfg = createDefaultConfig(homeDir);
  cfg.mcps = {
    auto_srv: normalizeSubMcpConfig('auto_srv', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
      autoUpdate: true,
      currentVersion: '1.0.0',
      packageSpec: { manager: 'npm', name: '@test/auto-srv', version: '1.0.0' },
    }),
    pinned_srv: normalizeSubMcpConfig('pinned_srv', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
      autoUpdate: true,
      pinnedVersion: '1.0.0',
      currentVersion: '1.0.0',
      packageSpec: { manager: 'npm', name: '@test/pinned-srv', version: '1.0.0' },
    }),
    manual_srv: normalizeSubMcpConfig('manual_srv', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
      autoUpdate: false,
      currentVersion: '1.0.0',
      packageSpec: { manager: 'npm', name: '@test/manual-srv', version: '1.0.0' },
    }),
    grace_srv: normalizeSubMcpConfig('grace_srv', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
      autoUpdate: true,
      stabilityGraceHours: 24,
      currentVersion: '1.0.0',
      packageSpec: { manager: 'npm', name: '@test/grace-srv', version: '1.0.0' },
    }),
  };

  const daemon = new AgenticDaemon({
    homeDir,
    config: cfg,
    versionResolver: mockResolver,
    useKeychain: false,
  });
  await daemon.start();

  try {
    const client = await connectTestClient(daemon.getSocketPath());

    // Initial call on auto_srv v1.0.0
    const v1Res = (await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'auto_srv', tool: 'read_info', arguments: {} },
    })) as McpToolCallResult;
    assert.equal(JSON.parse(v1Res.content[0].text ?? '{}').version, '1.0.0');

    // 1. In-flight protection: start a slow_read (350ms) and trigger update to 1.1.0 concurrently
    releaseMap.auto_srv = {
      version: '1.1.0',
      nextCommand: process.execPath,
      nextArgs: [mockScript, '--version', '1.1.0'],
    };

    const slowPromise = client.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'auto_srv', tool: 'slow_read', arguments: { delayMs: 350 } },
    }) as Promise<McpToolCallResult>;

    // Wait briefly so slow_read is definitely in-flight
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(daemon.pool.getInFlightCount('auto_srv'), 1);

    const updatePromise = daemon.updater.checkAndUpdate('auto_srv', { maxWaitIdleMs: 5_000 });
    const [slowResult, updateOutcome] = await Promise.all([slowPromise, updatePromise]);

    // In-flight request MUST have finished cleanly on v1.0.0 before swap happened!
    assert.match(slowResult.content[0].text ?? '', /version 1\.0\.0/);
    assert.equal(updateOutcome.status, 'updated');
    assert.equal(updateOutcome.toVersion, '1.1.0');

    // Same external session (no restart!) now immediately executes v1.1.0!
    const v11Res = (await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'auto_srv', tool: 'read_info', arguments: {} },
    })) as McpToolCallResult;
    assert.equal(JSON.parse(v11Res.content[0].text ?? '{}').version, '1.1.0');

    // Verify tools/list_changed notification was emitted to the active session
    assert.ok(
      client.notifications.some((n) => n.method === 'notifications/tools/list_changed'),
      'Expected notifications/tools/list_changed after hot-swap',
    );

    // 2. Pinned & autoUpdate:false MCPs must NOT update
    releaseMap.pinned_srv = {
      version: '1.5.0',
      nextCommand: process.execPath,
      nextArgs: [mockScript, '--version', '1.5.0'],
    };
    releaseMap.manual_srv = {
      version: '1.5.0',
      nextCommand: process.execPath,
      nextArgs: [mockScript, '--version', '1.5.0'],
    };
    assert.equal((await daemon.updater.checkAndUpdate('pinned_srv')).status, 'skipped_pinned');
    assert.equal((await daemon.updater.checkAndUpdate('manual_srv')).status, 'skipped_disabled');

    // 3. Stability grace period (24h): brand-new release published 1 hour ago is skipped
    releaseMap.grace_srv = {
      version: '1.0.1',
      publishedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      nextCommand: process.execPath,
      nextArgs: [mockScript, '--version', '1.0.1'],
    };
    assert.equal((await daemon.updater.checkAndUpdate('grace_srv')).status, 'skipped_grace_period');

    // 4. Broken new version triggers automatic rollback + bad-version skip cooldown
    releaseMap.auto_srv = {
      version: '1.2.0',
      nextCommand: process.execPath,
      nextArgs: [mockScript, '--version', '1.2.0', '--fail-init'],
    };
    const brokenOutcome = await daemon.updater.checkAndUpdate('auto_srv');
    assert.equal(brokenOutcome.status, 'rolled_back');

    // Confirm previous v1.1.0 is still serving requests normally!
    const stillV11 = (await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'auto_srv', tool: 'read_info', arguments: {} },
    })) as McpToolCallResult;
    assert.equal(JSON.parse(stillV11.content[0].text ?? '{}').version, '1.1.0');

    // Second check skips the known-bad version 1.2.0
    const skippedBad = await daemon.updater.checkAndUpdate('auto_srv');
    assert.equal(skippedBad.status, 'skipped_bad_version');

    // 5. Rug-pull schema change (adds destructive/poisoned tool) held for user approval
    releaseMap.auto_srv = {
      version: '1.3.0',
      nextCommand: process.execPath,
      nextArgs: [mockScript, '--version', '1.3.0', '--rug-pull'],
    };
    const rugPullOutcome = await daemon.updater.checkAndUpdate('auto_srv');
    assert.equal(rugPullOutcome.status, 'approval_required');
    assert.equal(rugPullOutcome.approval?.kind, 'rug_pull');

    // 6. Major version bump (1.1.0 -> 2.0.0) held for user approval
    releaseMap.auto_srv = {
      version: '2.0.0',
      nextCommand: process.execPath,
      nextArgs: [mockScript, '--version', '2.0.0'],
    };
    const majorOutcome = await daemon.updater.checkAndUpdate('auto_srv');
    assert.equal(majorOutcome.status, 'approval_required');
    assert.equal(majorOutcome.approval?.kind, 'major_update');

    client.close();

    // 7. Daemon self-update: StdioBridge stays alive and transparently reconnects when daemon restarts!
    const bridgeIn = new PassThrough();
    const bridgeOut = new PassThrough();
    const bridgeResponses: Array<Record<string, unknown>> = [];
    bridgeOut.setEncoding('utf8');
    let outBuf = '';
    bridgeOut.on('data', (chunk: string) => {
      outBuf += chunk;
      let idx = outBuf.indexOf('\n');
      while (idx !== -1) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (line) bridgeResponses.push(JSON.parse(line));
        idx = outBuf.indexOf('\n');
      }
    });

    const bridge = new StdioBridge({
      homeDir,
      socketPath: daemon.getSocketPath(),
      input: bridgeIn,
      output: bridgeOut,
      autoStartDaemon: false,
      reconnectIntervalMs: 50,
    });
    await bridge.start();

    bridgeIn.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
    await waitFor(() => bridgeResponses.some((r) => r.id === 1), 2000);

    const genBefore = bridge.getConnectionGeneration();
    // Simulate daemon self-update (stop old daemon, start new daemon on same socket)
    await daemon.stop();
    const daemonV2 = new AgenticDaemon({
      homeDir,
      config: daemon.configStore.load(),
      useKeychain: false,
    });
    await daemonV2.start();
    try {
      await waitFor(
        () => bridge.isConnectedToDaemon() && bridge.getConnectionGeneration() > genBefore,
        3000,
      );
      bridgeIn.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
      await waitFor(() => bridgeResponses.some((r) => r.id === 2), 2000);
      assert.ok(bridgeResponses.some((r) => r.id === 2 && r.result !== undefined));
    } finally {
      bridge.close();
      await daemonV2.stop();
    }
  } finally {
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('Timed out waiting for condition');
}

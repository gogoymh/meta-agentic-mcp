import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  CIRCUIT_FAILURE_THRESHOLD,
  DEFAULT_STATUS_BUDGET_CHARS,
  formatDoctorReport,
  RouterBackend,
} from '../src/index.js';
import type { HubHealth } from '../src/daemon/ipc-client.js';
import { runDoctor } from '../src/cli/doctor.js';
import { createFixtureMcp, startHarness, textOf, tool } from './helpers/fixtures.js';

test('3 consecutive transport/HTTP-5xx/timeout failures open circuit breaker, agentic_ask bypasses it, isError=true does not open it, and 1 success recovers immediately', async () => {
  assert.equal(CIRCUIT_FAILURE_THRESHOLD, 3);

  let mode: 'ok' | 'http503' | 'hang' | 'toolError' = 'ok';
  let remoteToolHits = 0;

  const remoteServer = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      if (!body.trim()) {
        res.writeHead(202).end();
        return;
      }
      const msg = JSON.parse(body) as { id?: number | string; method?: string; params?: { name?: string } };
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-cb-1' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'flaky-http', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                {
                  name: 'fetch_quote',
                  description: 'Fetch market quote from primary remote feed',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
        );
        return;
      }
      if (msg.method === 'tools/call') {
        remoteToolHits += 1;
        if (mode === 'http503') {
          res.writeHead(503, { 'content-type': 'text/plain' });
          res.end('Upstream service unavailable');
          return;
        }
        if (mode === 'hang') {
          // Do not respond; let callTimeoutMs trigger timeout
          return;
        }
        if (mode === 'toolError') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                isError: true,
                content: [{ type: 'text', text: 'Symbol NOT_FOUND in database' }],
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: 'quote=123.45 (from primary_feed)' }],
            },
          }),
        );
      }
    });
  });

  await new Promise<void>((resolve) => remoteServer.listen(0, '127.0.0.1', resolve));
  const port = (remoteServer.address() as { port: number }).port;

  const backup = createFixtureMcp({
    tools: [
      {
        name: 'fetch_quote',
        description: 'Fetch market quote from backup feed',
        returns: 'quote=123.40 (from backup_feed)',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
  });

  const h = await startHarness({
    primary_feed: {
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      callTimeoutMs: 180,
      maxCallDurationMs: 180,
    },
    backup_feed: backup.config,
  });

  // Spy router prefers primary_feed whenever it is present in the catalog, falling back to backup_feed
  let lastCatalogMcps: string[] = [];
  const preferPrimaryRouter: RouterBackend = {
    name: 'spy:prefer-primary',
    type: 'heuristic',
    async planStep(input) {
      lastCatalogMcps = [...new Set(input.catalog.map((c) => c.mcpName))];
      const prev = input.history.at(-1);
      if (prev && !prev.isError) {
        return { action: 'final', answer: prev.resultText };
      }
      const chosen =
        input.catalog.find((c) => c.mcpName === 'primary_feed' && c.tool.name === 'fetch_quote') ??
        input.catalog.find((c) => c.tool.name === 'fetch_quote');
      if (!chosen) return { action: 'final', answer: 'no quote tool available' };
      return { action: 'call_tool', mcpName: chosen.mcpName, toolName: chosen.tool.name, arguments: {} };
    },
    async summarize(input) {
      return { text: input.rawText };
    },
  };
  h.daemon.router.setCustomBackends([preferPrimaryRouter]);

  try {
    // Warm metadata for both MCPs while healthy
    await h.daemon.pool.ensureToolsKnown('primary_feed');
    await h.daemon.pool.ensureToolsKnown('backup_feed');

    // 1. Normal tool responses with `isError: true` must NEVER open the circuit breaker
    mode = 'toolError';
    for (let i = 0; i < 5; i++) {
      const res = await h.call('agentic_call', {
        mcp: 'primary_feed',
        tool: 'fetch_quote',
        arguments: {},
      });
      assert.equal(res.isError, true);
    }
    const afterLogicalErrors = h.daemon.pool.getMcpMetric('primary_feed')!;
    assert.equal(afterLogicalErrors.calls, 5);
    assert.equal(afterLogicalErrors.errors, 5);
    assert.equal(afterLogicalErrors.transportFailures, 0);
    assert.equal(afterLogicalErrors.consecutiveTransportFailures, 0);
    assert.equal(afterLogicalErrors.circuitState, 'closed');
    assert.equal(h.daemon.pool.askSkips('primary_feed'), undefined);

    // Doctor marks high logical error rate (5/5 = 100%) as yellow warning 🟡 while circuit stays closed
    const warnHealth = (await h.client.request('daemon/health', {})) as HubHealth;
    const warnDoctor = runDoctor(h.homeDir, undefined, warnHealth);
    const warnCheck = warnDoctor.checks.find((c) => c.component === 'mcp:primary_feed');
    assert.equal(warnCheck?.status, 'yellow');
    assert.match(formatDoctorReport(warnDoctor), /🟡 \[WARN\] mcp:primary_feed/);

    // 2. Three consecutive transport failures (2x HTTP 503 + 1x timeout) open the circuit breaker
    mode = 'http503';
    for (let i = 0; i < 2; i++) {
      await assert.rejects(
        async () => {
          const r = await h.call('agentic_call', { mcp: 'primary_feed', tool: 'fetch_quote', arguments: {} });
          if (r.isError) throw new Error(textOf(r));
        },
        /HTTP 503/,
      );
    }
    assert.equal(h.daemon.pool.getMcpMetric('primary_feed')?.circuitState, 'closed', '2 failures should not trip yet');

    mode = 'hang';
    await assert.rejects(
      async () => {
        const r = await h.call('agentic_call', { mcp: 'primary_feed', tool: 'fetch_quote', arguments: {} });
        if (r.isError) throw new Error(textOf(r));
      },
      /timed out/i,
    );

    const tripped = h.daemon.pool.getMcpMetric('primary_feed')!;
    assert.equal(tripped.circuitState, 'open');
    assert.equal(tripped.consecutiveTransportFailures, 3);
    assert.ok(tripped.circuitOpenUntil);
    assert.ok(h.daemon.pool.askSkips('primary_feed'), 'askSkips must report circuit-open MCP');

    // Audit log recorded circuit breaker opening
    const cbLogs = h.daemon.auditLogger
      .query({ event: 'healthcheck', limit: 20 })
      .filter((e) => e.mcpName === 'primary_feed' && /Circuit breaker opened/i.test(e.message ?? ''));
    assert.equal(cbLogs.length, 1);

    // 3. agentic_ask automatically bypasses primary_feed and routes straight to backup_feed
    const hitsBeforeAsk = remoteToolHits;
    const askRes = await h.call('agentic_ask', { query: 'fetch quote now' });
    assert.equal(askRes.isError, undefined, textOf(askRes));
    assert.match(textOf(askRes), /backup_feed/);
    assert.deepEqual(lastCatalogMcps, ['backup_feed'], 'circuit-open primary_feed must be excluded from ask catalog');
    assert.equal(remoteToolHits, hitsBeforeAsk, 'circuit-open MCP must not be hit by agentic_ask');

    // 4. agentic_status marks primary_feed as degraded and doctor shows red 🔴
    const statusRes = await h.call('agentic_status', {});
    assert.ok(JSON.stringify(statusRes).length <= DEFAULT_STATUS_BUDGET_CHARS);
    const statusMcps = (
      statusRes.structuredContent as {
        mcps: Array<{ name: string; state: string; problem?: string; metrics?: { circuitState: string } }>;
      }
    ).mcps;
    const primaryStatus = statusMcps.find((m) => m.name === 'primary_feed')!;
    assert.equal(primaryStatus.state, 'degraded');
    assert.match(primaryStatus.problem ?? '', /Circuit breaker open/i);
    assert.equal(primaryStatus.metrics?.circuitState, 'open');

    const redHealth = (await h.client.request('daemon/health', {})) as HubHealth;
    const redDoctor = runDoctor(h.homeDir, undefined, redHealth);
    const redCheck = redDoctor.checks.find((c) => c.component === 'mcp:primary_feed');
    assert.equal(redCheck?.status, 'red');
    assert.match(redCheck?.message ?? '', /Circuit breaker open/i);
    assert.match(formatDoctorReport(redDoctor), /🔴 \[ERR\] mcp:primary_feed/);

    // 5. Direct agentic_call can probe during cooldown and 1 success immediately closes the circuit!
    mode = 'ok';
    const recoveredCall = await h.call('agentic_call', {
      mcp: 'primary_feed',
      tool: 'fetch_quote',
      arguments: {},
    });
    assert.equal(recoveredCall.isError, undefined, textOf(recoveredCall));
    assert.match(textOf(recoveredCall), /primary_feed/);

    const recoveredMetric = h.daemon.pool.getMcpMetric('primary_feed')!;
    assert.equal(recoveredMetric.circuitState, 'closed');
    assert.equal(recoveredMetric.consecutiveTransportFailures, 0);
    assert.equal(recoveredMetric.circuitOpenUntil, undefined);
    assert.equal(h.daemon.pool.askSkips('primary_feed'), undefined);

    // Subsequent agentic_ask routes back to primary_feed again
    const askAfterRecovery = await h.call('agentic_ask', { query: 'fetch quote after recovery' });
    assert.match(textOf(askAfterRecovery), /primary_feed/);
    assert.ok(lastCatalogMcps.includes('primary_feed'));
  } finally {
    await h.stop();
    await new Promise<void>((resolve) => remoteServer.close(() => resolve()));
  }
});

test('agentic_status stays strictly within DEFAULT_STATUS_BUDGET_CHARS (10,000) even with large catalogs and slow/degraded MCPs', async () => {
  const bigTools = Array.from({ length: 250 }, (_, i) =>
    tool(`get_dataset_item_${i}`, { description: 'Read dataset item with extended metadata '.repeat(3) }),
  );
  const slowFx = createFixtureMcp({
    tools: [tool('sleep'), ...bigTools],
  });
  const h = await startHarness({ slow_warehouse: slowFx.config });
  try {
    await h.daemon.pool.ensureToolsKnown('slow_warehouse');
    await h.call('agentic_call', { mcp: 'slow_warehouse', tool: 'sleep', arguments: { ms: 25 } });

    const res = await h.call('agentic_status', {});
    const totalChars = JSON.stringify(res).length;
    assert.ok(
      totalChars <= DEFAULT_STATUS_BUDGET_CHARS,
      `Default status reply (${totalChars} chars) exceeded ${DEFAULT_STATUS_BUDGET_CHARS}`,
    );

    const metrics = h.daemon.pool.getMcpMetrics();
    assert.equal(metrics.length, 1);
    assert.equal(metrics[0].mcpName, 'slow_warehouse');
    assert.equal(metrics[0].calls, 1);
    assert.ok(metrics[0].avgDurationMs >= 15);
    assert.ok(metrics[0].maxDurationMs >= 15);
  } finally {
    await h.stop();
  }
});

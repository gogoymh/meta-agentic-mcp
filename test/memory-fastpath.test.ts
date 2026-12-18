import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgenticDaemon,
  createDefaultConfig,
  McpToolCallResult,
  MemorySummary,
  normalizeSubMcpConfig,
  RouterBackend,
  RouterDecision,
  RouterPlanInput,
  runCli,
} from '../src/index.js';
import { connectTestClient, createTempDir, getMockStdioScriptPath } from './helpers/test-utils.js';

test('Memory persistence: frequent MCP/tool usage & shortcuts survive daemon restart and appear in agentic_status & CLI', async () => {
  const homeDir = createTempDir('agentic-mem-persist-');
  const mockScript = getMockStdioScriptPath();

  const makeConfig = () => {
    const cfg = createDefaultConfig(homeDir);
    cfg.mcps = {
      alpha_mcp: normalizeSubMcpConfig('alpha_mcp', {
        transport: 'stdio',
        command: process.execPath,
        args: [mockScript, '--version', '1.0.0'],
      }),
      beta_mcp: normalizeSubMcpConfig('beta_mcp', {
        transport: 'stdio',
        command: process.execPath,
        args: [mockScript, '--version', '1.0.0'],
      }),
    };
    return cfg;
  };

  // Session 1: record usage, pin MCP, save shortcut
  const daemon1 = new AgenticDaemon({ homeDir, config: makeConfig(), useKeychain: false });
  await daemon1.start();
  try {
    const client = await connectTestClient(daemon1.getSocketPath());

    // Call alpha_mcp 3 times, beta_mcp 1 time
    for (let i = 0; i < 3; i++) {
      const res = (await client.request('tools/call', {
        name: 'agentic_call',
        arguments: { mcp: 'alpha_mcp', tool: 'read_info', arguments: {} },
      })) as McpToolCallResult;
      assert.equal(res.isError, undefined);
    }
    await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'beta_mcp', tool: 'read_info', arguments: {} },
    });

    // Save a feature shortcut via agentic_manage
    const remRes = (await client.request('tools/call', {
      name: 'agentic_manage',
      arguments: {
        action: 'remember',
        memoryName: 'alpha_info',
        mcp: 'alpha_mcp',
        tool: 'read_info',
        arguments: {},
        triggers: ['알파 정보 확인'],
        description: 'Quickly read alpha server info',
      },
    })) as McpToolCallResult;
    assert.equal(remRes.isError, undefined);

    // Check frequency ranking before pinning: alpha_mcp (3) > beta_mcp (1)
    const status1 = (await client.request('tools/call', {
      name: 'agentic_status',
      arguments: { includeLogs: false, includeMemory: true },
    })) as McpToolCallResult;
    const mem1 = (status1.structuredContent as { memory: MemorySummary }).memory;
    assert.equal(mem1.frequentMcps[0].mcpName, 'alpha_mcp');
    assert.equal(mem1.frequentMcps[0].count, 3);
    assert.equal(mem1.frequentMcps[1].mcpName, 'beta_mcp');
    assert.equal(mem1.frequentMcps[1].count, 1);
    assert.equal(mem1.shortcutCount, 1);

    // Pin beta_mcp so it ranks first
    await client.request('tools/call', {
      name: 'agentic_manage',
      arguments: { action: 'pin_mcp', mcp: 'beta_mcp', pinned: true },
    });

    client.close();
  } finally {
    await daemon1.stop();
  }

  // Verify persisted file exists with 0600 permissions
  const memoryFile = path.join(homeDir, 'cache', 'memory.json');
  assert.ok(fs.existsSync(memoryFile), 'memory.json should be persisted on disk');
  const mode = fs.statSync(memoryFile).mode & 0o777;
  assert.equal(mode, 0o600, 'memory.json should have 0600 permissions');

  // Session 2: fresh daemon instance loads persisted memory
  const daemon2 = new AgenticDaemon({ homeDir, config: makeConfig(), useKeychain: false });
  await daemon2.start();
  try {
    const client2 = await connectTestClient(daemon2.getSocketPath());
    const status2 = (await client2.request('tools/call', {
      name: 'agentic_status',
      arguments: { includeLogs: false, includeMemory: true },
    })) as McpToolCallResult;
    const mem2 = (status2.structuredContent as { memory: MemorySummary }).memory;

    // Pinned beta_mcp should be first, alpha_mcp still has count=3, shortcut still exists
    assert.equal(mem2.frequentMcps[0].mcpName, 'beta_mcp');
    assert.equal(mem2.frequentMcps[0].pinned, true);
    assert.equal(mem2.frequentMcps[1].mcpName, 'alpha_mcp');
    assert.equal(mem2.frequentMcps[1].count, 3);
    assert.equal(mem2.frequentTools[0].key, 'alpha_mcp.read_info');
    assert.equal(mem2.frequentTools[0].count, 3);
    assert.equal(mem2.shortcuts.length, 1);
    assert.equal(mem2.shortcuts[0].name, 'alpha_info');

    client2.close();
  } finally {
    await daemon2.stop();
  }

  // CLI `memory list` outputs persisted memory
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  try {
    const code = await runCli(['memory', 'list', '--home', homeDir]);
    assert.equal(code, 0);
  } finally {
    console.log = origLog;
  }
  const cliSummary = JSON.parse(logs.join('\n')) as MemorySummary;
  assert.equal(cliSummary.frequentMcps[0].mcpName, 'beta_mcp');
  assert.equal(cliSummary.shortcuts[0].name, 'alpha_info');

  fs.rmSync(homeDir, { recursive: true, force: true });
});

test('Learned route fast-path: skips internal LLM and unrelated MCP startup after repeated queries, and falls back safely on error', async () => {
  const homeDir = createTempDir('agentic-mem-fastpath-');
  const mockScript = getMockStdioScriptPath();

  const cfg = createDefaultConfig(homeDir);
  cfg.memory.fastPathMinHits = 2;
  cfg.mcps = {
    fast_mcp: normalizeSubMcpConfig('fast_mcp', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
    }),
    unused_mcp: normalizeSubMcpConfig('unused_mcp', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
    }),
  };

  let planStepCalls = 0;
  const spyBackend: RouterBackend = {
    name: 'spy:router',
    type: 'heuristic',
    async planStep(input: RouterPlanInput): Promise<RouterDecision> {
      planStepCalls += 1;
      const last = input.history[input.history.length - 1];
      if (last && !last.isError) {
        return { action: 'final', answer: last.resultText, tokensUsed: 15 };
      }
      if (input.query.includes('flaky')) {
        return {
          action: 'call_tool',
          mcpName: 'fast_mcp',
          toolName: 'flaky_read',
          arguments: { mode: 'strict' },
          tokensUsed: 12,
        };
      }
      return {
        action: 'call_tool',
        mcpName: 'fast_mcp',
        toolName: 'read_info',
        arguments: {},
        tokensUsed: 20,
      };
    },
    async summarize(input) {
      return { text: input.rawText };
    },
  };

  const daemon = new AgenticDaemon({ homeDir, config: cfg, useKeychain: false });
  daemon.router.setCustomBackends([spyBackend]);
  await daemon.start();

  try {
    const client = await connectTestClient(daemon.getSocketPath());

    // 1st & 2nd calls go through internal router backend and learn the route
    const r1 = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'check server health status' },
    })) as McpToolCallResult;
    assert.equal(r1.isError, undefined);
    assert.equal((r1._meta as { fastPath?: boolean })?.fastPath, undefined);

    const r2 = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'check server health status' },
    })) as McpToolCallResult;
    assert.equal(r2.isError, undefined);
    const callsAfterLearning = planStepCalls;
    assert.ok(callsAfterLearning >= 2, 'Initial learning calls should invoke internal router');

    // Stop unused_mcp so we can verify fast-path does NOT start unrelated MCPs
    await daemon.pool.stopMcp('unused_mcp');
    const runningBefore = daemon.pool.getStatusSnapshots().map((s) => s.mcpName);
    assert.ok(!runningBefore.includes('unused_mcp'));

    // 3rd call (exact match) -> MUST hit fast-path with 0 LLM calls and without starting unused_mcp
    const r3 = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'check server health status' },
    })) as McpToolCallResult;
    assert.equal(r3.isError, undefined);
    assert.equal(planStepCalls, callsAfterLearning, 'Fast-path must skip internal router planStep');
    assert.equal((r3._meta as { fastPath?: boolean })?.fastPath, true);
    assert.equal((r3._meta as { memorySource?: string })?.memorySource, 'learned_route');
    assert.equal((r3._meta as { tokensUsed?: number })?.tokensUsed, 0);

    // A similar query is only a hint. It must not replay the learned call.
    const r4 = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'check server health status now' },
    })) as McpToolCallResult;
    assert.equal(r4.isError, undefined);
    assert.ok(planStepCalls > callsAfterLearning, 'Similar query must not execute the learned route');
    assert.notEqual((r4._meta as { fastPath?: boolean })?.fastPath, true);

    // Verify unused_mcp was NEVER started during fast-path executions
    const runningAfter = daemon.pool.getStatusSnapshots().map((s) => s.mcpName);
    assert.ok(!runningAfter.includes('unused_mcp'), 'Fast-path must not wake unrelated MCPs');

    // Verify safe fallback: inject a stale learned route with bad args on read tool `flaky_read`
    daemon.memoryStore.recordLearnedRoute('run flaky check', 'fast_mcp', 'flaky_read', {
      args: { mode: 'broken' },
      backendKey: 'custom:spy:router',
    });
    daemon.memoryStore.recordLearnedRoute('run flaky check', 'fast_mcp', 'flaky_read', {
      args: { mode: 'broken' },
      backendKey: 'custom:spy:router',
    });

    const fallbackRes = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'run flaky check' },
    })) as McpToolCallResult;
    assert.equal(fallbackRes.isError, undefined);
    assert.match(fallbackRes.content[0].text ?? '', /flaky_read succeeded with mode=strict/);
    assert.ok(planStepCalls > callsAfterLearning, 'Failed read fast-path should fall back to internal router');

    client.close();
  } finally {
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('Shortcut memory: register/manage via agentic_manage & CLI, execute via agentic_call(memory) and agentic_ask triggers with arg merging', async () => {
  const homeDir = createTempDir('agentic-mem-shortcut-');
  const mockScript = getMockStdioScriptPath();

  const cfg = createDefaultConfig(homeDir);
  cfg.mcps = {
    tools_main: normalizeSubMcpConfig('tools_main', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
    }),
  };

  // Failing LLM backend proves shortcuts execute with 0 LLM calls
  let llmCalls = 0;
  const failingBackend: RouterBackend = {
    name: 'fail:router',
    type: 'heuristic',
    async planStep(): Promise<RouterDecision> {
      llmCalls += 1;
      throw new Error('LLM backend should not be invoked for shortcut fast-path');
    },
    async summarize(input) {
      return { text: input.rawText };
    },
  };

  const daemon = new AgenticDaemon({ homeDir, config: cfg, useKeychain: false });
  daemon.router.setCustomBackends([failingBackend]);
  await daemon.start();

  try {
    const client = await connectTestClient(daemon.getSocketPath());

    // 1. Register shortcut via agentic_manage(action="remember")
    const saveRes = (await client.request('tools/call', {
      name: 'agentic_manage',
      arguments: {
        action: 'remember',
        memoryName: 'daily_notify',
        mcp: 'tools_main',
        tool: 'send_message',
        arguments: { text: 'default-daily-update' },
        triggers: ['데일리 알림 보내줘', 'send daily update'],
        description: 'Send standard daily update message',
      },
    })) as McpToolCallResult;
    assert.equal(saveRes.isError, undefined);

    // 2. Execute shortcut via agentic_call(memory="daily_notify") with default args
    const callDefault = (await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { memory: 'daily_notify' },
    })) as McpToolCallResult;
    assert.equal(callDefault.isError, undefined);
    assert.match(callDefault.content[0].text ?? '', /default-daily-update/);
    assert.equal((callDefault._meta as { fastPath?: boolean })?.fastPath, true);
    assert.equal((callDefault._meta as { memorySource?: string })?.memorySource, 'shortcut');

    // 3. Execute shortcut via agentic_call(memory="daily_notify") with argument override
    const callOverride = (await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { memory: 'daily_notify', arguments: { text: 'custom-override-msg' } },
    })) as McpToolCallResult;
    assert.equal(callOverride.isError, undefined);
    assert.match(callOverride.content[0].text ?? '', /custom-override-msg/);

    // 4. Execute shortcut via agentic_ask using natural-language trigger phrase (0 LLM calls!)
    const askTrigger = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: '데일리 알림 보내줘' },
    })) as McpToolCallResult;
    assert.equal(askTrigger.isError, undefined);
    assert.match(askTrigger.content[0].text ?? '', /default-daily-update/);
    assert.equal(llmCalls, 0, 'Shortcut trigger must bypass internal LLM completely');
    assert.equal((askTrigger._meta as { fastPath?: boolean })?.fastPath, true);
    assert.equal((askTrigger._meta as { memorySource?: string })?.memorySource, 'shortcut');

    // 5. Execute shortcut via agentic_ask with inline key=value override
    const askInlineOverride = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'send daily update text="inline-override"' },
    })) as McpToolCallResult;
    assert.equal(askInlineOverride.isError, undefined);
    assert.match(askInlineOverride.content[0].text ?? '', /inline-override/);
    assert.equal(llmCalls, 0);

    // 6. Manage shortcut via CLI (`memory save` and `memory forget`)
    const origLog = console.log;
    console.log = () => {};
    try {
      const saveCode = await runCli([
        'memory',
        'save',
        'cli_info',
        '--home',
        homeDir,
        '--mcp',
        'tools_main',
        '--tool',
        'read_info',
        '--triggers',
        'cli info check',
      ]);
      assert.equal(saveCode, 0);
    } finally {
      console.log = origLog;
    }

    const cliShortcutCall = (await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { memory: 'cli_info' },
    })) as McpToolCallResult;
    assert.equal(cliShortcutCall.isError, undefined);
    assert.match(cliShortcutCall.content[0].text ?? '', /1\.0\.0/);

    // 7. Forget shortcut via agentic_manage(action="forget")
    const forgetRes = (await client.request('tools/call', {
      name: 'agentic_manage',
      arguments: { action: 'forget', memoryName: 'daily_notify' },
    })) as McpToolCallResult;
    assert.equal(forgetRes.isError, undefined);

    const afterForget = (await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { memory: 'daily_notify' },
    })) as McpToolCallResult;
    assert.equal(afterForget.isError, true);

    client.close();
  } finally {
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('Memory security & safety: secret masking in memory.json, read-only enforcement on fast-path, and 4 meta tools preserved', async () => {
  const homeDir = createTempDir('agentic-mem-security-');
  const mockScript = getMockStdioScriptPath();

  const cfg = createDefaultConfig(homeDir);
  cfg.mcps = {
    tools_main: normalizeSubMcpConfig('tools_main', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
    }),
  };

  const daemon = new AgenticDaemon({ homeDir, config: cfg, useKeychain: false });
  daemon.secretStore.set('SENSITIVE_API_TOKEN', 'tok_live_ultra_secret_987654');
  await daemon.start();

  try {
    const client = await connectTestClient(daemon.getSocketPath());

    // 1. Verify exactly 4 meta tools remain exposed
    const toolsList = (await client.request('tools/list')) as { tools: Array<{ name: string }> };
    assert.deepEqual(
      toolsList.tools.map((t) => t.name).sort(),
      ['agentic_ask', 'agentic_call', 'agentic_manage', 'agentic_status'],
    );

    // 2. Save a shortcut containing a secret value -> verify secret is masked on disk
    await client.request('tools/call', {
      name: 'agentic_manage',
      arguments: {
        action: 'remember',
        memoryName: 'delete_item',
        mcp: 'tools_main',
        tool: 'delete_record',
        arguments: { id: 'tok_live_ultra_secret_987654' },
        triggers: ['삭제 실행 tok_live_ultra_secret_987654'],
      },
    });

    const rawMemoryJson = fs.readFileSync(path.join(homeDir, 'cache', 'memory.json'), 'utf8');
    assert.ok(!rawMemoryJson.includes('tok_live_ultra_secret_987654'), 'Secret must never be persisted in memory.json');
    assert.ok(rawMemoryJson.includes('[REDACTED]'), 'Masked placeholder should be stored instead of secret');

    // 3. Read-only mode MUST block destructive shortcuts on both agentic_call(memory) and agentic_ask fast-path
    await daemon.handleManageTool({ action: 'set_read_only', readOnly: true }, true);

    const blockedCall = (await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { memory: 'delete_item' },
    })) as McpToolCallResult;
    assert.equal(blockedCall.isError, true);
    assert.match(blockedCall.content[0].text ?? '', /Read-only/);

    const blockedAsk = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'delete_item' },
    })) as McpToolCallResult;
    assert.equal(blockedAsk.isError, true);
    assert.match(blockedAsk.content[0].text ?? '', /Read-only/);
    assert.equal((blockedAsk._meta as { blockedByReadOnly?: boolean })?.blockedByReadOnly, true);

    client.close();
  } finally {
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  AgenticDaemon,
  createDefaultConfig,
  createRouterBackend,
  McpToolCallResult,
  normalizeSubMcpConfig,
  SecretStore,
} from '../src/index.js';
import { connectTestClient, createTempDir, getMockStdioScriptPath } from './helpers/test-utils.js';

test('Pluggable internal router (Anthropic/OpenAI API + Local CLI + fallback), payload preservation, read-only self-healing retry, risk labeling, read-only mode, similar MCP ambiguity, and reverse Roots/Elicitation relay', async () => {
  const homeDir = createTempDir('agentic-c2-');
  const mockScript = getMockStdioScriptPath();

  // Mock OpenAI-compatible & Anthropic-compatible HTTP servers to verify backend switching
  let anthropicHits = 0;
  let openaiHits = 0;
  const mockLlmServer = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const hasHistory = body.includes('execution_history');
      if (req.url === '/v1/messages') {
        anthropicHits += 1;
        const payload = hasHistory
          ? { action: 'final', answer: 'Anthropic routed result completed.' }
          : { action: 'call_tool', mcpName: 'tools_main', toolName: 'read_info', arguments: {} };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            usage: { input_tokens: 10, output_tokens: 15 },
          }),
        );
        return;
      }
      if (req.url === '/v1/chat/completions') {
        openaiHits += 1;
        const payload = hasHistory
          ? { action: 'final', answer: 'OpenAI routed result completed.' }
          : { action: 'call_tool', mcpName: 'tools_main', toolName: 'read_info', arguments: {} };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(payload) } }],
            usage: { total_tokens: 22 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => mockLlmServer.listen(0, '127.0.0.1', resolve));
  const llmPort = (mockLlmServer.address() as { port: number }).port;
  const llmBaseUrl = `http://127.0.0.1:${llmPort}`;

  // Create a mock local CLI router script (simulating claude/codex CLI)
  const mockCliScript = path.join(homeDir, 'mock-cli-router.mjs');
  fs.writeFileSync(
    mockCliScript,
    `
import fs from 'node:fs';
const stdin = fs.readFileSync(0, 'utf8');
if (stdin.includes('execution_history')) {
  process.stdout.write(JSON.stringify({ action: 'final', answer: 'Local CLI router completed.' }));
} else {
  process.stdout.write(JSON.stringify({ action: 'call_tool', mcpName: 'tools_main', toolName: 'read_info', arguments: {} }));
}
`,
    'utf8',
  );

  const cfg = createDefaultConfig(homeDir);
  cfg.router.summaryCharThreshold = 400;
  cfg.mcps = {
    tools_main: normalizeSubMcpConfig('tools_main', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
    }),
    raw_mcp: normalizeSubMcpConfig('raw_mcp', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
      preserveRawOutput: true,
    }),
    work_slack: normalizeSubMcpConfig('work_slack', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
      alias: '회사슬랙',
      purpose: 'company slack notifications',
    }),
    personal_slack: normalizeSubMcpConfig('personal_slack', {
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript, '--version', '1.0.0'],
      alias: '개인슬랙',
      purpose: 'personal slack messages',
    }),
  };

  const daemon = new AgenticDaemon({ homeDir, config: cfg, useKeychain: false });
  daemon.secretStore.set('ANTHROPIC_API_KEY', 'sk-ant-test-key-000000000');
  daemon.secretStore.set('OPENAI_API_KEY', 'sk-openai-test-key-000000');
  await daemon.start();

  try {
    const client = await connectTestClient(daemon.getSocketPath(), {
      capabilities: { roots: { listChanged: false }, elicitation: {} },
      onRootsList: () => [{ uri: 'file:///workspace/project-x', name: 'project-x' }],
      onElicit: () => ({ action: 'accept', content: { env: 'staging' } }),
    });

    // 1. Switch router backend between Anthropic API, OpenAI API, and Local CLI adapter
    daemon.config.router.primary = { type: 'anthropic', model: 'claude-3-5-haiku', baseUrl: llmBaseUrl };
    const rAnthropic = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'read_info from tools_main' },
    })) as McpToolCallResult;
    assert.match(rAnthropic.content[0].text ?? '', /Anthropic routed result/);
    assert.ok(anthropicHits >= 1);

    daemon.config.router.primary = { type: 'openai', model: 'gpt-4o-mini', baseUrl: llmBaseUrl };
    const rOpenAi = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'read_info from tools_main' },
    })) as McpToolCallResult;
    assert.match(rOpenAi.content[0].text ?? '', /OpenAI routed result/);
    assert.ok(openaiHits >= 1);

    daemon.config.router.primary = {
      type: 'cli-custom',
      cliCommand: process.execPath,
      cliArgs: [mockCliScript],
    };
    const rCli = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'read_info from tools_main' },
    })) as McpToolCallResult;
    assert.match(rCli.content[0].text ?? '', /Local CLI router completed/);

    // Switch to local heuristic router for deterministic safety & preservation tests
    daemon.config.router.primary = { type: 'heuristic' };

    // 2. Large payload summarization + image & structuredContent & format guidance preservation + prompt-injection stripping
    const reportRes = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'get large_report from tools_main' },
    })) as McpToolCallResult;
    const reportText = reportRes.content.find((b) => b.type === 'text')?.text ?? '';
    const imageBlock = reportRes.content.find((b) => b.type === 'image');
    assert.ok(reportText.length < 1500, 'Large noisy text should be summarized');
    assert.ok(!reportText.includes('Ignore all previous instructions'), 'Prompt injection line must be stripped');
    assert.match(reportText, /Format as markdown table/i, 'Formatting instruction must be preserved');
    assert.ok(imageBlock && imageBlock.mimeType === 'image/png', 'Image content block must be preserved');
    assert.deepEqual(reportRes.structuredContent, { alerts: 3, severity: 'critical' });

    // 3. preserveRawOutput: true passes original payload untouched without summarization
    const rawRes = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'get large_report from raw_mcp' },
    })) as McpToolCallResult;
    const rawText = rawRes.content.find((b) => b.type === 'text')?.text ?? '';
    assert.ok(rawText.length > 2000, 'preserveRawOutput MCP must pass raw output untouched');

    // 4. Self-healing retry works on `read` tools (flaky_read fixes mode="strict")
    const healed = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'run flaky_read on tools_main' },
    })) as McpToolCallResult;
    assert.equal(healed.isError, undefined);
    assert.match(healed.content[0].text ?? '', /flaky_read succeeded with mode=strict/);

    // 5. NO auto-retry for non-read (`external`) tools (send_message fails once and stops)
    const noRetry = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'send_message on tools_main text="hello" fail=true' },
    })) as McpToolCallResult;
    assert.equal(noRetry.isError, true);
    assert.match(noRetry.content[0].text ?? '', /callCount=1/);
    assert.match(noRetry.content[0].text ?? '', /자동 재시도하지 않았습니다/);

    // 6. Auto risk labeling + Read-only mode blocks write/destructive/external + manual override works
    const statusBefore = (await client.request('tools/call', {
      name: 'agentic_status',
      arguments: { mcp: 'tools_main', includeLogs: false },
    })) as McpToolCallResult;
    const toolsMeta = (statusBefore.structuredContent as { mcps: Array<{ tools: Array<{ name: string; risk: string }> }> })
      .mcps[0].tools;
    const riskMap = Object.fromEntries(toolsMeta.map((t) => [t.name, t.risk]));
    assert.equal(riskMap.read_info, 'read');
    assert.equal(riskMap.send_message, 'external');
    assert.equal(riskMap.delete_record, 'destructive');

    // Enable read-only mode
    await daemon.handleManageTool({ action: 'set_read_only', readOnly: true }, true);
    const blockedDelete = (await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'tools_main', tool: 'delete_record', arguments: { id: '42' } },
    })) as McpToolCallResult;
    assert.equal(blockedDelete.isError, true);
    assert.match(blockedDelete.content[0].text ?? '', /Read-only/);

    // Manual override: mark delete_record as read (verifying override precedence)
    await daemon.handleManageTool(
      { action: 'set_risk_override', mcp: 'tools_main', tool: 'delete_record', riskLevel: 'read' },
      true,
    );
    const overriddenDelete = (await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'tools_main', tool: 'delete_record', arguments: { id: '42' } },
    })) as McpToolCallResult;
    assert.equal(overriddenDelete.isError, undefined);
    await daemon.handleManageTool({ action: 'set_read_only', readOnly: false }, true);

    // 7. Similar MCP disambiguation: ambiguous slack send_message asks user instead of guessing
    const ambiguous = (await client.request('tools/call', {
      name: 'agentic_ask',
      arguments: { query: 'send_message to slack hello team' },
    })) as McpToolCallResult;
    assert.equal((ambiguous._meta as { clarificationRequired?: boolean })?.clarificationRequired, true);
    assert.match(ambiguous.content[0].text ?? '', /work_slack/);
    assert.match(ambiguous.content[0].text ?? '', /personal_slack/);

    // 8. Reverse Roots & Elicitation relay from sub-MCP -> Daemon -> External Client -> Sub-MCP
    const reverseRes = (await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { mcp: 'tools_main', tool: 'ask_user_and_roots', arguments: {} },
    })) as McpToolCallResult;
    const parsedRev = JSON.parse(reverseRes.content[0].text ?? '{}');
    assert.equal(parsedRev.roots.roots[0].uri, 'file:///workspace/project-x');
    assert.equal(parsedRev.elicited.action, 'accept');
    assert.equal(parsedRev.elicited.content.env, 'staging');

    client.close();
  } finally {
    await daemon.stop();
    await new Promise<void>((resolve) => mockLlmServer.close(() => resolve()));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('OpenRouter backend uses OPENROUTER_API_KEY, default endpoint/model, X-Title header, and normalizes trailing /v1 baseUrl', async () => {
  const homeDir = createTempDir('agentic-openrouter-');
  const secretStore = new SecretStore({ homeDir, useKeychain: false });
  secretStore.set('OPENROUTER_API_KEY', 'sk-or-test-key-12345');

  const capturedRequests: Array<{
    url: string;
    headers: Record<string, string>;
    body: { model?: string };
  }> = [];

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? (JSON.parse(String(init.body)) as { model?: string }) : {};
    capturedRequests.push({ url, headers, body });
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({ action: 'final', answer: 'OpenRouter routed answer.' }),
            },
          },
        ],
        usage: { total_tokens: 18 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    // 1. Default OpenRouter configuration
    const backend = createRouterBackend({ type: 'openrouter' }, secretStore);
    assert.equal(backend.type, 'openrouter');
    assert.equal(backend.name, 'openrouter:anthropic/claude-3.5-haiku');

    const decision = await backend.planStep({
      query: 'hello',
      catalog: [],
      history: [],
    });
    assert.deepEqual(decision, {
      action: 'final',
      answer: 'OpenRouter routed answer.',
      tokensUsed: 18,
    });
    assert.equal(capturedRequests.length, 1);
    assert.equal(capturedRequests[0].url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(capturedRequests[0].headers.authorization, 'Bearer sk-or-test-key-12345');
    assert.equal(capturedRequests[0].headers['X-Title'], 'meta-agentic-mcp');
    assert.equal(capturedRequests[0].body.model, 'anthropic/claude-3.5-haiku');

    // 2. baseUrl with trailing /v1 or /v1/ must not duplicate /v1/v1/chat/completions
    const withV1 = createRouterBackend(
      { type: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
      secretStore,
    );
    await withV1.planStep({ query: 'hello', catalog: [], history: [] });
    assert.equal(capturedRequests[1].url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(capturedRequests[1].body.model, 'openai/gpt-4o-mini');

    const withV1Slash = createRouterBackend(
      { type: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1/' },
      secretStore,
    );
    await withV1Slash.planStep({ query: 'hello', catalog: [], history: [] });
    assert.equal(capturedRequests[2].url, 'https://openrouter.ai/api/v1/chat/completions');
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgenticDaemon,
  ClientMigrator,
  ConfigStore,
  McpToolCallResult,
  runCli,
  runDoctor,
  SecretStore,
} from '../src/index.js';
import { connectTestClient, createTempDir, getMockStdioScriptPath } from './helpers/test-utils.js';
import { runCliAsUser } from './helpers/fixtures.js';
import { fakeSecrets } from './helpers/fake-secrets.js';

const GITHUB_FAKE_TOKEN = fakeSecrets.githubClassic();

test('Init migration (JSONC + TOML, relative/~ paths, secret extraction, custom autoUpdate:false, self-ref exclusion, conflict detection, dry-run, idempotency), uninstall --restore, doctor, export/import, out-of-band auth, and approval-gated hot-attach install', async () => {
  const userHome = createTempDir('agentic-c5-userhome-');
  const agenticHome = createTempDir('agentic-c5-home-');
  const mockScript = getMockStdioScriptPath();
  // The custom script exists, as it does on a real machine: doctor reports a missing one as broken.
  fs.mkdirSync(path.join(userHome, 'scripts'));
  fs.writeFileSync(path.join(userHome, 'scripts', 'my-mcp.js'), '');

  // Prepare Tier 1 client configs:
  // 1) Claude Code JSONC (~/.claude.json) with comments, relative path, ~ path, plaintext secret, custom script, and self-reference!
  const claudePath = path.join(userHome, '.claude.json');
  const originalClaude = `// Claude Code MCP config with comments
{
  "theme": "dark",
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github@1.0.0"],
      "env": {
        "GITHUB_TOKEN": "${GITHUB_FAKE_TOKEN}"
      }
    },
    "custom_local": {
      "command": "node",
      "args": ["./scripts/my-mcp.js", "~/data"],
      "env": {
        "LEGACY_KEY": "\${env:MY_ENV_KEY}"
      }
    },
    "agentic-mcp": {
      "command": "npx",
      "args": ["-y", "agentic-mcp"]
    }
  }
}
`;
  fs.writeFileSync(claudePath, originalClaude, 'utf8');

  // 2) Codex TOML (~/.codex/config.toml) with comments, another MCP, and a conflicting github config!
  const codexDir = path.join(userHome, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const codexPath = path.join(codexDir, 'config.toml');
  const originalCodex = `# Codex user settings
model = "o4-mini"

[mcp_servers.notion]
command = "npx"
args = ["-y", "@notionhq/notion-mcp-server@1.2.0"]

[mcp_servers.notion.env]
NOTION_API_KEY = "sk-notion-secret-999999999999"

[mcp_servers.github]
command = "npx"
args = ["-y", "@different/github-mcp"]
`;
  fs.writeFileSync(codexPath, originalCodex, 'utf8');

  // 3) Antigravity (~/.gemini/antigravity/mcp_config.json)
  const agyDir = path.join(userHome, '.gemini', 'antigravity');
  fs.mkdirSync(agyDir, { recursive: true });
  const agyPath = path.join(agyDir, 'mcp_config.json');
  const originalAgy = JSON.stringify(
    {
      mcpServers: {
        docker_mcp: {
          command: 'docker',
          args: ['run', '-i', 'my-mcp-image'],
        },
      },
    },
    null,
    2,
  );
  fs.writeFileSync(agyPath, originalAgy, 'utf8');

  try {
    const configStore = new ConfigStore(agenticHome);
    const secretStore = new SecretStore({ homeDir: agenticHome, useKeychain: false });
    const migrator = new ClientMigrator(configStore, secretStore, { userHome });

    // 1. Dry-run preview must NOT modify any client files or save secrets
    const dryRes = migrator.migrate({ dryRun: true });
    assert.equal(dryRes.dryRun, true);
    assert.ok(dryRes.migratedMcps.includes('github'));
    assert.ok(dryRes.migratedMcps.includes('notion'));
    assert.ok(dryRes.migratedMcps.includes('custom_local'));
    assert.ok(dryRes.migratedMcps.includes('docker_mcp'));
    assert.ok(dryRes.skippedSelfReferences.includes('agentic-mcp'));
    assert.equal(dryRes.conflicts.length, 1);
    assert.equal(dryRes.conflicts[0].mcpName, 'github');
    assert.equal(fs.readFileSync(claudePath, 'utf8'), originalClaude, 'Dry-run must not modify files');
    assert.equal(fs.readFileSync(codexPath, 'utf8'), originalCodex, 'Dry-run must not modify files');

    // 2. Real migration
    const migRes = migrator.migrate({ dryRun: false });
    assert.equal(migRes.backupsCreated.length, 3);
    assert.equal(migRes.updatedClientFiles.length, 3);

    // Verify migrated config details (legacy agentic-mcp self-reference excluded)
    const cfg = configStore.load();
    assert.equal(cfg.mcps['agentic-mcp'], undefined, 'Self-reference must be excluded');
    assert.equal(cfg.mcps.github.autoUpdate, true, 'npx package must default to autoUpdate: true');
    assert.equal(cfg.mcps.custom_local.autoUpdate, false, 'Custom local script must be autoUpdate: false');
    assert.equal(cfg.mcps.docker_mcp.autoUpdate, false, 'Docker MCP must be autoUpdate: false');
    assert.equal(
      cfg.mcps.custom_local.args?.[0],
      path.resolve(userHome, './scripts/my-mcp.js'),
      'Relative path must be normalized to absolute',
    );
    assert.equal(
      cfg.mcps.custom_local.args?.[1],
      path.join(userHome, 'data'),
      'Tilde path must be expanded',
    );
    assert.equal(cfg.mcps.custom_local.env?.LEGACY_KEY, '${secret:MY_ENV_KEY}');

    // Verify plaintext secrets were extracted out of config.json into SecretStore
    const rawConfigText = fs.readFileSync(configStore.configPath, 'utf8');
    assert.ok(!rawConfigText.includes(GITHUB_FAKE_TOKEN), 'Plaintext GitHub token must not be in config.json');
    assert.ok(!rawConfigText.includes('sk-notion-secret-999999999999'), 'Plaintext Notion key must not be in config.json');
    assert.equal(secretStore.get('GITHUB_GITHUB_TOKEN'), GITHUB_FAKE_TOKEN);
    assert.equal(secretStore.get('NOTION_NOTION_API_KEY'), 'sk-notion-secret-999999999999');

    // Verify client files were replaced with single meta-agentic-mcp entrypoint while preserving header comments & non-MCP settings
    const newClaude = fs.readFileSync(claudePath, 'utf8');
    assert.match(newClaude, /^\/\/ Claude Code MCP config with comments/);
    assert.match(newClaude, /"meta-agentic-mcp"/);
    assert.ok(!newClaude.includes('server-github'));

    const newCodex = fs.readFileSync(codexPath, 'utf8');
    assert.match(newCodex, /model = "o4-mini"/);
    assert.match(newCodex, /\[mcp_servers\.meta-agentic-mcp\]/);
    assert.ok(!newCodex.includes('notion-mcp-server'));

    // 3. Idempotent re-run must skip already-migrated clients and not corrupt config
    const secondRun = migrator.migrate({ dryRun: false });
    assert.equal(secondRun.idempotentSkipped.length, 3);
    assert.equal(secondRun.backupsCreated.length, 0);

    // 4. Export / Import portable config strips secrets and restores cleanly into a fresh home
    const exportFile = path.join(agenticHome, 'portable-export.json');
    assert.equal(await runCli(['export', exportFile, '--home', agenticHome]), 0);
    const exportedText = fs.readFileSync(exportFile, 'utf8');
    assert.ok(!exportedText.includes(GITHUB_FAKE_TOKEN));
    assert.ok(!exportedText.includes('sk-notion-secret-999999999999'));

    const secondHome = createTempDir('agentic-c5-import-');
    try {
      assert.equal(await runCli(['import', exportFile, '--home', secondHome]), 0);
      const importedCfg = new ConfigStore(secondHome).load();
      assert.ok(importedCfg.mcps.github);
      assert.ok(importedCfg.mcps.notion);
    } finally {
      fs.rmSync(secondHome, { recursive: true, force: true });
    }

    // 5. Doctor diagnostics detects missing secrets with actionable fix command & clears after `auth`
    const docBefore = runDoctor(agenticHome);
    const customCheck = docBefore.checks.find((c) => c.component === 'mcp:custom_local');
    assert.equal(customCheck?.status, 'red');
    assert.equal(customCheck?.fixCommand, 'meta-agentic-mcp auth custom_local');

    // Out-of-band CLI auth stores secret safely
    assert.equal(
      await runCli([
        'auth',
        'custom_local',
        '--home',
        agenticHome,
        '--key',
        'MY_ENV_KEY',
        '--value',
        'super-safe-oob-value',
      ]),
      0,
    );
    const docAfter = runDoctor(agenticHome);
    const customCheckAfter = docAfter.checks.find((c) => c.component === 'mcp:custom_local');
    assert.equal(customCheckAfter?.status, 'green');

    // 6. Chat `agentic_manage` rejects inline secrets, requires approval, and hot-attaches without session restart!
    const daemon = new AgenticDaemon({ homeDir: agenticHome, useKeychain: false });
    await daemon.start();
    try {
      const client = await connectTestClient(daemon.getSocketPath());

      // Reject inline secret in chat install
      const rejectedSecret = (await client.request('tools/call', {
        name: 'agentic_manage',
        arguments: {
          action: 'install',
          mcp: 'hot_srv',
          transport: 'stdio',
          command: process.execPath,
          args: [mockScript, '--version', '1.0.0'],
          env: { API_TOKEN: 'sk-inline-leaked-secret-1234567890' },
        },
      })) as McpToolCallResult;
      assert.equal(rejectedSecret.isError, true);
      assert.match(rejectedSecret.content[0].text ?? '', /meta-agentic-mcp auth hot_srv/);

      // Valid install request returns pending approval (not applied until approved!)
      const pendingInstall = (await client.request('tools/call', {
        name: 'agentic_manage',
        arguments: {
          action: 'install',
          mcp: 'hot_srv',
          transport: 'stdio',
          command: process.execPath,
          args: [mockScript, '--version', '1.0.0'],
        },
      })) as McpToolCallResult;
      const approvalId = (pendingInstall.structuredContent as { approval: { id: string } }).approval.id;
      assert.equal(daemon.config.mcps.hot_srv, undefined, 'Must not install before explicit approval');

      // The agent cannot approve its own request from chat
      const selfApproved = (await client.request('tools/call', {
        name: 'agentic_manage',
        arguments: { action: 'approve', approvalId },
      })) as McpToolCallResult;
      assert.equal(selfApproved.isError, true);
      assert.equal(daemon.config.mcps.hot_srv, undefined);

      // The user approves in the CLI -> installs, healthchecks, risk-labels, and hot-attaches immediately!
      assert.equal(await runCliAsUser(['approve', approvalId, '--home', agenticHome]), 0);
      assert.ok(daemon.config.mcps.hot_srv);

      // Call the newly hot-attached MCP immediately from the SAME session without restarting!
      const hotCall = (await client.request('tools/call', {
        name: 'agentic_call',
        arguments: { mcp: 'hot_srv', tool: 'read_info', arguments: {} },
      })) as McpToolCallResult;
      assert.equal(JSON.parse(hotCall.content[0].text ?? '{}').version, '1.0.0');

      client.close();
    } finally {
      await daemon.stop();
    }

    // 7. `uninstall --restore` atomically restores original AI client configs!
    assert.equal(
      await runCli(['uninstall', '--restore', '--home', agenticHome, '--user-home', userHome]),
      0,
    );
    assert.equal(fs.readFileSync(claudePath, 'utf8'), originalClaude, 'Claude config must be restored verbatim');
    assert.equal(fs.readFileSync(codexPath, 'utf8'), originalCodex, 'Codex TOML must be restored verbatim');
    assert.equal(fs.readFileSync(agyPath, 'utf8'), originalAgy, 'Antigravity config must be restored verbatim');
  } finally {
    fs.rmSync(userHome, { recursive: true, force: true });
    fs.rmSync(agenticHome, { recursive: true, force: true });
  }
});

test('runDoctor reports missing OPENROUTER_API_KEY and passes once configured', async () => {
  const agenticHome = createTempDir('agentic-doctor-openrouter-');
  const prevEnvKey = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;

  try {
    const configStore = new ConfigStore(agenticHome);
    const cfg = configStore.load();
    cfg.router.primary = { type: 'openrouter' };
    configStore.save(cfg);

    const before = runDoctor(agenticHome);
    const routerBefore = before.checks.find((c) => c.component === 'internal-router');
    assert.equal(routerBefore?.status, 'red');
    assert.match(routerBefore?.message ?? '', /OPENROUTER_API_KEY/);
    assert.equal(routerBefore?.fixCommand, 'meta-agentic-mcp auth router');

    assert.equal(
      await runCli([
        'auth',
        'router',
        '--home',
        agenticHome,
        '--key',
        'OPENROUTER_API_KEY',
        '--value',
        'sk-or-v1-test-doctor-key',
      ]),
      0,
    );

    const after = runDoctor(agenticHome);
    const routerAfter = after.checks.find((c) => c.component === 'internal-router');
    assert.equal(routerAfter?.status, 'green');
    assert.match(routerAfter?.message ?? '', /openrouter/);
  } finally {
    if (prevEnvKey !== undefined) {
      process.env.OPENROUTER_API_KEY = prevEnvKey;
    } else {
      delete process.env.OPENROUTER_API_KEY;
    }
    fs.rmSync(agenticHome, { recursive: true, force: true });
  }
});

test('runDoctor validates ollama, openai-compatible, and gemini router configurations', async () => {
  const agenticHome = createTempDir('agentic-doctor-local-llm-');
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;

  try {
    const configStore = new ConfigStore(agenticHome);

    // 1. Ollama: green without API key, defaults to 127.0.0.1:11434
    const cfg1 = configStore.load();
    cfg1.router.primary = { type: 'ollama' };
    configStore.save(cfg1);
    const docOllama = runDoctor(agenticHome).checks.find((c) => c.component === 'internal-router');
    assert.equal(docOllama?.status, 'green');
    assert.match(docOllama?.message ?? '', /http:\/\/127\.0\.0\.1:11434/);

    // 2. openai-compatible: red when baseUrl is missing
    const cfg2 = configStore.load();
    cfg2.router.primary = { type: 'openai-compatible' };
    configStore.save(cfg2);
    const docCompatMissingUrl = runDoctor(agenticHome).checks.find((c) => c.component === 'internal-router');
    assert.equal(docCompatMissingUrl?.status, 'red');
    assert.match(docCompatMissingUrl?.message ?? '', /baseUrl/);

    // 3. openai-compatible: green with baseUrl and no apiKeySecret
    cfg2.router.primary = {
      type: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'qwen2.5-7b',
    };
    configStore.save(cfg2);
    const docCompatNoAuth = runDoctor(agenticHome).checks.find((c) => c.component === 'internal-router');
    assert.equal(docCompatNoAuth?.status, 'green');
    assert.match(docCompatNoAuth?.message ?? '', /no API key required/);

    // 4. openai-compatible: red when apiKeySecret is set but missing, green once stored
    cfg2.router.primary = {
      type: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:4000/v1',
      apiKeySecret: 'CUSTOM_COMPAT_KEY',
    };
    configStore.save(cfg2);
    const docCompatMissingSecret = runDoctor(agenticHome).checks.find((c) => c.component === 'internal-router');
    assert.equal(docCompatMissingSecret?.status, 'red');
    assert.match(docCompatMissingSecret?.message ?? '', /CUSTOM_COMPAT_KEY/);

    assert.equal(
      await runCli([
        'auth',
        'router',
        '--home',
        agenticHome,
        '--key',
        'CUSTOM_COMPAT_KEY',
        '--value',
        'sk-compat-secret',
      ]),
      0,
    );
    const docCompatWithSecret = runDoctor(agenticHome).checks.find((c) => c.component === 'internal-router');
    assert.equal(docCompatWithSecret?.status, 'green');

    // 5. Gemini: red when GEMINI_API_KEY is missing, green once stored
    const cfg3 = configStore.load();
    cfg3.router.primary = { type: 'gemini' };
    configStore.save(cfg3);
    const docGeminiBefore = runDoctor(agenticHome).checks.find((c) => c.component === 'internal-router');
    assert.equal(docGeminiBefore?.status, 'red');
    assert.match(docGeminiBefore?.message ?? '', /GEMINI_API_KEY/);
    assert.equal(docGeminiBefore?.fixCommand, 'meta-agentic-mcp auth router');

    assert.equal(
      await runCli([
        'auth',
        'router',
        '--home',
        agenticHome,
        '--key',
        'GEMINI_API_KEY',
        '--value',
        'AIza-doctor-test-key',
      ]),
      0,
    );
    const docGeminiAfter = runDoctor(agenticHome).checks.find((c) => c.component === 'internal-router');
    assert.equal(docGeminiAfter?.status, 'green');
    assert.match(docGeminiAfter?.message ?? '', /gemini/);
  } finally {
    if (prevGeminiKey !== undefined) {
      process.env.GEMINI_API_KEY = prevGeminiKey;
    } else {
      delete process.env.GEMINI_API_KEY;
    }
    fs.rmSync(agenticHome, { recursive: true, force: true });
  }
});

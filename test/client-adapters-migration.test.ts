import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ClientMigrator,
  ConfigStore,
  createJsoncClientAdapter,
  DEFAULT_CLIENT_ADAPTERS,
  parseJsonc,
  runCli,
  SecretStore,
} from '../src/index.js';
import { createTempDir } from './helpers/test-utils.js';

function writeWithDirs(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function getPlatformAppSupportDir(userHome: string, platform: NodeJS.Platform): string {
  if (platform === 'darwin') return path.join(userHome, 'Library', 'Application Support');
  if (platform === 'win32') return path.join(userHome, 'AppData', 'Roaming');
  return path.join(userHome, '.config');
}

test('Declarative client adapter registry exposes all 12 clients, cross-platform paths, and supports custom adapters', () => {
  const ids = DEFAULT_CLIENT_ADAPTERS.map((a) => a.id);
  for (const expected of [
    'claude-code',
    'claude-desktop',
    'codex',
    'antigravity',
    'grok',
    'cursor',
    'windsurf',
    'vscode',
    'cline',
    'roo-code',
    'zed',
    'project',
  ]) {
    assert.ok(ids.includes(expected as (typeof ids)[number]), `Missing built-in adapter: ${expected}`);
  }

  const agenticHome = createTempDir('agentic-reg-home-');
  const userHome = createTempDir('agentic-reg-user-');
  const projectCwd = createTempDir('agentic-reg-proj-');

  try {
    const configStore = new ConfigStore(agenticHome);
    const secretStore = new SecretStore({ homeDir: agenticHome, useKeychain: false });

    // Check macOS, Linux, and Windows path resolution
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const migrator = new ClientMigrator(configStore, secretStore, {
        userHome,
        projectCwd,
        platform,
        env: {},
      });
      const candidates = migrator.getCandidateClientFiles();
      const byClient = (id: string) => candidates.filter((c) => c.client === id).map((c) => c.filePath);

      assert.ok(
        byClient('claude-desktop').some((p) => p.endsWith('claude_desktop_config.json')),
        `${platform}: claude-desktop candidate missing`,
      );
      assert.ok(
        byClient('cursor').includes(path.join(userHome, '.cursor', 'mcp.json')) &&
          byClient('cursor').includes(path.join(projectCwd, '.cursor', 'mcp.json')),
        `${platform}: cursor global and project candidates missing`,
      );
      assert.ok(
        byClient('windsurf').includes(path.join(userHome, '.codeium', 'windsurf', 'mcp_config.json')),
        `${platform}: windsurf candidate missing`,
      );
      assert.ok(
        byClient('vscode').some((p) => p.endsWith(path.join('Code', 'User', 'mcp.json'))) &&
          byClient('vscode').includes(path.join(projectCwd, '.vscode', 'mcp.json')),
        `${platform}: vscode user and project candidates missing`,
      );
      assert.ok(
        byClient('cline').some((p) => p.endsWith('cline_mcp_settings.json')),
        `${platform}: cline candidate missing`,
      );
      assert.ok(
        byClient('roo-code').some((p) => p.endsWith('cline_mcp_settings.json')),
        `${platform}: roo-code candidate missing`,
      );
      assert.ok(
        byClient('zed').some((p) => p.endsWith(path.join('zed', 'settings.json')) || p.endsWith(path.join('Zed', 'settings.json'))),
        `${platform}: zed candidate missing`,
      );
    }

    // Custom adapter registration works declaratively
    const customPath = path.join(userHome, '.custom-ide', 'mcp.json');
    writeWithDirs(
      customPath,
      JSON.stringify({ customServers: { linear: { command: 'npx', args: ['-y', 'linear-mcp'] } } }, null, 2),
    );
    const customAdapter = createJsoncClientAdapter({
      id: 'project',
      displayName: 'Custom IDE',
      serverKeys: ['customServers'],
      getCandidatePaths: (ctx) => [path.join(ctx.userHome, '.custom-ide', 'mcp.json')],
    });
    const customMigrator = new ClientMigrator(configStore, secretStore, {
      userHome,
      adapters: [customAdapter],
    });
    const scanRes = customMigrator.scan();
    assert.equal(scanRes.length, 1);
    assert.ok(scanRes[0].servers.linear);
  } finally {
    fs.rmSync(agenticHome, { recursive: true, force: true });
    fs.rmSync(userHome, { recursive: true, force: true });
    fs.rmSync(projectCwd, { recursive: true, force: true });
  }
});

test('Auto-discovery, dry-run, migration, safety guarantees, idempotency, and uninstall --restore for Claude Desktop, Cursor, Windsurf, VS Code, Cline/Roo Code, and Zed', async () => {
  const userHome = createTempDir('agentic-newclients-user-');
  const projectCwd = createTempDir('agentic-newclients-proj-');
  const agenticHome = createTempDir('agentic-newclients-home-');
  const appSupport = getPlatformAppSupportDir(userHome, process.platform);

  // 1. Claude Desktop (claude_desktop_config.json) with plaintext secret and self-reference loop
  const claudeDesktopPath = path.join(appSupport, 'Claude', 'claude_desktop_config.json');
  const originalClaudeDesktop = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "~/Documents"],
      "env": {
        "FS_API_TOKEN": "sk-claude-desktop-secret-1111111111"
      }
    },
    "meta-agentic-mcp": {
      "command": "npx",
      "args": ["-y", "meta-agentic-mcp"]
    }
  }
}
`;
  writeWithDirs(claudeDesktopPath, originalClaudeDesktop);

  // 2. Cursor global (~/.cursor/mcp.json) & project (<cwd>/.cursor/mcp.json)
  const cursorGlobalPath = path.join(userHome, '.cursor', 'mcp.json');
  const originalCursorGlobal = `{
  "mcpServers": {
    "cursor_postgres": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-postgres"],
      "env": {
        "DATABASE_TOKEN": "ghp_cursor_global_secret_2222222222"
      }
    }
  }
}
`;
  writeWithDirs(cursorGlobalPath, originalCursorGlobal);

  const cursorProjectPath = path.join(projectCwd, '.cursor', 'mcp.json');
  const originalCursorProject = `{
  "mcpServers": {
    "cursor_local_tool": {
      "command": "node",
      "args": ["./tools/cursor-helper.js"]
    }
  }
}
`;
  writeWithDirs(cursorProjectPath, originalCursorProject);

  // 3. Windsurf (~/.codeium/windsurf/mcp_config.json) with remote serverUrl & auth header
  const windsurfPath = path.join(userHome, '.codeium', 'windsurf', 'mcp_config.json');
  const originalWindsurf = `{
  "mcpServers": {
    "windsurf_remote": {
      "serverUrl": "https://mcp.example.com/windsurf",
      "headers": {
        "Authorization": "Bearer sk-windsurf-remote-secret-3333333333"
      }
    }
  }
}
`;
  writeWithDirs(windsurfPath, originalWindsurf);

  // 4. VS Code user mcp.json (`servers` key + `inputs` + comments) & project `.vscode/mcp.json` (`mcpServers` key)
  const vscodeUserPath = path.join(appSupport, 'Code', 'User', 'mcp.json');
  const originalVscodeUser = `// VS Code user MCP settings
{
  // Keep user inputs intact
  "inputs": [
    {
      "id": "gh-token",
      "type": "promptString",
      "description": "GitHub Token"
    }
  ],
  "servers": {
    "vscode_github": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_TOKEN": "\${env:VSCODE_GH_TOKEN}"
      }
    }
  }
}
`;
  writeWithDirs(vscodeUserPath, originalVscodeUser);

  const vscodeProjectPath = path.join(projectCwd, '.vscode', 'mcp.json');
  const originalVscodeProject = `{
  "mcpServers": {
    "vscode_workspace_mcp": {
      "command": "npx",
      "args": ["-y", "@example/vscode-workspace-mcp"]
    }
  }
}
`;
  writeWithDirs(vscodeProjectPath, originalVscodeProject);

  // 5. Cline & Roo Code (cline_mcp_settings.json) — Roo Code also triggers conflict on `vscode_github`
  const clinePath = path.join(
    appSupport,
    'Code',
    'User',
    'globalStorage',
    'saoudrizwan.claude-dev',
    'settings',
    'cline_mcp_settings.json',
  );
  const originalCline = `{
  "mcpServers": {
    "cline_sentry": {
      "command": "npx",
      "args": ["-y", "@sentry/mcp-server"],
      "disabled": false,
      "autoApprove": ["list_issues"]
    }
  }
}
`;
  writeWithDirs(clinePath, originalCline);

  const rooCodePath = path.join(
    appSupport,
    'Code',
    'User',
    'globalStorage',
    'rooveterinaryinc.roo-cline',
    'settings',
    'cline_mcp_settings.json',
  );
  const originalRooCode = `{
  "mcpServers": {
    "roo_linear": {
      "command": "npx",
      "args": ["-y", "@linear/mcp-server"]
    },
    "vscode_github": {
      "command": "npx",
      "args": ["-y", "@conflicting/github-mcp"]
    }
  }
}
`;
  writeWithDirs(rooCodePath, originalRooCode);

  // 6. Zed (settings.json with `context_servers`, both direct and nested `command.path` entries, non-MCP settings, and JSONC comments)
  const zedPath = path.join(userHome, '.config', 'zed', 'settings.json');
  const originalZed = `// Zed user settings file
{
  // Appearance
  "theme": "One Dark",
  "ui_font_size": 16, // keep inline comment
  /* MCP context servers section */
  "context_servers": {
    "zed_direct": {
      "command": "npx",
      "args": ["-y", "@zed/direct-mcp"],
      "env": {
        "ZED_API_KEY": "sk-zed-direct-secret-4444444444"
      }
    },
    "zed_nested": {
      "source": "custom",
      "command": {
        "path": "node",
        "args": ["./zed-helper.js"],
        "env": {
          "ZED_NESTED_TOKEN": "sk-zed-nested-secret-5555555555"
        }
      }
    },
  },
  // Editor behavior
  "vim_mode": true,
  "telemetry": {
    "metrics": false
  }
}
`;
  writeWithDirs(zedPath, originalZed);

  const allOriginals: Array<[string, string]> = [
    [claudeDesktopPath, originalClaudeDesktop],
    [cursorGlobalPath, originalCursorGlobal],
    [cursorProjectPath, originalCursorProject],
    [windsurfPath, originalWindsurf],
    [vscodeUserPath, originalVscodeUser],
    [vscodeProjectPath, originalVscodeProject],
    [clinePath, originalCline],
    [rooCodePath, originalRooCode],
    [zedPath, originalZed],
  ];

  try {
    const configStore = new ConfigStore(agenticHome);
    const secretStore = new SecretStore({ homeDir: agenticHome, useKeychain: false });
    const migrator = new ClientMigrator(configStore, secretStore, {
      userHome,
      projectCwd,
    });

    // 1. Dry-run discovers all 9 files across all 6 new client families without modifying anything
    const dryRes = migrator.migrate({ dryRun: true });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.discoveredClients.length, 9);
    assert.equal(dryRes.updatedClientFiles.length, 9);
    assert.equal(dryRes.backupsCreated.length, 0);
    assert.ok(dryRes.skippedSelfReferences.includes('meta-agentic-mcp'));
    assert.equal(dryRes.conflicts.length, 1);
    assert.equal(dryRes.conflicts[0].mcpName, 'vscode_github');

    for (const [filePath, original] of allOriginals) {
      assert.equal(fs.readFileSync(filePath, 'utf8'), original, `Dry-run must not modify ${filePath}`);
    }
    assert.equal(secretStore.get('FILESYSTEM_FS_API_TOKEN'), undefined, 'Dry-run must not persist secrets');

    // 2. Real migration
    const migRes = migrator.migrate({ dryRun: false });
    assert.equal(migRes.backupsCreated.length, 9, 'Every client file must get a unique backup');
    assert.equal(
      new Set(migRes.backupsCreated.map((b) => b.backupPath)).size,
      9,
      'Backup paths must not collide even for same-basename files like Cursor/VS Code mcp.json',
    );
    assert.equal(migRes.updatedClientFiles.length, 9);

    const cfg = configStore.load();
    for (const expectedMcp of [
      'filesystem',
      'cursor_postgres',
      'cursor_local_tool',
      'windsurf_remote',
      'vscode_github',
      'vscode_workspace_mcp',
      'cline_sentry',
      'roo_linear',
      'zed_direct',
      'zed_nested',
    ]) {
      assert.ok(cfg.mcps[expectedMcp], `Expected migrated MCP "${expectedMcp}" in config.json`);
    }
    assert.equal(cfg.mcps['meta-agentic-mcp'], undefined, 'Self-reference must be excluded');

    // Check normalized paths, transport, autoUpdate classification, and extracted secrets
    assert.equal(cfg.mcps.filesystem.args?.[2], path.join(userHome, 'Documents'));
    assert.equal(cfg.mcps.cursor_local_tool.autoUpdate, false);
    assert.equal(cfg.mcps.cursor_local_tool.args?.[0], path.resolve(path.dirname(cursorProjectPath), './tools/cursor-helper.js'));
    assert.equal(cfg.mcps.windsurf_remote.transport, 'http');
    assert.equal(cfg.mcps.windsurf_remote.url, 'https://mcp.example.com/windsurf');
    assert.equal(cfg.mcps.vscode_github.env?.GITHUB_TOKEN, '${secret:VSCODE_GH_TOKEN}');
    assert.equal(cfg.mcps.zed_nested.command, 'node');
    assert.equal(cfg.mcps.zed_nested.autoUpdate, false);
    assert.equal(cfg.mcps.zed_nested.args?.[0], path.resolve(path.dirname(zedPath), './zed-helper.js'));

    const rawConfig = fs.readFileSync(configStore.configPath, 'utf8');
    for (const leaked of [
      'sk-claude-desktop-secret-1111111111',
      'ghp_cursor_global_secret_2222222222',
      'sk-windsurf-remote-secret-3333333333',
      'sk-zed-direct-secret-4444444444',
      'sk-zed-nested-secret-5555555555',
    ]) {
      assert.ok(!rawConfig.includes(leaked), `Plaintext secret must not remain in config.json: ${leaked}`);
    }
    assert.equal(secretStore.get('FILESYSTEM_FS_API_TOKEN'), 'sk-claude-desktop-secret-1111111111');
    assert.equal(secretStore.get('CURSOR_POSTGRES_DATABASE_TOKEN'), 'ghp_cursor_global_secret_2222222222');
    assert.equal(secretStore.get('WINDSURF_REMOTE_AUTHORIZATION'), 'Bearer sk-windsurf-remote-secret-3333333333');
    assert.equal(secretStore.get('ZED_DIRECT_ZED_API_KEY'), 'sk-zed-direct-secret-4444444444');
    assert.equal(secretStore.get('ZED_NESTED_ZED_NESTED_TOKEN'), 'sk-zed-nested-secret-5555555555');

    // Verify VS Code user mcp.json kept `servers` key, `inputs`, and JSONC comments
    const newVscodeUser = fs.readFileSync(vscodeUserPath, 'utf8');
    assert.match(newVscodeUser, /\/\/ VS Code user MCP settings/);
    assert.match(newVscodeUser, /\/\/ Keep user inputs intact/);
    const parsedVscodeUser = parseJsonc<Record<string, unknown>>(newVscodeUser);
    assert.ok(Array.isArray(parsedVscodeUser.inputs), 'VS Code inputs must be preserved');
    assert.deepEqual(parsedVscodeUser.servers, {
      'meta-agentic-mcp': {
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'meta-agentic-mcp'],
      },
    });

    // Verify VS Code project `.vscode/mcp.json` kept its `mcpServers` key
    const parsedVscodeProj = parseJsonc<Record<string, unknown>>(fs.readFileSync(vscodeProjectPath, 'utf8'));
    assert.deepEqual(parsedVscodeProj.mcpServers, {
      'meta-agentic-mcp': {
        command: 'npx',
        args: ['-y', 'meta-agentic-mcp'],
      },
    });

    // Verify Zed settings.json preserved ALL JSONC comments AND all non-MCP settings
    const newZed = fs.readFileSync(zedPath, 'utf8');
    assert.match(newZed, /\/\/ Zed user settings file/);
    assert.match(newZed, /\/\/ Appearance/);
    assert.match(newZed, /\/\/ keep inline comment/);
    assert.match(newZed, /\/\* MCP context servers section \*\//);
    assert.match(newZed, /\/\/ Editor behavior/);
    const parsedZed = parseJsonc<Record<string, unknown>>(newZed);
    assert.equal(parsedZed.theme, 'One Dark');
    assert.equal(parsedZed.ui_font_size, 16);
    assert.equal(parsedZed.vim_mode, true);
    assert.deepEqual(parsedZed.telemetry, { metrics: false });
    assert.deepEqual(parsedZed.context_servers, {
      'meta-agentic-mcp': {
        command: 'npx',
        args: ['-y', 'meta-agentic-mcp'],
      },
    });

    // 3. Idempotent re-run skips all 9 already-migrated files and creates 0 backups
    const secondRun = migrator.migrate({ dryRun: false });
    assert.equal(secondRun.idempotentSkipped.length, 9);
    assert.equal(secondRun.backupsCreated.length, 0);
    assert.equal(secondRun.updatedClientFiles.length, 0);

    // 4. `uninstall --restore` atomically restores all 9 original files verbatim
    const exitCode = await runCli([
      'uninstall',
      '--restore',
      '--home',
      agenticHome,
      '--user-home',
      userHome,
      '--cwd',
      projectCwd,
    ]);
    assert.equal(exitCode, 0);
    for (const [filePath, original] of allOriginals) {
      assert.equal(
        fs.readFileSync(filePath, 'utf8'),
        original,
        `uninstall --restore must restore ${filePath} verbatim`,
      );
    }
  } finally {
    fs.rmSync(userHome, { recursive: true, force: true });
    fs.rmSync(projectCwd, { recursive: true, force: true });
    fs.rmSync(agenticHome, { recursive: true, force: true });
  }
});

test('VS Code mcp.json with both servers and mcpServers consolidates cleanly into servers without leaving stale entries', () => {
  const userHome = createTempDir('agentic-vscode-both-user-');
  const projectCwd = createTempDir('agentic-vscode-both-proj-');
  const agenticHome = createTempDir('agentic-vscode-both-home-');

  const vscodeProjPath = path.join(projectCwd, '.vscode', 'mcp.json');
  const original = `// Dual-key VS Code config
{
  "servers": {
    "srv_a": { "type": "stdio", "command": "npx", "args": ["-y", "@example/a"] }
  },
  "mcpServers": {
    "srv_b": { "command": "npx", "args": ["-y", "@example/b"] }
  }
}
`;
  writeWithDirs(vscodeProjPath, original);

  try {
    const configStore = new ConfigStore(agenticHome);
    const secretStore = new SecretStore({ homeDir: agenticHome, useKeychain: false });
    const migrator = new ClientMigrator(configStore, secretStore, { userHome, projectCwd });

    const res = migrator.migrate({ dryRun: false });
    assert.ok(res.migratedMcps.includes('srv_a'));
    assert.ok(res.migratedMcps.includes('srv_b'));

    const updatedRaw = fs.readFileSync(vscodeProjPath, 'utf8');
    assert.match(updatedRaw, /\/\/ Dual-key VS Code config/);
    const parsed = parseJsonc<Record<string, unknown>>(updatedRaw);
    assert.equal(parsed.mcpServers, undefined, 'Stale mcpServers key must be removed after consolidation');
    assert.deepEqual(parsed.servers, {
      'meta-agentic-mcp': {
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'meta-agentic-mcp'],
      },
    });

    // Re-run is idempotent
    const second = migrator.migrate({ dryRun: false });
    assert.deepEqual(second.idempotentSkipped, [vscodeProjPath]);

    // Restore brings back original verbatim
    const restored = migrator.restoreAllBackups();
    assert.deepEqual(restored.restored, [vscodeProjPath]);
    assert.equal(fs.readFileSync(vscodeProjPath, 'utf8'), original);
  } finally {
    fs.rmSync(userHome, { recursive: true, force: true });
    fs.rmSync(projectCwd, { recursive: true, force: true });
    fs.rmSync(agenticHome, { recursive: true, force: true });
  }
});

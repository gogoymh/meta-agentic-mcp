import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SubMcpConfig } from '../config/types.js';
import { atomicWriteFile, ConfigStore } from '../config/store.js';
import { SecretStore } from '../config/secrets.js';
import {
  isSelfReferenceMcp,
  normalizeMigratedServer,
  parseCodexTomlMcps,
  parseJsoncMcpServers,
  parseZedContextServers,
  replaceCodexTomlWithAgentic,
  replaceZedContextServersWithAgentic,
  rewriteJsoncMcpServers,
  RewriteJsoncMcpOptions,
  WarningSink,
} from './parsers.js';

export type ClientKind =
  | 'claude-code'
  | 'claude-desktop'
  | 'codex'
  | 'antigravity'
  | 'grok'
  | 'cursor'
  | 'windsurf'
  | 'vscode'
  | 'cline'
  | 'roo-code'
  | 'zed'
  | 'project';

export type ConfigFormat = 'jsonc' | 'toml';

export interface CandidateContext {
  userHome: string;
  projectCwd?: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
}

export interface ClientAdapter {
  readonly id: ClientKind;
  readonly displayName: string;
  readonly format: ConfigFormat;
  getCandidatePaths(ctx: CandidateContext): string[];
  parseServers(raw: string): Record<string, Record<string, unknown>>;
  rewriteWithAgentic(
    raw: string,
    agenticCommand: string,
    agenticArgs: string[],
    onWarning?: WarningSink,
  ): string;
}

export interface DiscoveredClientConfig {
  client: ClientKind;
  filePath: string;
  format: ConfigFormat;
  servers: Record<string, Record<string, unknown>>;
  alreadyMigrated: boolean;
  parseError?: string;
}

export interface MigrationConflict {
  mcpName: string;
  existingSource: string;
  conflictingSource: string;
}

export interface BackupEntry {
  client: ClientKind;
  originalPath: string;
  backupPath: string;
  backedUpAt: string;
}

export interface MigrationManifest {
  version: number;
  createdAt: string;
  backups: BackupEntry[];
}

export interface MigrationResult {
  dryRun: boolean;
  discoveredClients: DiscoveredClientConfig[];
  migratedMcps: string[];
  skippedSelfReferences: string[];
  conflicts: MigrationConflict[];
  extractedSecrets: string[];
  backupsCreated: BackupEntry[];
  updatedClientFiles: string[];
  idempotentSkipped: string[];
  /** Files where comments or formatting could not be kept. */
  warnings: string[];
}

export interface MigratorOptions {
  userHome?: string;
  projectCwd?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  agenticCommand?: string;
  agenticArgs?: string[];
  adapters?: readonly ClientAdapter[];
}

function getAppSupportDir(ctx: CandidateContext): string {
  const isDefaultHome = path.resolve(ctx.userHome) === path.resolve(os.homedir());
  if (ctx.platform === 'darwin') {
    return path.join(ctx.userHome, 'Library', 'Application Support');
  }
  if (ctx.platform === 'win32') {
    if (isDefaultHome && ctx.env.APPDATA) return ctx.env.APPDATA;
    return path.join(ctx.userHome, 'AppData', 'Roaming');
  }
  if (isDefaultHome && ctx.env.XDG_CONFIG_HOME) return ctx.env.XDG_CONFIG_HOME;
  return path.join(ctx.userHome, '.config');
}

function getXdgConfigDir(ctx: CandidateContext): string {
  const isDefaultHome = path.resolve(ctx.userHome) === path.resolve(os.homedir());
  if (isDefaultHome && ctx.env.XDG_CONFIG_HOME) return ctx.env.XDG_CONFIG_HOME;
  return path.join(ctx.userHome, '.config');
}

function getEditorGlobalStoragePaths(
  ctx: CandidateContext,
  extensionId: string,
  filenames: readonly string[],
): string[] {
  const appSupport = getAppSupportDir(ctx);
  const editors = ['Code', 'Code - Insiders', 'Cursor'];
  const paths: string[] = [];
  for (const editor of editors) {
    for (const filename of filenames) {
      paths.push(path.join(appSupport, editor, 'User', 'globalStorage', extensionId, 'settings', filename));
    }
  }
  return paths;
}

export interface JsoncAdapterSpec {
  id: ClientKind;
  displayName: string;
  serverKeys?: readonly string[];
  preferredKey?: string;
  buildEntry?: RewriteJsoncMcpOptions['buildEntry'];
  getCandidatePaths: (ctx: CandidateContext) => string[];
}

/**
 * Helper to declare a JSON/JSONC-based MCP client adapter concisely.
 */
export function createJsoncClientAdapter(spec: JsoncAdapterSpec): ClientAdapter {
  const serverKeys = spec.serverKeys ?? ['mcpServers'];
  return {
    id: spec.id,
    displayName: spec.displayName,
    format: 'jsonc',
    getCandidatePaths: spec.getCandidatePaths,
    parseServers(raw: string) {
      return parseJsoncMcpServers(raw, serverKeys);
    },
    rewriteWithAgentic(raw, agenticCommand, agenticArgs, onWarning) {
      return rewriteJsoncMcpServers(raw, {
        onWarning,
        serverKeys,
        preferredKey: spec.preferredKey,
        agenticCommand,
        agenticArgs,
        buildEntry: spec.buildEntry,
      });
    },
  };
}

/**
 * Declarative registry of built-in MCP client adapters.
 * Add new MCP clients here to automatically enable discovery, migration, backup, and restore.
 */
export const DEFAULT_CLIENT_ADAPTERS: readonly ClientAdapter[] = [
  createJsoncClientAdapter({
    id: 'claude-code',
    displayName: 'Claude Code',
    getCandidatePaths: (ctx) => [
      path.join(ctx.userHome, '.claude.json'),
      path.join(ctx.userHome, '.claude', 'settings.json'),
    ],
  }),
  createJsoncClientAdapter({
    id: 'claude-desktop',
    displayName: 'Claude Desktop',
    getCandidatePaths: (ctx) => [
      path.join(getAppSupportDir(ctx), 'Claude', 'claude_desktop_config.json'),
    ],
  }),
  {
    id: 'codex',
    displayName: 'Codex',
    format: 'toml',
    getCandidatePaths: (ctx) => [path.join(ctx.userHome, '.codex', 'config.toml')],
    parseServers(raw: string) {
      return parseCodexTomlMcps(raw) as unknown as Record<string, Record<string, unknown>>;
    },
    rewriteWithAgentic(raw: string, agenticCommand: string, agenticArgs: string[]) {
      return replaceCodexTomlWithAgentic(raw, agenticCommand, agenticArgs);
    },
  },
  createJsoncClientAdapter({
    id: 'antigravity',
    displayName: 'Antigravity',
    getCandidatePaths: (ctx) => [
      path.join(ctx.userHome, '.gemini', 'antigravity', 'mcp_config.json'),
    ],
  }),
  createJsoncClientAdapter({
    id: 'grok',
    displayName: 'Grok',
    getCandidatePaths: (ctx) => [path.join(ctx.userHome, '.grok', 'mcp.json')],
  }),
  createJsoncClientAdapter({
    id: 'cursor',
    displayName: 'Cursor',
    getCandidatePaths: (ctx) => {
      const paths = [path.join(ctx.userHome, '.cursor', 'mcp.json')];
      if (ctx.projectCwd) {
        paths.push(path.join(ctx.projectCwd, '.cursor', 'mcp.json'));
      }
      return paths;
    },
  }),
  createJsoncClientAdapter({
    id: 'windsurf',
    displayName: 'Windsurf',
    getCandidatePaths: (ctx) => [
      path.join(ctx.userHome, '.codeium', 'windsurf', 'mcp_config.json'),
    ],
  }),
  createJsoncClientAdapter({
    id: 'vscode',
    displayName: 'VS Code',
    serverKeys: ['servers', 'mcpServers'],
    preferredKey: 'servers',
    buildEntry: (targetKey, command, args) =>
      targetKey === 'servers' ? { type: 'stdio', command, args } : { command, args },
    getCandidatePaths: (ctx) => {
      const appSupport = getAppSupportDir(ctx);
      const paths = [
        path.join(appSupport, 'Code', 'User', 'mcp.json'),
        path.join(appSupport, 'Code - Insiders', 'User', 'mcp.json'),
      ];
      if (ctx.projectCwd) {
        paths.push(path.join(ctx.projectCwd, '.vscode', 'mcp.json'));
      }
      return paths;
    },
  }),
  createJsoncClientAdapter({
    id: 'cline',
    displayName: 'Cline',
    getCandidatePaths: (ctx) =>
      getEditorGlobalStoragePaths(ctx, 'saoudrizwan.claude-dev', ['cline_mcp_settings.json']),
  }),
  createJsoncClientAdapter({
    id: 'roo-code',
    displayName: 'Roo Code',
    getCandidatePaths: (ctx) =>
      getEditorGlobalStoragePaths(ctx, 'rooveterinaryinc.roo-cline', [
        'mcp_settings.json',
        'cline_mcp_settings.json',
      ]),
  }),
  {
    id: 'zed',
    displayName: 'Zed',
    format: 'jsonc',
    getCandidatePaths: (ctx) => {
      const paths: string[] = [];
      if (ctx.platform === 'win32') {
        paths.push(path.join(getAppSupportDir(ctx), 'Zed', 'settings.json'));
      }
      paths.push(path.join(getXdgConfigDir(ctx), 'zed', 'settings.json'));
      if (ctx.projectCwd) {
        paths.push(path.join(ctx.projectCwd, '.zed', 'settings.json'));
      }
      return paths;
    },
    parseServers(raw: string) {
      return parseZedContextServers(raw);
    },
    rewriteWithAgentic(raw, agenticCommand, agenticArgs, onWarning) {
      return replaceZedContextServersWithAgentic(raw, agenticCommand, agenticArgs, onWarning);
    },
  },
  createJsoncClientAdapter({
    id: 'project',
    displayName: 'Project (.mcp.json)',
    getCandidatePaths: (ctx) => (ctx.projectCwd ? [path.join(ctx.projectCwd, '.mcp.json')] : []),
  }),
];

export function getClientAdapter(
  kind: ClientKind,
  adapters: readonly ClientAdapter[] = DEFAULT_CLIENT_ADAPTERS,
): ClientAdapter | undefined {
  return adapters.find((adapter) => adapter.id === kind);
}

export class ClientMigrator {
  private readonly configStore: ConfigStore;
  private readonly secretStore: SecretStore;
  private readonly userHome: string;
  private readonly projectCwd?: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly agenticCommand: string;
  private readonly agenticArgs: string[];
  private readonly adapters: readonly ClientAdapter[];
  private readonly manifestPath: string;

  constructor(configStore: ConfigStore, secretStore: SecretStore, options: MigratorOptions = {}) {
    this.configStore = configStore;
    this.secretStore = secretStore;
    this.userHome = options.userHome ?? os.homedir();
    this.projectCwd = options.projectCwd;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.agenticCommand = options.agenticCommand ?? 'npx';
    this.agenticArgs = options.agenticArgs ?? ['-y', 'meta-agentic-mcp'];
    this.adapters = options.adapters ?? DEFAULT_CLIENT_ADAPTERS;
    this.manifestPath = path.join(this.configStore.homeDir, 'backups', 'migration-manifest.json');
  }

  public getAdapters(): readonly ClientAdapter[] {
    return this.adapters;
  }

  public getCandidateClientFiles(): Array<{ client: ClientKind; filePath: string; format: ConfigFormat }> {
    const ctx: CandidateContext = {
      userHome: this.userHome,
      projectCwd: this.projectCwd,
      platform: this.platform,
      env: this.env,
    };
    const seenPaths = new Set<string>();
    const candidates: Array<{ client: ClientKind; filePath: string; format: ConfigFormat }> = [];

    for (const adapter of this.adapters) {
      for (const filePath of adapter.getCandidatePaths(ctx)) {
        const resolved = path.resolve(filePath);
        if (seenPaths.has(resolved)) continue;
        seenPaths.add(resolved);
        candidates.push({
          client: adapter.id,
          filePath,
          format: adapter.format,
        });
      }
    }
    return candidates;
  }

  public scan(): DiscoveredClientConfig[] {
    const found: DiscoveredClientConfig[] = [];
    for (const cand of this.getCandidateClientFiles()) {
      if (!fs.existsSync(cand.filePath)) continue;
      const adapter = getClientAdapter(cand.client, this.adapters);
      if (!adapter) continue;
      const raw = fs.readFileSync(cand.filePath, 'utf8');
      try {
        const servers = adapter.parseServers(raw);
        const names = Object.keys(servers);
        const alreadyMigrated =
          names.length === 1 && isSelfReferenceMcp(names[0], servers[names[0]]);
        found.push({
          client: cand.client,
          filePath: cand.filePath,
          format: cand.format,
          servers,
          alreadyMigrated,
        });
      } catch (err) {
        found.push({
          client: cand.client,
          filePath: cand.filePath,
          format: cand.format,
          servers: {},
          alreadyMigrated: false,
          parseError: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return found;
  }

  public migrate(options?: { dryRun?: boolean; selectedClients?: ClientKind[] }): MigrationResult {
    const dryRun = Boolean(options?.dryRun);
    const discovered = this.scan();
    const config = this.configStore.load();
    const manifest = this.loadManifest();

    const migratedMcps: string[] = [];
    const skippedSelfReferences: string[] = [];
    const conflicts: MigrationConflict[] = [];
    const extractedSecrets: string[] = [];
    const backupsCreated: BackupEntry[] = [];
    const updatedClientFiles: string[] = [];
    const idempotentSkipped: string[] = [];
    const warnings: string[] = [];

    const seenInRun = new Map<string, { signature: string; source: string }>();
    for (const [name, existing] of Object.entries(config.mcps)) {
      seenInRun.set(name, {
        signature: mcpSignature(existing),
        source: existing.source ?? 'meta-agentic-mcp',
      });
    }

    for (const clientCfg of discovered) {
      if (options?.selectedClients && !options.selectedClients.includes(clientCfg.client)) {
        continue;
      }
      if (clientCfg.parseError) {
        // Safely skip corrupted files without touching them
        continue;
      }
      if (clientCfg.alreadyMigrated) {
        idempotentSkipped.push(clientCfg.filePath);
        continue;
      }

      const serverEntries = Object.entries(clientCfg.servers);
      if (serverEntries.length === 0) continue;

      const adapter = getClientAdapter(clientCfg.client, this.adapters);
      if (!adapter) continue;

      const baseDir = path.dirname(clientCfg.filePath);
      for (const [name, rawServer] of serverEntries) {
        if (isSelfReferenceMcp(name, rawServer)) {
          skippedSelfReferences.push(name);
          continue;
        }

        const normalized = normalizeMigratedServer(name, rawServer, baseDir, this.secretStore, {
          dryRun,
          userHome: this.userHome,
          source: `${clientCfg.client}:${clientCfg.filePath}`,
        });

        extractedSecrets.push(...normalized.extractedSecrets);
        const sig = mcpSignature(normalized.config);
        const prev = seenInRun.get(name);
        if (prev && prev.signature !== sig) {
          conflicts.push({
            mcpName: name,
            existingSource: prev.source,
            conflictingSource: `${clientCfg.client}:${clientCfg.filePath}`,
          });
          continue;
        }

        seenInRun.set(name, {
          signature: sig,
          source: `${clientCfg.client}:${clientCfg.filePath}`,
        });
        if (!config.mcps[name]) {
          migratedMcps.push(name);
        }
        config.mcps[name] = normalized.config;
      }

      // Backup & rewrite client config file to point solely to meta-agentic-mcp
      if (!dryRun) {
        const alreadyBackedUp = manifest.backups.some((b) => b.originalPath === clientCfg.filePath);
        if (!alreadyBackedUp) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          const pathHash = crypto.createHash('sha256').update(clientCfg.filePath).digest('hex').slice(0, 8);
          const safeName = `${clientCfg.client}-${path.basename(clientCfg.filePath)}-${pathHash}-${stamp}.bak`;
          const backupPath = path.join(this.configStore.homeDir, 'backups', safeName);
          fs.mkdirSync(path.dirname(backupPath), { recursive: true, mode: 0o700 });
          fs.copyFileSync(clientCfg.filePath, backupPath);
          const entry: BackupEntry = {
            client: clientCfg.client,
            originalPath: clientCfg.filePath,
            backupPath,
            backedUpAt: new Date().toISOString(),
          };
          manifest.backups.push(entry);
          backupsCreated.push(entry);
        }

        const rawContent = fs.readFileSync(clientCfg.filePath, 'utf8');
        const rewritten = adapter.rewriteWithAgentic(
          rawContent,
          this.agenticCommand,
          this.agenticArgs,
          (message) => warnings.push(`${clientCfg.filePath}: ${message}`),
        );
        atomicWriteFile(clientCfg.filePath, rewritten, fileMode(clientCfg.filePath));
        updatedClientFiles.push(clientCfg.filePath);
      } else {
        updatedClientFiles.push(clientCfg.filePath);
      }
    }

    if (!dryRun) {
      this.configStore.update((current) => {
        for (const name of seenInRun.keys()) current.mcps[name] = config.mcps[name];
        current.daemon.capturedPath = process.env.PATH;
      });
      this.saveManifest(manifest);
    }

    return {
      dryRun,
      discoveredClients: discovered,
      migratedMcps,
      skippedSelfReferences,
      conflicts,
      extractedSecrets,
      backupsCreated,
      updatedClientFiles,
      idempotentSkipped,
      warnings,
    };
  }

  /**
   * Restores all backed-up AI client configuration files atomically (`uninstall --restore`).
   */
  public restoreAllBackups(): { restored: string[]; missing: string[] } {
    const manifest = this.loadManifest();
    const restored: string[] = [];
    const missing: string[] = [];

    for (const entry of manifest.backups) {
      if (!fs.existsSync(entry.backupPath)) {
        missing.push(entry.originalPath);
        continue;
      }
      const backupContent = fs.readFileSync(entry.backupPath, 'utf8');
      atomicWriteFile(entry.originalPath, backupContent, fileMode(entry.backupPath));
      restored.push(entry.originalPath);
    }
    return { restored, missing };
  }

  private loadManifest(): MigrationManifest {
    if (!fs.existsSync(this.manifestPath)) {
      return {
        version: 1,
        createdAt: new Date().toISOString(),
        backups: [],
      };
    }
    try {
      return JSON.parse(fs.readFileSync(this.manifestPath, 'utf8')) as MigrationManifest;
    } catch {
      return {
        version: 1,
        createdAt: new Date().toISOString(),
        backups: [],
      };
    }
  }

  private saveManifest(manifest: MigrationManifest): void {
    atomicWriteFile(this.manifestPath, JSON.stringify(manifest, null, 2) + '\n', 0o600);
  }
}

/** Client configs can hold tokens, so a 0600 file must not come back world-readable. */
function fileMode(filePath: string): number {
  return fs.statSync(filePath).mode & 0o777;
}

function mcpSignature(mcp: SubMcpConfig): string {
  return JSON.stringify({
    transport: mcp.transport,
    command: mcp.command ?? null,
    args: mcp.args ?? [],
    url: mcp.url ?? null,
  });
}

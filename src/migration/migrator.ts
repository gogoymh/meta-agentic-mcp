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
  parseJsonc,
  replaceCodexTomlWithAgentic,
  writeJsoncWithPreservedHeader,
} from './parsers.js';

export type ClientKind = 'claude-code' | 'codex' | 'antigravity' | 'grok' | 'project';

export interface DiscoveredClientConfig {
  client: ClientKind;
  filePath: string;
  format: 'jsonc' | 'toml';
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
}

export interface MigratorOptions {
  userHome?: string;
  projectCwd?: string;
  agenticCommand?: string;
  agenticArgs?: string[];
}

export class ClientMigrator {
  private readonly configStore: ConfigStore;
  private readonly secretStore: SecretStore;
  private readonly userHome: string;
  private readonly projectCwd?: string;
  private readonly agenticCommand: string;
  private readonly agenticArgs: string[];
  private readonly manifestPath: string;

  constructor(configStore: ConfigStore, secretStore: SecretStore, options: MigratorOptions = {}) {
    this.configStore = configStore;
    this.secretStore = secretStore;
    this.userHome = options.userHome ?? os.homedir();
    this.projectCwd = options.projectCwd;
    this.agenticCommand = options.agenticCommand ?? 'npx';
    this.agenticArgs = options.agenticArgs ?? ['-y', 'meta-agentic-mcp'];
    this.manifestPath = path.join(this.configStore.homeDir, 'backups', 'migration-manifest.json');
  }

  public getCandidateClientFiles(): Array<{ client: ClientKind; filePath: string; format: 'jsonc' | 'toml' }> {
    const candidates: Array<{ client: ClientKind; filePath: string; format: 'jsonc' | 'toml' }> = [
      { client: 'claude-code', filePath: path.join(this.userHome, '.claude.json'), format: 'jsonc' },
      {
        client: 'claude-code',
        filePath: path.join(this.userHome, '.claude', 'settings.json'),
        format: 'jsonc',
      },
      { client: 'codex', filePath: path.join(this.userHome, '.codex', 'config.toml'), format: 'toml' },
      {
        client: 'antigravity',
        filePath: path.join(this.userHome, '.gemini', 'antigravity', 'mcp_config.json'),
        format: 'jsonc',
      },
      { client: 'grok', filePath: path.join(this.userHome, '.grok', 'mcp.json'), format: 'jsonc' },
    ];

    if (this.projectCwd) {
      candidates.push({
        client: 'project',
        filePath: path.join(this.projectCwd, '.mcp.json'),
        format: 'jsonc',
      });
    }
    return candidates;
  }

  public scan(): DiscoveredClientConfig[] {
    const found: DiscoveredClientConfig[] = [];
    for (const cand of this.getCandidateClientFiles()) {
      if (!fs.existsSync(cand.filePath)) continue;
      const raw = fs.readFileSync(cand.filePath, 'utf8');
      try {
        let servers: Record<string, Record<string, unknown>> = {};
        if (cand.format === 'toml') {
          servers = parseCodexTomlMcps(raw) as unknown as Record<string, Record<string, unknown>>;
        } else {
          const parsed = parseJsonc<Record<string, unknown>>(raw);
          const rawServers = parsed.mcpServers;
          if (rawServers && typeof rawServers === 'object') {
            servers = rawServers as Record<string, Record<string, unknown>>;
          }
        }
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
          const safeName = `${clientCfg.client}-${path.basename(clientCfg.filePath)}-${stamp}.bak`;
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
        if (clientCfg.format === 'toml') {
          const rewritten = replaceCodexTomlWithAgentic(
            rawContent,
            this.agenticCommand,
            this.agenticArgs,
          );
          atomicWriteFile(clientCfg.filePath, rewritten, 0o644);
        } else {
          const parsed = parseJsonc<Record<string, unknown>>(rawContent);
          parsed.mcpServers = {
            'meta-agentic-mcp': {
              command: this.agenticCommand,
              args: this.agenticArgs,
            },
          };
          const rewritten = writeJsoncWithPreservedHeader(rawContent, parsed);
          atomicWriteFile(clientCfg.filePath, rewritten, 0o644);
        }
        updatedClientFiles.push(clientCfg.filePath);
      } else {
        updatedClientFiles.push(clientCfg.filePath);
      }
    }

    if (!dryRun) {
      config.daemon.capturedPath = process.env.PATH;
      this.configStore.save(config);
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
      atomicWriteFile(entry.originalPath, backupContent, 0o644);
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

function mcpSignature(mcp: SubMcpConfig): string {
  return JSON.stringify({
    transport: mcp.transport,
    command: mcp.command ?? null,
    args: mcp.args ?? [],
    url: mcp.url ?? null,
  });
}

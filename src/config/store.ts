import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  AgenticConfig,
  CachedToolMetadata,
  ProjectMcpFile,
  SubMcpConfig,
} from './types.js';
import { resolveDefaultIpcPath, resolveIpcPath } from '../daemon/ipc.js';

export const HOME_DIR_NAME = '.meta-agentic-mcp';
export const PROJECT_FILE_NAME = '.meta-agentic-mcp.json';
/** Pre-rename names, still honored so existing installs keep working. */
export const LEGACY_HOME_DIR_NAME = '.agentic-mcp';
export const LEGACY_PROJECT_FILE_NAME = '.agentic-mcp.json';

export function getDefaultHomeDir(): string {
  // Legacy AGENTIC_MCP_HOME is still read as a fallback.
  const fromEnv = process.env.META_AGENTIC_MCP_HOME || process.env.AGENTIC_MCP_HOME;
  if (fromEnv) return fromEnv;
  const home = path.join(os.homedir(), HOME_DIR_NAME);
  const legacyHome = path.join(os.homedir(), LEGACY_HOME_DIR_NAME);
  if (!fs.existsSync(home) && fs.existsSync(legacyHome)) return legacyHome;
  return home;
}

export function createDefaultConfig(
  homeDir = getDefaultHomeDir(),
  platform: NodeJS.Platform = process.platform,
): AgenticConfig {
  return {
    version: 1,
    daemon: {
      homeDir,
      socketPath: resolveDefaultIpcPath(homeDir, platform),
      pidPath: path.join(homeDir, 'daemon.pid'),
      lockPath: path.join(homeDir, 'daemon.lock'),
      logDir: path.join(homeDir, 'logs'),
      cacheDir: path.join(homeDir, 'cache'),
      backupDir: path.join(homeDir, 'backups'),
      updateCheckIntervalHours: 6,
      defaultIdleTimeoutMs: 15 * 60 * 1000,
      defaultCallTimeoutMs: 30_000,
      capturedPath: process.env.PATH,
      httpBridge: {
        enabled: false,
        host: '127.0.0.1',
        port: 0,
        tokenPath: path.join(homeDir, 'http.token'),
      },
    },
    router: {
      primary: {
        type: 'heuristic',
        model: 'claude-3-5-haiku-latest',
      },
      fallbacks: [{ type: 'heuristic' }],
      maxSteps: 10,
      maxRetries: 2,
      maxTokens: 4096,
      timeoutMs: 30_000,
      summaryCharThreshold: 2000,
    },
    security: {
      readOnlyMode: false,
      requireApprovalForManage: true,
      requireApprovalForMajorUpdate: true,
      requireApprovalForDestructive: true,
      maskSecretsInLogs: true,
      logRetentionDays: 14,
      maxLogSizeBytes: 10 * 1024 * 1024,
    },
    memory: {
      enabled: true,
      fastPathEnabled: true,
      fastPathMinHits: 2,
      similarityThreshold: 0.75,
      maxLearnedRoutes: 200,
      maxToolStats: 500,
    },
    mcps: {},
  };
}

export function atomicWriteFile(filePath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  try {
    fs.chmodSync(tmpPath, mode);
  } catch {
    // ignore on platforms where chmod may fail
  }
  fs.renameSync(tmpPath, filePath);
}

export class ConfigStore {
  public readonly homeDir: string;
  public readonly configPath: string;
  private readonly toolCachePath: string;

  constructor(homeDir = getDefaultHomeDir()) {
    this.homeDir = homeDir;
    this.configPath = path.join(homeDir, 'config.json');
    this.toolCachePath = path.join(homeDir, 'cache', 'tools-cache.json');
  }

  public ensureDirs(): void {
    const dirs = [
      this.homeDir,
      path.join(this.homeDir, 'logs'),
      path.join(this.homeDir, 'cache'),
      path.join(this.homeDir, 'backups'),
    ];
    for (const d of dirs) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    }
  }

  public exists(): boolean {
    return fs.existsSync(this.configPath);
  }

  public load(): AgenticConfig {
    this.ensureDirs();
    const defaults = createDefaultConfig(this.homeDir);
    if (!fs.existsSync(this.configPath)) {
      return defaults;
    }
    const raw = fs.readFileSync(this.configPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<AgenticConfig>;
    return {
      version: parsed.version ?? defaults.version,
      daemon: {
        ...defaults.daemon,
        ...(parsed.daemon ?? {}),
        socketPath: resolveIpcPath(parsed.daemon?.socketPath, this.homeDir),
        httpBridge: {
          ...defaults.daemon.httpBridge,
          ...(parsed.daemon?.httpBridge ?? {}),
        },
      },
      router: {
        ...defaults.router,
        ...(parsed.router ?? {}),
        primary: {
          ...defaults.router.primary,
          ...(parsed.router?.primary ?? {}),
        },
        fallbacks: parsed.router?.fallbacks ?? defaults.router.fallbacks,
      },
      security: {
        ...defaults.security,
        ...(parsed.security ?? {}),
      },
      memory: {
        ...defaults.memory,
        ...(parsed.memory ?? {}),
      },
      // The config key is the canonical sub-MCP name; hand-edited configs often omit `name`.
      mcps: Object.fromEntries(
        Object.entries(parsed.mcps ?? {}).map(([name, mcp]) => [name, { ...mcp, name }]),
      ),
    };
  }

  public save(config: AgenticConfig): void {
    this.ensureDirs();
    atomicWriteFile(this.configPath, JSON.stringify(config, null, 2) + '\n', 0o600);
  }

  public loadToolCache(): Record<string, CachedToolMetadata> {
    if (!fs.existsSync(this.toolCachePath)) {
      return {};
    }
    try {
      return JSON.parse(fs.readFileSync(this.toolCachePath, 'utf8')) as Record<string, CachedToolMetadata>;
    } catch {
      return {};
    }
  }

  public saveToolCache(cache: Record<string, CachedToolMetadata>): void {
    this.ensureDirs();
    atomicWriteFile(this.toolCachePath, JSON.stringify(cache, null, 2) + '\n', 0o600);
  }

  /**
   * Discover project-level .meta-agentic-mcp.json (or legacy .agentic-mcp.json) by walking up from cwd.
   * Project MCPs are strictly scoped to that project and never merged into global config.
   */
  public loadProjectConfig(cwd?: string): { projectRoot: string; mcps: Record<string, SubMcpConfig> } | null {
    if (!cwd) return null;
    let dir = path.resolve(cwd);
    const root = path.parse(dir).root;
    while (true) {
      const candidate = [PROJECT_FILE_NAME, LEGACY_PROJECT_FILE_NAME]
        .map((name) => path.join(dir, name))
        .find((p) => fs.existsSync(p));
      if (candidate) {
        try {
          const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as ProjectMcpFile;
          const mcps: Record<string, SubMcpConfig> = {};
          const sourceMap = parsed.mcps ?? {};
          for (const [name, partial] of Object.entries(sourceMap)) {
            mcps[name] = normalizeSubMcpConfig(name, partial, 'project', dir);
          }
          if (parsed.mcpServers) {
            for (const [name, rawServer] of Object.entries(parsed.mcpServers)) {
              if (!mcps[name]) {
                mcps[name] = normalizeSubMcpConfig(name, rawServer as Partial<SubMcpConfig>, 'project', dir);
              }
            }
          }
          return { projectRoot: dir, mcps };
        } catch {
          return null;
        }
      }
      if (dir === root) break;
      dir = path.dirname(dir);
    }
    return null;
  }

  /**
   * Resolve effective MCP registry for a given cwd (global + project-scoped).
   * Project MCPs override global MCPs of the same name only for requests in that project.
   */
  public resolveEffectiveMcps(config: AgenticConfig, cwd?: string): Record<string, SubMcpConfig> {
    const merged: Record<string, SubMcpConfig> = {};
    for (const [name, mcp] of Object.entries(config.mcps)) {
      merged[name] = { ...mcp, name, scope: 'global' };
    }
    const project = this.loadProjectConfig(cwd);
    if (project) {
      for (const [name, mcp] of Object.entries(project.mcps)) {
        merged[name] = { ...mcp, name, scope: 'project', projectRoot: project.projectRoot };
      }
    }
    return merged;
  }

  /**
   * Export portable config with all secrets stripped (only ${secret:...} references remain).
   */
  public exportPortable(config: AgenticConfig): Record<string, unknown> {
    const sanitizedMcps: Record<string, SubMcpConfig> = {};
    for (const [name, mcp] of Object.entries(config.mcps)) {
      const copy: SubMcpConfig = JSON.parse(JSON.stringify(mcp));
      if (copy.env) {
        for (const [k, v] of Object.entries(copy.env)) {
          if (!v.startsWith('${secret:') && /(token|secret|key|pass|auth)/i.test(k)) {
            copy.env[k] = `\${secret:${name.toUpperCase()}_${k}}`;
          }
        }
      }
      if (copy.headers) {
        for (const [k, v] of Object.entries(copy.headers)) {
          if (!v.startsWith('${secret:') && /(authorization|token|api-key|x-api-key)/i.test(k)) {
            copy.headers[k] = `\${secret:${name.toUpperCase()}_${k.toUpperCase().replace(/[^A-Z0-9]/g, '_')}}`;
          }
        }
      }
      sanitizedMcps[name] = copy;
    }
    return {
      schema: 'meta-agentic-mcp-export/v1',
      exportedAt: new Date().toISOString(),
      router: config.router,
      security: config.security,
      memory: config.memory,
      mcps: sanitizedMcps,
    };
  }

  public importPortable(payload: Record<string, unknown>): AgenticConfig {
    const current = this.load();
    if (payload.router && typeof payload.router === 'object') {
      current.router = {
        ...current.router,
        ...(payload.router as AgenticConfig['router']),
      };
    }
    if (payload.security && typeof payload.security === 'object') {
      current.security = {
        ...current.security,
        ...(payload.security as AgenticConfig['security']),
      };
    }
    if (payload.memory && typeof payload.memory === 'object') {
      current.memory = {
        ...current.memory,
        ...(payload.memory as AgenticConfig['memory']),
      };
    }
    if (payload.mcps && typeof payload.mcps === 'object') {
      for (const [name, raw] of Object.entries(payload.mcps as Record<string, Partial<SubMcpConfig>>)) {
        current.mcps[name] = normalizeSubMcpConfig(name, raw, 'global');
      }
    }
    this.save(current);
    return current;
  }
}

export function normalizeSubMcpConfig(
  name: string,
  partial: Partial<SubMcpConfig>,
  scope: 'global' | 'project' = 'global',
  projectRoot?: string,
): SubMcpConfig {
  const transport = partial.transport ?? (partial.url ? 'http' : 'stdio');
  const isVersionedPkg = detectVersionedPackage(partial.command, partial.args);
  const autoUpdate =
    partial.autoUpdate !== undefined ? partial.autoUpdate : transport === 'stdio' && isVersionedPkg !== undefined;

  return {
    name,
    alias: partial.alias,
    purpose: partial.purpose,
    transport,
    command: partial.command,
    args: partial.args ? [...partial.args] : undefined,
    cwd: partial.cwd,
    env: partial.env ? { ...partial.env } : undefined,
    url: partial.url,
    headers: partial.headers ? { ...partial.headers } : undefined,
    authType: partial.authType ?? (partial.oauth ? 'oauth' : 'none'),
    oauth: partial.oauth
      ? {
          ...partial.oauth,
          scopes: partial.oauth.scopes ? [...partial.oauth.scopes] : undefined,
        }
      : undefined,
    enabled: partial.enabled ?? true,
    autoUpdate,
    updateIntervalHours: partial.updateIntervalHours ?? 6,
    pinnedVersion: partial.pinnedVersion ?? null,
    currentVersion: partial.currentVersion ?? isVersionedPkg?.version,
    stabilityGraceHours: partial.stabilityGraceHours ?? 0,
    packageSpec: partial.packageSpec ?? isVersionedPkg,
    sessionMode: partial.sessionMode ?? 'shared',
    idleTimeoutMs: partial.idleTimeoutMs,
    callTimeoutMs: partial.callTimeoutMs,
    preserveRawOutput: partial.preserveRawOutput ?? false,
    toolRiskOverrides: partial.toolRiskOverrides ? { ...partial.toolRiskOverrides } : undefined,
    source: partial.source,
    scope,
    projectRoot,
  };
}

export function detectVersionedPackage(
  command?: string,
  args?: string[],
): SubMcpConfig['packageSpec'] | undefined {
  if (!command || !args || args.length === 0) return undefined;
  const cmdBase = path.basename(command);
  if (cmdBase === 'npx' || cmdBase === 'npm') {
    const pkgArg = args.find((a) => !a.startsWith('-'));
    if (!pkgArg) return undefined;
    const atIdx = pkgArg.lastIndexOf('@');
    if (atIdx > 0) {
      return {
        manager: 'npm',
        name: pkgArg.slice(0, atIdx),
        version: pkgArg.slice(atIdx + 1),
      };
    }
    return { manager: 'npm', name: pkgArg };
  }
  if (cmdBase === 'uvx' || cmdBase === 'pipx') {
    const pkgArg = args.find((a) => !a.startsWith('-'));
    if (!pkgArg) return undefined;
    const [pkgName, version] = pkgArg.split('==');
    return { manager: 'pypi', name: pkgName, version };
  }
  return undefined;
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  AgenticConfig,
  CachedToolMetadata,
  ProjectMcpFile,
  RouterBackendConfig,
  SecurityConfig,
  SubMcpConfig,
} from './types.js';
import { isSecretReference } from './secrets.js';
import { shellQuote } from '../util/display.js';
import { hashContent, TrustStore } from './trust.js';
import { withFileLock } from '../util/file-lock.js';
import { resolveDefaultIpcPath, resolveIpcPath } from '../daemon/ipc.js';

export const HOME_DIR_NAME = '.meta-agentic-mcp';
export const PROJECT_FILE_NAME = '.meta-agentic-mcp.json';
/** Pre-rename names, still honored so existing installs keep working. */
export const LEGACY_HOME_DIR_NAME = '.agentic-mcp';
export const LEGACY_PROJECT_FILE_NAME = '.agentic-mcp.json';

/** Config file format. 2 = `requireApprovalForDestructive` is enforced. */
export const CONFIG_VERSION = 2;
export const DEFAULT_REGISTRY_URL = 'https://registry.modelcontextprotocol.io';

/** Model ids older daemons wrote into config.json as a default and that no longer exist. */
const RETIRED_MODEL_IDS = new Set(['claude-3-5-haiku-latest']);

/** The configured model, or undefined when it is unset or a retired auto-written default. */
export function configuredModel(backend: Pick<RouterBackendConfig, 'model'>): string | undefined {
  return backend.model && !RETIRED_MODEL_IDS.has(backend.model) ? backend.model : undefined;
}

function withoutRetiredModel(backend: RouterBackendConfig): RouterBackendConfig {
  const copy = { ...backend };
  if (configuredModel(copy) === undefined) delete copy.model;
  return copy;
}

/**
 * Daemons before config version 2 saved `requireApprovalForDestructive: true` on first start although
 * nothing enforced it. Such an auto-written value is not a choice, so it must not change anyone's flow.
 */
function isAutoWrittenDestructiveFlag(parsed: Partial<AgenticConfig>): boolean {
  const sec = parsed.security as Partial<SecurityConfig> | undefined;
  return (
    parsed.version === 1 &&
    sec?.requireApprovalForDestructive === true &&
    sec.approvalChannel === undefined &&
    sec.maskSecretsInLogs !== undefined &&
    sec.logRetentionDays !== undefined &&
    sec.maxLogSizeBytes !== undefined
  );
}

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
    version: CONFIG_VERSION,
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
      maxCallDurationMs: 30 * 60 * 1000,
      drainTimeoutMs: 60_000,
      maxBackgroundJobs: 8,
      handoff: { enabled: true, checkIntervalMs: 30_000, settleMs: 20_000, idleMs: 15 * 60 * 1000 },
      capturedPath: process.env.PATH,
      httpBridge: {
        enabled: false,
        host: '127.0.0.1',
        port: 0,
        tokenPath: path.join(homeDir, 'http.token'),
      },
    },
    router: {
      primary: { type: 'heuristic' },
      fallbacks: [{ type: 'heuristic' }],
      maxSteps: 10,
      maxRetries: 2,
      maxTokens: 4096,
      timeoutMs: 30_000,
      summaryCharThreshold: 2000,
      backendCooldownMs: 120_000,
    },
    security: {
      readOnlyMode: false,
      requireApprovalForManage: true,
      requireApprovalForMajorUpdate: true,
      requireApprovalForDestructive: false,
      approvalChannel: 'user',
      allowNonInteractiveApproval: false,
      approvalTtlMinutes: 60,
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
    discovery: { registryUrl: DEFAULT_REGISTRY_URL },
    results: { maxChars: 40_000, keepHours: 24, maxStoreMb: 64 },
    selfUpdate: { auto: true },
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

export interface ProjectConfig {
  projectRoot: string;
  filePath: string;
  sha256: string;
  trusted: boolean;
  mcps: Record<string, SubMcpConfig>;
}

export interface UntrustedProject {
  file: string;
  mcps: string[];
  /** What the user runs to allow it. */
  command: string;
}

export interface ConfigProblem {
  error: string;
  /** What is used instead of config.json. */
  source: 'last-good' | 'safe-defaults';
  lastGoodAt?: string;
  /** Copy of the unreadable file. */
  brokenCopy?: string;
}

/** The strict value of every setting that protects the user. */
const STRICT_SECURITY = {
  readOnlyMode: true,
  requireApprovalForManage: true,
  requireApprovalForMajorUpdate: true,
  requireApprovalForDestructive: true,
  approvalChannel: 'user',
  maskSecretsInLogs: true,
} as const satisfies Partial<SecurityConfig>;

const MAX_BROKEN_COPIES = 5;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Parses config.json. Throws when it is no JSON or a section cannot be used at all. */
function parseConfig(raw: string): Partial<AgenticConfig> {
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  if (!isPlainObject(parsed)) throw new Error('config.json is not a JSON object');
  for (const key of ['daemon', 'router', 'security', 'memory', 'discovery', 'results', 'mcps']) {
    if (parsed[key] !== undefined && !isPlainObject(parsed[key])) throw new Error(`"${key}" is not an object`);
  }
  for (const [name, mcp] of Object.entries(parsed.mcps ?? {})) {
    if (!isPlainObject(mcp)) throw new Error(`mcps.${name} is not an object`);
  }
  const fallbacks = (parsed.router as { fallbacks?: unknown } | undefined)?.fallbacks;
  if (fallbacks !== undefined && !Array.isArray(fallbacks)) throw new Error('router.fallbacks is not a list');
  return parsed as Partial<AgenticConfig>;
}

export class ConfigStore {
  public readonly homeDir: string;
  public readonly configPath: string;
  public readonly lastGoodPath: string;
  public readonly trustStore: TrustStore;
  private readonly toolCachePath: string;
  private problem: ConfigProblem | undefined;
  private toolCacheError: string | undefined;
  /** `signature()` right before and after our last write, taken while nobody else could write. */
  private lastWrite: { before: string; after: string } | undefined;

  constructor(homeDir = getDefaultHomeDir()) {
    this.homeDir = homeDir;
    this.configPath = path.join(homeDir, 'config.json');
    this.lastGoodPath = `${this.configPath}.last-good`;
    this.trustStore = new TrustStore(homeDir);
    this.toolCachePath = path.join(homeDir, 'cache', 'tools-cache.json');
  }

  public ensureDirs(): void {
    fs.mkdirSync(this.homeDir, { recursive: true, mode: 0o700 });
    for (const name of ['logs', 'cache', 'backups']) {
      try {
        fs.mkdirSync(path.join(this.homeDir, name), { recursive: true, mode: 0o700 });
      } catch {
        // Logs and caches are optional; whoever writes them reports the failure.
      }
    }
  }

  public exists(): boolean {
    return fs.existsSync(this.configPath);
  }

  /**
   * The configuration as it is on disk. An unreadable file does not stop the hub: the last good copy
   * is used, see `getProblem()`. The unreadable file stays in place and is copied beside it.
   */
  public load(): AgenticConfig {
    this.ensureDirs();
    this.problem = undefined;
    const raw = this.readRaw();
    if (raw === undefined) return createDefaultConfig(this.homeDir);
    let parsed: Partial<AgenticConfig>;
    try {
      parsed = parseConfig(raw);
    } catch (err) {
      return this.loadFallback(raw, err instanceof Error ? err.message : String(err));
    }
    return this.withDefaults(parsed);
  }

  /** Why config.json could not be used at the last `load()`, if so. */
  public getProblem(): ConfigProblem | undefined {
    return this.problem;
  }

  /** What config.json holds right now, or undefined when it is missing or unreadable. No fallback. */
  public peek(): AgenticConfig | undefined {
    try {
      return this.withDefaults(parseConfig(fs.readFileSync(this.configPath, 'utf8')));
    } catch {
      return undefined;
    }
  }

  /** Changes whenever the file on disk changes. */
  public signature(): string {
    try {
      const s = fs.statSync(this.configPath);
      return `${s.ino}:${s.size}:${s.mtimeMs}`;
    } catch {
      return 'missing';
    }
  }

  /** Copies of unreadable config files, newest first. */
  public listBrokenCopies(): string[] {
    const prefix = `${path.basename(this.configPath)}.broken-`;
    try {
      return fs
        .readdirSync(this.homeDir)
        .filter((f) => f.startsWith(prefix))
        .map((f) => path.join(this.homeDir, f))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    } catch {
      return [];
    }
  }

  private readRaw(): string | undefined {
    try {
      return fs.readFileSync(this.configPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  }

  private loadFallback(raw: string, error: string): AgenticConfig {
    this.problem = { error, source: 'safe-defaults', brokenCopy: this.keepBroken(raw) };
    let config: AgenticConfig;
    try {
      config = this.withDefaults(parseConfig(fs.readFileSync(this.lastGoodPath, 'utf8')));
      this.problem.source = 'last-good';
      this.problem.lastGoodAt = fs.statSync(this.lastGoodPath).mtime.toISOString();
    } catch {
      // Nothing says what the user had allowed, so allow as little as possible.
      config = createDefaultConfig(this.homeDir);
      Object.assign(config.security, STRICT_SECURITY);
    }
    // A stricter setting that can still be seen in the unreadable file wins over the older copy.
    for (const [key, strict] of Object.entries(STRICT_SECURITY)) {
      if (new RegExp(`"${key}"\\s*:\\s*${JSON.stringify(strict)}`).test(raw)) {
        Object.assign(config.security, { [key]: strict });
      }
    }
    config.security.allowNonInteractiveApproval = false;
    return config;
  }

  private keepBroken(raw: string): string | undefined {
    const copy = `${this.configPath}.broken-${hashContent(raw).slice(0, 8)}`;
    try {
      if (!fs.existsSync(copy)) {
        atomicWriteFile(copy, raw, 0o600);
        for (const old of this.listBrokenCopies().slice(MAX_BROKEN_COPIES)) fs.rmSync(old, { force: true });
      }
      return copy;
    } catch {
      return undefined;
    }
  }

  private withDefaults(parsed: Partial<AgenticConfig>): AgenticConfig {
    const defaults = createDefaultConfig(this.homeDir);
    const security = { ...defaults.security, ...(parsed.security ?? {}) };
    if (isAutoWrittenDestructiveFlag(parsed)) security.requireApprovalForDestructive = false;
    return {
      version: CONFIG_VERSION,
      daemon: {
        ...defaults.daemon,
        ...(parsed.daemon ?? {}),
        socketPath: resolveIpcPath(parsed.daemon?.socketPath, this.homeDir),
        handoff: { ...defaults.daemon.handoff, ...(parsed.daemon?.handoff ?? {}) },
        httpBridge: {
          ...defaults.daemon.httpBridge,
          ...(parsed.daemon?.httpBridge ?? {}),
        },
      },
      router: {
        ...defaults.router,
        ...(parsed.router ?? {}),
        // Never merge defaults into a backend of another type: each type has its own default model.
        primary: withoutRetiredModel(parsed.router?.primary?.type ? parsed.router.primary : { ...defaults.router.primary, ...(parsed.router?.primary ?? {}) }),
        fallbacks: (parsed.router?.fallbacks ?? defaults.router.fallbacks).map(withoutRetiredModel),
      },
      security,
      memory: {
        ...defaults.memory,
        ...(parsed.memory ?? {}),
      },
      discovery: { ...defaults.discovery, ...(parsed.discovery ?? {}) },
      results: { ...defaults.results, ...(parsed.results ?? {}) },
      selfUpdate: { auto: parsed.selfUpdate?.auto !== false },
      // The config key is the canonical sub-MCP name; hand-edited configs often omit the rest.
      mcps: Object.fromEntries(
        Object.entries(parsed.mcps ?? {}).map(([name, mcp]) => [
          name,
          {
            ...{
              transport: mcp.url ? ('http' as const) : ('stdio' as const),
              enabled: true,
              autoUpdate: false,
              sessionMode: 'shared' as const,
            },
            ...mcp,
            name,
          },
        ]),
      ),
    };
  }

  /** Replaces the whole file. Prefer `update`, which keeps what others changed meanwhile. */
  public save(config: AgenticConfig): void {
    this.locked(() => this.write(config));
  }

  /**
   * Applies one change to the file as it is now, while no other process can write it.
   * `whenMissing` is the starting point when the file does not exist.
   */
  public update(change: (config: AgenticConfig) => void, whenMissing?: AgenticConfig): AgenticConfig {
    return this.locked(() => {
      const config = whenMissing && !this.exists() ? structuredClone(whenMissing) : this.load();
      change(config);
      this.write(config);
      return config;
    });
  }

  /**
   * Replaces an unreadable config.json with what is used instead of it. Refuses when the file is
   * fine, so an older copy can never bring back settings that were tightened since.
   */
  public restore(): ConfigProblem {
    return this.locked(() => {
      const config = this.load();
      const problem = this.problem;
      if (!problem) throw new Error('config.json is readable, so there is nothing to restore.');
      this.write(config);
      return problem;
    });
  }

  /** Writes the file only when there is none. */
  public createIfMissing(config: AgenticConfig): void {
    if (this.exists()) return;
    this.locked(() => {
      if (!this.exists()) this.write(config);
    });
  }

  public getLastWrite(): { before: string; after: string } | undefined {
    return this.lastWrite;
  }

  /** Keeps the current file as the copy to fall back to. Call it only after it was loaded without a problem. */
  public rememberGood(): void {
    try {
      const raw = fs.readFileSync(this.configPath, 'utf8');
      parseConfig(raw);
      if (!fs.existsSync(this.lastGoodPath) || fs.readFileSync(this.lastGoodPath, 'utf8') !== raw) {
        atomicWriteFile(this.lastGoodPath, raw, 0o600);
      }
    } catch {
      // best effort: the config itself is fine
    }
  }

  private locked<T>(fn: () => T): T {
    this.ensureDirs();
    return withFileLock(`${this.configPath}.lock`, fn);
  }

  private write(config: AgenticConfig): void {
    const before = this.signature();
    let unknown: Record<string, unknown> = {};
    try {
      // Top-level keys of a newer version survive an older one.
      unknown = JSON.parse(this.readRaw() ?? '{}') as Record<string, unknown>;
    } catch {
      // unreadable: load() kept a copy
    }
    const content = JSON.stringify({ ...unknown, ...config }, null, 2) + '\n';
    atomicWriteFile(this.configPath, content, 0o600);
    this.lastWrite = { before, after: this.signature() };
    this.problem = undefined;
    this.rememberGood();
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

  /** Never throws: the cache only saves time, so a full disk must not fail the call that filled it. */
  public saveToolCache(cache: Record<string, CachedToolMetadata>): void {
    try {
      this.ensureDirs();
      atomicWriteFile(this.toolCachePath, JSON.stringify(cache, null, 2) + '\n', 0o600);
      this.toolCacheError = undefined;
    } catch (err) {
      this.toolCacheError = err instanceof Error ? err.message : String(err);
    }
  }

  public getToolCacheError(): string | undefined {
    return this.toolCacheError;
  }

  /** True when the file on disk predates version 2 and carries the never-enforced auto-written flag. */
  public hasLegacyDestructiveFlag(): boolean {
    try {
      return isAutoWrittenDestructiveFlag(JSON.parse(fs.readFileSync(this.configPath, 'utf8')));
    } catch {
      return false;
    }
  }

  /**
   * Discover project-level .meta-agentic-mcp.json (or legacy .agentic-mcp.json) by walking up from cwd.
   * Project MCPs are strictly scoped to that project and never merged into global config.
   * This only reads the file. Nothing in it may run unless `trusted` is true.
   */
  public loadProjectConfig(cwd?: string): ProjectConfig | null {
    if (!cwd) return null;
    let dir = path.resolve(cwd);
    const root = path.parse(dir).root;
    while (true) {
      const candidate = [PROJECT_FILE_NAME, LEGACY_PROJECT_FILE_NAME]
        .map((name) => path.join(dir, name))
        .find((p) => fs.existsSync(p));
      if (candidate) {
        try {
          // Hash and parse the same bytes, so the file cannot change between check and use.
          const content = fs.readFileSync(candidate, 'utf8');
          const sha256 = hashContent(content);
          const parsed = JSON.parse(content) as ProjectMcpFile;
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
          return {
            projectRoot: dir,
            filePath: candidate,
            sha256,
            trusted: this.trustStore.isTrusted(candidate, sha256),
            mcps,
          };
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
   * Project MCPs override global MCPs of the same name only for requests in that project,
   * and only once the user trusted that exact file: an untrusted one is inert and shadows nothing.
   */
  public resolveEffectiveMcps(config: AgenticConfig, cwd?: string): Record<string, SubMcpConfig> {
    const merged: Record<string, SubMcpConfig> = {};
    for (const [name, mcp] of Object.entries(config.mcps)) {
      merged[name] = { ...mcp, name, scope: 'global' };
    }
    const project = this.loadProjectConfig(cwd);
    if (project?.trusted) {
      for (const [name, mcp] of Object.entries(project.mcps)) {
        merged[name] = { ...mcp, name, scope: 'project', projectRoot: project.projectRoot };
      }
    }
    return merged;
  }

  /** The project file that applies to cwd when the user has not trusted its current content. */
  public getUntrustedProject(cwd?: string): UntrustedProject | null {
    const project = this.loadProjectConfig(cwd);
    if (!project || project.trusted || Object.keys(project.mcps).length === 0) return null;
    return {
      file: project.filePath,
      mcps: Object.keys(project.mcps),
      command: `meta-agentic-mcp trust ${shellQuote(project.filePath)}`,
    };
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
          if (!isSecretReference(v) && /(token|secret|key|pass|auth)/i.test(k)) {
            copy.env[k] = `\${secret:${name.toUpperCase()}_${k}}`;
          }
        }
      }
      if (copy.headers) {
        for (const [k, v] of Object.entries(copy.headers)) {
          if (!isSecretReference(v) && /(authorization|token|api-key|x-api-key)/i.test(k)) {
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
      security: withoutCiApproval(config.security),
      memory: config.memory,
      mcps: sanitizedMcps,
    };
  }

  public importPortable(payload: Record<string, unknown>): AgenticConfig {
    return this.update((current) => {
      if (isPlainObject(payload.router)) Object.assign(current.router, payload.router);
      if (isPlainObject(payload.security)) Object.assign(current.security, withoutCiApproval(payload.security));
      if (isPlainObject(payload.memory)) Object.assign(current.memory, payload.memory);
      if (isPlainObject(payload.mcps)) {
        for (const [name, raw] of Object.entries(payload.mcps as Record<string, Partial<SubMcpConfig>>)) {
          current.mcps[name] = normalizeSubMcpConfig(name, raw, 'global');
        }
      }
    });
  }
}

/** An exported file must not carry the permission to approve without a person. */
function withoutCiApproval<T extends object>(security: T): Omit<T, 'allowNonInteractiveApproval'> {
  const { allowNonInteractiveApproval: _drop, ...rest } = security as T & { allowNonInteractiveApproval?: unknown };
  return rest as Omit<T, 'allowNonInteractiveApproval'>;
}

export function normalizeSubMcpConfig(
  name: string,
  partial: Partial<SubMcpConfig>,
  scope: 'global' | 'project' = 'global',
  projectRoot?: string,
): SubMcpConfig {
  const transport = partial.transport ?? (partial.openapi ? 'openapi' : partial.url ? 'http' : 'stdio');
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
    ...(partial.openapi ? { openapi: structuredClone(partial.openapi) } : {}),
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
    maxCallDurationMs: partial.maxCallDurationMs,
    preserveRawOutput: partial.preserveRawOutput ?? false,
    ...(partial.allowMovingSource !== undefined ? { allowMovingSource: partial.allowMovingSource } : {}),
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

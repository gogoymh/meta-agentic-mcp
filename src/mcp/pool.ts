import path from 'node:path';
import {
  AgenticConfig,
  CachedToolMetadata,
  McpToolCallResult,
  McpToolDefinition,
  QuarantineRecord,
  ReverseRequestHandler,
  RiskLevel,
  SubMcpConfig,
} from '../config/types.js';
import { SecretStore } from '../config/secrets.js';
import { ConfigStore, UntrustedProject } from '../config/store.js';
import { AuditLogger } from '../logging/audit.js';
import {
  classifyTools,
  computeSchemaHash,
  detectSchemaChanges,
  findQuarantined,
  fingerprintDefinition,
  heuristicClassifyTool,
  isPoisonedDefinition,
  RISK_CLASSIFIER_VERSION,
  RiskClassifierFn,
} from '../security/risk-labeler.js';
import { joinText } from '../router/results.js';
import { reviewServerInstructions } from '../daemon/instructions.js';
import { displaySafe } from '../util/display.js';
import { closestNames } from '../util/similar.js';
import { classifyFailure, failureMessage } from '../logging/failure.js';
import { McpFeature, McpRpcError, ProgressUpdate, RequestOptions, SubMcpClient } from './client-interface.js';
import { StdioMcpClient } from './stdio-client.js';
import type { AuditLogEntry } from '../config/types.js';
import { HttpMcpClient } from './http-client.js';
import { OpenApiClient } from './openapi-client.js';
import { checkLaunch, describeLaunchProblem, LaunchCheck } from './launch-check.js';
import { describeMovedSource, SourcePins } from './source-pin.js';
import { isFolder } from '../util/folders.js';

const FEATURE_LIST_TTL_MS = 60_000;
const TOOLS_CHANGED_DEBOUNCE_MS = 1_000;
const MAX_ACCEPTED_FINGERPRINTS = 500;
/** Folders can vanish without any config change, e.g. a removed worktree. */
const LAUNCH_CHECK_TTL_MS = 60_000;

export const CIRCUIT_FAILURE_THRESHOLD = 3;
export const CIRCUIT_COOLDOWN_MS = 30_000;
export const CIRCUIT_MAX_COOLDOWN_MS = 5 * 60_000;

export interface McpCallTelemetry {
  calls: number;
  errors: number;
  transportFailures: number;
  consecutiveTransportFailures: number;
  totalDurationMs: number;
  maxDurationMs: number;
  lastError?: string;
  lastErrorAt?: number;
  circuitOpenUntil?: number;
}

export interface McpMetricSummary {
  mcpName: string;
  calls: number;
  errors: number;
  transportFailures: number;
  consecutiveTransportFailures: number;
  avgDurationMs: number;
  maxDurationMs: number;
  lastError?: string;
  lastErrorAt?: string;
  circuitState: 'closed' | 'open';
  circuitOpenUntil?: string;
}

function isTransportException(err: unknown, callerAborted: boolean): boolean {
  if (callerAborted) return false;
  if (err instanceof McpRpcError) return false;
  const message = err instanceof Error ? err.message : String(err);
  if (/^Request cancelled$/i.test(message)) return false;
  if (/is quarantined$/i.test(message)) return false;
  if (/^Unknown sub-MCP /i.test(message)) return false;
  if (/is disabled$/i.test(message)) return false;
  if (/defined in an untrusted project file/i.test(message)) return false;
  if (/cannot start: (?:program|folder|file|its worktree) /i.test(message)) return false;
  if (/Authentication expired or unauthorized|\(HTTP 4(?:01|03)\)/i.test(message)) return false;
  if (/returned HTTP 4(?:00|04|05|22)\b/i.test(message)) return false;
  return true;
}

/** A resource, resource template or prompt as listed by a sub-MCP. */
export interface FeatureItem {
  name?: string;
  title?: string;
  description?: string;
  uri?: string;
  uriTemplate?: string;
  mimeType?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface FeatureListing {
  items: FeatureItem[];
  /** Keyed by URI, URI template or prompt name. */
  quarantined: Record<string, QuarantineRecord>;
}

/**
 * Decides whether a call may run, given the tool definitions as they are now. Returns the reply
 * to send instead when it may not. `resend` = the call was already allowed once in this request.
 */
export type CallGate = (
  meta: CachedToolMetadata,
  stage: 'call' | 'resend',
) => Promise<McpToolCallResult | null>;

/** Global MCPs keep their plain name (the original cache layout); project MCPs never share it. */
export function toolCacheKey(mcp: Pick<SubMcpConfig, 'name' | 'scope' | 'projectRoot'>): string {
  return mcp.scope === 'project' && mcp.projectRoot ? `${mcp.name}@project:${mcp.projectRoot}` : mcp.name;
}

export function featureItemKey(item: FeatureItem): string {
  return item.uri ?? item.uriTemplate ?? item.name ?? '';
}

class BlockedBeforeResend extends Error {
  constructor(public readonly reply: McpToolCallResult) {
    super('Call blocked after the sub-MCP reconnected');
  }
}

export type ToolCallAudit = Omit<AuditLogEntry, 'timestamp'>;

interface PoolInstance {
  key: string;
  cacheKey: string;
  mcpName: string;
  config: SubMcpConfig;
  client: SubMcpClient;
  sessionId?: string;
  cwd?: string;
  inFlight: number;
  lastUsedAt: number;
  startedAt: number;
  state: 'running' | 'swapping' | 'closed' | 'error';
  lastError?: string;
  idleWaiters: Array<() => void>;
  featureLists: Map<McpFeature, { at: number; listing: FeatureListing }>;
  /** Set when the owning session left while a call was still running. */
  closeWhenIdle?: boolean;
}

export interface StartFailure {
  mcpName: string;
  reason: string;
  attempts: number;
  failedAt: number;
  /** Ask skips this MCP until then. A direct call may retry after about 10s. */
  nextTryAt: number;
}

export interface PoolStatusSnapshot {
  key: string;
  cacheKey: string;
  mcpName: string;
  transport: 'stdio' | 'http' | 'openapi';
  sessionMode: 'shared' | 'per-session';
  sessionId?: string;
  state: PoolInstance['state'];
  inFlight: number;
  pid?: number;
  version?: string;
  lastUsedAt: number;
  lastError?: string;
}

export class SubMcpPool {
  private readonly instances: Map<string, PoolInstance> = new Map();
  private readonly pendingConnects: Map<string, Promise<PoolInstance>> = new Map();
  private readonly configStore: ConfigStore;
  private readonly secretStore: SecretStore;
  private readonly auditLogger: AuditLogger;
  private config: AgenticConfig;
  private toolCache: Record<string, CachedToolMetadata>;
  private idleTimer: NodeJS.Timeout | null = null;
  private agentRiskClassifier?: RiskClassifierFn;
  private onToolsChanged?: (mcpName: string) => void;
  private onQuarantine?: (mcp: SubMcpConfig, records: Record<string, QuarantineRecord>) => void;
  private readonly launchChecks = new Map<string, { launch: string; at: number; result: LaunchCheck }>();
  /** Branch and commit of the worktree each sub-MCP was started from. */
  private sourcePins?: SourcePins;
  /** The last moved-source problem logged per sub-MCP, so it is logged once. */
  private readonly movedLogged = new Map<string, string>();
  private readonly startFailures = new Map<string, StartFailure>();
  private readonly telemetry = new Map<string, McpCallTelemetry>();
  private readonly DIRECT_RETRY_MS = 10_000;
  private readonly ASK_COOLDOWN_MS = 30_000;
  private readonly ASK_COOLDOWN_MAX_MS = 5 * 60_000;

  constructor(
    config: AgenticConfig,
    configStore: ConfigStore,
    secretStore: SecretStore,
    auditLogger: AuditLogger,
  ) {
    this.config = config;
    this.configStore = configStore;
    this.secretStore = secretStore;
    this.auditLogger = auditLogger;
    this.toolCache = configStore.loadToolCache();
    let cacheUpgraded = false;
    // Caches written before quarantine or the current risk classifier version are upgraded on load.
    for (const meta of Object.values(this.toolCache)) {
      if (!meta.quarantined) {
        meta.quarantined = findQuarantined(meta.tools ?? [], meta.acceptedFingerprints);
        cacheUpgraded = true;
      }
      if (meta.riskClassifierVersion !== RISK_CLASSIFIER_VERSION) {
        const overrides = this.findOverridesForCachedMeta(meta);
        const nextLabels: Record<string, RiskLevel> = {};
        for (const tool of meta.tools ?? []) {
          nextLabels[tool.name] = overrides?.[tool.name] ?? heuristicClassifyTool(tool);
        }
        meta.riskLabels = nextLabels;
        meta.riskClassifierVersion = RISK_CLASSIFIER_VERSION;
        cacheUpgraded = true;
      }
    }
    if (cacheUpgraded) {
      this.configStore.saveToolCache(this.toolCache);
    }
  }

  private findOverridesForCachedMeta(meta: CachedToolMetadata): Record<string, RiskLevel> | undefined {
    if (meta.scope === 'project' && meta.projectRoot) {
      return this.configStore.loadProjectConfig(meta.projectRoot)?.mcps[meta.mcpName]?.toolRiskOverrides;
    }
    return this.config.mcps[meta.mcpName]?.toolRiskOverrides;
  }

  public setAgentRiskClassifier(fn: RiskClassifierFn): void {
    this.agentRiskClassifier = fn;
  }

  public setOnToolsChanged(fn: (mcpName: string) => void): void {
    this.onToolsChanged = fn;
  }

  /** Called whenever flagged definitions are withheld, so someone can ask the user about them. */
  public setOnQuarantine(
    fn: (mcp: SubMcpConfig, records: Record<string, QuarantineRecord>) => void,
  ): void {
    this.onQuarantine = fn;
  }

  public updateConfig(config: AgenticConfig): void {
    this.config = config;
    this.launchChecks.clear();
    this.startFailures.clear();
    for (const rec of this.telemetry.values()) {
      rec.consecutiveTransportFailures = 0;
      rec.circuitOpenUntil = undefined;
    }
    this.background(this.closeUntrustedInstances(), 'closing sub-MCPs after a config change');
  }

  public startFailure(mcpName: string): StartFailure | undefined {
    return this.startFailures.get(mcpName);
  }

  public listStartFailures(): StartFailure[] {
    return [...this.startFailures.values()];
  }

  /** A direct call retries after a short pause. Until then it gets the last reason at once. */
  public directStartBlock(mcpName: string, now = Date.now()): string | undefined {
    const failure = this.startFailures.get(mcpName);
    if (!failure || now >= failure.failedAt + this.DIRECT_RETRY_MS) return undefined;
    return failure.reason;
  }

  /** Ask skips a failing or circuit-open sub-MCP until its cooldown (30s..5min) has passed. */
  public askSkips(mcpName: string, now = Date.now()): StartFailure | undefined {
    const failure = this.startFailures.get(mcpName);
    if (failure && now < failure.nextTryAt) return failure;
    const rec = this.telemetry.get(mcpName);
    if (rec?.circuitOpenUntil && now < rec.circuitOpenUntil) {
      return {
        mcpName,
        reason: `circuit breaker open (${rec.lastError ?? 'repeated transport failures'})`,
        attempts: rec.consecutiveTransportFailures,
        failedAt: rec.lastErrorAt ?? now,
        nextTryAt: rec.circuitOpenUntil,
      };
    }
    return undefined;
  }

  public isCircuitOpen(mcpName: string, now = Date.now()): boolean {
    const until = this.telemetry.get(mcpName)?.circuitOpenUntil;
    return until !== undefined && now < until;
  }

  public getMcpMetric(mcpName: string, now = Date.now()): McpMetricSummary | undefined {
    const rec = this.telemetry.get(mcpName);
    if (!rec) return undefined;
    const isOpen = rec.circuitOpenUntil !== undefined && now < rec.circuitOpenUntil;
    return {
      mcpName,
      calls: rec.calls,
      errors: rec.errors,
      transportFailures: rec.transportFailures,
      consecutiveTransportFailures: rec.consecutiveTransportFailures,
      avgDurationMs: rec.calls > 0 ? Math.round(rec.totalDurationMs / rec.calls) : 0,
      maxDurationMs: rec.maxDurationMs,
      ...(rec.lastError ? { lastError: rec.lastError } : {}),
      ...(rec.lastErrorAt ? { lastErrorAt: new Date(rec.lastErrorAt).toISOString() } : {}),
      circuitState: isOpen ? 'open' : 'closed',
      ...(isOpen && rec.circuitOpenUntil ? { circuitOpenUntil: new Date(rec.circuitOpenUntil).toISOString() } : {}),
    };
  }

  public getMcpMetrics(now = Date.now()): McpMetricSummary[] {
    return [...this.telemetry.keys()]
      .sort()
      .map((name) => this.getMcpMetric(name, now)!)
      .filter(Boolean);
  }

  private recordCallTelemetry(
    mcpName: string,
    durationMs: number,
    outcome: { ok: boolean; transportFailure: boolean; errorMessage?: string },
  ): void {
    const now = Date.now();
    const rec: McpCallTelemetry = this.telemetry.get(mcpName) ?? {
      calls: 0,
      errors: 0,
      transportFailures: 0,
      consecutiveTransportFailures: 0,
      totalDurationMs: 0,
      maxDurationMs: 0,
    };
    this.telemetry.set(mcpName, rec);

    const elapsed = Math.max(0, durationMs);
    rec.calls += 1;
    rec.totalDurationMs += elapsed;
    rec.maxDurationMs = Math.max(rec.maxDurationMs, elapsed);

    if (outcome.transportFailure) {
      rec.errors += 1;
      rec.transportFailures += 1;
      rec.consecutiveTransportFailures += 1;
      const maskedErr = this.secretStore.maskText(outcome.errorMessage ?? 'transport failure').slice(0, 300);
      rec.lastError = maskedErr;
      rec.lastErrorAt = now;

      if (rec.consecutiveTransportFailures >= CIRCUIT_FAILURE_THRESHOLD) {
        const exp = rec.consecutiveTransportFailures - CIRCUIT_FAILURE_THRESHOLD;
        const cooldown = Math.min(CIRCUIT_MAX_COOLDOWN_MS, CIRCUIT_COOLDOWN_MS * 2 ** exp);
        rec.circuitOpenUntil = now + cooldown;
        this.auditLogger.log({
          event: 'healthcheck',
          mcpName,
          status: 'error',
          message: `Circuit breaker opened after ${rec.consecutiveTransportFailures} consecutive transport failures (cooldown ${Math.round(cooldown / 1000)}s): ${maskedErr}`,
        });
      }
      return;
    }

    if (!outcome.ok) {
      rec.errors += 1;
      if (outcome.errorMessage) {
        rec.lastError = this.secretStore.maskText(outcome.errorMessage).slice(0, 300);
        rec.lastErrorAt = now;
      }
    }

    const wasOpen = rec.circuitOpenUntil !== undefined;
    rec.consecutiveTransportFailures = 0;
    rec.circuitOpenUntil = undefined;
    if (wasOpen && outcome.ok) {
      this.auditLogger.log({
        event: 'healthcheck',
        mcpName,
        status: 'ok',
        message: 'Circuit breaker closed after successful tool call',
      });
    }
  }

  private noteStartFailure(mcpName: string, reason: string): void {
    const prev = this.startFailures.get(mcpName);
    const attempts = (prev?.attempts ?? 0) + 1;
    const cooldown = Math.min(this.ASK_COOLDOWN_MAX_MS, this.ASK_COOLDOWN_MS * 2 ** (attempts - 1));
    const now = Date.now();
    this.startFailures.set(mcpName, {
      mcpName,
      reason,
      attempts,
      failedAt: now,
      nextTryAt: now + cooldown,
    });
    if (!prev || prev.reason !== reason) {
      this.auditLogger.log({ event: 'healthcheck', mcpName, status: 'error', message: reason });
    }
  }

  private clearStartFailure(mcpName: string): void {
    this.startFailures.delete(mcpName);
  }

  /** For work nobody waits for: a failure is logged instead of ending the process. */
  private background(work: Promise<unknown>, what: string): void {
    work.catch((err: unknown) =>
      this.auditLogger.log({
        event: 'daemon',
        status: 'error',
        message: `Failed ${what}: ${err instanceof Error ? err.message : String(err)}`,
      }),
    );
  }

  /** Stops sub-MCPs that left the config, and project ones whose file was revoked or edited. */
  public async closeUntrustedInstances(): Promise<void> {
    for (const [key, inst] of this.instances.entries()) {
      if (inst.config.scope !== 'project') {
        if (this.config.mcps[inst.mcpName]?.enabled || inst.inFlight > 0) continue;
        inst.state = 'closed';
        this.instances.delete(key);
        await inst.client.close();
        continue;
      }
      const project = this.configStore.loadProjectConfig(inst.config.projectRoot);
      if (project?.trusted && project.mcps[inst.mcpName]) continue;
      inst.state = 'closed';
      this.instances.delete(key);
      await inst.client.close();
    }
  }

  public getUntrustedProject(cwd?: string): UntrustedProject | null {
    return this.configStore.getUntrustedProject(cwd);
  }

  /** Why a name cannot be used: unknown, or waiting for the user to trust the project file. */
  public describeMissingMcp(mcpName: string, cwd?: string): string {
    const untrusted = this.configStore.getUntrustedProject(cwd);
    if (untrusted?.mcps.includes(mcpName)) {
      return (
        `Sub-MCP "${displaySafe(mcpName, 64)}" is defined in an untrusted project file (${displaySafe(untrusted.file)}) and was not started. ` +
        `Ask the user to review it and run \`${untrusted.command}\`.`
      );
    }
    return `Unknown sub-MCP "${displaySafe(mcpName, 64)}". ${suggestMcpNames(mcpName, Object.values(this.getEffectiveMcps(cwd)))}`.trim();
  }

  /**
   * What can be said about starting a stdio sub-MCP without starting it: a missing program or
   * folder (broken), or a worktree it runs from. Checked again after a config change or a minute.
   */
  public checkLaunch(mcp: SubMcpConfig, now = Date.now(), fresh = false): LaunchCheck {
    const base = this.checkLaunchPaths(mcp, now);
    if (base.problem || !base.worktree || mcp.allowMovingSource) return base;
    const moved = this.movedSource(mcp, base.worktree, fresh);
    return moved ? { ...base, problem: moved } : base;
  }

  private pins(): SourcePins {
    this.sourcePins ??= new SourcePins(path.join(this.config.daemon.homeDir, 'source-pins.json'));
    return this.sourcePins;
  }

  /**
   * A worktree is pinned to the branch it had when the sub-MCP first started there. Once another
   * branch is checked out, the slot belongs to other work and the sub-MCP must not start from it.
   */
  private movedSource(mcp: SubMcpConfig, worktree: string, fresh: boolean): string | undefined {
    const key = toolCacheKey(mcp);
    const pin = this.pins().get(key);
    if (!pin || pin.path !== worktree) return undefined;
    const head = this.pins().head(worktree, fresh);
    if (!head || head.branch === pin.branch) {
      this.movedLogged.delete(key);
      return undefined;
    }
    const problem = describeMovedSource(mcp.name, pin, head.branch);
    if (this.movedLogged.get(key) !== problem) {
      this.movedLogged.set(key, problem);
      this.auditLogger.log({
        event: 'healthcheck',
        mcpName: mcp.name,
        status: 'error',
        message: `Not started: ${problem}`,
        details: { path: worktree, pinnedBranch: pin.branch, pinnedCommit: pin.commit, branch: head.branch, commit: head.commit },
      });
    }
    return problem;
  }

  /** Remembers the branch and commit a worktree sub-MCP started from; a new commit on it is only logged. */
  private pinSource(mcp: SubMcpConfig): void {
    if (mcp.transport !== 'stdio') return;
    const { worktree } = this.checkLaunchPaths(mcp);
    if (!worktree) return;
    const head = this.pins().head(worktree, true);
    if (!head) return;
    const key = toolCacheKey(mcp);
    const pin = this.pins().get(key);
    if (pin?.path === worktree && pin.branch === head.branch && pin.commit === head.commit) return;
    if (pin?.path === worktree && pin.branch === head.branch) {
      this.auditLogger.log({
        event: 'healthcheck',
        mcpName: mcp.name,
        status: 'ok',
        message: `Worktree ${worktree} moved on ${head.branch} from ${pin.commit.slice(0, 7)} to ${head.commit.slice(0, 7)}`,
      });
    } else {
      this.auditLogger.log({
        event: 'healthcheck',
        mcpName: mcp.name,
        status: 'ok',
        message:
          pin?.path === worktree
            ? `Worktree ${worktree} changed from ${pin.branch} to ${head.branch}; allowed by allowMovingSource`
            : `Pinned worktree ${worktree} to ${head.branch} at ${head.commit.slice(0, 7)}`,
      });
    }
    this.pins().set(key, { path: worktree, ...head, at: new Date().toISOString() });
  }

  private checkLaunchPaths(mcp: SubMcpConfig, now = Date.now()): LaunchCheck {
    if (mcp.transport !== 'stdio') return {};
    const cacheKey = toolCacheKey(mcp);
    const launch = JSON.stringify([mcp.command, mcp.args, mcp.cwd, mcp.projectRoot, mcp.env?.PATH]);
    const known = this.launchChecks.get(cacheKey);
    if (known && known.launch === launch && now - known.at < LAUNCH_CHECK_TTL_MS) return known.result;
    const envPath = this.secretStore.buildIsolatedEnv(mcp, this.config.daemon.capturedPath).PATH;
    const result = checkLaunch(mcp, envPath);
    if (known?.result.problem !== result.problem || known?.result.worktree !== result.worktree) {
      if (result.problem || result.worktree || known) {
        this.auditLogger.log({
          event: 'healthcheck',
          mcpName: mcp.name,
          status: result.problem ? 'error' : 'ok',
          message: result.problem
            ? `Cannot start: ${result.problem}`
            : result.worktree
              ? `Runs from a worktree: ${result.worktree}`
              : 'Launch paths are fine again',
        });
      }
    }
    this.launchChecks.set(cacheKey, { launch, at: now, result });
    return result;
  }

  /** The explanation for a sub-MCP that cannot start, or undefined. */
  public launchProblem(mcp: SubMcpConfig, fresh = false): string | undefined {
    const { problem } = this.checkLaunch(mcp, Date.now(), fresh);
    return problem ? describeLaunchProblem(mcp, problem) : undefined;
  }

  public startIdleReaper(intervalMs = 5_000): void {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      this.background(this.reapIdleInstances(), 'stopping idle sub-MCPs');
    }, intervalMs);
    this.idleTimer.unref();
  }

  public stopIdleReaper(): void {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  public getEffectiveMcps(cwd?: string): Record<string, SubMcpConfig> {
    return this.configStore.resolveEffectiveMcps(this.config, cwd);
  }

  /** A plain name means the global MCP; pass the config to address a project one. */
  public getCachedMetadata(mcp: string | SubMcpConfig): CachedToolMetadata | undefined {
    return this.toolCache[typeof mcp === 'string' ? mcp : toolCacheKey(mcp)];
  }

  public forgetMetadata(mcpName: string): void {
    if (!this.toolCache[mcpName]) return;
    delete this.toolCache[mcpName];
    this.configStore.saveToolCache(this.toolCache);
  }

  /** Releases definitions the user approved. Only these exact fingerprints are allowed from now on. */
  public acceptQuarantined(cacheKey: string, fingerprints: string[]): string[] {
    const meta = this.toolCache[cacheKey];
    if (!meta) return [];
    const before = Object.keys(meta.quarantined ?? {});
    meta.acceptedFingerprints = mergeFingerprints(meta.acceptedFingerprints, fingerprints);
    meta.quarantined = findQuarantined(meta.tools, meta.acceptedFingerprints, meta.quarantined);
    this.configStore.saveToolCache(this.toolCache);
    for (const inst of this.instances.values()) {
      if (inst.cacheKey === cacheKey) inst.featureLists.clear();
    }
    this.onToolsChanged?.(meta.mcpName);
    return before.filter((name) => !meta.quarantined?.[name]);
  }

  public getAllCachedMetadata(): Record<string, CachedToolMetadata> {
    return { ...this.toolCache };
  }

  public getInstanceKey(mcp: SubMcpConfig, sessionId?: string, cwd?: string): string {
    const scopePart = mcp.scope === 'project' && mcp.projectRoot ? `proj:${mcp.projectRoot}` : 'global';
    if (mcp.sessionMode === 'per-session') {
      return `${scopePart}:${mcp.name}:session:${sessionId ?? 'default'}`;
    }
    if (mcp.scope === 'project' && cwd) {
      return `${scopePart}:${mcp.name}`;
    }
    return `${scopePart}:${mcp.name}:shared`;
  }

  /** The folder a running shared stdio sub-MCP works in; undefined for every other one. */
  public sharedFolder(mcpName: string, sessionId?: string, cwd?: string): string | undefined {
    const mcp = this.getEffectiveMcps(cwd)[mcpName];
    if (!mcp || mcp.sessionMode === 'per-session') return undefined;
    const client = this.instances.get(this.getInstanceKey(mcp, sessionId, cwd))?.client;
    return client instanceof StdioMcpClient ? client.startFolder : undefined;
  }

  public isRunning(mcpName: string, sessionId?: string, cwd?: string): boolean {
    const mcps = this.getEffectiveMcps(cwd);
    const mcp = mcps[mcpName];
    if (!mcp) return false;
    const key = this.getInstanceKey(mcp, sessionId, cwd);
    const inst = this.instances.get(key);
    return Boolean(inst && inst.client.isConnected());
  }

  /** True when stopping every sub-MCP now would interrupt nobody. */
  public isQuiet(idleMs: number, now = Date.now()): boolean {
    if (this.pendingConnects.size > 0) return false;
    return [...this.instances.values()].every(
      (inst) =>
        inst.state === 'closed' ||
        (inst.inFlight === 0 && inst.config.sessionMode !== 'per-session' && now - inst.lastUsedAt >= idleMs),
    );
  }

  public getInFlightCount(mcpName: string): number {
    let total = 0;
    for (const inst of this.instances.values()) {
      if (inst.mcpName === mcpName) {
        total += inst.inFlight;
      }
    }
    return total;
  }

  public hasActivePerSessionInstance(mcpName: string): boolean {
    for (const inst of this.instances.values()) {
      if (inst.mcpName === mcpName && inst.config.sessionMode === 'per-session' && inst.client.isConnected()) {
        return true;
      }
    }
    return false;
  }

  public getStatusSnapshots(): PoolStatusSnapshot[] {
    return [...this.instances.values()].map((inst) => ({
      key: inst.key,
      cacheKey: inst.cacheKey,
      mcpName: inst.mcpName,
      transport: inst.config.transport,
      sessionMode: inst.config.sessionMode,
      sessionId: inst.sessionId,
      state: inst.state,
      inFlight: inst.inFlight,
      pid: inst.client.pid,
      version: inst.config.currentVersion,
      lastUsedAt: inst.lastUsedAt,
      lastError: inst.lastError,
    }));
  }

  public createClient(mcp: SubMcpConfig, effectiveCwd?: string): SubMcpClient {
    if (mcp.transport === 'openapi') {
      return new OpenApiClient(
        mcp,
        this.secretStore.resolveHeaders(mcp.headers),
        this.secretStore.resolveHeaders(mcp.openapi?.queryAuth),
      );
    }
    if (mcp.transport === 'http') {
      const headers = this.secretStore.resolveHeaders(mcp.headers);
      return new HttpMcpClient(mcp, headers, { secretStore: this.secretStore });
    }
    const env = this.secretStore.buildIsolatedEnv(mcp, this.config.daemon.capturedPath);
    return new StdioMcpClient(mcp, env, this.startFolder(mcp, effectiveCwd), this.config.daemon.cacheDir);
  }

  /**
   * Where a stdio sub-MCP starts: its configured folder and no other, else the first that exists of
   * the caller's folder, the project root and the hub home.
   */
  private startFolder(mcp: SubMcpConfig, callerCwd: string | undefined): string | undefined {
    if (mcp.cwd) {
      if (!isFolder(mcp.cwd)) throw new Error(describeLaunchProblem(mcp, `folder ${mcp.cwd} is missing`));
      return mcp.cwd;
    }
    const folder = [callerCwd, mcp.projectRoot, this.config.daemon.homeDir].find((dir) => dir && isFolder(dir));
    if (callerCwd && folder !== callerCwd) {
      this.auditLogger.log({
        event: 'healthcheck',
        mcpName: mcp.name,
        cwd: callerCwd,
        status: 'error',
        message: `The caller's folder ${callerCwd} does not exist; started in ${folder ?? 'the folder of the hub'}`,
      });
    }
    return folder;
  }

  /**
   * Lazy-start: connects the sub-MCP only when actually requested.
   */
  public async getOrStartInstance(
    mcpName: string,
    opts?: { sessionId?: string; cwd?: string },
  ): Promise<PoolInstance> {
    const mcps = this.getEffectiveMcps(opts?.cwd);
    const mcp = mcps[mcpName];
    if (!mcp) {
      throw new Error(this.describeMissingMcp(mcpName, opts?.cwd));
    }
    if (!mcp.enabled) {
      throw new Error(`Sub-MCP "${mcpName}" is disabled`);
    }

    const key = this.getInstanceKey(mcp, opts?.sessionId, opts?.cwd);
    // Read the worktree's branch again right before a start: it may have changed a moment ago.
    const broken = this.instances.has(key) && this.instances.get(key)!.state === 'running' ? undefined : this.launchProblem(mcp, true);
    if (broken) throw new Error(broken);
    const existing = this.instances.get(key);
    const usable = existing && existing.client.isConnected() && existing.state === 'running';
    if (usable && existing.inFlight === 0 && !sameLaunch(existing.config, mcp)) {
      // The definition changed on disk since it started: do not keep serving the old command.
      existing.state = 'closed';
      this.instances.delete(key);
      await existing.client.close();
    } else if (usable) {
      existing.lastUsedAt = Date.now();
      return existing;
    }

    const inflightConnect = this.pendingConnects.get(key);
    if (inflightConnect) {
      return inflightConnect;
    }

    const connectPromise = (async (): Promise<PoolInstance> => {
      const client = this.createClient(mcp, opts?.cwd);
      try {
        await client.connect(mcp.callTimeoutMs ?? this.config.daemon.defaultCallTimeoutMs);
        // Scan the definitions before anyone can reach the instance.
        await this.refreshMetadataFromClient(mcp, client);
      } catch (err) {
        // A start that hangs or exits still owns a process group. Close it before the error surfaces.
        await client.close().catch(() => undefined);
        throw err;
      }
      this.pinSource(mcp);
      const inst = this.createInstance(key, mcp, client, {
        sessionId: mcp.sessionMode === 'per-session' ? opts?.sessionId : undefined,
        cwd: opts?.cwd ?? mcp.projectRoot,
      });
      this.instances.set(key, inst);
      return inst;
    })();

    this.pendingConnects.set(key, connectPromise);
    try {
      const inst = await connectPromise;
      this.clearStartFailure(mcpName);
      return inst;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.noteStartFailure(mcpName, message);
      throw err;
    } finally {
      this.pendingConnects.delete(key);
    }
  }

  public hasInFlight(): boolean {
    if (this.pendingConnects.size > 0) return true;
    for (const inst of this.instances.values()) if (inst.inFlight > 0) return true;
    return false;
  }

  private createInstance(
    key: string,
    mcp: SubMcpConfig,
    client: SubMcpClient,
    owner: { sessionId?: string; cwd?: string } = {},
  ): PoolInstance {
    const now = Date.now();
    const inst: PoolInstance = {
      key,
      cacheKey: toolCacheKey(mcp),
      mcpName: mcp.name,
      config: mcp,
      client,
      ...owner,
      inFlight: 0,
      lastUsedAt: now,
      startedAt: now,
      state: 'running',
      idleWaiters: [],
      featureLists: new Map(),
    };
    client.onClose(() => {
      if (this.instances.get(key) === inst) inst.state = 'closed';
    });
    let refreshQueued = false;
    client.onToolsListChanged(() => {
      if (refreshQueued) return;
      refreshQueued = true;
      setTimeout(() => {
        refreshQueued = false;
        if (this.instances.get(key) !== inst || inst.state !== 'running') return;
        this.refreshMetadataFromClient(inst.config, client).catch((err) => {
          inst.lastError = err instanceof Error ? err.message : String(err);
        });
      }, TOOLS_CHANGED_DEBOUNCE_MS).unref();
    });
    return inst;
  }

  private async fetchTools(client: SubMcpClient, timeoutMs: number): Promise<McpToolDefinition[]> {
    try {
      return await client.listTools(timeoutMs);
    } catch (err) {
      // Servers that only offer resources or prompts do not implement tools/list.
      if (err instanceof McpRpcError && err.code === -32601 && client.getFeatures().length > 0) return [];
      throw err;
    }
  }

  public async refreshMetadataFromClient(
    mcp: SubMcpConfig,
    client: SubMcpClient,
  ): Promise<CachedToolMetadata> {
    const tools = await this.fetchTools(client, mcp.callTimeoutMs ?? 15_000);
    return this.storeMetadata(mcp, tools, client);
  }

  /**
   * The single place tool definitions enter the hub: every start, refresh, install and update.
   * Labels risk, compares with the last known definitions and withholds poisoned ones.
   */
  private async storeMetadata(
    mcp: SubMcpConfig,
    tools: McpToolDefinition[],
    client: SubMcpClient,
    options?: { accept?: string[] },
  ): Promise<CachedToolMetadata> {
    const cacheKey = toolCacheKey(mcp);
    const schemaHash = computeSchemaHash(tools);
    const known = this.toolCache[cacheKey];
    // A REST operation's risk is its HTTP method, not a guess from its name.
    const methodLabels = client instanceof OpenApiClient ? { ...client.riskLabels(), ...(mcp.toolRiskOverrides ?? {}) } : undefined;
    if (client instanceof OpenApiClient && client.getSkippedOperations() > 0) {
      this.auditLogger.log({
        event: 'healthcheck',
        mcpName: mcp.name,
        status: 'error',
        message: `OpenAPI spec has more operations than the limit; left out ${client.getSkippedOperations()}`,
      });
    }
    const riskLabels: Record<string, RiskLevel> = methodLabels ??
      (known &&
      known.schemaHash === schemaHash &&
      known.riskClassifierVersion === RISK_CLASSIFIER_VERSION &&
      !mcp.toolRiskOverrides
        ? known.riskLabels
        : await classifyTools(tools, mcp.toolRiskOverrides, this.agentRiskClassifier));

    // Read again: another refresh may have finished while the classifier ran.
    const existing = this.toolCache[cacheKey];
    const changed = !existing || existing.schemaHash !== schemaHash;
    const acceptedFingerprints = mergeFingerprints(existing?.acceptedFingerprints, options?.accept ?? []);
    const quarantined = findQuarantined(tools, acceptedFingerprints, existing?.quarantined);
    const diff = existing && changed ? detectSchemaChanges(existing.tools, tools, riskLabels) : undefined;

    const metadata: CachedToolMetadata = {
      mcpName: mcp.name,
      version: mcp.currentVersion,
      schemaHash,
      updatedAt: new Date().toISOString(),
      tools,
      riskLabels,
      riskClassifierVersion: RISK_CLASSIFIER_VERSION,
      scope: mcp.scope ?? 'global',
      projectRoot: mcp.projectRoot,
      features: client.getFeatures(),
      ...(() => {
        const reviewed = reviewServerInstructions(client.getInstructions());
        return {
          ...(reviewed.text ? { serverInstructions: reviewed.text } : {}),
          ...(reviewed.withheld ? { serverInstructionsWithheld: true } : {}),
        };
      })(),
      ...(client.getDroppedToolCount() > 0 ? { droppedTools: client.getDroppedToolCount() } : {}),
      quarantined,
      acceptedFingerprints,
      lastChange: diff?.changed
        ? {
            at: new Date().toISOString(),
            added: diff.addedTools,
            removed: diff.removedTools,
            modified: diff.modifiedTools,
            newHighRisk: diff.newHighRiskTools,
          }
        : existing?.lastChange,
    };
    this.toolCache[cacheKey] = metadata;
    this.configStore.saveToolCache(this.toolCache);

    if (metadata.droppedTools) {
      this.auditLogger.log({
        event: 'healthcheck',
        mcpName: mcp.name,
        status: 'error',
        message: `Ignored ${metadata.droppedTools} malformed tool definition(s)`,
      });
    }
    if (diff?.changed) {
      this.auditLogger.log({
        event: 'security',
        mcpName: mcp.name,
        status: 'ok',
        message:
          `Tool list changed: +${diff.addedTools.length} -${diff.removedTools.length} ~${diff.modifiedTools.length}` +
          (diff.newHighRiskTools.length > 0 ? `; new high-risk tools: ${diff.newHighRiskTools.join(', ')}` : ''),
        details: { added: diff.addedTools, removed: diff.removedTools, modified: diff.modifiedTools },
      });
    }
    const fresh = Object.fromEntries(
      Object.entries(quarantined).filter(
        ([name, rec]) => existing?.quarantined?.[name]?.fingerprint !== rec.fingerprint,
      ),
    );
    if (Object.keys(fresh).length > 0) this.reportQuarantine(mcp, fresh);
    if (changed) this.onToolsChanged?.(mcp.name);
    return metadata;
  }

  private reportQuarantine(mcp: SubMcpConfig, records: Record<string, QuarantineRecord>): void {
    this.auditLogger.log({
      event: 'security',
      mcpName: mcp.name,
      status: 'blocked',
      message: `Quarantined poisoned definitions: ${Object.keys(records).join(', ')}`,
    });
    this.onQuarantine?.(mcp, records);
  }

  public async ensureToolsKnown(
    mcpName: string,
    opts?: { sessionId?: string; cwd?: string; forceRefresh?: boolean },
  ): Promise<CachedToolMetadata> {
    const mcps = this.getEffectiveMcps(opts?.cwd);
    const mcp = mcps[mcpName];
    if (!mcp) {
      throw new Error(this.describeMissingMcp(mcpName, opts?.cwd));
    }
    const cached = this.toolCache[toolCacheKey(mcp)];
    if (!opts?.forceRefresh && cached) {
      // Apply any fresh user overrides immediately
      if (mcp.toolRiskOverrides) {
        cached.riskLabels = { ...cached.riskLabels, ...mcp.toolRiskOverrides };
      }
      return cached;
    }
    const inst = await this.getOrStartInstance(mcpName, opts);
    if (opts?.forceRefresh) return this.refreshMetadataFromClient(mcp, inst.client);
    return this.toolCache[inst.cacheKey];
  }

  public async callTool(
    mcpName: string,
    toolName: string,
    args: Record<string, unknown>,
    opts?: {
      sessionId?: string;
      cwd?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      reverseHandler?: ReverseRequestHandler;
      onProgress?: (update: ProgressUpdate) => void;
      /** Goes into the audit line, such as `macro` for a step of a saved macro or `cli`. */
      details?: Record<string, unknown>;
      /** Takes the audit line of this call instead of the log: polls of one `until` share a line. */
      onAudit?: (entry: ToolCallAudit) => void;
      gate?: CallGate;
      promoteOnShortTimeout?: boolean;
      onPromote?: () => AbortSignal | undefined;
    },
  ): Promise<McpToolCallResult> {
    let start = Date.now();
    const audit = opts?.onAudit ?? ((entry: ToolCallAudit) => this.auditLogger.log(entry));
    const details = opts?.details ? { details: opts.details } : {};
    let inst: PoolInstance;
    try {
      inst = await this.getOrStartInstance(mcpName, {
        sessionId: opts?.sessionId,
        cwd: opts?.cwd,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const callerAborted = Boolean(opts?.signal?.aborted) || /cancelled/i.test(message);
      if (isTransportException(err, callerAborted)) {
        this.recordCallTelemetry(mcpName, Date.now() - start, {
          ok: false,
          transportFailure: true,
          errorMessage: message,
        });
      }
      throw err;
    }

    inst.inFlight += 1;
    inst.lastUsedAt = Date.now();
    // Checked against the definitions of the running instance, not the ones cached before it started.
    const check = async (stage: 'call' | 'resend'): Promise<McpToolCallResult | null> => {
      const meta = this.toolCache[inst.cacheKey];
      const blocked = opts?.gate ? await opts.gate(meta, stage) : null;
      if (!blocked && meta.quarantined?.[toolName]) {
        throw new Error(`Tool "${mcpName}.${toolName}" is quarantined`);
      }
      return blocked;
    };
    try {
      const gateStart = Date.now();
      const blocked = await check('call');
      if (blocked) {
        audit({
          event: 'tool_call',
          sessionId: opts?.sessionId,
          cwd: opts?.cwd,
          mcpName,
          toolName,
          riskLevel: this.toolCache[inst.cacheKey]?.riskLabels[toolName],
          status: 'blocked',
          errorKind: 'blocked',
          message: failureMessage(this.secretStore.maskText(joinText(blocked)), 'Blocked before it was sent'),
          ...details,
        });
        return blocked;
      }
      start += Date.now() - gateStart; // time a person spent deciding is not tool latency
      const result = await inst.client.callTool(toolName, args, {
        revalidate: async () => {
          await this.refreshMetadataFromClient(inst.config, inst.client);
          const nowBlocked = await check('resend');
          if (nowBlocked) throw new BlockedBeforeResend(nowBlocked);
        },
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs ?? inst.config.callTimeoutMs ?? this.config.daemon.defaultCallTimeoutMs,
        maxDurationMs: inst.config.maxCallDurationMs ?? this.config.daemon.maxCallDurationMs,
        // Asked for even when the client wants none: a tool that reports progress is not stuck.
        onProgress: opts?.onProgress ?? (() => {}),
        reverseHandler: opts?.reverseHandler,
        promoteOnShortTimeout: opts?.promoteOnShortTimeout,
        onPromote: opts?.onPromote,
      });
      const durationMs = Date.now() - start;
      inst.lastUsedAt = Date.now();
      const droppedBlocks = result._meta?.droppedContentBlocks;
      const riskLevel = this.toolCache[inst.cacheKey]?.riskLabels[toolName];
      const errorText = result.isError
        ? failureMessage(
            this.secretStore.maskText(joinText(result)),
            `Sub-MCP returned an error with no text (${result.content.length} content block(s))`,
          )
        : undefined;
      this.recordCallTelemetry(mcpName, durationMs, {
        ok: !result.isError,
        transportFailure: false,
        errorMessage: errorText,
      });
      audit({
        event: 'tool_call',
        sessionId: opts?.sessionId,
        cwd: opts?.cwd,
        mcpName,
        toolName,
        riskLevel,
        status: result.isError ? 'error' : 'ok',
        durationMs,
        ...(errorText
          ? { message: errorText, errorKind: classifyFailure(errorText) }
          : droppedBlocks
            ? { message: `Dropped ${droppedBlocks} malformed content block(s)` }
            : {}),
        ...details,
      });
      return result;
    } catch (err) {
      if (err instanceof BlockedBeforeResend) return err.reply;
      const durationMs = Date.now() - start;
      const message = err instanceof Error ? err.message : String(err);
      inst.lastError = message;
      const isCancelled = Boolean(opts?.signal?.aborted) || /cancelled/i.test(message);
      if (!isCancelled && !/is quarantined$/i.test(message)) {
        this.recordCallTelemetry(mcpName, durationMs, {
          ok: false,
          transportFailure: isTransportException(err, isCancelled),
          errorMessage: message,
        });
      }
      audit({
        event: 'tool_call',
        sessionId: opts?.sessionId,
        cwd: opts?.cwd,
        mcpName,
        toolName,
        status: isCancelled ? 'cancelled' : 'error',
        durationMs,
        message: failureMessage(this.secretStore.maskText(message), 'The call failed without a message'),
        ...(isCancelled ? {} : { errorKind: classifyFailure(message) }),
        ...details,
      });
      throw err;
    } finally {
      this.releaseInFlight(inst);
    }
  }

  private releaseInFlight(inst: PoolInstance): void {
    inst.inFlight = Math.max(0, inst.inFlight - 1);
    if (inst.inFlight === 0 && inst.idleWaiters.length > 0) {
      for (const w of inst.idleWaiters.splice(0)) w();
    }
    if (inst.inFlight === 0 && inst.closeWhenIdle) {
      inst.closeWhenIdle = false;
      void this.closeInstance(inst);
    }
  }

  private async closeInstance(inst: PoolInstance): Promise<void> {
    inst.state = 'closed';
    this.instances.delete(inst.key);
    await inst.client.close();
  }

  /**
   * Runs a resources/prompts request on a sub-MCP that declares the feature. The listing is passed
   * along so the caller can refuse entries whose description is poisoned.
   */
  public async useFeature<T>(
    mcpName: string,
    feature: McpFeature,
    label: string,
    run: (client: SubMcpClient, listing: FeatureListing, options: RequestOptions) => Promise<T>,
    opts?: { sessionId?: string; cwd?: string; signal?: AbortSignal },
  ): Promise<T> {
    const start = Date.now();
    const inst = await this.getOrStartInstance(mcpName, opts);
    const options: RequestOptions = {
      signal: opts?.signal,
      timeoutMs: inst.config.callTimeoutMs ?? this.config.daemon.defaultCallTimeoutMs,
    };
    const log = (status: 'ok' | 'error', message?: string) =>
      this.auditLogger.log({
        event: 'tool_call',
        sessionId: opts?.sessionId,
        cwd: opts?.cwd,
        mcpName,
        toolName: label,
        riskLevel: 'read',
        status,
        durationMs: Date.now() - start,
        message,
      });
    inst.inFlight += 1;
    inst.lastUsedAt = Date.now();
    try {
      if (!inst.client.getFeatures().includes(feature)) {
        throw new Error(`Sub-MCP "${mcpName}" does not offer ${feature}.`);
      }
      const result = await run(inst.client, await this.listFeature(inst, feature, options), options);
      inst.lastUsedAt = Date.now();
      log('ok');
      return result;
    } catch (err) {
      log('error', err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      this.releaseInFlight(inst);
    }
  }

  private async listFeature(
    inst: PoolInstance,
    feature: McpFeature,
    options: RequestOptions,
  ): Promise<FeatureListing> {
    const cached = inst.featureLists.get(feature);
    if (cached && Date.now() - cached.at < FEATURE_LIST_TTL_MS) return cached.listing;
    const listed = await inst.client.listAll<FeatureItem>(`${feature}/list`, feature, options);
    const items = listed.filter((item) => item && typeof item === 'object');
    if (feature === 'resources') {
      // Optional method: many servers only have fixed resources.
      items.push(
        ...(await inst.client
          .listAll<FeatureItem>('resources/templates/list', 'resourceTemplates', options)
          .then((found) => found.filter((item) => item && typeof item === 'object'))
          .catch(() => [])),
      );
    }
    const accepted = this.toolCache[inst.cacheKey]?.acceptedFingerprints ?? [];
    const quarantined: Record<string, QuarantineRecord> = {};
    for (const item of items) {
      if (!isPoisonedDefinition({ description: JSON.stringify(item) })) continue;
      const fingerprint = fingerprintDefinition(item);
      if (accepted.includes(fingerprint)) continue;
      quarantined[featureItemKey(item)] = {
        reason: 'Definition contains instructions aimed at the model',
        fingerprint,
        since: new Date().toISOString(),
        excerpt: displaySafe(item.description ?? '', 300),
      };
    }
    const listing = { items, quarantined };
    inst.featureLists.set(feature, { at: Date.now(), listing });
    if (Object.keys(quarantined).length > 0) this.reportQuarantine(inst.config, quarantined);
    return listing;
  }

  /**
   * Waits until all in-flight calls on an MCP reach 0 before hot-swapping.
   */
  public async waitForIdle(mcpName: string, maxWaitMs = 15_000): Promise<boolean> {
    if (this.getInFlightCount(mcpName) === 0) return true;
    return new Promise<boolean>((resolve) => {
      const deadline = setTimeout(() => resolve(false), maxWaitMs);
      deadline.unref();

      const check = () => {
        if (this.getInFlightCount(mcpName) === 0) {
          clearTimeout(deadline);
          resolve(true);
        }
      };

      for (const inst of this.instances.values()) {
        if (inst.mcpName === mcpName && inst.inFlight > 0) {
          inst.idleWaiters.push(check);
        }
      }
      check();
    });
  }

  /**
   * Graceful hot-swap: stages a new client, validates healthcheck & tools/list,
   * swaps atomically when idle, and retires old client cleanly.
   */
  public async hotSwap(
    mcpName: string,
    newConfig: SubMcpConfig,
    options?: { maxWaitIdleMs?: number; acceptFingerprints?: string[] },
  ): Promise<{ tools: McpToolDefinition[]; metadata: CachedToolMetadata }> {
    const idle = await this.waitForIdle(mcpName, options?.maxWaitIdleMs ?? 15_000);
    if (!idle) {
      throw new Error(`Sub-MCP "${mcpName}" remained busy; deferring hot-swap to next cycle`);
    }

    // 1. Stage candidate client and healthcheck
    const stagedClient = this.createClient(newConfig);
    try {
      await stagedClient.connect(newConfig.callTimeoutMs ?? 15_000);
      const tools = await this.fetchTools(stagedClient, newConfig.callTimeoutMs ?? 15_000);
      const metadata = await this.storeMetadata(newConfig, tools, stagedClient, {
        accept: options?.acceptFingerprints,
      });

      // 2. Swap active shared instance atomically
      const key = this.getInstanceKey(newConfig);
      const oldInst = this.instances.get(key);
      this.instances.set(key, this.createInstance(key, newConfig, stagedClient));

      // 3. Retire old instance cleanly
      if (oldInst) {
        oldInst.state = 'closed';
        await oldInst.client.close();
      }
      const rec = this.telemetry.get(mcpName);
      if (rec) {
        rec.consecutiveTransportFailures = 0;
        rec.circuitOpenUntil = undefined;
      }

      this.onToolsChanged?.(mcpName);
      return { tools, metadata };
    } catch (err) {
      await stagedClient.close();
      throw err;
    }
  }

  public async reapIdleInstances(now = Date.now()): Promise<string[]> {
    const reaped: string[] = [];
    for (const [key, inst] of this.instances.entries()) {
      if (inst.inFlight > 0) continue;
      // Preserve active stateful per-session instances while their session is alive
      if (inst.config.sessionMode === 'per-session') continue;
      const timeout = inst.config.idleTimeoutMs ?? this.config.daemon.defaultIdleTimeoutMs;
      if (timeout > 0 && now - inst.lastUsedAt >= timeout) {
        inst.state = 'closed';
        await inst.client.close();
        this.instances.delete(key);
        reaped.push(key);
      }
    }
    return reaped;
  }

  /**
   * Clean up per-session stateful sub-MCP instances when an external session disconnects.
   */
  public async releaseSession(sessionId: string): Promise<string[]> {
    const released: string[] = [];
    for (const [key, inst] of this.instances.entries()) {
      if (inst.sessionId !== sessionId) continue;
      if (inst.inFlight > 0) {
        // A job with this session's sub-MCP finishes first, then the instance is released.
        inst.closeWhenIdle = true;
        continue;
      }
      inst.state = 'closed';
      // Drop it before the process-group stop, which waits out the stdin/SIGTERM sequence.
      this.instances.delete(key);
      await inst.client.close();
      released.push(key);
    }
    return released;
  }

  public async stopMcp(mcpName: string): Promise<void> {
    for (const [key, inst] of this.instances.entries()) {
      if (inst.mcpName === mcpName) {
        inst.state = 'closed';
        await inst.client.close();
        this.instances.delete(key);
      }
    }
  }

  public async closeAll(): Promise<void> {
    this.stopIdleReaper();
    const all = [...this.instances.values()];
    this.instances.clear();
    await Promise.all(all.map((inst) => inst.client.close()));
  }
}

/** The closest names, also by alias or part of a name; else the names there are, so the next try can succeed. */
export function suggestMcpNames(name: string, mcps: Array<Pick<SubMcpConfig, 'name' | 'alias'>>, limit = 8): string {
  if (mcps.length === 0) return 'No sub-MCPs are registered.';
  const lower = name.toLowerCase();
  const byAlias = mcps.filter((m) => m.alias && (m.alias.toLowerCase() === lower || closestNames(name, [m.alias]).length > 0));
  const partial = mcps.filter((m) => lower.length >= 2 && (m.name.toLowerCase().includes(lower) || lower.includes(m.name.toLowerCase())));
  const close = [
    ...new Set([
      ...closestNames(name, mcps.map((m) => m.name), limit),
      ...partial.map((m) => m.name),
      ...byAlias.map((m) => m.name),
    ]),
  ].slice(0, limit);
  if (close.length > 0) return `Closest names: ${close.join(', ')}.`;
  const names = mcps.map((m) => m.name).sort();
  return `Known names: ${names.slice(0, limit).join(', ')}${names.length > limit ? ` (+${names.length - limit} more)` : ''}.`;
}

function mergeFingerprints(existing: string[] | undefined, added: string[]): string[] {
  return [...new Set([...(existing ?? []), ...added])].slice(-MAX_ACCEPTED_FINGERPRINTS);
}

function sameLaunch(a: SubMcpConfig, b: SubMcpConfig): boolean {
  const key = (m: SubMcpConfig) =>
    JSON.stringify([m.transport, m.command, m.args, m.cwd, m.env, m.url, m.headers, m.authType, m.oauth]);
  return key(a) === key(b);
}

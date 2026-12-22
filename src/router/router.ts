import { setTimeout as sleep } from 'node:timers/promises';
import {
  AgenticConfig,
  CachedToolMetadata,
  McpContentBlock,
  McpToolCallResult,
  ProgressEvent,
  ReverseRequestHandler,
  RiskLevel,
  RouterBackendConfig,
  SubMcpConfig,
} from '../config/types.js';
import { isCredentialKey, SecretStore } from '../config/secrets.js';
import { AuditLogger } from '../logging/audit.js';
import { classifyFailure, failureMessage } from '../logging/failure.js';
import { configuredModel } from '../config/store.js';
import { CallGate, FeatureItem, featureItemKey, FeatureListing, SubMcpPool, ToolCallAudit } from '../mcp/pool.js';
import type { ProgressUpdate } from '../mcp/client-interface.js';
import { MemoryStore } from '../memory/memory-store.js';
import { JobRegistry, runningJobReply } from '../daemon/jobs.js';
import { sanitizeToolResultForRouter } from '../security/prompt-guard.js';
import { fingerprintDefinition } from '../security/risk-labeler.js';
import { displaySafe } from '../util/display.js';
import { argSignature, schemaMismatches } from '../util/schema.js';
import { closestNames, nameSimilarity } from '../util/similar.js';
import { checkArguments, isStepRef, redactedPaths, redactedRefusal } from './arg-check.js';
import { evaluateBatchCondition, extractStepValue } from './batch.js';
import { describeCallFailure } from './call-hints.js';
import { joinText, jsonOf, tryParse } from './results.js';
import { changedLeaves, downloadAround, Redaction } from './redaction.js';
import { parseSaveFile, resolveTarget, saveDownload, SaveFileRequest, SavedFile } from './save-file.js';
import { parseUntil, UntilSpec } from './until.js';
import { buildShortlist, toolKey } from './shortlist.js';
import {
  builtInModel,
  createRouterBackend,
  detectSimilarMcpAmbiguity,
  InvalidPlanError,
  ModelUnavailableError,
  PlannedCall,
  extractExplicitArguments,
  inferArguments,
  RouterBackend,
  RouterDecision,
  RouterMemoryHints,
  ToolCatalogEntry,
} from './backends.js';

const MAX_EXPANSIONS = 3;
const MAX_EXPANDED_TOOLS = 8;

interface BackendEntry {
  backend: RouterBackend;
  /** Absent for backends set by code. */
  cfg?: RouterBackendConfig;
  /** Where its model is set, for `meta-agentic-mcp config set`. */
  configPath?: string;
}

interface HealedModel {
  backend: RouterBackend;
  from: string;
  to: string;
  configPath: string;
}

const healKey = (cfg: RouterBackendConfig) => JSON.stringify(cfg);

export interface DestructiveCall {
  mcp: SubMcpConfig;
  toolName: string;
  arguments: Record<string, unknown>;
}

/** Returns null when the user approved this exact call, otherwise the reply to send instead. */
export type RequestApproval = (call: DestructiveCall) => Promise<McpToolCallResult | null>;

interface GuardedCall {
  mcp: SubMcpConfig;
  toolName: string;
  arguments: Record<string, unknown>;
  opts: {
    sessionId?: string;
    cwd?: string;
    signal?: AbortSignal;
    reverseHandler?: ReverseRequestHandler;
    requestApproval?: RequestApproval;
    onToolProgress?: (update: ProgressUpdate) => void;
    viaMacro?: boolean;
    cli?: boolean;
    onAudit?: (entry: ToolCallAudit) => void;
    promoteOnShortTimeout?: boolean;
    onPromote?: () => AbortSignal | undefined;
    timeoutMs?: number;
  };
  /** Destructive approval already happened, before a background job was started. */
  preapproved?: boolean;
  readOnlyReply: (risk: RiskLevel) => McpToolCallResult;
  logNote?: string;
  /** Repeat the call until its result meets this. Read tools only. */
  until?: UntilSpec;
}

export interface AskOptions {
  query: string;
  context?: string;
  returnRaw?: boolean;
  sessionId?: string;
  cwd?: string;
  signal?: AbortSignal;
  progressToken?: string | number;
  onProgress?: (event: ProgressEvent) => void;
  reverseHandler?: ReverseRequestHandler;
  requestApproval?: RequestApproval;
  onToolProgress?: (update: ProgressUpdate) => void;
}

export interface DirectCallOptions {
  mcpName?: string;
  toolName?: string;
  memoryName?: string;
  /** Read this resource URI instead of calling a tool. */
  resourceUri?: string;
  /** Get this prompt instead of calling a tool. */
  promptName?: string;
  arguments: Record<string, unknown>;
  sessionId?: string;
  cwd?: string;
  signal?: AbortSignal;
  reverseHandler?: ReverseRequestHandler;
  requestApproval?: RequestApproval;
  onToolProgress?: (update: ProgressUpdate) => void;
  /** This call is a step of a saved macro. */
  viaMacro?: boolean;
  /** The request came from the terminal command, which opens a session per call. */
  cli?: boolean;
  /** {path, equals | notEquals | in | exists, intervalMs, timeoutMs}: repeat a read tool until its result meets it. */
  until?: unknown;
  /** Return a job id once the gates have passed, and keep the call running. */
  background?: boolean;
  /** A step inside a foreground batch. A short timeout stays an error. */
  noPromote?: boolean;
  /** {from, path, overwrite}: download the file the result describes, with the values from before masking. */
  saveFile?: unknown;
}

export class InternalRouter {
  private config: AgenticConfig;
  private readonly pool: SubMcpPool;
  private readonly secretStore: SecretStore;
  private readonly auditLogger: AuditLogger;
  private readonly memoryStore: MemoryStore;
  private customBackends?: RouterBackend[];
  /** Replies that stay whole because the user set preserveRawOutput on the MCP. */
  private readonly userRaw = new WeakSet<McpToolCallResult>();
  private downloadCa?: string | Buffer;
  /** Backend name -> time until which it is skipped after a failure. */
  private readonly coolingUntil: Map<string, number> = new Map();
  /** Backend config -> the backend with its built-in model, after the configured one was refused. */
  private readonly healed = new Map<string, HealedModel>();
  private quarantineHint?: (mcp: SubMcpConfig, meta: CachedToolMetadata) => string;
  private jobs?: JobRegistry;

  /** Extra certificates `saveFile` trusts (tests). */
  public setDownloadCa(ca: string | Buffer | undefined): void {
    this.downloadCa = ca;
  }

  public setJobs(jobs: JobRegistry): void {
    this.jobs = jobs;
  }

  constructor(
    config: AgenticConfig,
    pool: SubMcpPool,
    secretStore: SecretStore,
    auditLogger: AuditLogger,
    memoryStore?: MemoryStore,
  ) {
    this.config = config;
    this.pool = pool;
    this.secretStore = secretStore;
    this.auditLogger = auditLogger;
    this.memoryStore =
      memoryStore ??
      new MemoryStore({
        cacheDir: config.daemon.cacheDir,
        secretStore,
        config: config.memory,
      });
  }

  public updateConfig(config: AgenticConfig): void {
    this.config = config;
    this.jobs?.setMax(config.daemon.maxBackgroundJobs ?? 8);
    this.coolingUntil.clear();
    // A model replaced earlier stays replaced while its backend is configured the same way.
    const current = new Set([config.router.primary, ...(config.router.fallbacks ?? [])].map(healKey));
    for (const key of this.healed.keys()) if (!current.has(key)) this.healed.delete(key);
    this.memoryStore.updateConfig(config.memory);
  }

  public getMemoryStore(): MemoryStore {
    return this.memoryStore;
  }

  public isPreservedRaw(result: McpToolCallResult): boolean {
    return this.userRaw.has(result);
  }

  private markRaw(result: McpToolCallResult, byMcp: boolean | undefined): McpToolCallResult {
    if (byMcp) this.userRaw.add(result);
    return result;
  }

  /** Tells the agent how the user can release a quarantined tool. */
  public setQuarantineHint(fn: (mcp: SubMcpConfig, meta: CachedToolMetadata) => string): void {
    this.quarantineHint = fn;
  }

  public setCustomBackends(backends: RouterBackend[]): void {
    this.customBackends = backends;
  }

  public getActiveBackends(): RouterBackend[] {
    return this.backendEntries().map((e) => e.backend);
  }

  /** The configured backends, with the built-in model in place of one that was found unavailable. */
  private backendEntries(): BackendEntry[] {
    if (this.customBackends && this.customBackends.length > 0) {
      return this.customBackends.map((backend) => ({ backend }));
    }
    const configured: BackendEntry[] = [
      { backend: createRouterBackend(this.config.router.primary, this.secretStore), cfg: this.config.router.primary, configPath: 'router.primary.model' },
      ...(this.config.router.fallbacks ?? []).map((fb, i) => ({
        backend: createRouterBackend(fb, this.secretStore),
        cfg: fb,
        configPath: `router.fallbacks.${i}.model`,
      })),
    ];
    return configured.map((e) => {
      const healed = e.cfg && this.healed.get(healKey(e.cfg));
      return healed ? { ...e, backend: healed.backend } : e;
    });
  }

  /** One line per router model that was replaced by the backend's own default. */
  public getModelWarnings(): string[] {
    const current = new Set([this.config.router.primary, ...(this.config.router.fallbacks ?? [])].map(healKey));
    return [...this.healed.entries()]
      .filter(([key]) => current.has(key))
      .map(
        ([, h]) =>
          `Router model ${h.from} is unavailable; using ${h.to}. Set another with meta-agentic-mcp config set ${h.configPath} <model>`,
      );
  }

  /**
   * Runs one backend call. When the configured model is refused, the same call is tried once more
   * with the backend's built-in model, which is kept for later calls until the config changes.
   */
  private async runBackend<T>(
    entry: BackendEntry,
    signal: AbortSignal | undefined,
    run: (backend: RouterBackend, signal: AbortSignal | undefined) => Promise<T>,
  ): Promise<T> {
    const attempt = async (backend: RouterBackend) => {
      const { signal: callSignal, cleanup } = createBackendCallSignal(signal, this.config.router.timeoutMs);
      try {
        return await run(backend, callSignal);
      } finally {
        cleanup();
      }
    };
    try {
      return await attempt(entry.backend);
    } catch (err) {
      if (signal?.aborted || !(err instanceof ModelUnavailableError) || !entry.cfg || !entry.configPath) throw err;
      if (this.healed.has(healKey(entry.cfg))) throw err;
      const { model: _unavailable, ...withoutModel } = entry.cfg;
      const healed: HealedModel = {
        backend: createRouterBackend(withoutModel, this.secretStore),
        from: err.model,
        to: builtInModel(entry.cfg) ?? 'the default model',
        configPath: entry.configPath,
      };
      this.healed.set(healKey(entry.cfg), healed);
      this.auditLogger.log({
        event: 'routing',
        status: 'error',
        message: `Router model ${healed.from} of ${entry.cfg.type} is unavailable; retrying with ${healed.to}: ${err.message}`,
      });
      return attempt(healed.backend);
    }
  }

  public getRouteCacheSize(): number {
    return this.memoryStore.getRouteCount();
  }

  private getPrimaryBackendKey(): string {
    if (this.customBackends && this.customBackends.length > 0) {
      return `custom:${this.customBackends[0].name}`;
    }
    const primary = this.config.router.primary;
    return `${primary.type}:${configuredModel(primary) ?? primary.cliCommand ?? ''}`;
  }

  /**
   * Every tool call of the hub goes through here: direct, natural-language, memory and batch steps.
   * The checks run against the definitions of the running instance, after it (re)started.
   */
  private async executeGuarded(call: GuardedCall): Promise<{ result: McpToolCallResult; blocked: boolean }> {
    const { mcp, toolName, opts } = call;
    let blocked = false;
    let approved = call.preapproved === true;
    const gate: CallGate = async (meta) => {
      let reply = this.checkStatic(call, meta) ?? this.checkUntil(call, meta);
      if (!reply && !approved && this.riskOf(mcp, toolName, meta) === 'destructive') {
        reply = await this.checkDestructive(call);
        approved = reply === null;
      }
      blocked = reply !== null;
      return reply;
    };
    const result = await this.pool.callTool(mcp.name, toolName, call.arguments, {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      signal: opts.signal,
      reverseHandler: opts.reverseHandler,
      onProgress: opts.onToolProgress,
      ...(opts.viaMacro || opts.cli
        ? { details: { ...(opts.viaMacro ? { macro: true } : {}), ...(opts.cli ? { cli: true } : {}) } }
        : {}),
      onAudit: opts.onAudit,
      gate,
      promoteOnShortTimeout: opts.promoteOnShortTimeout,
      onPromote: opts.onPromote,
      timeoutMs: opts.timeoutMs,
    });
    return { result, blocked };
  }

  /** Repeating a call is only safe when it changes nothing. */
  private checkUntil(call: GuardedCall, meta: CachedToolMetadata): McpToolCallResult | null {
    if (!call.until) return null;
    const risk = this.riskOf(call.mcp, call.toolName, meta);
    return risk === 'read' ? null : untilRefusal(`${call.mcp.name}.${call.toolName}`, risk);
  }

  /** One call, or for `until` the same call again and again. Either way it is one line in the audit log. */
  private runCall(call: GuardedCall): Promise<{ result: McpToolCallResult; blocked: boolean }> {
    return call.until ? this.pollUntil(call, call.until) : this.executeGuarded(call);
  }

  private async pollUntil(call: GuardedCall, until: UntilSpec): Promise<{ result: McpToolCallResult; blocked: boolean }> {
    const started = Date.now();
    const cancelled = call.opts.signal;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), until.timeoutMs);
    const signal = cancelled ? AbortSignal.any([cancelled, deadline.signal]) : deadline.signal;
    let attempts = 0;
    let line: ToolCallAudit | undefined;
    let last: McpToolCallResult | undefined;
    const log = (change: Partial<ToolCallAudit> = {}) => {
      if (!line) return;
      this.auditLogger.log({ ...line, ...change, durationMs: Date.now() - started, details: { ...line.details, attempts } });
    };
    try {
      for (;;) {
        attempts += 1;
        call.opts.onToolProgress?.({ progress: attempts, message: `until: attempt ${attempts}` });
        const out = await this.executeGuarded({
          ...call,
          opts: { ...call.opts, signal, onToolProgress: undefined, promoteOnShortTimeout: false, onAudit: (entry) => (line = entry) },
        });
        if (out.blocked || out.result.isError) {
          log();
          return out;
        }
        last = out.result;
        const value = extractStepValue(this.maskResult(last), until.path);
        // A path that finds nothing is no answer yet: "not running" must not hold because of a typo.
        const answered = value !== undefined || until.rules.exists === false;
        if (answered && evaluateBatchCondition(until.rules, value)) {
          log();
          return { result: { ...last, _meta: { ...(last._meta ?? {}), until: { attempts } } }, blocked: false };
        }
        await sleep(until.intervalMs, undefined, { signal });
      }
    } catch (err) {
      if (cancelled?.aborted) {
        log({ status: 'cancelled', message: 'Cancelled while waiting for the condition', errorKind: undefined });
        throw new Error('Request cancelled');
      }
      if (!deadline.signal.aborted) {
        log();
        throw err;
      }
      const text =
        `The condition${until.path ? ` on "${displaySafe(until.path, 200)}"` : ''} was not met after ${attempts} attempt(s) in ` +
        `${Math.round((Date.now() - started) / 100) / 10}s. ${last ? 'The last result follows.' : 'No attempt finished in time.'}`;
      log({ status: 'error', message: text, errorKind: 'timeout' });
      return {
        result: {
          ...(last ?? {}),
          isError: true,
          content: [{ type: 'text', text }, ...(last?.content ?? [])],
          _meta: { ...(last?._meta ?? {}), until: { attempts, timedOut: true } },
        },
        blocked: false,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private riskOf(mcp: SubMcpConfig, toolName: string, meta: CachedToolMetadata): RiskLevel {
    return mcp.toolRiskOverrides?.[toolName] ?? meta.riskLabels[toolName] ?? 'write';
  }

  /** Checks that need no one's answer. Also used on cached definitions, so blocked calls start nothing. */
  private checkStatic(call: GuardedCall, meta: CachedToolMetadata): McpToolCallResult | null {
    const { mcp, toolName, opts } = call;
    const log = { sessionId: opts.sessionId, cwd: opts.cwd, mcpName: mcp.name, toolName };
    if (meta.quarantined?.[toolName]) {
      this.auditLogger.log({ event: 'security', ...log, status: 'blocked', message: 'Blocked quarantined tool' });
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text:
              `\`${mcp.name}.${displaySafe(toolName, 100)}\`은(는) 설명에 모델을 조종하려는 지시문이 있어 격리되었습니다. ` +
              (this.quarantineHint?.(mcp, meta) ?? ''),
          },
        ],
        _meta: { quarantined: true },
      };
    }
    const risk = this.riskOf(mcp, toolName, meta);
    if (this.config.security.readOnlyMode && risk !== 'read') {
      this.auditLogger.log({
        event: 'security',
        ...log,
        riskLevel: risk,
        status: 'blocked',
        message: `Blocked ${risk} tool in read-only mode${call.logNote ?? ''}`,
      });
      return call.readOnlyReply(risk);
    }
    return null;
  }

  private async checkDestructive(call: GuardedCall): Promise<McpToolCallResult | null> {
    if (!this.config.security.requireApprovalForDestructive) return null;
    if (call.opts.requestApproval) {
      return call.opts.requestApproval({ mcp: call.mcp, toolName: call.toolName, arguments: call.arguments });
    }
    return {
      isError: true,
      content: [{ type: 'text', text: `\`${call.mcp.name}.${call.toolName}\`은(는) 사용자 승인이 필요합니다.` }],
      _meta: { approvalRequired: true },
    };
  }

  /** `resources/read` and `prompts/get` for `agentic_call`. */
  private async callFeature(mcpName: string, opts: DirectCallOptions): Promise<McpToolCallResult> {
    const refuse = (mcp: SubMcpConfig, listing: FeatureListing, key: string): McpToolCallResult => {
      const meta = this.pool.getCachedMetadata(mcp);
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text:
              `\`${displaySafe(key, 200)}\`은(는) 설명에 모델을 조종하려는 지시문이 있어 격리되었습니다. ` +
              (meta ? (this.quarantineHint?.(mcp, { ...meta, quarantined: listing.quarantined }) ?? '') : ''),
          },
        ],
        _meta: { quarantined: true },
      };
    };
    const mcp = this.pool.getEffectiveMcps(opts.cwd)[mcpName];
    if (opts.resourceUri !== undefined) {
      const uri = opts.resourceUri;
      return this.pool.useFeature(
        mcpName,
        'resources',
        `resource:${uri}`,
        async (client, listing, options) => {
          const flagged = listing.items.find(
            (item) => listing.quarantined[featureItemKey(item)] && coversUri(item, uri),
          );
          if (flagged) return refuse(mcp, listing, featureItemKey(flagged));
          const res = (await client.request('resources/read', { uri }, options)) as {
            contents?: Array<Record<string, unknown>>;
          };
          return this.maskResult({
            content: (res?.contents ?? []).filter(Boolean).map((resource) => ({ type: 'resource', resource })),
          });
        },
        opts,
      );
    }
    const name = opts.promptName!;
    return this.pool.useFeature(
      mcpName,
      'prompts',
      `prompt:${name}`,
      async (client, listing, options) => {
        if (listing.quarantined[name]) return refuse(mcp, listing, name);
        // The protocol only allows string values here.
        const args = Object.fromEntries(
          Object.entries(opts.arguments).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]),
        );
        const res = (await client.request('prompts/get', { name, arguments: args }, options)) as {
          messages?: Array<{ role: string; content: McpContentBlock | McpContentBlock[] }>;
        };
        const content = (res?.messages ?? []).filter(Boolean).flatMap((m) =>
          [m.content].flat().filter(Boolean).map((block) =>
            block?.type === 'text' ? { ...block, text: `${m.role}: ${block.text ?? ''}` } : block,
          ),
        );
        return this.maskResult({ content });
      },
      opts,
    );
  }

  /**
   * Literal arguments of a batch or macro step, checked before the first step runs.
   * A value taken from an earlier step is checked later, once it is known.
   */
  public async screenStep(
    step: {
      mcp?: string;
      tool?: string;
      memory?: string;
      resource?: string;
      prompt?: string;
      arguments: Record<string, unknown>;
      until?: unknown;
    },
    opts: { cwd?: string; sessionId?: string; signal?: AbortSignal },
  ): Promise<McpToolCallResult | null> {
    if (step.resource !== undefined || step.prompt !== undefined) return step.until === undefined ? null : untilRefusal('A resource or prompt');
    let mcpName = step.mcp;
    let toolName = step.tool;
    let args = { ...step.arguments };
    if (step.memory && !mcpName && !toolName) {
      const sc = this.memoryStore.getShortcut(step.memory);
      if (!sc) {
        return { isError: true, content: [{ type: 'text', text: `Unknown feature memory shortcut "${step.memory}".` }] };
      }
      if (sc.macro) return null;
      mcpName = sc.mcpName;
      toolName = sc.toolName;
      args = { ...sc.arguments, ...args };
    }
    if (!mcpName || !toolName) return null;
    const blocked = this.pool.directStartBlock(mcpName);
    if (blocked) return { isError: true, content: [{ type: 'text', text: blocked }] };
    const mcp = this.pool.getEffectiveMcps(opts.cwd)[mcpName];
    if (!mcp) return null;
    let meta: CachedToolMetadata;
    try {
      meta = await this.pool.ensureToolsKnown(mcpName, { sessionId: opts.sessionId, cwd: opts.cwd });
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] };
    }
    const tool = meta.tools.find((item) => item.name === toolName);
    if (!tool) return null;
    const risk = this.riskOf(mcp, toolName, meta);
    if (step.until !== undefined && risk !== 'read') return untilRefusal(`${mcpName}.${toolName}`, risk);
    if (isStepRef(args)) return null;
    const checked = checkArguments(tool.inputSchema, args);
    if (checked.refusal) return checked.refusal;
    const hidden = redactedPaths(args);
    return hidden.length > 0 ? redactedRefusal(hidden) : null;
  }

  private callTimeout(mcp: SubMcpConfig): number {
    return mcp.callTimeoutMs ?? this.config.daemon.defaultCallTimeoutMs;
  }

  private maxDuration(): number {
    return this.config.daemon.maxCallDurationMs;
  }

  private withNote(result: McpToolCallResult, note?: string): McpToolCallResult {
    if (!note) return result;
    return { ...result, content: [...result.content, { type: 'text', text: note }] };
  }

  /** Gates already passed. The call keeps running after this reply. */
  private startBackground(call: GuardedCall, note?: string): McpToolCallResult {
    if (!this.jobs) {
      return { isError: true, content: [{ type: 'text', text: 'Background jobs are not available.' }] };
    }
    const { opts } = call;
    const launched = this.jobs.launch(
      { mcpName: call.mcp.name, toolName: call.toolName, sessionId: opts.sessionId, cwd: opts.cwd },
      async (signal, onProgress) => {
        const { result } = await this.runCall({
          ...call,
          preapproved: true,
          opts: {
            ...opts,
            signal,
            onToolProgress: (update) => {
              if (update.message) onProgress(update.message);
              opts.onToolProgress?.(update);
            },
            timeoutMs: this.maxDuration(),
            promoteOnShortTimeout: false,
          },
        });
        return this.maskResult(this.withNote(result, note));
      },
    );
    if ('error' in launched) {
      return { isError: true, content: [{ type: 'text', text: launched.error }] };
    }
    if (!opts.cwd && opts.signal) {
      const stop = () => this.jobs?.cancel(launched.id);
      if (opts.signal.aborted) stop();
      else opts.signal.addEventListener('abort', stop, { once: true });
    }
    return runningJobReply(launched.id, false);
  }

  /**
   * A short timeout while the sub-MCP is still alive becomes a job. The reply returns then;
   * the call keeps going until it finishes or the overall limit.
   */
  private async runObserved(
    call: GuardedCall,
    noPromote: boolean,
  ): Promise<{ result: McpToolCallResult; blocked: boolean; promoted: boolean }> {
    const timeoutMs = this.callTimeout(call.mcp);
    // `until` has a limit of its own, and one call is meant to wait for it.
    const canPromote = !noPromote && !call.until && this.jobs !== undefined && this.maxDuration() > timeoutMs;
    if (!canPromote) {
      const out = await this.runCall(call);
      return { ...out, promoted: false };
    }
    const abort = new AbortController();
    if (!call.opts.cwd && call.opts.signal) {
      if (call.opts.signal.aborted) abort.abort();
      else call.opts.signal.addEventListener('abort', () => abort.abort(), { once: true });
    }
    let resolveJob: (id: string) => void = () => {};
    const jobReady = new Promise<string>((resolve) => {
      resolveJob = resolve;
    });
    let promotedId: string | undefined;
    let work!: Promise<{ result: McpToolCallResult; blocked: boolean }>;
    work = this.executeGuarded({
      ...call,
      opts: {
        ...call.opts,
        promoteOnShortTimeout: true,
        onPromote: () => {
          if (!this.jobs || promotedId) return abort.signal;
          promotedId = this.jobs.adopt(
            { mcpName: call.mcp.name, toolName: call.toolName, sessionId: call.opts.sessionId, cwd: call.opts.cwd },
            work.then((out) => out.result),
            abort,
          );
          resolveJob(promotedId);
          return abort.signal;
        },
      },
    });
    const winner = await Promise.race([
      work
        .then((out) => ({ kind: 'done' as const, out }))
        .catch((err: unknown) => ({ kind: 'error' as const, err })),
      jobReady.then((id) => ({ kind: 'job' as const, id })),
    ]);
    if (winner.kind === 'error') throw winner.err;
    if (winner.kind === 'job') {
      return { result: runningJobReply(winner.id, true), blocked: false, promoted: true };
    }
    return { ...winner.out, promoted: false };
  }

  private async discoverForAsk(
    mcps: Record<string, SubMcpConfig>,
    opts: AskOptions,
  ): Promise<{ catalog: ToolCatalogEntry[]; skipped: Array<{ name: string; reason: string }> }> {
    const skipped: Array<{ name: string; reason: string }> = [];
    const rows = await Promise.all(
      Object.entries(mcps).map(async ([mcpName, mcp]) => {
        if (!mcp.enabled) return [];
        if (!this.pool.isRunning(mcpName, opts.sessionId, opts.cwd) && this.pool.launchProblem(mcp)) return [];
        const failing = this.pool.askSkips(mcpName);
        if (failing) {
          skipped.push({ name: mcpName, reason: failing.reason });
          return [];
        }
        let meta = this.pool.getCachedMetadata(mcp);
        if (!meta) {
          meta = await Promise.race([
            this.pool
              .ensureToolsKnown(mcpName, { sessionId: opts.sessionId, cwd: opts.cwd })
              .catch(() => undefined),
            new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 4_000)),
          ]);
          if (!meta) {
            skipped.push({ name: mcpName, reason: 'tools were not listed in time' });
            return [];
          }
        }
        const instructions = meta.serverInstructionsWithheld ? undefined : meta.serverInstructions;
        const mcpMem = this.memoryStore.getMcpUsage(mcpName);
        return meta.tools
          .filter((tool) => !meta?.quarantined?.[tool.name])
          .map((tool) => {
            const toolMem = this.memoryStore.getToolUsage(mcpName, tool.name);
            return {
              mcpName,
              alias: mcp.alias,
              purpose: mcp.purpose,
              tool,
              risk: this.riskOf(mcp, tool.name, meta as CachedToolMetadata),
              usageCount: (toolMem?.count ?? 0) + (mcpMem?.count ?? 0),
              pinned: mcpMem?.pinned ?? false,
              ...(instructions ? { serverInstructions: instructions } : {}),
            } satisfies ToolCatalogEntry;
          });
      }),
    );
    const catalog = rows.flat();
    catalog.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.usageCount ?? 0) - (a.usageCount ?? 0);
    });
    return { catalog, skipped };
  }

  /** A learned route is stored only when the ask has finished, and only with the facts that make it safe. */
  private rememberRoute(
    opts: AskOptions,
    backendKey: string,
    taught: Array<{ mcpName: string; toolName: string; arguments: Record<string, unknown>; risk: RiskLevel; schemaHash: string }>,
    clean: boolean,
  ): void {
    if (taught.length === 0) return;
    const one = taught[0];
    this.memoryStore.recordLearnedRoute(opts.query, one.mcpName, one.toolName, {
      args: one.arguments,
      context: opts.context,
      backendKey,
      cwd: opts.cwd,
      risk: one.risk,
      singleStep: clean && taught.length === 1,
      finished: true,
      schemaHash: one.schemaHash,
    });
  }

  private userExtras(
    trace: { withheld: number; notes: string[]; skipped: Array<{ name: string; reason: string }>; succeeded: boolean },
    opts: AskOptions,
  ): string {
    const parts: string[] = [];
    if (trace.notes.length > 0) parts.push(trace.notes.join(' '));
    if (trace.withheld > 0) {
      this.auditLogger.log({
        event: 'security',
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        status: 'blocked',
        message: `Withheld ${trace.withheld} line(s) from tool output`,
      });
      parts.push(
        `${trace.withheld} line${trace.withheld === 1 ? '' : 's'} withheld. agentic_call shows the original.`,
      );
      trace.withheld = 0;
    }
    if (!trace.succeeded && trace.skipped.length > 0) {
      parts.push(
        `Skipped sub-MCPs: ${trace.skipped.map((item) => `${item.name} (${item.reason})`).join('; ')}.`,
      );
    }
    return parts.length > 0 ? `\n${parts.join(' ')}` : '';
  }

  private present(result: McpToolCallResult, extra: string): McpToolCallResult {
    if (!extra) return result;
    const content = result.content.map((block) => ({ ...block }));
    const text = content.find((block) => block.type === 'text' && typeof block.text === 'string');
    if (text) text.text = `${text.text}${extra}`;
    else content.push({ type: 'text', text: extra.trim() });
    return { ...result, content };
  }

  private async runCallTools(
    calls: PlannedCall[],
    ctx: {
      catalog: ToolCatalogEntry[];
      shortlistTools: ToolCatalogEntry[];
      mcps: Record<string, SubMcpConfig>;
      opts: AskOptions;
      expand: (keys: string[]) => boolean;
      emit: (progress: number, total: number, message: string) => void;
    },
  ): Promise<
    | { kind: 'expanded' }
    | { kind: 'stop'; result: McpToolCallResult }
    | {
        kind: 'continue';
        history: Array<{
          mcpName: string;
          toolName: string;
          arguments: Record<string, unknown>;
          resultText: string;
          isError?: boolean;
        }>;
        nonText: McpContentBlock[];
        structured?: unknown;
        formats: string[];
        withheld: number;
        notes: string[];
        taught: Array<{
          mcpName: string;
          toolName: string;
          arguments: Record<string, unknown>;
          risk: RiskLevel;
          schemaHash: string;
        }>;
        succeeded: boolean;
        lastRaw?: McpToolCallResult;
        lastMcp?: string;
        lastTool?: string;
        retries: number;
      }
  > {
    if (calls.length > 8) {
      return {
        kind: 'stop',
        result: {
          isError: true,
          content: [{ type: 'text', text: 'The router returned a plan that could not be read. Nothing was run.' }],
        },
      };
    }
    const expandKeys: string[] = [];
    const prepared: Array<{
      mcp: SubMcpConfig;
      entry: ToolCatalogEntry;
      args: Record<string, unknown>;
      note?: string;
    }> = [];
    for (const spec of calls) {
      const mcp = ctx.mcps[spec.mcpName];
      const entry = ctx.catalog.find((item) => item.mcpName === spec.mcpName && item.tool.name === spec.toolName);
      if (!mcp || !entry) {
        return {
          kind: 'continue',
          history: [
            {
              mcpName: spec.mcpName,
              toolName: spec.toolName,
              arguments: spec.arguments,
              resultText: `Tool ${spec.mcpName}.${spec.toolName} not found`,
              isError: true,
            },
          ],
          nonText: [],
          formats: [],
          withheld: 0,
          notes: [],
          taught: [],
          succeeded: false,
          retries: 0,
        };
      }
      if (
        !ctx.shortlistTools.includes(entry) &&
        schemaMismatches(entry.tool.inputSchema, spec.arguments).length > 0
      ) {
        expandKeys.push(toolKey(entry));
      }
      const guarded: GuardedCall = {
        mcp,
        toolName: spec.toolName,
        arguments: spec.arguments,
        opts: ctx.opts,
        readOnlyReply: (risk) => ({
          isError: true,
          content: [
            {
              type: 'text',
              text: `Read-only 안전 모드에서는 \`${spec.mcpName}.${spec.toolName}\` (위험도: ${risk}) 도구를 실행할 수 없습니다.`,
            },
          ],
          _meta: { blockedByReadOnly: true, risk },
        }),
      };
      const meta = this.pool.getCachedMetadata(mcp);
      const early = meta ? this.checkStatic(guarded, meta) : null;
      if (early) return { kind: 'stop', result: early };
      const checked = checkArguments(entry.tool.inputSchema, spec.arguments);
      if (checked.refusal) return { kind: 'stop', result: checked.refusal };
      const hidden = redactedPaths(spec.arguments);
      if (hidden.length > 0) return { kind: 'stop', result: redactedRefusal(hidden) };
      prepared.push({ mcp, entry, args: spec.arguments, note: checked.note });
    }
    if (expandKeys.length > 0 && ctx.expand(expandKeys)) return { kind: 'expanded' };
    for (const item of prepared) {
      if (item.entry.risk === 'read') continue;
      const ambiguity = detectSimilarMcpAmbiguity(ctx.opts.query, item.mcp, item.entry.risk, ctx.mcps);
      if (ambiguity.ambiguous) {
        const candidateList = ambiguity.candidates
          .map((c) => `- ${c.name}${c.alias ? ` (${c.alias})` : ''}${c.purpose ? `: ${c.purpose}` : ''}`)
          .join('\n');
        return {
          kind: 'stop',
          result: {
            content: [{ type: 'text', text: `대상 MCP가 모호합니다. 아래 중 어느 MCP로 실행할까요?\n${candidateList}` }],
            _meta: { clarificationRequired: true, candidates: ambiguity.candidates.map((c) => c.name) },
          },
        };
      }
      if (item.entry.risk === 'destructive') {
        const approval = await this.checkDestructive({
          mcp: item.mcp,
          toolName: item.entry.tool.name,
          arguments: item.args,
          opts: ctx.opts,
          readOnlyReply: () => ({ isError: true, content: [{ type: 'text', text: 'blocked' }] }),
        });
        if (approval) return { kind: 'stop', result: this.maskResult(approval) };
      }
    }

    const parallel = prepared.every((item) => item.entry.risk === 'read');
    const runOne = async (item: (typeof prepared)[number]) => {
      const guarded: GuardedCall = {
        mcp: item.mcp,
        toolName: item.entry.tool.name,
        arguments: item.args,
        opts: ctx.opts,
        preapproved: item.entry.risk === 'destructive',
        readOnlyReply: () => ({ isError: true, content: [{ type: 'text', text: 'blocked' }] }),
      };
      ctx.emit(3, 4, `${item.entry.mcpName}.${item.entry.tool.name} 실행 중...`);
      try {
        return await this.runObserved(guarded, false);
      } catch (err) {
        if (ctx.opts.signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        return {
          result: { isError: true, content: [{ type: 'text', text: msg }] },
          blocked: false,
          promoted: false,
        };
      }
    };

    const finished: Array<{ item: (typeof prepared)[number]; observed: Awaited<ReturnType<typeof runOne>> }> = [];
    if (parallel) {
      const observed = await Promise.all(prepared.map((item) => runOne(item)));
      prepared.forEach((item, i) => finished.push({ item, observed: observed[i] }));
    } else {
      for (const item of prepared) {
        const observed = await runOne(item);
        finished.push({ item, observed });
        if (observed.promoted || observed.blocked || observed.result.isError) break;
      }
    }

    const promoted = finished.find((row) => row.observed.promoted);
    if (promoted) return { kind: 'stop', result: this.maskResult(promoted.observed.result) };
    const blocked = finished.find((row) => row.observed.blocked);
    if (blocked) return { kind: 'stop', result: this.maskResult(blocked.observed.result) };

    if (!parallel) {
      const failed = finished.find((row) => row.observed.result.isError);
      if (failed) {
        const sanitized = sanitizeToolResultForRouter(failed.observed.result);
        if (failed.item.entry.risk !== 'read') {
          return {
            kind: 'stop',
            result: this.maskResult({
              isError: true,
              content: [
                {
                  type: 'text',
                  text:
                    `\`${failed.item.entry.mcpName}.${failed.item.entry.tool.name}\` (위험도: ${failed.item.entry.risk}) 실행 중 오류가 발생했습니다. ` +
                    `중복 부작용 방지를 위해 자동 재시도하지 않았습니다.\n오류: ${sanitized.safeText}`,
                },
              ],
              _meta: { autoRetrySkipped: true, risk: failed.item.entry.risk },
            }),
          };
        }
        return {
          kind: 'stop',
          result: this.maskResult({
            isError: true,
            content: [{ type: 'text', text: sanitized.safeText || 'The call failed.' }],
          }),
        };
      }
    }

    const history: Array<{
      mcpName: string;
      toolName: string;
      arguments: Record<string, unknown>;
      resultText: string;
      isError?: boolean;
    }> = [];
    const nonText: McpContentBlock[] = [];
    const formats: string[] = [];
    const notes: string[] = [];
    const taught: Array<{
      mcpName: string;
      toolName: string;
      arguments: Record<string, unknown>;
      risk: RiskLevel;
      schemaHash: string;
    }> = [];
    let structured: unknown;
    let withheld = 0;
    let succeeded = false;
    let lastRaw: McpToolCallResult | undefined;
    let retries = 0;
    for (const row of finished) {
      if (row.item.note) notes.push(row.item.note);
      const sanitized = sanitizeToolResultForRouter(row.observed.result);
      withheld += sanitized.blockedInjections.length;
      nonText.push(...sanitized.nonTextBlocks);
      if (sanitized.structuredContent !== undefined) structured = sanitized.structuredContent;
      formats.push(...sanitized.preservedFormatInstructions);
      lastRaw = row.observed.result;
      const isError = row.observed.result.isError === true;
      if (isError) retries = 1;
      else {
        succeeded = true;
        this.memoryStore.recordToolUsage(row.item.entry.mcpName, row.item.entry.tool.name, {
          args: row.item.args,
        });
        taught.push({
          mcpName: row.item.entry.mcpName,
          toolName: row.item.entry.tool.name,
          arguments: row.item.args,
          risk: row.item.entry.risk,
          schemaHash: fingerprintDefinition(row.item.entry.tool),
        });
      }
      history.push({
        mcpName: row.item.entry.mcpName,
        toolName: row.item.entry.tool.name,
        arguments: row.item.args,
        resultText: sanitized.safeText,
        isError,
      });
    }
    return {
      kind: 'continue',
      history,
      nonText,
      structured,
      formats,
      withheld,
      notes,
      taught,
      succeeded,
      lastRaw,
      lastMcp: finished.at(-1)?.item.entry.mcpName,
      lastTool: finished.at(-1)?.item.entry.tool.name,
      retries,
    };
  }

  /**
   * Direct pass-through execution (`agentic_call`) without internal LLM inference.
   * Supports direct (mcp + tool) or saved feature shortcut (`memoryName`).
   */
  public async callDirect(opts: DirectCallOptions): Promise<McpToolCallResult> {
    const start = Date.now();
    let mcpName = opts.mcpName ?? '';
    let toolName = opts.toolName ?? '';
    let effectiveArgs = { ...(opts.arguments ?? {}) };
    let usedShortcut: string | undefined;

    if (opts.memoryName) {
      const sc = this.memoryStore.getShortcut(opts.memoryName);
      if (!sc) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Unknown feature memory shortcut "${opts.memoryName}".` }],
        };
      }
      if (sc.macro) {
        return {
          isError: true,
          content: [{ type: 'text', text: `"${sc.name}" is a macro; call it on its own, not as a step of a batch.` }],
        };
      }
      mcpName = sc.mcpName;
      toolName = sc.toolName;
      effectiveArgs = { ...sc.arguments, ...effectiveArgs };
      usedShortcut = sc.name;
    }

    let until: UntilSpec | undefined;
    if (opts.until !== undefined) {
      if (opts.resourceUri !== undefined || opts.promptName !== undefined) return untilRefusal('A resource or prompt');
      try {
        until = parseUntil(opts.until);
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: `Not called: ${(err as Error).message}` }] };
      }
    }

    let save: SaveFileRequest | undefined;
    if (opts.saveFile !== undefined) {
      const refuse = (text: string): McpToolCallResult => ({
        isError: true,
        content: [{ type: 'text', text: `Not called: ${text}` }],
      });
      const parsed = parseSaveFile(opts.saveFile);
      if ('error' in parsed) return refuse(parsed.error);
      if (opts.background) return refuse('`saveFile` cannot be combined with `background`; the file is saved while the call waits.');
      if (opts.resourceUri !== undefined || opts.promptName !== undefined) return refuse('`saveFile` works with tool calls only.');
      try {
        resolveTarget(parsed, { cwd: opts.cwd, homeDir: this.config.daemon.homeDir });
      } catch (err) {
        return refuse(`the file cannot be saved there: ${err instanceof Error ? err.message : String(err)}`);
      }
      save = parsed;
    }

    if (mcpName && (opts.resourceUri !== undefined || opts.promptName !== undefined)) {
      if (!this.pool.getEffectiveMcps(opts.cwd)[mcpName]) {
        return { isError: true, content: [{ type: 'text', text: this.pool.describeMissingMcp(mcpName, opts.cwd) }] };
      }
      return this.callFeature(mcpName, opts);
    }

    if (!mcpName || !toolName) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'agentic_call requires either `memory` (saved shortcut name) or both `mcp` and `tool`.',
          },
        ],
      };
    }

    const mcps = this.pool.getEffectiveMcps(opts.cwd);
    const mcp = mcps[mcpName];
    if (!mcp) {
      return {
        isError: true,
        content: [{ type: 'text', text: this.pool.describeMissingMcp(mcpName, opts.cwd) }],
      };
    }

    // Answered at once: starting it would only fail with a less helpful message.
    const broken = mcp.enabled && !this.pool.isRunning(mcpName, opts.sessionId, opts.cwd) ? this.pool.launchProblem(mcp, true) : undefined;
    if (broken) {
      return { isError: true, content: [{ type: 'text', text: broken }], _meta: { brokenMcp: true } };
    }
    const startBlock = this.pool.directStartBlock(mcpName);
    if (startBlock) {
      return { isError: true, content: [{ type: 'text', text: startBlock }] };
    }

    let meta = await this.pool.ensureToolsKnown(mcpName, {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
    });
    let correctionNote: string | undefined;
    if (meta.tools.length > 0 && !meta.tools.some((t) => t.name === toolName)) {
      // The cached list may be older than the server: look once more before calling it a typo.
      meta = await this.pool
        .ensureToolsKnown(mcpName, { sessionId: opts.sessionId, cwd: opts.cwd, forceRefresh: true })
        .catch(() => meta);
      if (!meta.tools.some((t) => t.name === toolName)) {
        const fix = this.correctToolName(mcp, meta, toolName);
        if (fix?.reply) {
          this.auditLogger.log({
            event: 'tool_call',
            sessionId: opts.sessionId,
            cwd: opts.cwd,
            mcpName,
            toolName,
            status: 'error',
            errorKind: 'unknown-tool',
            durationMs: Date.now() - start,
            message: failureMessage(joinText(fix.reply), 'Unknown tool'),
            ...(opts.viaMacro ? { details: { macro: true } } : opts.cli ? { details: { cli: true } } : {}),
          });
          return fix.reply;
        }
        if (fix?.use) {
          this.auditLogger.log({
            event: 'routing',
            sessionId: opts.sessionId,
            mcpName,
            toolName: fix.use,
            status: 'ok',
            message: `Corrected unknown read tool "${displaySafe(toolName, 80)}" to "${fix.use}"`,
          });
          correctionNote = `Ran \`${mcpName}.${fix.use}\`: "${displaySafe(toolName, 80)}" does not exist and this read tool is the one closest to it.`;
          toolName = fix.use;
        }
      }
    }
    const call: GuardedCall = {
      mcp,
      toolName,
      arguments: effectiveArgs,
      opts,
      until,
      readOnlyReply: (risk) => ({
        isError: true,
        content: [
          {
            type: 'text',
            text: `Read-only 안전 모드가 활성화되어 있어 \`${mcpName}.${toolName}\` (위험도: ${risk}) 실행이 차단되었습니다.`,
          },
        ],
      }),
    };
    const early = this.checkStatic(call, meta) ?? this.checkUntil(call, meta);
    if (early) return early;
    const toolDef = meta.tools.find((item) => item.name === toolName);
    const checked = checkArguments(toolDef?.inputSchema, effectiveArgs);
    if (checked.refusal) return checked.refusal;
    const hidden = redactedPaths(effectiveArgs);
    if (hidden.length > 0) return redactedRefusal(hidden);
    if (opts.background) {
      if (this.riskOf(mcp, toolName, meta) === 'destructive') {
        const approval = await this.checkDestructive(call);
        if (approval) return this.maskResult(approval);
      }
      call.preapproved = true;
      return this.startBackground(call, checked.note);
    }

    const explain = (errorText: string) =>
      describeCallFailure(mcpName, toolName, effectiveArgs, errorText, this.pool.getCachedMetadata(mcp));

    let rawResult: McpToolCallResult;
    try {
      const observed = await this.runObserved(call, opts.noPromote === true);
      if (observed.promoted) {
        const unsaved = save
          ? 'The file was not saved: the call became a background job. When it has finished, call again with `saveFile`.'
          : undefined;
        return this.maskResult(this.withNote(this.withNote(observed.result, checked.note), unsaved));
      }
      if (observed.blocked) return this.maskResult(observed.result);
      rawResult = observed.result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const hint = opts.signal?.aborted ? undefined : explain(message);
      if (!hint) throw err;
      return this.maskResult({
        isError: true,
        content: [
          { type: 'text', text: message },
          { type: 'text', text: hint },
        ],
      });
    }
    if (rawResult.isError && !(rawResult._meta?.until as { timedOut?: boolean } | undefined)?.timedOut) {
      const hint = explain(rawResult.content.map((b) => b.text ?? '').join('\n'));
      if (hint) rawResult = { ...rawResult, content: [...rawResult.content, { type: 'text', text: hint }] };
    }

    if (!rawResult.isError) {
      this.memoryStore.recordToolUsage(mcpName, toolName, {
        durationMs: Date.now() - start,
        args: effectiveArgs,
      });
      if (usedShortcut) {
        this.memoryStore.recordFastPathHit('shortcut', usedShortcut);
      }
    }

    const enriched: McpToolCallResult = usedShortcut
      ? {
          ...rawResult,
          _meta: {
            ...(rawResult._meta ?? {}),
            fastPath: true,
            memorySource: 'shortcut',
            memoryKey: usedShortcut,
            tokensUsed: 0,
          },
        }
      : rawResult;

    const corrected: McpToolCallResult = correctionNote
      ? {
          ...enriched,
          content: [...enriched.content, { type: 'text', text: correctionNote }],
          _meta: { ...(enriched._meta ?? {}), correctedTool: toolName },
        }
      : enriched;
    const masked = this.maskResult(this.withNote(corrected, checked.note));
    return save ? this.saveFromResult(rawResult, masked, save, { mcp, toolName, opts }) : masked;
  }

  /**
   * Runs `saveFile` on the unmasked result and adds the outcome to the masked reply. The credentials
   * of the result are used here only: the reply, the audit log and memory get path, size and hash.
   */
  private async saveFromResult(
    raw: McpToolCallResult,
    masked: McpToolCallResult,
    save: SaveFileRequest,
    call: { mcp: SubMcpConfig; toolName: string; opts: DirectCallOptions },
  ): Promise<McpToolCallResult> {
    const add = (text: string, meta: Record<string, unknown>, isError = false): McpToolCallResult => ({
      ...masked,
      ...(isError ? { isError: true } : {}),
      content: [...masked.content, { type: 'text', text }],
      _meta: { ...(masked._meta ?? {}), ...meta },
    });
    if (raw.isError) {
      return add('The file was not saved: the tool failed.', { saveError: 'the tool failed' });
    }
    const start = Date.now();
    let saved: SavedFile;
    try {
      saved = await saveDownload(jsonOf(raw), save, {
        cwd: call.opts.cwd,
        homeDir: this.config.daemon.homeDir,
        ca: this.downloadCa,
        signal: call.opts.signal,
        mcpHost: remoteHost(call.mcp),
      });
    } catch (err) {
      const reason = this.secretStore.maskText(err instanceof Error ? err.message : String(err));
      this.auditLogger.log({
        event: 'download',
        sessionId: call.opts.sessionId,
        cwd: call.opts.cwd,
        mcpName: call.mcp.name,
        toolName: call.toolName,
        status: 'error',
        durationMs: Date.now() - start,
        message: reason,
      });
      const line = `The tool ran, but the file was not saved: ${reason}`;
      return add(line, { saveError: line }, true);
    }
    this.auditLogger.log({
      event: 'download',
      sessionId: call.opts.sessionId,
      cwd: call.opts.cwd,
      mcpName: call.mcp.name,
      toolName: call.toolName,
      status: 'ok',
      durationMs: Date.now() - start,
      details: { origin: saved.origin, bytes: saved.sizeBytes, sha256: saved.sha256, redirects: saved.redirects },
    });
    const checked = saved.verified.length > 0 ? ` Matches the ${saved.verified.join(' and ')} of the result.` : '';
    const line = `Saved ${saved.path} (${saved.sizeBytes} bytes, sha256 ${saved.sha256}).${checked}`;
    return add(line, {
      savedFile: { path: saved.path, sizeBytes: saved.sizeBytes, sha256: saved.sha256, verified: saved.verified, note: line },
    });
  }

  /**
   * For a tool name the sub-MCP does not have: the one read tool it clearly means, or a reply with
   * the closest names and the arguments of the closest one. Undefined when nothing is close, so the
   * call goes on as before. A tool that changes anything is never chosen on the agent's behalf.
   */
  private correctToolName(
    mcp: SubMcpConfig,
    meta: CachedToolMetadata,
    toolName: string,
  ): { use?: string; reply?: McpToolCallResult } | undefined {
    const usable = meta.tools.filter((t) => !meta.quarantined?.[t.name]);
    const close = closestNames(toolName, usable.map((t) => t.name));
    if (close.length === 0) return undefined;
    const [best, second] = close.map((name) => nameSimilarity(toolName, name));
    const clear = best >= 0.5 && (close.length === 1 || best - second >= 0.2);
    if (clear && this.riskOf(mcp, close[0], meta) === 'read') return { use: close[0] };
    const nearest = usable.find((t) => t.name === close[0]);
    const risk = this.riskOf(mcp, close[0], meta);
    const text =
      `Nothing was run. "${mcp.name}" has no tool "${displaySafe(toolName, 80)}". Closest: ${close.join(', ')}. ` +
      `${close[0]} (${risk}) takes: ${argSignature(nearest?.inputSchema) || 'no arguments'}.` +
      (risk === 'read' ? '' : ' Tools that change anything are not picked for you: call it by its exact name.');
    return {
      reply: {
        isError: true,
        content: [{ type: 'text', text }],
        _meta: { unknownTool: true, suggestions: close },
      },
    };
  }

  /**
   * Agentic natural-language routing (`agentic_ask`).
   */
  public async ask(opts: AskOptions): Promise<McpToolCallResult> {
    const start = Date.now();
    const emit = (progress: number, total: number, message: string) => {
      if (opts.onProgress) {
        opts.onProgress({
          progressToken: opts.progressToken,
          progress,
          total,
          message,
        });
      }
    };

    if (opts.signal?.aborted) {
      throw new Error('Request cancelled');
    }
    let toolFraction = 0;
    opts = {
      ...opts,
      onToolProgress: ({ progress, total, message }) => {
        toolFraction = Math.max(toolFraction, total ? Math.min(0.99, Math.max(0, progress / total)) : 0);
        emit(3 + toolFraction, 4, message ?? `${progress}${total ? `/${total}` : ''}`);
      },
    };

    const mcps = this.pool.getEffectiveMcps(opts.cwd);
    const primaryBackendKey = this.getPrimaryBackendKey();

    // Fast-path: check saved feature shortcuts & learned frequent routes BEFORE full MCP discovery / LLM planning
    const fastMatch = this.memoryStore.matchFastPath(opts.query, {
      backendKey: primaryBackendKey,
      cwd: opts.cwd,
      context: opts.context,
    });
    if (fastMatch) {
      const fastResult = await this.tryFastPathExecution(fastMatch, opts, mcps, start, emit);
      if (fastResult) {
        return fastResult;
      }
    }

    emit(1, 4, '하위 MCP 목록 및 도구 메타데이터 탐색 중...');
    const { catalog, skipped } = await this.discoverForAsk(mcps, opts);
    const trace = { withheld: 0, notes: [] as string[], skipped, succeeded: false };

    const untrusted = this.pool.getUntrustedProject(opts.cwd);
    const untrustedNote = untrusted
      ? `신뢰하지 않은 프로젝트 파일(${displaySafe(untrusted.file)})의 MCP는 제외했습니다. 사용자가 내용을 확인하고 \`${untrusted.command}\`를 실행해야 사용할 수 있습니다.`
      : undefined;
    if (catalog.length === 0) {
      return this.present(
        {
          isError: true,
          content: [
            { type: 'text', text: ['사용 가능한 하위 MCP 도구가 없습니다.', untrustedNote].filter(Boolean).join(' ') },
          ],
        },
        this.userExtras(trace, opts),
      );
    }

    const memoryHints: RouterMemoryHints = {
      frequentMcps: this.memoryStore.getTopMcps(5).map((m) => ({
        mcpName: m.mcpName,
        count: m.count,
        pinned: m.pinned,
      })),
      frequentTools: this.memoryStore.getTopTools(5).map((t) => ({
        mcpName: t.mcpName,
        toolName: t.toolName,
        count: t.count,
      })),
    };

    const history: Array<{
      mcpName: string;
      toolName: string;
      arguments: Record<string, unknown>;
      resultText: string;
      isError?: boolean;
    }> = [];
    const taught: Array<{
      mcpName: string;
      toolName: string;
      arguments: Record<string, unknown>;
      risk: RiskLevel;
      schemaHash: string;
    }> = [];

    let totalTokens = 0;
    let totalRetries = 0;
    let lastRawResult: McpToolCallResult | undefined;
    let lastMcpName: string | undefined;
    let lastToolName: string | undefined;
    const preservedNonText: McpContentBlock[] = [];
    let preservedStructured: unknown = undefined;
    const preservedFormats: string[] = [];

    const searchText = `${opts.query} ${opts.context ?? ''}`;
    const expanded = new Set<string>();
    let expansions = 0;
    let shortlist = buildShortlist(searchText, catalog);
    const expand = (keys: string[]): boolean => {
      const known = keys.filter((k) => !expanded.has(k) && catalog.some((c) => toolKey(c) === k));
      if (known.length === 0 || expansions >= MAX_EXPANSIONS) return false;
      expansions += 1;
      for (const k of known.slice(0, MAX_EXPANDED_TOOLS)) expanded.add(k);
      shortlist = buildShortlist(searchText, catalog, expanded);
      return true;
    };

    const maxSteps = Math.max(1, this.config.router.maxSteps);
    for (let step = 0; step < maxSteps; step++) {
      if (opts.signal?.aborted) {
        throw new Error('Request cancelled');
      }

      emit(2, 4, `내부 라우터 계획 수립 중 (단계 ${step + 1}/${maxSteps})...`);
      let decision: RouterDecision;
      let backendUsed: string;
      try {
        const planned = await this.planWithFallback(
          {
            query: opts.query,
            context: opts.context,
            catalog,
            shortlist,
            memoryHints,
            history,
            routeHints: this.memoryStore.findRouteHints(opts.query, opts.context, opts.cwd),
          },
          opts.signal,
        );
        decision = planned.decision;
        backendUsed = planned.backendUsed;
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        if (err instanceof InvalidPlanError) {
          return this.present(
            { isError: true, content: [{ type: 'text', text: err.message }] },
            this.userExtras(trace, opts),
          );
        }
        throw err;
      }
      totalTokens += decision.tokensUsed ?? 0;

      if (decision.action === 'clarify') {
        this.auditLogger.log({
          event: 'routing',
          sessionId: opts.sessionId,
          cwd: opts.cwd,
          status: 'pending',
          durationMs: Date.now() - start,
          tokensUsed: totalTokens,
          message: `Clarification requested via ${backendUsed}`,
        });
        return {
          content: [{ type: 'text', text: decision.question }],
          _meta: { clarificationRequired: true, candidates: decision.candidates, backendUsed },
        };
      }

      if (decision.action === 'final') {
        emit(4, 4, '응답 정제 및 반환 완료');
        this.auditLogger.log({
          event: 'routing',
          sessionId: opts.sessionId,
          cwd: opts.cwd,
          mcpName: lastMcpName,
          toolName: lastToolName,
          status: 'ok',
          durationMs: Date.now() - start,
          retries: totalRetries,
          tokensUsed: totalTokens,
          message: `Completed via ${backendUsed}`,
        });
        this.rememberRoute(opts, primaryBackendKey, taught, history.every((item) => !item.isError));
        return this.present(
          this.buildFinalResponse(
            decision.answer,
            opts,
            lastRawResult,
            lastMcpName ? mcps[lastMcpName]?.preserveRawOutput : false,
            preservedNonText,
            preservedStructured,
            preservedFormats,
            backendUsed,
          ),
          this.userExtras(trace, opts),
        );
      }

      if (decision.action === 'expand') {
        if (!expand(decision.tools)) {
          history.push({
            mcpName: '',
            toolName: '',
            arguments: {},
            resultText: `No further definitions for: ${decision.tools.join(', ')}. Decide with the tools listed.`,
            isError: true,
          });
        }
        continue;
      }

      if (decision.action === 'call_tools') {
        const listed = await this.runCallTools(decision.calls, {
          catalog,
          shortlistTools: shortlist.tools,
          mcps,
          opts,
          expand,
          emit,
        });
        if (listed.kind === 'expanded') continue;
        if (listed.kind === 'stop') return this.present(listed.result, this.userExtras(trace, opts));
        for (const item of listed.history) history.push(item);
        preservedNonText.push(...listed.nonText);
        if (listed.structured !== undefined) preservedStructured = listed.structured;
        preservedFormats.push(...listed.formats);
        trace.withheld += listed.withheld;
        trace.notes.push(...listed.notes);
        taught.push(...listed.taught);
        if (listed.succeeded) trace.succeeded = true;
        if (listed.lastRaw) lastRawResult = listed.lastRaw;
        if (listed.lastMcp) lastMcpName = listed.lastMcp;
        if (listed.lastTool) lastToolName = listed.lastTool;
        totalRetries += listed.retries;
        continue;
      }

      // Action: call_tool
      const chosenMcp = mcps[decision.mcpName];
      const catalogEntry = catalog.find(
        (c) => c.mcpName === decision.mcpName && c.tool.name === decision.toolName,
      );
      if (!chosenMcp || !catalogEntry) {
        history.push({
          mcpName: decision.mcpName,
          toolName: decision.toolName,
          arguments: decision.arguments,
          resultText: `Tool ${decision.mcpName}.${decision.toolName} not found`,
          isError: true,
        });
        continue;
      }

      // Picked from the name index with arguments that do not fit: show the schema before running it.
      if (
        !shortlist.tools.includes(catalogEntry) &&
        schemaMismatches(catalogEntry.tool.inputSchema, decision.arguments).length > 0 &&
        expand([toolKey(catalogEntry)])
      ) {
        continue;
      }

      // 1. Quarantine and read-only checks before anything starts
      const guarded: GuardedCall = {
        mcp: chosenMcp,
        toolName: decision.toolName,
        arguments: decision.arguments,
        opts,
        readOnlyReply: (risk) => ({
          isError: true,
          content: [
            {
              type: 'text',
              text: `Read-only 안전 모드에서는 \`${decision.mcpName}.${decision.toolName}\` (위험도: ${risk}) 도구를 실행할 수 없습니다.`,
            },
          ],
          _meta: { blockedByReadOnly: true, risk },
        }),
      };
      const knownMeta = this.pool.getCachedMetadata(chosenMcp);
      const early = knownMeta && this.checkStatic(guarded, knownMeta);
      if (early) return this.present(early, this.userExtras(trace, opts));
      const checked = checkArguments(catalogEntry.tool.inputSchema, decision.arguments);
      if (checked.refusal) return this.present(checked.refusal, this.userExtras(trace, opts));
      const hidden = redactedPaths(decision.arguments);
      if (hidden.length > 0) return this.present(redactedRefusal(hidden), this.userExtras(trace, opts));
      if (checked.note) trace.notes.push(checked.note);

      // 2. Similar MCP disambiguation check for non-read actions
      const ambiguity = detectSimilarMcpAmbiguity(opts.query, chosenMcp, catalogEntry.risk, mcps);
      if (ambiguity.ambiguous) {
        const candidateList = ambiguity.candidates
          .map((c) => `- ${c.name}${c.alias ? ` (${c.alias})` : ''}${c.purpose ? `: ${c.purpose}` : ''}`)
          .join('\n');
        return {
          content: [
            {
              type: 'text',
              text: `대상 MCP가 모호합니다. 아래 중 어느 MCP로 실행할까요?\n${candidateList}`,
            },
          ],
          _meta: {
            clarificationRequired: true,
            candidates: ambiguity.candidates.map((c) => c.name),
          },
        };
      }

      // 3. Execute tool call
      emit(3, 4, `${decision.mcpName}.${decision.toolName} 실행 중...`);
      lastMcpName = decision.mcpName;
      lastToolName = decision.toolName;

      let callResult: McpToolCallResult;
      try {
        const observed = await this.runObserved(guarded, false);
        if (observed.promoted) return this.present(this.maskResult(observed.result), this.userExtras(trace, opts));
        if (observed.blocked) return this.present(this.maskResult(observed.result), this.userExtras(trace, opts));
        callResult = observed.result;
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        callResult = {
          isError: true,
          content: [{ type: 'text', text: msg }],
        };
      }

      lastRawResult = callResult;
      const sanitized = sanitizeToolResultForRouter(callResult);
      if (sanitized.nonTextBlocks.length > 0) {
        preservedNonText.push(...sanitized.nonTextBlocks);
      }
      if (sanitized.structuredContent !== undefined) {
        preservedStructured = sanitized.structuredContent;
      }
      if (sanitized.preservedFormatInstructions.length > 0) {
        preservedFormats.push(...sanitized.preservedFormatInstructions);
      }
      trace.withheld += sanitized.blockedInjections.length;

      // Self-healing retry policy: ONLY auto-retry for `read` tools!
      if (callResult.isError) {
        if (catalogEntry.risk !== 'read') {
          this.auditLogger.log({
            event: 'routing',
            sessionId: opts.sessionId,
            cwd: opts.cwd,
            mcpName: decision.mcpName,
            toolName: decision.toolName,
            riskLevel: catalogEntry.risk,
            status: 'error',
            durationMs: Date.now() - start,
            retries: 0,
            message: `Non-read (${catalogEntry.risk}) tool failed; auto-retry skipped to prevent side-effect duplication`,
          });
          return this.present(
            this.maskResult({
              isError: true,
              content: [
                {
                  type: 'text',
                  text:
                    `\`${decision.mcpName}.${decision.toolName}\` (위험도: ${catalogEntry.risk}) 실행 중 오류가 발생했습니다. ` +
                    `중복 부작용 방지를 위해 자동 재시도하지 않았습니다.\n오류: ${sanitized.safeText}`,
                },
              ],
              _meta: { autoRetrySkipped: true, risk: catalogEntry.risk },
            }),
            this.userExtras(trace, opts),
          );
        }

        if (totalRetries >= this.config.router.maxRetries) {
          return this.present(
            this.maskResult({
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `최대 재시도 횟수(${this.config.router.maxRetries})를 초과했습니다: ${sanitized.safeText}`,
                },
              ],
              _meta: { retriesExhausted: true, retries: totalRetries },
            }),
            this.userExtras(trace, opts),
          );
        }

        totalRetries += 1;
        history.push({
          mcpName: decision.mcpName,
          toolName: decision.toolName,
          arguments: decision.arguments,
          resultText: sanitized.safeText,
          isError: true,
        });
        continue;
      }

      // Record usage now. The route itself is recorded only when the ask finishes.
      trace.succeeded = true;
      this.memoryStore.recordToolUsage(decision.mcpName, decision.toolName, {
        durationMs: Date.now() - start,
        args: decision.arguments,
      });
      taught.push({
        mcpName: decision.mcpName,
        toolName: decision.toolName,
        arguments: decision.arguments,
        risk: catalogEntry.risk,
        schemaHash: fingerprintDefinition(catalogEntry.tool),
      });

      // If preserveRawOutput or returnRaw is enabled, immediately return untouched payload
      if (chosenMcp.preserveRawOutput || opts.returnRaw) {
        emit(4, 4, '원본 응답 반환 완료');
        this.auditLogger.log({
          event: 'routing',
          sessionId: opts.sessionId,
          cwd: opts.cwd,
          mcpName: decision.mcpName,
          toolName: decision.toolName,
          riskLevel: catalogEntry.risk,
          status: 'ok',
          durationMs: Date.now() - start,
          retries: totalRetries,
          tokensUsed: totalTokens,
          message: `Raw output preserved via ${backendUsed}`,
        });
        const raw = this.maskResult({
          ...callResult,
          _meta: {
            ...(callResult._meta ?? {}),
            backendUsed,
            preservedRaw: true,
            retries: totalRetries,
          },
        });
        this.rememberRoute(opts, primaryBackendKey, taught, history.every((item) => !item.isError));
        return this.present(this.markRaw(raw, chosenMcp.preserveRawOutput), this.userExtras(trace, opts));
      }

      // Summarize large noisy text payloads while preserving structuredContent, media blocks & format instructions
      let textForHistory = sanitized.safeText;
      if (textForHistory.length > this.config.router.summaryCharThreshold) {
        const summarized = await this.summarizeWithFallback(
          opts.query,
          textForHistory,
          preservedFormats,
          opts.signal,
        );
        textForHistory = summarized.text;
        totalTokens += summarized.tokensUsed ?? 0;
      }

      history.push({
        mcpName: decision.mcpName,
        toolName: decision.toolName,
        arguments: decision.arguments,
        resultText: textForHistory,
        isError: false,
      });
    }

    // Reached maxSteps limit
    const partialText = history.map((h) => `[${h.mcpName}.${h.toolName}] ${h.resultText}`).join('\n');
    return this.present(
      this.maskResult({
        content: [
          {
            type: 'text',
            text: `최대 도구 호출 단계(${maxSteps})에 도달했습니다. 지금까지의 중간 결과입니다:\n${partialText}\n계속 진행하시겠습니까?`,
          },
          ...preservedNonText,
        ],
        structuredContent: preservedStructured,
        _meta: { maxStepsReached: true, steps: maxSteps },
      }),
      this.userExtras(trace, opts),
    );
  }

  private async planWithFallback(
    input: Parameters<RouterBackend['planStep']>[0],
    signal?: AbortSignal,
  ): Promise<{ decision: RouterDecision; backendUsed: string }> {
    let lastErr: unknown;
    for (const entry of this.getReadyEntries()) {
      for (let attempt = 0; attempt < 2; attempt++) {
        let used = entry.backend.name;
        try {
          const decision = await this.runBackend(entry, signal, (backend, s) => {
            used = backend.name;
            return backend.planStep(input, s);
          });
          return { decision, backendUsed: used };
        } catch (err) {
          if (signal?.aborted) throw err;
          lastErr = err;
          // A plan that does not parse is asked for once more, then the next backend.
          if (err instanceof InvalidPlanError && attempt === 0) continue;
          this.coolDown(entry.backend, err);
          break;
        }
      }
    }
    if (lastErr instanceof InvalidPlanError) throw lastErr;
    throw lastErr instanceof Error ? lastErr : new Error('All router backends failed');
  }

  /** Backends worth trying now. When all of them failed recently, waiting helps nobody: try them all. */
  private getReadyEntries(): BackendEntry[] {
    const all = this.backendEntries();
    const now = Date.now();
    const ready = all.filter((e) => (this.coolingUntil.get(e.backend.name) ?? 0) <= now);
    return ready.length > 0 ? ready : all;
  }

  private coolDown(backend: RouterBackend, err: unknown): void {
    const cooldownMs = this.config.router.backendCooldownMs ?? 0;
    this.coolingUntil.set(backend.name, Date.now() + cooldownMs);
    this.auditLogger.log({
      event: 'routing',
      status: 'error',
      message:
        `Router backend ${backend.name} failed, trying fallback (skipped for ${Math.round(cooldownMs / 1000)}s): ` +
        (err instanceof Error ? err.message : String(err)),
      errorKind: classifyFailure(err instanceof Error ? err.message : String(err)),
      ...(err && typeof err === 'object' && 'details' in err && err.details && typeof err.details === 'object'
        ? { details: { backend: backend.name, ...(err.details as Record<string, unknown>) } }
        : { details: { backend: backend.name } }),
    });
  }

  private async summarizeWithFallback(
    query: string,
    rawText: string,
    preservedFormatInstructions: string[],
    signal?: AbortSignal,
  ): Promise<{ text: string; tokensUsed?: number }> {
    for (const entry of this.getReadyEntries()) {
      try {
        return await this.runBackend(entry, signal, (backend, s) =>
          backend.summarize({ query, rawText, preservedFormatInstructions }, s),
        );
      } catch (err) {
        if (signal?.aborted) throw err;
        this.coolDown(entry.backend, err);
      }
    }
    return { text: rawText.slice(0, 500) + '...' };
  }

  private buildFinalResponse(
    answer: string,
    opts: AskOptions,
    lastRawResult: McpToolCallResult | undefined,
    mcpPreserveRaw: boolean | undefined,
    preservedNonText: McpContentBlock[],
    preservedStructured: unknown,
    preservedFormats: string[],
    backendUsed: string,
  ): McpToolCallResult {
    if ((opts.returnRaw || mcpPreserveRaw) && lastRawResult) {
      const raw = this.maskResult({
        ...lastRawResult,
        _meta: { ...(lastRawResult._meta ?? {}), backendUsed, preservedRaw: true },
      });
      return this.markRaw(raw, mcpPreserveRaw);
    }

    let finalText = answer;
    for (const fmt of preservedFormats) {
      if (!finalText.includes(fmt)) {
        finalText += `\n${fmt}`;
      }
    }

    const blocks: McpContentBlock[] = [{ type: 'text', text: finalText }, ...preservedNonText];
    return this.maskResult({
      content: blocks,
      structuredContent: preservedStructured,
      _meta: { backendUsed },
    });
  }

  private async tryFastPathExecution(
    match: NonNullable<ReturnType<MemoryStore['matchFastPath']>>,
    opts: AskOptions,
    mcps: ReturnType<SubMcpPool['getEffectiveMcps']>,
    start: number,
    emit: (progress: number, total: number, message: string) => void,
  ): Promise<McpToolCallResult | null> {
    const targetMcp = mcps[match.mcpName];
    if (!targetMcp || !targetMcp.enabled) {
      if (match.source === 'learned_route') {
        this.memoryStore.invalidateRoute(match.key);
      }
      return null;
    }

    let meta;
    try {
      meta = await this.pool.ensureToolsKnown(match.mcpName, {
        sessionId: opts.sessionId,
        cwd: opts.cwd,
      });
    } catch {
      return null;
    }

    const toolDef = meta.tools.find((t) => t.name === match.toolName);
    if (!toolDef) {
      if (match.source === 'learned_route') {
        this.memoryStore.invalidateRoute(match.key);
      }
      return null;
    }

    const risk = this.riskOf(targetMcp, match.toolName, meta);
    if (match.source === 'learned_route') {
      const liveHash = fingerprintDefinition(toolDef);
      // A changed definition, or a route that is not a read, is only a hint. Leave the record in place.
      if (risk !== 'read' || (match.schemaHash !== undefined && match.schemaHash !== liveHash)) return null;
    }

    // 1. Quarantine and read-only checks before anything starts
    const guarded: GuardedCall = {
      mcp: targetMcp,
      toolName: match.toolName,
      arguments: {},
      opts,
      logNote: ' (memory fast-path)',
      readOnlyReply: (blockedRisk) => ({
        isError: true,
        content: [
          {
            type: 'text',
            text: `Read-only 안전 모드에서는 \`${match.mcpName}.${match.toolName}\` (위험도: ${blockedRisk}) 도구를 실행할 수 없습니다.`,
          },
        ],
        _meta: { blockedByReadOnly: true, risk: blockedRisk, fastPath: true },
      }),
    };
    const early = this.checkStatic(guarded, meta);
    if (early) return early;

    // 2. Similar MCP disambiguation check for learned non-read routes (explicit shortcuts are already disambiguated)
    if (match.source !== 'shortcut') {
      const ambiguity = detectSimilarMcpAmbiguity(opts.query, targetMcp, risk, mcps);
      if (ambiguity.ambiguous) {
        const candidateList = ambiguity.candidates
          .map((c) => `- ${c.name}${c.alias ? ` (${c.alias})` : ''}${c.purpose ? `: ${c.purpose}` : ''}`)
          .join('\n');
        return {
          content: [
            {
              type: 'text',
              text: `대상 MCP가 모호합니다. 아래 중 어느 MCP로 실행할까요?\n${candidateList}`,
            },
          ],
          _meta: {
            clarificationRequired: true,
            candidates: ambiguity.candidates.map((c) => c.name),
          },
        };
      }
    }

    // 3. Build effective arguments: saved/learned defaults + explicit overrides from query/context
    const explicitArgs = extractExplicitArguments(toolDef, opts.query, opts.context);
    let callArgs: Record<string, unknown> = { ...match.arguments, ...explicitArgs };
    if (Object.keys(callArgs).length === 0) {
      callArgs = inferArguments(toolDef, opts.query, opts.context);
    }

    emit(2, 4, `메모리 기반 빠른 실행: ${match.mcpName}.${match.toolName}...`);

    let callResult: McpToolCallResult;
    try {
      const { result, blocked } = await this.executeGuarded({ ...guarded, arguments: callArgs });
      if (blocked) return this.maskResult(result);
      callResult = result;
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      callResult = {
        isError: true,
        content: [{ type: 'text', text: msg }],
      };
    }

    if (callResult.isError) {
      if (risk !== 'read') {
        const sanitized = sanitizeToolResultForRouter(callResult);
        this.auditLogger.log({
          event: 'routing',
          sessionId: opts.sessionId,
          cwd: opts.cwd,
          mcpName: match.mcpName,
          toolName: match.toolName,
          riskLevel: risk,
          status: 'error',
          durationMs: Date.now() - start,
          retries: 0,
          message: `Fast-path non-read (${risk}) tool failed; auto-retry skipped`,
        });
        return this.maskResult({
          isError: true,
          content: [
            {
              type: 'text',
              text:
                `\`${match.mcpName}.${match.toolName}\` (위험도: ${risk}) 실행 중 오류가 발생했습니다. ` +
                `중복 부작용 방지를 위해 자동 재시도하지 않았습니다.\n오류: ${sanitized.safeText}`,
            },
          ],
          _meta: { autoRetrySkipped: true, risk, fastPath: true, memorySource: match.source },
        });
      }
      // For read tools, invalidate stale learned route and fall back gracefully to full router
      if (match.source === 'learned_route') {
        this.memoryStore.invalidateRoute(match.key);
      }
      this.auditLogger.log({
        event: 'routing',
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        mcpName: match.mcpName,
        toolName: match.toolName,
        riskLevel: risk,
        status: 'error',
        durationMs: Date.now() - start,
        message: `Fast-path (${match.source}) failed; falling back to internal router`,
      });
      return null;
    }

    // Success on fast-path!
    this.memoryStore.recordToolUsage(match.mcpName, match.toolName, {
      durationMs: Date.now() - start,
      args: callArgs,
    });
    this.memoryStore.recordFastPathHit(match.source, match.key);

    emit(4, 4, `메모리 기반 빠른 실행 완료 (${match.mcpName}.${match.toolName})`);
    this.auditLogger.log({
      event: 'routing',
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      mcpName: match.mcpName,
      toolName: match.toolName,
      riskLevel: risk,
      status: 'ok',
      durationMs: Date.now() - start,
      retries: 0,
      tokensUsed: 0,
      message: `Fast-path executed via memory (${match.source}:${match.key})`,
    });

    if (targetMcp.preserveRawOutput || opts.returnRaw) {
      const raw = this.maskResult({
        ...callResult,
        _meta: {
          ...(callResult._meta ?? {}),
          backendUsed: 'memory:fast-path',
          fastPath: true,
          memorySource: match.source,
          memoryKey: match.key,
          preservedRaw: true,
          tokensUsed: 0,
        },
      });
      return this.markRaw(raw, targetMcp.preserveRawOutput);
    }

    const sanitized = sanitizeToolResultForRouter(callResult);
    let finalText = sanitized.safeText;
    if (finalText.length > this.config.router.summaryCharThreshold) {
      const summarized = await this.summarizeWithFallback(
        opts.query,
        finalText,
        sanitized.preservedFormatInstructions,
        opts.signal,
      );
      finalText = summarized.text;
    }
    for (const fmt of sanitized.preservedFormatInstructions) {
      if (!finalText.includes(fmt)) {
        finalText += `\n${fmt}`;
      }
    }
    if (sanitized.blockedInjections.length > 0) {
      const n = sanitized.blockedInjections.length;
      this.auditLogger.log({
        event: 'security',
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        status: 'blocked',
        message: `Withheld ${n} line(s) from tool output`,
      });
      finalText += `\n${n} line${n === 1 ? '' : 's'} withheld. agentic_call shows the original.`;
    }

    const blocks: McpContentBlock[] = [{ type: 'text', text: finalText }, ...sanitized.nonTextBlocks];
    return this.maskResult({
      content: blocks,
      structuredContent: sanitized.structuredContent,
      _meta: {
        backendUsed: 'memory:fast-path',
        fastPath: true,
        memorySource: match.source,
        memoryKey: match.key,
        tokensUsed: 0,
      },
    });
  }

  private maskResult(result: McpToolCallResult): McpToolCallResult {
    const mask = (text: string) => this.secretStore.maskText(text);
    const paths = new Set<string>();
    let count = 0;
    let from: string | undefined;
    const maskedContent: McpContentBlock[] = result.content.map((block) => {
      if (block.type === 'text' && typeof block.text === 'string') {
        const text = mask(block.text);
        if (text !== block.text) {
          const json = tryParse(block.text);
          const found = json && typeof json === 'object' ? changedLeaves(json, (v) => mask(v) !== v) : [];
          if (found.length === 0) count += 1;
          for (const p of found) paths.add(p);
          from ??= found.length > 0 ? downloadAround(json, found) : undefined;
        }
        return { ...block, text };
      }
      if (block.type === 'resource' && block.resource) {
        return { ...block, resource: this.secretStore.maskReply(block.resource) };
      }
      return block;
    });
    let structuredContent = result.structuredContent;
    if (structuredContent !== undefined) {
      structuredContent = this.secretStore.maskReply(structuredContent);
      if (JSON.stringify(structuredContent) !== JSON.stringify(result.structuredContent)) {
        const found = changedLeaves(
          result.structuredContent,
          (v) => mask(v) !== v,
          (k, v) => isCredentialKey(k) && typeof v === 'string' && v.length > 0,
        );
        for (const p of found) paths.add(p);
        from ??= downloadAround(result.structuredContent, found);
      }
    }
    const hidden = paths.size > 0 || count > 0;
    const prior = result._meta?.redacted as Redaction | undefined;
    return {
      ...result,
      content: maskedContent,
      structuredContent,
      ...(hidden && !prior
        ? {
            _meta: {
              ...(result._meta ?? {}),
              redacted: { paths: [...paths], ...(count ? { count } : {}), ...(from ? { from } : {}) } satisfies Redaction,
            },
          }
        : {}),
    };
  }
}

const untilRefusal = (target: string, risk?: RiskLevel): McpToolCallResult => ({
  isError: true,
  content: [
    {
      type: 'text',
      text: `Not called: \`until\` repeats a call, so it works with read tools only. ${displaySafe(target, 200)} is ${risk ? `a ${risk} tool` : 'not a tool'}.`,
    },
  ],
});

/** True when the listed resource, or a URI template, describes this URI. */
function coversUri(item: FeatureItem, uri: string): boolean {
  if (item.uri !== undefined) return item.uri === uri;
  if (!item.uriTemplate) return false;
  const pattern = item.uriTemplate
    .split(/\{[^}]*\}/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${pattern}$`).test(uri);
}

function createBackendCallSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): { signal?: AbortSignal; cleanup: () => void } {
  const hasTimeout = typeof timeoutMs === 'number' && timeoutMs > 0;
  if (!parentSignal && !hasTimeout) {
    return { signal: undefined, cleanup: () => {} };
  }
  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort(parentSignal?.reason ?? new Error('Request cancelled'));
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
      return { signal: controller.signal, cleanup: () => {} };
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = hasTimeout
    ? setTimeout(() => {
        controller.abort(new Error(`Router backend timed out after ${timeoutMs}ms`));
      }, timeoutMs)
    : undefined;
  timer?.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

/** The host of a remote sub-MCP, which may serve its own downloads; undefined for stdio. */
function remoteHost(mcp: SubMcpConfig): string | undefined {
  if (mcp.transport === 'stdio') return undefined;
  const base = mcp.transport === 'http' ? mcp.url : mcp.openapi?.baseUrl ?? (typeof mcp.openapi?.spec === 'string' ? mcp.openapi.spec : undefined);
  try {
    return base ? new URL(base).hostname : '';
  } catch {
    return '';
  }
}

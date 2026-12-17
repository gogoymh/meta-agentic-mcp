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
import { SecretStore } from '../config/secrets.js';
import { AuditLogger } from '../logging/audit.js';
import { configuredModel } from '../config/store.js';
import { CallGate, FeatureItem, featureItemKey, FeatureListing, SubMcpPool } from '../mcp/pool.js';
import type { ProgressUpdate } from '../mcp/client-interface.js';
import { MemoryStore } from '../memory/memory-store.js';
import { sanitizeToolResultForRouter } from '../security/prompt-guard.js';
import { displaySafe } from '../util/display.js';
import { schemaMismatches } from '../util/schema.js';
import { describeCallFailure } from './call-hints.js';
import { buildShortlist, toolKey } from './shortlist.js';
import {
  builtInModel,
  createRouterBackend,
  detectSimilarMcpAmbiguity,
  ModelUnavailableError,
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
  };
  readOnlyReply: (risk: RiskLevel) => McpToolCallResult;
  logNote?: string;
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
  /** Backend name -> time until which it is skipped after a failure. */
  private readonly coolingUntil: Map<string, number> = new Map();
  /** Backend config -> the backend with its built-in model, after the configured one was refused. */
  private readonly healed = new Map<string, HealedModel>();
  private quarantineHint?: (mcp: SubMcpConfig, meta: CachedToolMetadata) => string;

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
    let approved = false;
    const gate: CallGate = async (meta) => {
      let reply = this.checkStatic(call, meta);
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
      viaMacro: opts.viaMacro,
      gate,
    });
    return { result, blocked };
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
    const broken = mcp.enabled && !this.pool.isRunning(mcpName, opts.sessionId, opts.cwd) ? this.pool.launchProblem(mcp) : undefined;
    if (broken) {
      return { isError: true, content: [{ type: 'text', text: broken }], _meta: { brokenMcp: true } };
    }

    const meta = await this.pool.ensureToolsKnown(mcpName, {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
    });
    const call: GuardedCall = {
      mcp,
      toolName,
      arguments: effectiveArgs,
      opts,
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
    const early = this.checkStatic(call, meta);
    if (early) return early;

    const explain = (errorText: string) =>
      describeCallFailure(mcpName, toolName, effectiveArgs, errorText, this.pool.getCachedMetadata(mcp));

    let rawResult: McpToolCallResult;
    try {
      const { result, blocked } = await this.executeGuarded(call);
      if (blocked) return this.maskResult(result);
      rawResult = result;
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
    if (rawResult.isError) {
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

    return this.maskResult(enriched);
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
    });
    if (fastMatch) {
      const fastResult = await this.tryFastPathExecution(fastMatch, opts, mcps, start, emit);
      if (fastResult) {
        return fastResult;
      }
    }

    emit(1, 4, '하위 MCP 목록 및 도구 메타데이터 탐색 중...');
    const catalog: ToolCatalogEntry[] = [];

    for (const [mcpName, mcp] of Object.entries(mcps)) {
      if (!mcp.enabled) continue;
      // A sub-MCP that cannot start is not offered to the router at all.
      if (!this.pool.isRunning(mcpName, opts.sessionId, opts.cwd) && this.pool.launchProblem(mcp)) continue;
      try {
        const meta = await this.pool.ensureToolsKnown(mcpName, {
          sessionId: opts.sessionId,
          cwd: opts.cwd,
        });
        const mcpMem = this.memoryStore.getMcpUsage(mcpName);
        for (const tool of meta.tools) {
          if (meta.quarantined?.[tool.name]) continue;
          const risk = this.riskOf(mcp, tool.name, meta);
          const toolMem = this.memoryStore.getToolUsage(mcpName, tool.name);
          catalog.push({
            mcpName,
            alias: mcp.alias,
            purpose: mcp.purpose,
            tool,
            risk,
            usageCount: (toolMem?.count ?? 0) + (mcpMem?.count ?? 0),
            pinned: mcpMem?.pinned ?? false,
          });
        }
      } catch {
        // Isolate broken MCPs so healthy MCPs keep working
      }
    }

    // Prioritize pinned and frequently used MCPs/tools at the top of the catalog
    catalog.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.usageCount ?? 0) - (a.usageCount ?? 0);
    });

    const untrusted = this.pool.getUntrustedProject(opts.cwd);
    const untrustedNote = untrusted
      ? `신뢰하지 않은 프로젝트 파일(${displaySafe(untrusted.file)})의 MCP는 제외했습니다. 사용자가 내용을 확인하고 \`${untrusted.command}\`를 실행해야 사용할 수 있습니다.`
      : undefined;
    if (catalog.length === 0) {
      return {
        isError: true,
        content: [
          { type: 'text', text: ['사용 가능한 하위 MCP 도구가 없습니다.', untrustedNote].filter(Boolean).join(' ') },
        ],
      };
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
      const { decision, backendUsed } = await this.planWithFallback(
        {
          query: opts.query,
          context: opts.context,
          catalog,
          shortlist,
          memoryHints,
          history,
        },
        opts.signal,
      );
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
        return this.buildFinalResponse(
          decision.answer,
          opts,
          lastRawResult,
          lastMcpName ? mcps[lastMcpName]?.preserveRawOutput : false,
          preservedNonText,
          preservedStructured,
          preservedFormats,
          backendUsed,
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
      if (early) return early;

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
        const { result, blocked } = await this.executeGuarded(guarded);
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
          return this.maskResult({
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
          });
        }

        if (totalRetries >= this.config.router.maxRetries) {
          return this.maskResult({
            isError: true,
            content: [
              {
                type: 'text',
                text: `최대 재시도 횟수(${this.config.router.maxRetries})를 초과했습니다: ${sanitized.safeText}`,
              },
            ],
            _meta: { retriesExhausted: true, retries: totalRetries },
          });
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

      // Record usage stats and learn single-step routes in persistent memory
      this.memoryStore.recordToolUsage(decision.mcpName, decision.toolName, {
        durationMs: Date.now() - start,
        args: decision.arguments,
      });
      if (history.length === 0) {
        this.memoryStore.recordLearnedRoute(opts.query, decision.mcpName, decision.toolName, {
          args: decision.arguments,
          backendKey: primaryBackendKey,
          cwd: opts.cwd,
        });
      }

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
        return this.markRaw(raw, chosenMcp.preserveRawOutput);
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
    return this.maskResult({
      content: [
        {
          type: 'text',
          text: `최대 도구 호출 단계(${maxSteps})에 도달했습니다. 지금까지의 중간 결과입니다:\n${partialText}\n계속 진행하시겠습니까?`,
        },
        ...preservedNonText,
      ],
      structuredContent: preservedStructured,
      _meta: { maxStepsReached: true, steps: maxSteps },
    });
  }

  private async planWithFallback(
    input: Parameters<RouterBackend['planStep']>[0],
    signal?: AbortSignal,
  ): Promise<{ decision: RouterDecision; backendUsed: string }> {
    let lastErr: unknown;
    for (const entry of this.getReadyEntries()) {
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
        this.coolDown(entry.backend, err);
      }
    }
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
    const maskedContent: McpContentBlock[] = result.content.map((block) => {
      if (block.type === 'text' && typeof block.text === 'string') {
        return { ...block, text: this.secretStore.maskText(block.text) };
      }
      if (block.type === 'resource' && block.resource) {
        return { ...block, resource: this.secretStore.maskUnknown(block.resource) };
      }
      return block;
    });
    return {
      ...result,
      content: maskedContent,
      structuredContent:
        result.structuredContent !== undefined
          ? this.secretStore.maskUnknown(result.structuredContent)
          : undefined,
    };
  }
}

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

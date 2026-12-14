import {
  AgenticConfig,
  McpContentBlock,
  McpToolCallResult,
  ProgressEvent,
  ReverseRequestHandler,
  RiskLevel,
} from '../config/types.js';
import { SecretStore } from '../config/secrets.js';
import { AuditLogger } from '../logging/audit.js';
import { SubMcpPool } from '../mcp/pool.js';
import { MemoryStore } from '../memory/memory-store.js';
import { sanitizeToolResultForRouter } from '../security/prompt-guard.js';
import {
  createRouterBackend,
  detectSimilarMcpAmbiguity,
  extractExplicitArguments,
  inferArguments,
  RouterBackend,
  RouterDecision,
  RouterMemoryHints,
  ToolCatalogEntry,
} from './backends.js';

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
}

export interface DirectCallOptions {
  mcpName?: string;
  toolName?: string;
  memoryName?: string;
  arguments: Record<string, unknown>;
  sessionId?: string;
  cwd?: string;
  signal?: AbortSignal;
  reverseHandler?: ReverseRequestHandler;
}

export class InternalRouter {
  private config: AgenticConfig;
  private readonly pool: SubMcpPool;
  private readonly secretStore: SecretStore;
  private readonly auditLogger: AuditLogger;
  private readonly memoryStore: MemoryStore;
  private customBackends?: RouterBackend[];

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
    this.memoryStore.updateConfig(config.memory);
  }

  public getMemoryStore(): MemoryStore {
    return this.memoryStore;
  }

  public setCustomBackends(backends: RouterBackend[]): void {
    this.customBackends = backends;
  }

  public getActiveBackends(): RouterBackend[] {
    if (this.customBackends && this.customBackends.length > 0) {
      return this.customBackends;
    }
    const list: RouterBackend[] = [createRouterBackend(this.config.router.primary, this.secretStore)];
    for (const fb of this.config.router.fallbacks ?? []) {
      list.push(createRouterBackend(fb, this.secretStore));
    }
    return list;
  }

  public getRouteCacheSize(): number {
    return this.memoryStore.getRouteCount();
  }

  private getPrimaryBackendKey(): string {
    if (this.customBackends && this.customBackends.length > 0) {
      return `custom:${this.customBackends[0].name}`;
    }
    const primary = this.config.router.primary;
    return `${primary.type}:${primary.model ?? primary.cliCommand ?? ''}`;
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
      mcpName = sc.mcpName;
      toolName = sc.toolName;
      effectiveArgs = { ...sc.arguments, ...effectiveArgs };
      usedShortcut = sc.name;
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
        content: [{ type: 'text', text: `Unknown sub-MCP "${mcpName}".` }],
      };
    }

    const meta = await this.pool.ensureToolsKnown(mcpName, {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
    });
    const risk: RiskLevel =
      mcp.toolRiskOverrides?.[toolName] ?? meta.riskLabels[toolName] ?? 'write';

    if (this.config.security.readOnlyMode && risk !== 'read') {
      this.auditLogger.log({
        event: 'security',
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        mcpName,
        toolName,
        riskLevel: risk,
        status: 'blocked',
        message: `Blocked ${risk} tool in read-only mode`,
      });
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Read-only 안전 모드가 활성화되어 있어 \`${mcpName}.${toolName}\` (위험도: ${risk}) 실행이 차단되었습니다.`,
          },
        ],
      };
    }

    const rawResult = await this.pool.callTool(mcpName, toolName, effectiveArgs, {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      signal: opts.signal,
      reverseHandler: opts.reverseHandler,
    });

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
      try {
        const meta = await this.pool.ensureToolsKnown(mcpName, {
          sessionId: opts.sessionId,
          cwd: opts.cwd,
        });
        const mcpMem = this.memoryStore.getMcpUsage(mcpName);
        for (const tool of meta.tools) {
          const risk: RiskLevel =
            mcp.toolRiskOverrides?.[tool.name] ?? meta.riskLabels[tool.name] ?? 'write';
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

    if (catalog.length === 0) {
      return {
        isError: true,
        content: [{ type: 'text', text: '사용 가능한 하위 MCP 도구가 없습니다.' }],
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

      // 1. Read-only safety mode check
      if (this.config.security.readOnlyMode && catalogEntry.risk !== 'read') {
        this.auditLogger.log({
          event: 'security',
          sessionId: opts.sessionId,
          cwd: opts.cwd,
          mcpName: decision.mcpName,
          toolName: decision.toolName,
          riskLevel: catalogEntry.risk,
          status: 'blocked',
          message: `Blocked ${catalogEntry.risk} tool in read-only mode`,
        });
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Read-only 안전 모드에서는 \`${decision.mcpName}.${decision.toolName}\` (위험도: ${catalogEntry.risk}) 도구를 실행할 수 없습니다.`,
            },
          ],
          _meta: { blockedByReadOnly: true, risk: catalogEntry.risk },
        };
      }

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
        callResult = await this.pool.callTool(decision.mcpName, decision.toolName, decision.arguments, {
          sessionId: opts.sessionId,
          cwd: opts.cwd,
          signal: opts.signal,
          reverseHandler: opts.reverseHandler,
        });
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
        return this.maskResult({
          ...callResult,
          _meta: {
            ...(callResult._meta ?? {}),
            backendUsed,
            preservedRaw: true,
            retries: totalRetries,
          },
        });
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
    const backends = this.getActiveBackends();
    let lastErr: unknown;
    for (const backend of backends) {
      const { signal: callSignal, cleanup } = createBackendCallSignal(signal, this.config.router.timeoutMs);
      try {
        const decision = await backend.planStep(input, callSignal);
        return { decision, backendUsed: backend.name };
      } catch (err) {
        if (signal?.aborted) throw err;
        lastErr = err;
        this.auditLogger.log({
          event: 'routing',
          status: 'error',
          message: `Router backend ${backend.name} failed, trying fallback: ${
            err instanceof Error ? err.message : String(err)
          }`,
        });
      } finally {
        cleanup();
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('All router backends failed');
  }

  private async summarizeWithFallback(
    query: string,
    rawText: string,
    preservedFormatInstructions: string[],
    signal?: AbortSignal,
  ): Promise<{ text: string; tokensUsed?: number }> {
    const backends = this.getActiveBackends();
    for (const backend of backends) {
      const { signal: callSignal, cleanup } = createBackendCallSignal(signal, this.config.router.timeoutMs);
      try {
        return await backend.summarize({ query, rawText, preservedFormatInstructions }, callSignal);
      } catch (err) {
        if (signal?.aborted) throw err;
      } finally {
        cleanup();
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
      return this.maskResult({
        ...lastRawResult,
        _meta: { ...(lastRawResult._meta ?? {}), backendUsed, preservedRaw: true },
      });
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

    const risk: RiskLevel =
      targetMcp.toolRiskOverrides?.[match.toolName] ?? meta.riskLabels[match.toolName] ?? 'write';

    // 1. Read-only safety mode check
    if (this.config.security.readOnlyMode && risk !== 'read') {
      this.auditLogger.log({
        event: 'security',
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        mcpName: match.mcpName,
        toolName: match.toolName,
        riskLevel: risk,
        status: 'blocked',
        message: `Blocked ${risk} tool in read-only mode (memory fast-path)`,
      });
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Read-only 안전 모드에서는 \`${match.mcpName}.${match.toolName}\` (위험도: ${risk}) 도구를 실행할 수 없습니다.`,
          },
        ],
        _meta: { blockedByReadOnly: true, risk, fastPath: true },
      };
    }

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
      callResult = await this.pool.callTool(match.mcpName, match.toolName, callArgs, {
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        signal: opts.signal,
        reverseHandler: opts.reverseHandler,
      });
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
      return this.maskResult({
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

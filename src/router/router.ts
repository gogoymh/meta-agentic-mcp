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
import { sanitizeToolResultForRouter } from '../security/prompt-guard.js';
import {
  createRouterBackend,
  detectSimilarMcpAmbiguity,
  RouterBackend,
  RouterDecision,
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
  mcpName: string;
  toolName: string;
  arguments: Record<string, unknown>;
  sessionId?: string;
  cwd?: string;
  signal?: AbortSignal;
  reverseHandler?: ReverseRequestHandler;
}

interface CachedRoute {
  mcpName: string;
  toolName: string;
  hits: number;
  updatedAt: number;
}

export class InternalRouter {
  private config: AgenticConfig;
  private readonly pool: SubMcpPool;
  private readonly secretStore: SecretStore;
  private readonly auditLogger: AuditLogger;
  private readonly routeCache: Map<string, CachedRoute> = new Map();
  private customBackends?: RouterBackend[];

  constructor(
    config: AgenticConfig,
    pool: SubMcpPool,
    secretStore: SecretStore,
    auditLogger: AuditLogger,
  ) {
    this.config = config;
    this.pool = pool;
    this.secretStore = secretStore;
    this.auditLogger = auditLogger;
  }

  public updateConfig(config: AgenticConfig): void {
    this.config = config;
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
    return this.routeCache.size;
  }

  /**
   * Direct pass-through execution (`agentic_call`) without internal LLM inference.
   */
  public async callDirect(opts: DirectCallOptions): Promise<McpToolCallResult> {
    const mcps = this.pool.getEffectiveMcps(opts.cwd);
    const mcp = mcps[opts.mcpName];
    if (!mcp) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown sub-MCP "${opts.mcpName}".` }],
      };
    }

    const meta = await this.pool.ensureToolsKnown(opts.mcpName, {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
    });
    const risk: RiskLevel =
      mcp.toolRiskOverrides?.[opts.toolName] ?? meta.riskLabels[opts.toolName] ?? 'write';

    if (this.config.security.readOnlyMode && risk !== 'read') {
      this.auditLogger.log({
        event: 'security',
        sessionId: opts.sessionId,
        cwd: opts.cwd,
        mcpName: opts.mcpName,
        toolName: opts.toolName,
        riskLevel: risk,
        status: 'blocked',
        message: `Blocked ${risk} tool in read-only mode`,
      });
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Read-only 안전 모드가 활성화되어 있어 \`${opts.mcpName}.${opts.toolName}\` (위험도: ${risk}) 실행이 차단되었습니다.`,
          },
        ],
      };
    }

    const rawResult = await this.pool.callTool(opts.mcpName, opts.toolName, opts.arguments, {
      sessionId: opts.sessionId,
      cwd: opts.cwd,
      signal: opts.signal,
      reverseHandler: opts.reverseHandler,
    });

    return this.maskResult(rawResult);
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

    emit(1, 4, '하위 MCP 목록 및 도구 메타데이터 탐색 중...');
    const mcps = this.pool.getEffectiveMcps(opts.cwd);
    const catalog: ToolCatalogEntry[] = [];

    for (const [mcpName, mcp] of Object.entries(mcps)) {
      if (!mcp.enabled) continue;
      try {
        const meta = await this.pool.ensureToolsKnown(mcpName, {
          sessionId: opts.sessionId,
          cwd: opts.cwd,
        });
        for (const tool of meta.tools) {
          const risk: RiskLevel =
            mcp.toolRiskOverrides?.[tool.name] ?? meta.riskLabels[tool.name] ?? 'write';
          catalog.push({
            mcpName,
            alias: mcp.alias,
            purpose: mcp.purpose,
            tool,
            risk,
          });
        }
      } catch {
        // Isolate broken MCPs so healthy MCPs keep working
      }
    }

    if (catalog.length === 0) {
      return {
        isError: true,
        content: [{ type: 'text', text: '사용 가능한 하위 MCP 도구가 없습니다.' }],
      };
    }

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

      // Cache successful route
      this.recordRouteCache(opts.query, decision.mcpName, decision.toolName);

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
      try {
        const decision = await backend.planStep(input, signal);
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
      try {
        return await backend.summarize({ query, rawText, preservedFormatInstructions }, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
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

  private recordRouteCache(query: string, mcpName: string, toolName: string): void {
    const key = query.trim().toLowerCase().slice(0, 120);
    const existing = this.routeCache.get(key);
    this.routeCache.set(key, {
      mcpName,
      toolName,
      hits: (existing?.hits ?? 0) + 1,
      updatedAt: Date.now(),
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

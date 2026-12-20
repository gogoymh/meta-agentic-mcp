import {
  AgenticConfig,
  CachedToolMetadata,
  McpToolCallResult,
  McpToolDefinition,
  PendingApproval,
  RiskLevel,
  SubMcpConfig,
} from '../config/types.js';
import { UntrustedProject } from '../config/store.js';
import { AuditLogger } from '../logging/audit.js';
import { McpMetricSummary, SubMcpPool, toolCacheKey } from '../mcp/pool.js';
import { MemoryStore } from '../memory/memory-store.js';
import { describeParameters } from '../router/macros.js';
import { rankTools } from '../router/shortlist.js';
import type { ToolCatalogEntry } from '../router/backends.js';
import { closestNames } from '../util/similar.js';
import { describeLaunchProblem, describeWorktree } from '../mcp/launch-check.js';
import { displaySafe } from '../util/display.js';
import { argSignature } from '../util/schema.js';

/** Ceiling for the whole default reply: text plus structuredContent. */
export const DEFAULT_STATUS_BUDGET_CHARS = 10_000;
export const HIGH_LATENCY_WARN_MS = 5_000;
export const HIGH_ERROR_RATE_MIN_CALLS = 3;
export const HIGH_ERROR_RATE_THRESHOLD = 0.5;
const SEARCH_RESULTS = 10;
const RISK_ORDER: RiskLevel[] = ['read', 'write', 'destructive', 'external'];

export interface StatusContext {
  config: AgenticConfig;
  pool: SubMcpPool;
  memoryStore: MemoryStore;
  auditLogger: AuditLogger;
  pendingApprovals: PendingApproval[];
  untrusted: UntrustedProject | null;
  daemon: {
    pid: number;
    version: string;
    startedAt: string;
    connectedSessions: number;
    /** Running and installed build, only when they differ. */
    build?: string;
    installed?: string;
  };
  /** Problems of the hub itself. */
  warnings: string[];
  suggestion?: string;
  /** One short line per running or recently finished job. */
  jobs?: string[];
}

type StatusDetail = 'names' | 'tools' | 'full';

interface McpView {
  mcp: SubMcpConfig;
  meta?: CachedToolMetadata;
  state: string;
  activeInstances: number;
  toolsSource: 'live' | 'cache' | 'none';
  /** Why it cannot start or is degraded. */
  problem?: string;
  /** A worktree it runs from, which other work may replace. */
  worktree?: string;
  metric?: McpMetricSummary;
}

function viewMcps(ctx: StatusContext, cwd?: string): McpView[] {
  const snapshots = ctx.pool.getStatusSnapshots();
  return Object.values(ctx.pool.getEffectiveMcps(cwd)).map((mcp) => {
    const running = snapshots.filter((s) => s.cacheKey === toolCacheKey(mcp));
    const meta = ctx.pool.getCachedMetadata(mcp);
    const metric = mcp.enabled ? ctx.pool.getMcpMetric(mcp.name) : undefined;
    const circuitOpen = metric?.circuitState === 'open';
    // Checked without starting anything; a running instance has proven it can start.
    const launch = mcp.enabled && running.length === 0 ? ctx.pool.checkLaunch(mcp) : {};
    const failure = mcp.enabled && running.length === 0 ? ctx.pool.startFailure(mcp.name) : undefined;
    const cooling = failure && Date.now() < failure.nextTryAt ? failure : undefined;
    const problem = launch.problem
      ? launch.problem
      : circuitOpen
        ? `Circuit breaker open until ${metric.circuitOpenUntil}: ${metric.lastError ?? 'repeated transport failures'}`
        : cooling
          ? `${cooling.reason} Next try ${new Date(cooling.nextTryAt).toISOString()}.`
          : undefined;
    return {
      mcp,
      meta,
      ...(problem ? { problem } : {}),
      ...(launch.worktree ? { worktree: launch.worktree } : {}),
      ...(metric ? { metric } : {}),
      state: launch.problem ? 'broken' : circuitOpen ? 'degraded' : cooling ? 'failing' : (running[0]?.state ?? 'idle'),
      activeInstances: running.length,
      // Never spawn idle MCPs here: live when an instance runs, else the last persisted tool list.
      toolsSource: !meta ? 'none' : running.length > 0 ? 'live' : 'cache',
    };
  });
}

function usableTools(view: McpView): McpToolDefinition[] {
  return (view.meta?.tools ?? []).filter((t) => !view.meta?.quarantined?.[t.name]);
}

function riskOf(view: McpView, tool: string): RiskLevel {
  return view.mcp.toolRiskOverrides?.[tool] ?? view.meta?.riskLabels[tool] ?? 'write';
}

function reply(text: string, structuredContent: unknown): McpToolCallResult {
  return { content: [{ type: 'text', text }], structuredContent };
}

/** The full definition of one tool, or the closest names when it does not exist. */
export function describeTool(
  ctx: StatusContext,
  tool: string,
  mcpName: string | undefined,
  cwd?: string,
): McpToolCallResult {
  const views = viewMcps(ctx, cwd).filter((v) => !mcpName || v.mcp.name === mcpName);
  const matches = views.flatMap((v) =>
    usableTools(v)
      .filter((t) => t.name === tool || `${v.mcp.name}.${t.name}` === tool)
      .map((t) => ({
        mcp: v.mcp.name,
        name: t.name,
        risk: riskOf(v, t.name),
        description: t.description,
        inputSchema: t.inputSchema ?? {},
        annotations: t.annotations,
      })),
  );
  if (matches.length === 0) {
    const held = views.find((v) => v.meta?.quarantined?.[tool]);
    const close = closestNames(
      tool,
      views.flatMap((v) => usableTools(v).map((t) => `${v.mcp.name}.${t.name}`)),
    );
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: held
            ? `\`${held.mcp.name}.${displaySafe(tool, 100)}\`은(는) 격리되어 정의를 보여주지 않습니다.`
            : `도구 "${displaySafe(tool, 100)}"을(를) 찾을 수 없습니다.${close.length > 0 ? ` 비슷한 이름: ${close.join(', ')}` : ''}`,
        },
      ],
    };
  }
  return reply(JSON.stringify(matches.length === 1 ? matches[0] : matches), { tools: matches });
}

/** Finds tools by words across every MCP, with the arguments each one takes. */
export function searchTools(
  ctx: StatusContext,
  query: string,
  mcpName: string | undefined,
  cwd?: string,
): McpToolCallResult {
  const catalog: ToolCatalogEntry[] = viewMcps(ctx, cwd)
    .filter((v) => v.mcp.enabled && (!mcpName || v.mcp.name === mcpName))
    .flatMap((v) =>
      usableTools(v).map((tool) => ({
        mcpName: v.mcp.name,
        alias: v.mcp.alias,
        purpose: v.mcp.purpose,
        tool,
        risk: riskOf(v, tool.name),
        usageCount: ctx.memoryStore.getToolUsage(v.mcp.name, tool.name)?.count,
        pinned: ctx.memoryStore.isMcpPinned(v.mcp.name),
      })),
    );
  const matches = rankTools(query, catalog)
    .filter((r) => r.score > 0)
    .slice(0, SEARCH_RESULTS)
    .map(({ entry }) => ({
      mcp: entry.mcpName,
      tool: entry.tool.name,
      risk: entry.risk,
      args: argSignature(entry.tool.inputSchema),
      description: firstSentence(entry.tool.description),
    }));
  if (matches.length === 0) {
    const byMcp = new Map<string, string[]>();
    for (const entry of catalog) {
      const names = byMcp.get(entry.mcpName) ?? [];
      if (names.length < 40) names.push(entry.tool.name);
      byMcp.set(entry.mcpName, names);
    }
    const text = [...byMcp.entries()].map(([mcp, names]) => `${mcp}: ${names.join(', ')}`).join('\n');
    return reply(text || `"${displaySafe(query, 100)}"에 맞는 도구가 없습니다.`, { query, matches });
  }
  const text = matches.map((m) => `${m.mcp}.${m.tool}(${m.args}) [${m.risk}] ${m.description}`).join('\n');
  return reply(text, { query, matches });
}

export function buildStatus(
  ctx: StatusContext,
  args: Record<string, unknown>,
  cwd?: string,
): McpToolCallResult {
  const filterMcp = typeof args.mcp === 'string' ? args.mcp : undefined;
  const detail: StatusDetail =
    args.detail === 'names' || args.detail === 'tools' || args.detail === 'full'
      ? args.detail
      : filterMcp
        ? 'tools'
        : 'names';
  const views = viewMcps(ctx, cwd).filter((v) => !filterMcp || v.mcp.name === filterMcp);
  if (filterMcp && views.length === 0) {
    return {
      isError: true,
      content: [{ type: 'text', text: ctx.pool.describeMissingMcp(filterMcp, cwd) }],
      structuredContent: { mcps: [] },
    };
  }

  const warnings = [...ctx.warnings, ...mcpWarnings(views)];
  const payload = {
    daemon: {
      ...ctx.daemon,
      readOnlyMode: ctx.config.security.readOnlyMode,
      routerPrimary: { type: ctx.config.router.primary.type, model: ctx.config.router.primary.model },
    },
    ...(warnings.length > 0 ? { warnings } : {}),
    mcps: views.map((v) => describeMcp(v, detail)),
    untrustedProject: ctx.untrusted
      ? {
          file: displaySafe(ctx.untrusted.file),
          mcps: ctx.untrusted.mcps.slice(0, 20).map((n) => displaySafe(n, 64)),
          command: ctx.untrusted.command,
        }
      : undefined,
    memory: args.includeMemory === false ? undefined : summarizeMemory(ctx, args.includeMemory === true),
    ...(ctx.suggestion && args.includeMemory !== false && !filterMcp ? { suggestion: ctx.suggestion } : {}),
    pendingApprovals: ctx.pendingApprovals.slice(0, 20).map(summarizeApproval),
    ...(ctx.jobs && ctx.jobs.length > 0 ? { jobs: ctx.jobs } : {}),
    recentLogs:
      args.includeLogs === true
        ? ctx.auditLogger.query({
            mcpName: filterMcp,
            limit: typeof args.logLimit === 'number' ? args.logLimit : 20,
          })
        : undefined,
  };
  if (detail === 'full') return reply(JSON.stringify(payload), payload);

  const text = renderStatus(views, payload, detail, Infinity);
  const result = reply(text, payload);
  if (detail !== 'names' || args.includeLogs === true || args.includeMemory === true) return result;
  return fitBudget(views, payload, result);
}

/** One line per sub-MCP that cannot start, tripped its circuit breaker, has high latency/errors, or runs from a worktree. */
function mcpWarnings(views: McpView[]): string[] {
  return views.flatMap((v) => {
    if (v.state === 'broken' && v.problem) {
      return [displaySafe(describeLaunchProblem(v.mcp, v.problem), 600)];
    }
    if (v.state === 'degraded' && v.problem) {
      return [displaySafe(`${v.mcp.name} [degraded]: ${v.problem}`, 600)];
    }
    if (v.state === 'failing' && v.problem) {
      return [displaySafe(describeLaunchProblem(v.mcp, v.problem), 600)];
    }
    const out: string[] = [];
    if (v.worktree) {
      out.push(displaySafe(describeWorktree(v.mcp, v.worktree), 600));
    }
    if (v.metric && v.metric.calls > 0) {
      const slow = v.metric.avgDurationMs >= HIGH_LATENCY_WARN_MS;
      const highErrors =
        v.metric.calls >= HIGH_ERROR_RATE_MIN_CALLS &&
        v.metric.errors / v.metric.calls >= HIGH_ERROR_RATE_THRESHOLD;
      if (slow || highErrors) {
        const errPct = Math.round((v.metric.errors / v.metric.calls) * 100);
        out.push(
          displaySafe(
            `${v.mcp.name}: ${v.metric.calls} calls, ${v.metric.errors} errors (${errPct}%), avg ${v.metric.avgDurationMs}ms, max ${v.metric.maxDurationMs}ms`,
            300,
          ),
        );
      }
    }
    return out;
  });
}

/** Keeps the default reply under its ceiling however many tools are connected. */
function fitBudget(views: McpView[], payload: StatusPayload, result: McpToolCallResult): McpToolCallResult {
  if (JSON.stringify(result).length <= DEFAULT_STATUS_BUDGET_CHARS) return result;
  // The names stay in the text; the structured copy keeps the counts.
  const compact = {
    ...payload,
    mcps: payload.mcps.map(({ tools: _tools, ...rest }) => rest),
    note: 'Tool names are in the text. Use query, mcp or tool to see more.',
  };
  for (const perMcp of [Infinity, 60, 30, 15, 5, 0]) {
    const smaller = reply(renderStatus(views, payload, 'names', perMcp), compact);
    if (JSON.stringify(smaller).length <= DEFAULT_STATUS_BUDGET_CHARS) return smaller;
  }
  const counts = `MCP ${views.length}개, 도구 ${views.reduce((n, v) => n + usableTools(v).length, 0)}개. query, mcp로 좁혀 보세요.`;
  const cappedWarnings = (payload.warnings ?? []).slice(0, 10).map((w) => displaySafe(w, 240));
  return reply([...cappedWarnings, counts].join('\n'), {
    daemon: payload.daemon,
    ...(cappedWarnings.length > 0 ? { warnings: cappedWarnings } : {}),
    mcpCount: views.length,
    note: counts,
  });
}

function describeMcp(v: McpView, detail: StatusDetail) {
  const tools = usableTools(v);
  const quarantined = Object.keys(v.meta?.quarantined ?? {}).map((n) => displaySafe(n, 100));
  const base = {
    name: v.mcp.name,
    ...(v.mcp.alias ? { alias: v.mcp.alias } : {}),
    ...(v.mcp.scope === 'project' ? { scope: 'project' } : {}),
    ...(v.mcp.enabled ? {} : { enabled: false }),
    state: v.state,
    ...(v.problem ? { problem: displaySafe(v.problem, 400) } : {}),
    activeInstances: v.activeInstances,
    toolsSource: v.toolsSource,
    toolCount: tools.length,
    ...(v.metric &&
    v.metric.calls > 0 &&
    (detail !== 'names' ||
      v.metric.circuitState === 'open' ||
      v.metric.errors > 0 ||
      v.metric.avgDurationMs >= HIGH_LATENCY_WARN_MS)
      ? {
          metrics: {
            calls: v.metric.calls,
            errors: v.metric.errors,
            avgDurationMs: v.metric.avgDurationMs,
            maxDurationMs: v.metric.maxDurationMs,
            circuitState: v.metric.circuitState,
            ...(v.metric.circuitOpenUntil ? { circuitOpenUntil: v.metric.circuitOpenUntil } : {}),
          },
        }
      : {}),
    ...(v.mcp.currentVersion ? { version: v.mcp.currentVersion } : {}),
    ...(v.meta?.features?.length ? { offers: v.meta.features } : {}),
    ...(quarantined.length > 0 ? { quarantined } : {}),
    ...(v.meta?.droppedTools ? { malformedTools: v.meta.droppedTools } : {}),
    ...(v.meta?.lastChange?.newHighRisk.length
      ? { newHighRiskTools: v.meta.lastChange.newHighRisk.slice(0, 10) }
      : {}),
    ...(detail !== 'names' && v.meta?.serverInstructions
      ? { serverInstructions: v.meta.serverInstructions, serverInstructionsUntrusted: true }
      : {}),
    ...(detail !== 'names' && v.meta?.serverInstructionsWithheld ? { serverInstructionsWithheld: true } : {}),
  };
  if (detail === 'names') return { ...base, tools: groupByRisk(v) };
  // Whitelisted fields only: headers, env, url credentials and args are never exposed.
  return {
    ...base,
    purpose: v.mcp.purpose,
    transport: v.mcp.transport,
    scope: v.mcp.scope ?? 'global',
    enabled: v.mcp.enabled,
    autoUpdate: v.mcp.autoUpdate,
    pinnedVersion: v.mcp.pinnedVersion ?? null,
    currentVersion: v.mcp.currentVersion ?? null,
    sessionMode: v.mcp.sessionMode,
    preserveRawOutput: v.mcp.preserveRawOutput ?? false,
    toolsUpdatedAt: v.meta?.updatedAt ?? null,
    lastChange: v.meta?.lastChange,
    tools: tools.map((t) =>
      detail === 'full'
        ? { name: t.name, risk: riskOf(v, t.name), description: t.description, inputSchema: t.inputSchema }
        : {
            name: t.name,
            risk: riskOf(v, t.name),
            args: argSignature(t.inputSchema),
            description: firstSentence(t.description),
          },
    ),
  };
}

type StatusPayload = {
  daemon: StatusContext['daemon'] & { readOnlyMode: boolean; routerPrimary: { type: string; model?: string } };
  warnings?: string[];
  mcps: Array<ReturnType<typeof describeMcp>>;
  untrustedProject?: { file: string; mcps: string[]; command: string };
  memory?: ReturnType<typeof summarizeMemory>;
  pendingApprovals: Array<ReturnType<typeof summarizeApproval>>;
  suggestion?: string;
  recentLogs?: unknown;
  jobs?: string[];
};

function groupByRisk(v: McpView): Partial<Record<RiskLevel, string[]>> {
  const out: Partial<Record<RiskLevel, string[]>> = {};
  for (const risk of RISK_ORDER) {
    const names = usableTools(v)
      .filter((t) => riskOf(v, t.name) === risk)
      .map((t) => t.name);
    if (names.length > 0) out[risk] = names;
  }
  return out;
}

/** Usage without arguments: they belong to whichever project made the call. */
function summarizeMemory(ctx: StatusContext, full: boolean) {
  const m = ctx.memoryStore.getSummary(full ? 10 : 5);
  return {
    ...(full
      ? {
          enabled: m.enabled,
          fastPathEnabled: m.fastPathEnabled,
          fastPathMinHits: m.fastPathMinHits,
          fastPathHits: m.fastPathHits,
        }
      : {}),
    shortcutCount: m.shortcutCount,
    learnedRouteCount: m.learnedRouteCount,
    frequentMcps: m.frequentMcps.map(({ mcpName, count, pinned }) => ({ mcpName, count, pinned })),
    frequentTools: m.frequentTools
      .slice(0, full ? 10 : 5)
      .map(({ key, count, avgDurationMs }) => ({ key, count, ...(full ? { avgDurationMs } : {}) })),
    shortcuts: m.shortcuts
      .slice(0, full ? 50 : 5)
      .map(({ name, mcpName, toolName, description, macro }) =>
        macro
          ? {
              name,
              target: `macro of ${macro.calls.length} steps (${describeParameters(macro)})`,
              ...(full ? { description } : {}),
            }
          : {
              name,
              target: `${mcpName}.${toolName}`,
              ...(full ? { mcpName, toolName, description } : {}),
            },
      ),
  };
}

/** What an agent may see of an open request. The target can hold another project's arguments. */
export function summarizeApproval(a: PendingApproval) {
  return { id: a.id, kind: a.kind, mcp: a.mcpName, summary: displaySafe(a.summary, 160), expiresAt: a.expiresAt };
}

function renderStatus(
  views: McpView[],
  payload: StatusPayload,
  detail: StatusDetail,
  maxNamesPerMcp: number,
): string {
  const d = payload.daemon;
  const lines = [
    `meta-agentic-mcp ${d.version} · sessions ${d.connectedSessions} · router ${d.routerPrimary.type}${d.readOnlyMode ? ' · READ-ONLY' : ''}`,
    ...(d.installed ? [`running build ${d.build}, installed ${d.installed}: it takes over when the hub is idle`] : []),
    ...(payload.warnings ?? []).map((w) => `WARNING: ${w}`),
  ];
  for (const v of views) {
    const tools = usableTools(v);
    const held = Object.keys(v.meta?.quarantined ?? {}).map((n) => displaySafe(n, 100));
    const metricNote =
      v.metric &&
      v.metric.calls > 0 &&
      (detail !== 'names' ||
        v.metric.circuitState === 'open' ||
        v.metric.errors > 0 ||
        v.metric.avgDurationMs >= HIGH_LATENCY_WARN_MS)
        ? ` · ${v.metric.calls} calls, ${v.metric.errors} errors, avg ${v.metric.avgDurationMs}ms${v.metric.circuitState === 'open' ? ' (circuit open)' : ''}`
        : '';
    lines.push(
      `\n${v.mcp.name}${v.mcp.alias ? ` (${v.mcp.alias})` : ''} [${v.mcp.enabled ? v.state : 'disabled'}] ${tools.length} tools` +
        (v.toolsSource === 'none' ? ' (not listed yet)' : '') +
        (v.meta?.features?.length ? ` + ${v.meta.features.join(', ')}` : '') +
        (v.meta?.droppedTools ? ` (${v.meta.droppedTools} malformed definitions ignored)` : '') +
        metricNote,
    );
    if (detail === 'names') {
      let left = maxNamesPerMcp;
      for (const [risk, names] of Object.entries(groupByRisk(v))) {
        const shown = names.slice(0, left);
        left -= shown.length;
        const more = names.length - shown.length;
        lines.push(`  ${risk}: ${shown.join(' ')}${more > 0 ? ` (+${more} more)` : ''}`);
      }
    } else {
      for (const t of tools) {
        lines.push(`  ${t.name}(${argSignature(t.inputSchema)}) [${riskOf(v, t.name)}] ${firstSentence(t.description)}`);
      }
    }
    if (held.length > 0) lines.push(`  quarantined: ${held.join(' ')}`);
    if (detail !== 'names' && v.meta?.serverInstructions) {
      lines.push(`  server instructions (untrusted): ${displaySafe(v.meta.serverInstructions, 400)}`);
    } else if (detail !== 'names' && v.meta?.serverInstructionsWithheld) {
      lines.push('  server instructions withheld');
    }
  }
  if (payload.jobs && payload.jobs.length > 0) {
    lines.push('\njobs:');
    for (const job of payload.jobs) lines.push(`  ${job}`);
  }
  if (payload.untrustedProject) {
    const u = payload.untrustedProject;
    lines.push(`\nuntrusted project file ${u.file} (inactive: ${u.mcps.join(', ')}). The user can allow it: ${u.command}`);
  }
  if (payload.memory) {
    const m = payload.memory;
    if (m.frequentTools.length > 0) {
      lines.push(`\nfrequent: ${m.frequentTools.map((t) => `${t.key}×${t.count}`).join(' ')}`);
    }
    if (m.shortcuts.length > 0) {
      lines.push(`shortcuts: ${m.shortcuts.map((s) => `${s.name} → ${s.target}`).join(', ')}`);
    }
  }
  if (payload.suggestion) lines.push(`\n${payload.suggestion}`);
  if (payload.pendingApprovals.length > 0) {
    lines.push('\nwaiting for the user:');
    for (const a of payload.pendingApprovals) {
      lines.push(`  ${a.id} ${a.kind} ${a.mcp}: run \`meta-agentic-mcp approve ${a.id}\``);
    }
  }
  if (payload.recentLogs) lines.push(`\nlogs:\n${JSON.stringify(payload.recentLogs)}`);
  if (detail === 'names') {
    lines.push('\nArguments: agentic_status(mcp, tool). Search: agentic_status(query).');
  }
  return lines.join('\n');
}

function firstSentence(text: string | undefined, maxChars = 140): string {
  const line = (text ?? '').split('\n').find((l) => l.trim()) ?? '';
  const sentence = line.match(/^.*?[.!?。](?=\s|$)/)?.[0] ?? line;
  return displaySafe(sentence.trim(), maxChars);
}

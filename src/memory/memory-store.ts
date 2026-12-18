import fs from 'node:fs';
import path from 'node:path';
import {
  FeatureShortcutMemory,
  MacroDefinition,
  McpUsageMemory,
  MemoryConfig,
  MemoryStoreData,
  RouteMemoryEntry,
  ToolUsageMemory,
} from '../config/types.js';
import { atomicWriteFile } from '../config/store.js';
import { withFileLock } from '../util/file-lock.js';
import { SecretStore } from '../config/secrets.js';

export interface FastPathMatch {
  source: 'shortcut' | 'learned_route';
  key: string;
  mcpName: string;
  toolName: string;
  arguments: Record<string, unknown>;
  score: number;
  hits: number;
  schemaHash?: string;
}

export interface RouteHint {
  mcpName: string;
  toolName: string;
  arguments?: Record<string, unknown>;
  /** Shown to the planner. These arguments belong to a different request. */
  note: string;
}

export interface SaveShortcutInput {
  name: string;
  mcpName: string;
  toolName: string;
  arguments?: Record<string, unknown>;
  triggers?: string[];
  macro?: MacroDefinition;
  description?: string;
  cwd?: string;
}

export interface MemorySummary {
  enabled: boolean;
  fastPathEnabled: boolean;
  fastPathMinHits: number;
  fastPathHits: number;
  shortcutCount: number;
  learnedRouteCount: number;
  frequentMcps: McpUsageMemory[];
  frequentTools: ToolUsageMemory[];
  shortcuts: FeatureShortcutMemory[];
}

const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  enabled: true,
  fastPathEnabled: true,
  fastPathMinHits: 2,
  similarityThreshold: 0.75,
  maxLearnedRoutes: 200,
  maxToolStats: 500,
};

/** Usage statistics are written at most this often. */
const FLUSH_INTERVAL_MS = 1_000;
const MAX_STORED_ARGS_CHARS = 2_000;
const MAX_STORED_STRING_CHARS = 200;
/** Larger arguments are content, not a habit worth replaying. */
const MAX_ROUTE_ARGS_CHARS = 4_000;

/** A short version of the arguments for the statistics; never used to make a call. */
function capArguments(args: Record<string, unknown>): Record<string, unknown> {
  const size = (v: unknown) => JSON.stringify(v)?.length ?? 0;
  if (size(args) <= MAX_STORED_ARGS_CHARS) return args;
  const out: Record<string, unknown> = {};
  let used = 2;
  for (const [key, value] of Object.entries(args)) {
    const kept =
      typeof value === 'string' && value.length > MAX_STORED_STRING_CHARS
        ? `${value.slice(0, MAX_STORED_STRING_CHARS)}… (${value.length} chars)`
        : size(value) > MAX_STORED_STRING_CHARS * 2
          ? `(${size(value)} chars)`
          : value;
    const cost = key.length + size(kept) + 4;
    if (used + cost > MAX_STORED_ARGS_CHARS) break;
    used += cost;
    out[key] = kept;
  }
  return out;
}

function createEmptyData(): MemoryStoreData {
  return {
    version: 1,
    fastPathHits: 0,
    mcps: {},
    tools: {},
    routes: {},
    shortcuts: {},
  };
}

export function normalizeQueryKey(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 160);
}

export function tokenizeForMemory(text: string): string[] {
  const raw = text
    .toLowerCase()
    .split(/[^a-z0-9가-힣_-]+/)
    .filter((t) => t.length >= 2);
  return Array.from(new Set(raw));
}

/** Query plus context. Each part is bounded; a different context is a different route. */
export function routeStorageKey(query: string, context?: string): string {
  const q = normalizeQueryKey(query);
  if (!context?.trim()) return q;
  const c = normalizeQueryKey(context);
  return c ? `${q}\n${c}` : q;
}

/**
 * The text after an exact shortcut name or trigger. Empty is fine. Anything that is not
 * `key=value` (quotes optional) means this is not the shortcut itself.
 */
export function parseKeyValueTail(rest: string): Record<string, string> | null {
  const text = rest.trim();
  if (!text) return {};
  const re = /([A-Za-z_][\w-]*)=(?:"([^"]*)"|'([^']*)'|(\S+))/g;
  const out: Record<string, string> = {};
  let last = 0;
  let matched = false;
  let found: RegExpExecArray | null;
  while ((found = re.exec(text))) {
    if (text.slice(last, found.index).trim()) return null;
    out[found[1]] = found[2] ?? found[3] ?? found[4] ?? '';
    last = found.index + found[0].length;
    matched = true;
  }
  if (!matched || text.slice(last).trim()) return null;
  return out;
}

function argumentLeaves(value: unknown, out: string[] = []): string[] {
  if (value === null || value === undefined) return out;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    if (String(value).length > 0) out.push(String(value));
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) argumentLeaves(item, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) argumentLeaves(item, out);
  }
  return out;
}

/** True when every stored value appears as its own token in the query or the context. */
export function argumentsLiterallyPresent(
  args: Record<string, unknown> | undefined,
  query: string,
  context?: string,
): boolean {
  const hay = `${query}\n${context ?? ''}`;
  for (const leaf of argumentLeaves(args)) {
    if (leaf === '[REDACTED]') return false;
    const escaped = leaf.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu');
    if (!re.test(hay)) return false;
  }
  return true;
}

function routeExecutable(route: RouteMemoryEntry): boolean {
  return (
    route.risk === 'read' &&
    route.singleStep === true &&
    route.finished === true &&
    Boolean(route.schemaHash) &&
    route.masked !== true
  );
}

function jaccardSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export class MemoryStore {
  public readonly filePath: string;
  private readonly secretStore: SecretStore;
  private config: MemoryConfig;
  private data: MemoryStoreData;
  private flushTimer: NodeJS.Timeout | null = null;
  private writeError: string | undefined;

  constructor(opts: {
    cacheDir: string;
    secretStore: SecretStore;
    config?: Partial<MemoryConfig>;
  }) {
    this.filePath = path.join(opts.cacheDir, 'memory.json');
    this.secretStore = opts.secretStore;
    this.config = { ...DEFAULT_MEMORY_CONFIG, ...(opts.config ?? {}) };
    this.data = this.loadFromDisk();
  }

  public updateConfig(config?: Partial<MemoryConfig>): void {
    this.config = { ...DEFAULT_MEMORY_CONFIG, ...(config ?? {}) };
  }

  /** Takes over what another process saved. Statistics of the last second may be lost. */
  public reload(): void {
    this.cancelFlush();
    this.data = this.loadFromDisk();
  }

  /** Writes pending statistics now. */
  public flush(): void {
    if (!this.flushTimer) return;
    this.cancelFlush();
    this.write(() => {});
  }

  public getWriteError(): string | undefined {
    return this.writeError;
  }

  private cancelFlush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  /** For statistics: a burst of calls becomes one write in the background. */
  private saveSoon(): void {
    this.flushTimer ??= setTimeout(() => this.flush(), FLUSH_INTERVAL_MS).unref();
  }

  /** Applies a change the user asked for and writes it at once. */
  private saveNow(change: () => void): void {
    this.cancelFlush();
    this.write(change, true);
  }

  /**
   * Shortcuts and pins on disk may be newer than ours (the CLI writes the same file), statistics
   * are ours. Both are brought together under a lock.
   */
  private write(change: () => void, rethrow = false): void {
    let changed = false;
    try {
      withFileLock(`${this.filePath}.lock`, () => {
        const saved = this.readSaved();
        if (saved) this.adoptSaved(saved);
        change();
        changed = true;
        atomicWriteFile(this.filePath, JSON.stringify(this.data, null, 2) + '\n', 0o600);
      });
      this.writeError = undefined;
    } catch (err) {
      this.writeError = err instanceof Error ? err.message : String(err);
      if (!changed) change();
      if (rethrow) throw new Error(`Could not write ${this.filePath}: ${this.writeError}`);
    }
  }

  private adoptSaved(saved: MemoryStoreData): void {
    this.data.shortcuts = Object.fromEntries(
      Object.entries(saved.shortcuts).map(([name, theirs]) => {
        const ours = this.data.shortcuts[name];
        return [name, ours && ours.hits > theirs.hits ? { ...theirs, hits: ours.hits, lastUsedAt: ours.lastUsedAt } : theirs];
      }),
    );
    for (const [name, theirs] of Object.entries(saved.mcps)) {
      const ours = this.data.mcps[name];
      if (ours) ours.pinned = theirs.pinned;
      else if (theirs.pinned) this.data.mcps[name] = theirs;
    }
  }

  public getConfig(): MemoryConfig {
    return { ...this.config };
  }

  public getFastPathHits(): number {
    return this.data.fastPathHits;
  }

  public getRouteCount(): number {
    return Object.keys(this.data.routes).length;
  }

  public getMcpUsage(mcpName: string): McpUsageMemory | undefined {
    return this.data.mcps[mcpName];
  }

  public getToolUsage(mcpName: string, toolName: string): ToolUsageMemory | undefined {
    return this.data.tools[`${mcpName}.${toolName}`];
  }

  public isMcpPinned(mcpName: string): boolean {
    return Boolean(this.data.mcps[mcpName]?.pinned);
  }

  public pinMcp(mcpName: string, pinned: boolean): McpUsageMemory {
    this.saveNow(() => {
      const unused = { mcpName, count: 0, lastUsedAt: new Date().toISOString(), avgDurationMs: 0 };
      this.data.mcps[mcpName] = { ...(this.data.mcps[mcpName] ?? unused), pinned };
    });
    return this.data.mcps[mcpName];
  }

  public recordToolUsage(
    mcpName: string,
    toolName: string,
    opts?: { durationMs?: number; args?: Record<string, unknown> },
  ): void {
    if (!this.config.enabled) return;
    const now = new Date().toISOString();
    const duration = Math.max(0, opts?.durationMs ?? 0);

    // Update MCP frequency stats
    const prevMcp = this.data.mcps[mcpName];
    if (prevMcp) {
      const nextCount = prevMcp.count + 1;
      prevMcp.avgDurationMs = Math.round(
        (prevMcp.avgDurationMs * prevMcp.count + duration) / nextCount,
      );
      prevMcp.count = nextCount;
      prevMcp.lastUsedAt = now;
    } else {
      this.data.mcps[mcpName] = {
        mcpName,
        count: 1,
        pinned: false,
        lastUsedAt: now,
        avgDurationMs: Math.round(duration),
      };
    }

    // Update tool frequency stats
    const toolKey = `${mcpName}.${toolName}`;
    const maskedArgs = opts?.args ? capArguments(this.maskObject(opts.args)) : undefined;
    const prevTool = this.data.tools[toolKey];
    if (prevTool) {
      const nextCount = prevTool.count + 1;
      prevTool.avgDurationMs = Math.round(
        (prevTool.avgDurationMs * prevTool.count + duration) / nextCount,
      );
      prevTool.count = nextCount;
      prevTool.lastUsedAt = now;
      if (maskedArgs) prevTool.lastArgs = maskedArgs;
    } else {
      this.data.tools[toolKey] = {
        key: toolKey,
        mcpName,
        toolName,
        count: 1,
        lastUsedAt: now,
        avgDurationMs: Math.round(duration),
        lastArgs: maskedArgs,
      };
    }

    this.pruneToolsIfNeeded();
    this.saveSoon();
  }

  public recordLearnedRoute(
    query: string,
    mcpName: string,
    toolName: string,
    opts?: {
      args?: Record<string, unknown>;
      backendKey?: string;
      cwd?: string;
      context?: string;
      risk?: RouteMemoryEntry['risk'];
      singleStep?: boolean;
      finished?: boolean;
      schemaHash?: string;
    },
  ): RouteMemoryEntry | null {
    if (!this.config.enabled) return null;
    // A shortened argument would be replayed as if it were the real one.
    if (opts?.args && JSON.stringify(opts.args).length > MAX_ROUTE_ARGS_CHARS) return null;
    const maskedQuery = this.secretStore.maskText(query);
    const maskedContext = opts?.context ? this.secretStore.maskText(opts.context) : undefined;
    const key = routeStorageKey(maskedQuery, maskedContext);
    if (!normalizeQueryKey(maskedQuery)) return null;

    const now = new Date().toISOString();
    const maskedArgs = opts?.args ? this.maskObject(opts.args) : undefined;
    const masked =
      maskedArgs !== undefined &&
      (JSON.stringify(maskedArgs) !== JSON.stringify(opts?.args) ||
        !argumentsLiterallyPresent(maskedArgs, maskedQuery, maskedContext) &&
          argumentLeaves(maskedArgs).includes('[REDACTED]'));
    const existing = this.data.routes[key];

    // If the same query routed to the same mcp.tool, increment hits; otherwise reset to 1
    const sameTarget =
      existing && existing.mcpName === mcpName && existing.toolName === toolName;
    const sameBackend = !opts?.backendKey || !existing?.lastBackend || existing.lastBackend === opts.backendKey;

    const entry: RouteMemoryEntry = {
      key,
      tokens: tokenizeForMemory(maskedQuery),
      mcpName,
      toolName,
      defaultArgs: maskedArgs ?? existing?.defaultArgs,
      hits: sameTarget && sameBackend ? existing.hits + 1 : 1,
      lastBackend: opts?.backendKey ?? existing?.lastBackend,
      cwd: opts?.cwd ?? existing?.cwd,
      lastUsedAt: now,
      ...(opts?.risk ? { risk: opts.risk } : {}),
      ...(opts?.singleStep !== undefined ? { singleStep: opts.singleStep } : {}),
      ...(opts?.finished !== undefined ? { finished: opts.finished } : {}),
      ...(opts?.schemaHash ? { schemaHash: opts.schemaHash } : {}),
      ...(masked ? { masked: true } : {}),
    };

    this.data.routes[key] = entry;
    this.pruneRoutesIfNeeded();
    this.saveSoon();
    return entry;
  }

  public recordFastPathHit(source: 'shortcut' | 'learned_route', key: string): void {
    if (!this.config.enabled) return;
    const now = new Date().toISOString();
    this.data.fastPathHits += 1;
    if (source === 'shortcut') {
      const sc = this.data.shortcuts[key];
      if (sc) {
        sc.hits += 1;
        sc.lastUsedAt = now;
      }
    } else {
      const route = this.data.routes[key];
      if (route) {
        route.hits += 1;
        route.lastUsedAt = now;
      }
    }
    this.saveSoon();
  }

  public matchFastPath(
    query: string,
    opts?: { backendKey?: string; cwd?: string; context?: string },
  ): FastPathMatch | null {
    if (!this.config.enabled || !this.config.fastPathEnabled) return null;
    const normalized = normalizeQueryKey(this.secretStore.maskText(query));
    if (!normalized) return null;

    // A shortcut runs only when the query is exactly its name or a trigger, plus optional key=value.
    for (const sc of Object.values(this.data.shortcuts)) {
      if (sc.macro) continue;
      if (sc.cwd && opts?.cwd && sc.cwd !== opts.cwd) continue;
      const names = [sc.name, ...sc.triggers].map((name) => normalizeQueryKey(name)).filter(Boolean);
      for (const name of names) {
        if (normalized !== name && !normalized.startsWith(`${name} `)) continue;
        const rest = normalized === name ? '' : normalized.slice(name.length + 1);
        const extra = parseKeyValueTail(rest);
        if (!extra) continue;
        return {
          source: 'shortcut',
          key: sc.name,
          mcpName: sc.mcpName,
          toolName: sc.toolName,
          arguments: { ...sc.arguments, ...extra },
          score: 1,
          hits: sc.hits,
        };
      }
    }

    // A learned route runs with no model only when every recorded fact still holds.
    // Entries written by an older build omit those facts and never run.
    const minHits = Math.max(1, this.config.fastPathMinHits);
    const key = routeStorageKey(normalized, opts?.context ? this.secretStore.maskText(opts.context) : undefined);
    const exact = this.data.routes[key];
    if (
      exact &&
      exact.hits >= minHits &&
      routeExecutable(exact) &&
      argumentsLiterallyPresent(exact.defaultArgs, query, opts?.context) &&
      (!exact.cwd || !opts?.cwd || exact.cwd === opts.cwd) &&
      (!opts?.backendKey || !exact.lastBackend || exact.lastBackend === opts.backendKey)
    ) {
      return {
        source: 'learned_route',
        key: exact.key,
        mcpName: exact.mcpName,
        toolName: exact.toolName,
        arguments: { ...(exact.defaultArgs ?? {}) },
        score: 1,
        hits: exact.hits,
        schemaHash: exact.schemaHash,
      };
    }
    return null;
  }

  /**
   * Similar routes and shortcuts that must not run by themselves. The planner may look at them.
   * Their arguments are from another request.
   */
  public findRouteHints(query: string, context?: string, cwd?: string): RouteHint[] {
    if (!this.config.enabled) return [];
    const normalized = normalizeQueryKey(this.secretStore.maskText(query));
    if (!normalized) return [];
    const queryTokens = tokenizeForMemory(normalized);
    const hints: RouteHint[] = [];
    const seen = new Set<string>();
    const push = (hint: RouteHint) => {
      const id = `${hint.mcpName}.${hint.toolName}`;
      if (seen.has(id) || hints.length >= 5) return;
      seen.add(id);
      hints.push(hint);
    };

    for (const sc of Object.values(this.data.shortcuts)) {
      if (sc.macro) continue;
      if (sc.cwd && cwd && sc.cwd !== cwd) continue;
      const names = [sc.name, ...sc.triggers].map((name) => normalizeQueryKey(name)).filter(Boolean);
      const exact = names.some((name) => {
        if (normalized !== name && !normalized.startsWith(`${name} `)) return false;
        const rest = normalized === name ? '' : normalized.slice(name.length + 1);
        return parseKeyValueTail(rest) !== null;
      });
      if (exact) continue;
      const loose = names.some((name) => {
        if (!name) return false;
        if (normalized.includes(name)) return true;
        return jaccardSimilarity(queryTokens, tokenizeForMemory(name)) >= this.config.similarityThreshold;
      });
      if (loose) {
        push({
          mcpName: sc.mcpName,
          toolName: sc.toolName,
          arguments: sc.arguments,
          note: 'arguments from another request',
        });
      }
    }

    const exactKey = routeStorageKey(normalized, context ? this.secretStore.maskText(context) : undefined);
    for (const route of Object.values(this.data.routes)) {
      if (route.cwd && cwd && route.cwd !== cwd) continue;
      const sim = jaccardSimilarity(queryTokens, route.tokens);
      const close = route.key === exactKey || sim >= this.config.similarityThreshold;
      if (!close) continue;
      if (
        route.key === exactKey &&
        routeExecutable(route) &&
        argumentsLiterallyPresent(route.defaultArgs, query, context)
      ) {
        continue;
      }
      push({
        mcpName: route.mcpName,
        toolName: route.toolName,
        arguments: route.defaultArgs,
        note:
          route.singleStep === false
            ? 'arguments from another request; that request used more than one tool'
            : 'arguments from another request',
      });
    }
    return hints;
  }

  public invalidateRoute(routeKey: string): void {
    if (this.data.routes[routeKey]) {
      delete this.data.routes[routeKey];
      this.saveSoon();
    }
  }

  public invalidateMcp(mcpName: string): void {
    let changed = false;
    for (const [k, route] of Object.entries(this.data.routes)) {
      if (route.mcpName === mcpName) {
        delete this.data.routes[k];
        changed = true;
      }
    }
    if (changed) {
      this.saveSoon();
    }
  }

  public saveShortcut(input: SaveShortcutInput): FeatureShortcutMemory {
    const name = input.name.trim();
    if (!name) {
      throw new Error('Shortcut name is required');
    }
    const now = new Date().toISOString();
    const maskedTriggers = (input.triggers ?? [])
      .map((t) => this.secretStore.maskText(t.trim()))
      .filter(Boolean);
    this.saveNow(() => {
      const existing = this.data.shortcuts[name];
      this.data.shortcuts[name] = {
        name,
        mcpName: input.mcpName,
        toolName: input.toolName,
        arguments: this.maskObject(input.arguments ?? {}),
        triggers: maskedTriggers,
        ...(input.macro ? { macro: input.macro } : {}),
        description: input.description ? this.secretStore.maskText(input.description) : undefined,
        cwd: input.cwd,
        hits: existing?.hits ?? 0,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        lastUsedAt: existing?.lastUsedAt,
      };
    });
    return this.data.shortcuts[name];
  }

  public getShortcut(name: string): FeatureShortcutMemory | undefined {
    return this.data.shortcuts[name.trim()];
  }

  public removeShortcut(name: string): boolean {
    const key = name.trim();
    let removed = false;
    this.saveNow(() => {
      removed = Object.hasOwn(this.data.shortcuts, key);
      delete this.data.shortcuts[key];
    });
    return removed;
  }

  public listShortcuts(): FeatureShortcutMemory[] {
    return Object.values(this.data.shortcuts).sort((a, b) => {
      if (b.hits !== a.hits) return b.hits - a.hits;
      return a.name.localeCompare(b.name);
    });
  }

  public getTopMcps(limit = 10): McpUsageMemory[] {
    return Object.values(this.data.mcps)
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        if (b.count !== a.count) return b.count - a.count;
        return b.lastUsedAt.localeCompare(a.lastUsedAt);
      })
      .slice(0, limit);
  }

  public getTopTools(limit = 15): ToolUsageMemory[] {
    return Object.values(this.data.tools)
      .sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count;
        return b.lastUsedAt.localeCompare(a.lastUsedAt);
      })
      .slice(0, limit);
  }

  public listRoutes(limit = 50): RouteMemoryEntry[] {
    return Object.values(this.data.routes)
      .sort((a, b) => {
        if (b.hits !== a.hits) return b.hits - a.hits;
        return b.lastUsedAt.localeCompare(a.lastUsedAt);
      })
      .slice(0, limit);
  }

  public getSummary(limit = 10): MemorySummary {
    return {
      enabled: this.config.enabled,
      fastPathEnabled: this.config.fastPathEnabled,
      fastPathMinHits: this.config.fastPathMinHits,
      fastPathHits: this.data.fastPathHits,
      shortcutCount: Object.keys(this.data.shortcuts).length,
      learnedRouteCount: Object.keys(this.data.routes).length,
      frequentMcps: this.getTopMcps(limit),
      frequentTools: this.getTopTools(limit),
      shortcuts: this.listShortcuts(),
    };
  }

  public clear(opts?: { includeShortcuts?: boolean; routesOnly?: boolean }): void {
    this.saveNow(() => {
      if (opts?.routesOnly) this.data.routes = {};
      else {
        this.data = { ...createEmptyData(), shortcuts: opts?.includeShortcuts ? {} : this.data.shortcuts };
      }
    });
  }

  private maskObject(obj: Record<string, unknown>): Record<string, unknown> {
    const masked = this.secretStore.maskUnknown(obj);
    return masked && typeof masked === 'object' && !Array.isArray(masked)
      ? (masked as Record<string, unknown>)
      : {};
  }

  private pruneRoutesIfNeeded(): void {
    const entries = Object.values(this.data.routes);
    if (entries.length <= this.config.maxLearnedRoutes) return;
    entries.sort((a, b) => {
      if (b.hits !== a.hits) return b.hits - a.hits;
      return b.lastUsedAt.localeCompare(a.lastUsedAt);
    });
    const keep = entries.slice(0, this.config.maxLearnedRoutes);
    this.data.routes = Object.fromEntries(keep.map((e) => [e.key, e]));
  }

  private pruneToolsIfNeeded(): void {
    const entries = Object.values(this.data.tools);
    if (entries.length <= this.config.maxToolStats) return;
    entries.sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return b.lastUsedAt.localeCompare(a.lastUsedAt);
    });
    const keep = entries.slice(0, this.config.maxToolStats);
    this.data.tools = Object.fromEntries(keep.map((e) => [e.key, e]));
  }

  private loadFromDisk(): MemoryStoreData {
    const saved = this.readSaved();
    if (saved) return saved;
    try {
      // Unreadable: the next write would replace the only copy of the user's shortcuts.
      fs.copyFileSync(this.filePath, `${this.filePath}.broken`);
    } catch {
      // there is no file yet
    }
    return createEmptyData();
  }

  private readSaved(): MemoryStoreData | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<MemoryStoreData>;
      return {
        version: parsed.version ?? 1,
        fastPathHits: typeof parsed.fastPathHits === 'number' ? parsed.fastPathHits : 0,
        mcps: parsed.mcps ?? {},
        tools: parsed.tools ?? {},
        routes: Object.fromEntries(
          Object.entries(parsed.routes ?? {}).map(([key, route]) => [
            key,
            // Keys written while the retired default model was part of them must keep matching.
            { ...route, lastBackend: route.lastBackend?.replace(/:claude-3-5-haiku-latest$/, ':') },
          ]),
        ),
        shortcuts: parsed.shortcuts ?? {},
      };
    } catch {
      return undefined;
    }
  }
}

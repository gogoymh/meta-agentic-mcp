import {
  McpContentBlock,
  McpToolCallResult,
  McpToolDefinition,
  ReverseRequestHandler,
} from '../config/types.js';

export interface ProgressUpdate {
  progress: number;
  total?: number;
  message?: string;
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** Without progress reports the request may take this long; every report starts it again. */
  timeoutMs?: number;
  /** Upper limit however much progress is reported. */
  maxDurationMs?: number;
  onProgress?: (update: ProgressUpdate) => void;
  /**
   * When the short timeout fires and the server is still connected, keep the call and tell the
   * hub. The returned signal replaces the caller's signal (a job with a cwd outlives the session).
   */
  promoteOnShortTimeout?: boolean;
  onPromote?: () => AbortSignal | undefined;
}

export const DEFAULT_MAX_CALL_DURATION_MS = 30 * 60 * 1000;

/** Reads the parameters of `notifications/progress`; undefined when they make no sense. */
export function parseProgress(params: unknown): (ProgressUpdate & { token: string }) | undefined {
  const p = params as { progressToken?: unknown; progress?: unknown; total?: unknown; message?: unknown } | undefined;
  if (p?.progressToken === undefined || typeof p.progress !== 'number' || !Number.isFinite(p.progress)) return undefined;
  return {
    token: String(p.progressToken),
    progress: p.progress,
    total: typeof p.total === 'number' && p.total > 0 ? p.total : undefined,
    message: typeof p.message === 'string' ? p.message : undefined,
  };
}

/** A timeout that progress restarts and a person's answer pauses, inside an overall limit. */
export class CallTimer {
  private timer: NodeJS.Timeout | undefined;
  private deadline: number;
  private pausedAt: number | undefined;
  private stopped = false;
  /** After a short timeout is promoted, only the overall limit remains. */
  private pinned = false;

  constructor(
    private readonly timeoutMs: number,
    private readonly maxDurationMs: number,
    private readonly onTimeout: (reason: string) => void,
  ) {
    this.maxDurationMs = Math.max(timeoutMs, maxDurationMs);
    this.deadline = Date.now() + this.maxDurationMs;
    this.restart();
  }

  public restart(): void {
    if (this.stopped || this.pausedAt !== undefined) return;
    clearTimeout(this.timer);
    const left = this.deadline - Date.now();
    const [delay, reason] = this.pinned
      ? [Math.max(0, left), `timed out: the limit of ${this.maxDurationMs}ms for one call is reached`]
      : left <= this.timeoutMs && this.maxDurationMs > this.timeoutMs
        ? [Math.max(0, left), `timed out: the limit of ${this.maxDurationMs}ms for one call is reached`]
        : [this.timeoutMs, `timed out after ${this.timeoutMs}ms`];
    this.timer = setTimeout(() => this.onTimeout(reason), delay);
    this.timer.unref();
  }

  /** The short timeout already fired. Further waits end at the original overall limit. */
  public pinToDeadline(): void {
    this.pinned = true;
    this.restart();
  }

  /** The time until `resume` does not count. */
  public pause(): void {
    clearTimeout(this.timer);
    this.pausedAt ??= Date.now();
  }

  public resume(): void {
    if (this.pausedAt === undefined) return;
    this.deadline += Date.now() - this.pausedAt;
    this.pausedAt = undefined;
    this.restart();
  }

  public stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}

export interface ToolCallOptions extends RequestOptions {
  reverseHandler?: ReverseRequestHandler;
  /**
   * Runs after the client had to open a new server session in the middle of a call and before the
   * call is sent to it. The server may offer different tools now, so this may throw to stop the call.
   */
  revalidate?: () => Promise<void>;
}

export type McpFeature = 'resources' | 'prompts';

export interface SubMcpClient {
  readonly mcpName: string;
  readonly transport: 'stdio' | 'http' | 'openapi';
  readonly pid?: number;
  isConnected(): boolean;
  connect(timeoutMs?: number): Promise<void>;
  listTools(timeoutMs?: number): Promise<McpToolDefinition[]>;
  callTool(
    toolName: string,
    args: Record<string, unknown>,
    options?: ToolCallOptions,
  ): Promise<McpToolCallResult>;
  /** Optional server features declared in the initialize response. */
  getFeatures(): McpFeature[];
  /** Every page of a `*\/list` method. */
  listAll<T extends object>(method: string, key: string, options?: RequestOptions): Promise<T[]>;
  /** A read-only protocol request such as `resources/read` or `prompts/get`. */
  request(method: string, params: Record<string, unknown>, options?: RequestOptions): Promise<unknown>;
  ping(timeoutMs?: number): Promise<boolean>;
  close(): Promise<void>;
  getDebugLogs(): string[];
  /** Entries of the last tools/list reply that were no usable definitions. */
  getDroppedToolCount(): number;
  /** `instructions` from the server's initialize result, at most 2000 characters. */
  getInstructions(): string;
  onClose(listener: () => void): void;
  /** The server announced that its tool list changed. */
  onToolsListChanged(listener: () => void): void;
}

/** A JSON-RPC error returned by a sub-MCP. Keeps the code, so callers need not parse text. */
export class McpRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
  ) {
    super(`MCP error (${code}): ${message}`);
  }
}

export function parseFeatures(initializeResult: unknown): McpFeature[] {
  const caps = (initializeResult as { capabilities?: Record<string, unknown> } | undefined)?.capabilities;
  return (['resources', 'prompts'] as const).filter((f) => Boolean(caps?.[f]));
}

/** The server's initialize instructions, bounded. Poison is decided by the pool, not here. */
export function parseServerInstructions(initializeResult: unknown): string {
  const text = (initializeResult as { instructions?: unknown } | undefined)?.instructions;
  return typeof text === 'string' ? text.slice(0, 2000) : '';
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * Makes a tools/call reply safe to work with. Malformed blocks are dropped and the reply says so;
 * the rest is kept, because the call did run.
 */
export function normalizeToolResult(raw: unknown): McpToolCallResult {
  const res = isObject(raw) ? raw : {};
  const blocks = Array.isArray(res.content) ? res.content : res.content === undefined ? [] : [res.content];
  const content: McpContentBlock[] = [];
  let dropped = 0;
  for (const block of blocks) {
    const type = isObject(block) ? (block.type ?? (typeof block.text === 'string' ? 'text' : undefined)) : undefined;
    if (typeof block === 'string') content.push({ type: 'text', text: block });
    else if (typeof type !== 'string' || (type === 'text' && typeof (block as McpContentBlock).text !== 'string')) {
      dropped += 1;
    } else if ((block as McpContentBlock).type === type) content.push(block as McpContentBlock);
    else content.push({ ...(block as McpContentBlock), type });
  }
  if (dropped > 0) {
    content.push({ type: 'text', text: `[meta-agentic-mcp: dropped ${dropped} malformed content block(s) from this reply]` });
  }
  return {
    content,
    structuredContent: res.structuredContent,
    isError: typeof res.isError === 'boolean' ? res.isError : undefined,
    _meta:
      dropped > 0
        ? { ...(isObject(res._meta) ? res._meta : {}), droppedContentBlocks: dropped }
        : isObject(res._meta)
          ? res._meta
          : undefined,
  };
}

/** Keeps the usable tool definitions of a tools/list reply. */
export function normalizeTools(raw: unknown[]): { tools: McpToolDefinition[]; dropped: number } {
  const tools = raw.flatMap((entry): McpToolDefinition[] => {
    if (!isObject(entry) || typeof entry.name !== 'string' || !entry.name) return [];
    const tool = { ...entry } as unknown as McpToolDefinition & Record<string, unknown>;
    if (tool.description !== undefined && typeof tool.description !== 'string') delete tool.description;
    if (tool.inputSchema !== undefined && !isObject(tool.inputSchema)) delete tool.inputSchema;
    if (tool.annotations !== undefined && !isObject(tool.annotations)) delete tool.annotations;
    return [tool];
  });
  return { tools, dropped: raw.length - tools.length };
}

const MAX_PAGES = 100;

/**
 * Follows `nextCursor` until the list ends. A server that repeats a cursor or never stops
 * cannot hold the client: pages are capped and duplicate entries dropped.
 */
export async function collectPages<T extends object>(
  fetchPage: (params: Record<string, unknown>) => Promise<unknown>,
  key: string,
): Promise<T[]> {
  const items = new Map<string, T>();
  const seenCursors = new Set<string>();
  let params: Record<string, unknown> = {};
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = (await fetchPage(params)) as Record<string, unknown> | undefined;
    const entries = Array.isArray(res?.[key]) ? (res[key] as T[]) : [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') {
        items.set(`malformed:${items.size}`, entry);
        continue;
      }
      const e = entry as { name?: string; uri?: string; uriTemplate?: string };
      const id = e.uri ?? e.uriTemplate ?? e.name ?? JSON.stringify(entry);
      if (!items.has(id)) items.set(id, entry);
    }
    const cursor = res?.nextCursor;
    if (typeof cursor !== 'string' || !cursor || seenCursors.has(cursor)) break;
    seenCursors.add(cursor);
    params = { cursor };
  }
  return [...items.values()];
}

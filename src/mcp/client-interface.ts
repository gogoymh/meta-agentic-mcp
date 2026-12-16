import {
  McpToolCallResult,
  McpToolDefinition,
  ReverseRequestHandler,
} from '../config/types.js';

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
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
  readonly transport: 'stdio' | 'http';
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

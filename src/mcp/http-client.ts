import crypto from 'node:crypto';
import {
  JsonRpcResponse,
  McpToolCallResult,
  McpToolDefinition,
  SubMcpConfig,
} from '../config/types.js';
import { SecretStore } from '../config/secrets.js';
import { packageVersion } from '../util/build-info.js';
import { DEFAULT_MAX_LINE_CHARS } from '../util/line-buffer.js';
import {
  CallTimer,
  collectPages,
  DEFAULT_MAX_CALL_DURATION_MS,
  McpFeature,
  McpRpcError,
  normalizeToolResult,
  normalizeTools,
  parseFeatures,
  parseProgress,
  parseServerInstructions,
  RequestOptions,
  SubMcpClient,
  ToolCallOptions,
} from './client-interface.js';
import { OAuthClient, OAuthReauthError, parseWwwAuthenticate } from './oauth.js';

const REQUESTED_PROTOCOL_VERSION = '2025-03-26';
const CLOSE_TIMEOUT_MS = 1_500;

export interface HttpMcpClientOptions {
  secretStore?: SecretStore;
  oauthClient?: OAuthClient;
}

/** The server no longer knows our session, so it refused the request without running it. */
class SessionExpiredError extends Error {}

type RpcMessage = JsonRpcResponse & { method?: string; params?: unknown };

/** MCP Streamable HTTP client: sessions, SSE replies, pagination, OAuth. */
export class HttpMcpClient implements SubMcpClient {
  public readonly mcpName: string;
  public readonly transport = 'http' as const;
  private readonly config: SubMcpConfig;
  private readonly headers: Record<string, string>;
  private readonly oauthClient?: OAuthClient;
  private connected = false;
  private connecting: Promise<void> | null = null;
  private sessionId: string | undefined;
  private protocolVersion: string | undefined;
  private features: McpFeature[] = [];
  private droppedTools = 0;
  private serverInstructions = '';
  /** A remote server may serve several hubs, so tokens must differ between them. */
  private readonly progressPrefix = `hub-${crypto.randomUUID().slice(0, 8)}-`;
  private nextId = 1;
  private lastActiveAt = 0;
  private readonly debugLogs: string[] = [];
  private readonly closeListeners: Array<() => void> = [];
  private readonly toolsChangedListeners: Array<() => void> = [];
  private readonly sleepCheckIdleMs = 60_000;

  constructor(
    config: SubMcpConfig,
    resolvedHeaders: Record<string, string>,
    options?: HttpMcpClientOptions,
  ) {
    this.mcpName = config.name;
    this.config = config;
    this.headers = resolvedHeaders;
    if (options?.oauthClient) {
      this.oauthClient = options.oauthClient;
    } else if (options?.secretStore && (config.authType === 'oauth' || Boolean(config.oauth))) {
      this.oauthClient = new OAuthClient(config, options.secretStore);
    }
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public getFeatures(): McpFeature[] {
    return [...this.features];
  }

  public getDroppedToolCount(): number {
    return this.droppedTools;
  }

  public getInstructions(): string {
    return this.serverInstructions;
  }

  public getDebugLogs(): string[] {
    return [...this.debugLogs];
  }

  public onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  public onToolsListChanged(listener: () => void): void {
    this.toolsChangedListeners.push(listener);
  }

  public connect(timeoutMs = 10_000): Promise<void> {
    if (!this.config.url) {
      return Promise.reject(new Error(`HTTP sub-MCP "${this.mcpName}" has no url configured`));
    }
    // Concurrent callers share one handshake, so no server session is left orphaned.
    this.connecting ??= this.initialize(timeoutMs).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async initialize(timeoutMs: number): Promise<void> {
    this.connected = false;
    this.sessionId = undefined;
    this.protocolVersion = undefined;
    const result = (await this.exchange(
      'initialize',
      {
        protocolVersion: REQUESTED_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'meta-agentic-mcp', version: packageVersion() },
      },
      timeoutMs,
    )) as { protocolVersion?: string } | undefined;
    this.protocolVersion = result?.protocolVersion ?? REQUESTED_PROTOCOL_VERSION;
    this.features = parseFeatures(result);
    this.serverInstructions = parseServerInstructions(result);
    await this.sendOneWay({ jsonrpc: '2.0', method: 'notifications/initialized' }, timeoutMs);
    this.connected = true;
    this.lastActiveAt = Date.now();
  }

  public async listTools(timeoutMs = 10_000): Promise<McpToolDefinition[]> {
    const { tools, dropped } = normalizeTools(await this.listAll('tools/list', 'tools', { timeoutMs }));
    this.droppedTools = dropped;
    return tools;
  }

  public async listAll<T extends object>(
    method: string,
    key: string,
    options?: RequestOptions,
  ): Promise<T[]> {
    return collectPages<T>((params) => this.request(method, params, options), key);
  }

  public async request(
    method: string,
    params: Record<string, unknown>,
    options?: RequestOptions,
  ): Promise<unknown> {
    const timeoutMs = options?.timeoutMs ?? this.config.callTimeoutMs ?? 30_000;
    await this.ensureHealthyConnection(timeoutMs);
    return this.rpc(method, params, timeoutMs, options);
  }

  public async callTool(
    toolName: string,
    args: Record<string, unknown>,
    options?: ToolCallOptions,
  ): Promise<McpToolCallResult> {
    const timeoutMs = options?.timeoutMs ?? this.config.callTimeoutMs ?? 30_000;
    if (await this.ensureHealthyConnection(Math.min(timeoutMs, 5_000))) {
      await options?.revalidate?.();
    }
    return normalizeToolResult(
      await this.rpc('tools/call', { name: toolName, arguments: args }, timeoutMs, options),
    );
  }

  public async ping(timeoutMs = 3_000): Promise<boolean> {
    try {
      await this.rpc('ping', {}, timeoutMs);
      this.lastActiveAt = Date.now();
      return true;
    } catch {
      return false;
    }
  }

  public async close(): Promise<void> {
    this.connected = false;
    const sessionId = this.sessionId;
    if (sessionId) {
      const headers = await this.buildHeaders().catch(() => undefined);
      this.sessionId = undefined;
      if (headers) {
        try {
          const res = await fetch(this.config.url!, {
            method: 'DELETE',
            headers,
            signal: AbortSignal.timeout(CLOSE_TIMEOUT_MS),
          });
          await res.body?.cancel();
        } catch {
          // best effort: servers may not support DELETE or may be gone
        }
      }
    }
    for (const listener of this.closeListeners) {
      try {
        listener();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Guards against half-open connections after laptop sleep/wake or long idle periods.
   * Returns true when a new server session had to be opened.
   */
  private async ensureHealthyConnection(timeoutMs: number): Promise<boolean> {
    if (!this.connected) {
      await this.connect(timeoutMs);
      return true;
    }
    if (Date.now() - this.lastActiveAt > this.sleepCheckIdleMs) {
      const before = this.sessionId;
      const ok = await this.ping(Math.min(timeoutMs, 3_000));
      if (!ok) await this.connect(timeoutMs);
      return !ok || this.sessionId !== before;
    }
    return false;
  }

  /**
   * Sends one request. It is sent a second time only when the server answered that the session is
   * unknown, which proves the first one never ran. Timeouts and broken streams are never retried.
   */
  private async rpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    options?: ToolCallOptions,
  ): Promise<unknown> {
    const usedSession = this.sessionId;
    try {
      return await this.exchange(method, params, timeoutMs, options);
    } catch (err) {
      if (!(err instanceof SessionExpiredError)) throw err;
      if (this.sessionId === usedSession) await this.connect(timeoutMs);
      else if (this.connecting) await this.connecting;
      await options?.revalidate?.();
      return this.exchange(method, params, timeoutMs, options);
    }
  }

  private async buildHeaders(bearerToken?: string): Promise<Record<string, string>> {
    const token = bearerToken ?? (this.oauthClient ? await this.oauthClient.getValidAccessToken({}) : undefined);
    const merged: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    for (const [k, v] of Object.entries(this.headers)) {
      if (token && k.toLowerCase() === 'authorization') continue;
      merged[k] = v;
    }
    if (token) merged.authorization = `Bearer ${token}`;
    if (this.sessionId) merged['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) merged['mcp-protocol-version'] = this.protocolVersion;
    return merged;
  }

  /** Notifications and replies: the server only acknowledges them, so failures are not fatal. */
  private async sendOneWay(message: Record<string, unknown>, timeoutMs = 5_000): Promise<void> {
    try {
      const res = await fetch(this.config.url!, {
        method: 'POST',
        headers: await this.buildHeaders(),
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel();
    } catch (err) {
      this.pushDebug(`[one-way ${String(message.method ?? 'reply')}] ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async exchange(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    options: RequestOptions = {},
  ): Promise<unknown> {
    const externalSignal = options.signal;
    if (!this.config.url) {
      throw new Error(`HTTP sub-MCP "${this.mcpName}" has no url configured`);
    }
    if (externalSignal?.aborted) throw new Error('Request cancelled');

    const controller = new AbortController();
    const maxDuration = options.maxDurationMs ?? DEFAULT_MAX_CALL_DURATION_MS;
    let timer!: CallTimer;
    const onExternalAbort = () => controller.abort(new Error('Request cancelled'));
    timer = new CallTimer(timeoutMs, maxDuration, (reason) => {
      const canPromote =
        options.promoteOnShortTimeout &&
        reason.startsWith('timed out after ') &&
        maxDuration > timeoutMs &&
        this.isConnected();
      if (canPromote) {
        externalSignal?.removeEventListener('abort', onExternalAbort);
        const next = options.onPromote?.();
        if (next) {
          if (next.aborted) onExternalAbort();
          else next.addEventListener('abort', onExternalAbort, { once: true });
        }
        timer.pinToDeadline();
        return;
      }
      controller.abort(new Error(`HTTP sub-MCP "${this.mcpName}" ${reason} on ${method}`));
    });
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const id = this.nextId++;
    const progressToken = `${this.progressPrefix}${id}`;
    const onMessage = (message: RpcMessage) => {
      const update = message?.method === 'notifications/progress' ? parseProgress(message.params) : undefined;
      if (!update) return this.handleServerMessage(message);
      if (update.token !== progressToken || !options.onProgress) return;
      timer.restart();
      options.onProgress(update);
    };
    try {
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: options.onProgress ? { ...params, _meta: { progressToken } } : params,
      });
      const hadSession = Boolean(this.sessionId);
      const send = async (bearerToken?: string): Promise<Response> =>
        fetch(this.config.url!, {
          method: 'POST',
          headers: await this.buildHeaders(bearerToken),
          body,
          signal: controller.signal,
        });

      const accessToken = this.oauthClient
        ? await this.oauthClient.getValidAccessToken({ timeoutMs })
        : undefined;
      let response = await send(accessToken);

      if (response.status === 401 && this.oauthClient) {
        const challenge = parseWwwAuthenticate(response.headers.get('www-authenticate'));
        const refreshed = await this.oauthClient.refreshAccessToken({
          resourceMetadataUrl: challenge.resourceMetadata,
          timeoutMs,
        });
        response = await send(refreshed.accessToken);
        if (response.status === 401 || response.status === 403) {
          throw new OAuthReauthError(
            this.mcpName,
            `Server rejected refreshed token (HTTP ${response.status})`,
          );
        }
      }

      if (response.status === 401 || response.status === 403) {
        if (this.oauthClient || this.config.authType === 'oauth') {
          throw new OAuthReauthError(this.mcpName, `Unauthorized (HTTP ${response.status})`);
        }
        throw new Error(
          `Authentication expired or unauthorized for "${this.mcpName}" (HTTP ${response.status}). Run \`meta-agentic-mcp auth ${this.mcpName}\` to re-authenticate.`,
        );
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).trim().slice(0, 200);
        const message = `HTTP sub-MCP "${this.mcpName}" returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`;
        // The spec uses 404 for an expired session; some servers answer 400 and name the session.
        if (hadSession && (response.status === 404 || (response.status === 400 && /session/i.test(detail)))) {
          throw new SessionExpiredError(message);
        }
        throw new Error(message);
      }

      if (method === 'initialize') {
        this.sessionId = response.headers.get('mcp-session-id') ?? undefined;
      }

      const rpcResponse = await this.readResponse(response, id, onMessage);
      this.lastActiveAt = Date.now();
      if (rpcResponse.error) {
        throw new McpRpcError(rpcResponse.error.code, rpcResponse.error.message);
      }
      return rpcResponse.result;
    } catch (err) {
      if (externalSignal?.aborted) {
        void this.sendOneWay({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: id, reason: 'Cancelled by client' },
        });
        throw new Error('Request cancelled');
      }
      throw err;
    } finally {
      timer.stop();
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private async readResponse(
    response: Response,
    id: number,
    onMessage: (message: RpcMessage) => void,
  ): Promise<JsonRpcResponse> {
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream')) {
      const parsed = (await response.json()) as RpcMessage | RpcMessage[];
      if (!parsed || typeof parsed !== 'object') throw new Error('The reply is not a JSON-RPC message');
      if (!Array.isArray(parsed)) return parsed;
      const own = parsed.find((m) => this.isOwnResponse(m, id));
      if (own) return own;
      throw new Error('No response to this request in the JSON-RPC batch');
    }
    for await (const data of readSseData(response)) {
      let parsed: RpcMessage | RpcMessage[];
      try {
        parsed = JSON.parse(data) as RpcMessage | RpcMessage[];
      } catch {
        continue; // skip non-JSON events such as [DONE]
      }
      for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
        if (this.isOwnResponse(message, id)) return message;
        onMessage(message);
      }
    }
    throw new Error(
      `HTTP sub-MCP "${this.mcpName}" closed the stream before answering; the request may have run`,
    );
  }

  private isOwnResponse(message: RpcMessage, id: number): boolean {
    return (
      message?.jsonrpc === '2.0' &&
      message.method === undefined &&
      String(message.id) === String(id) &&
      (message.result !== undefined || message.error !== undefined)
    );
  }

  private handleServerMessage(message: RpcMessage): void {
    if (typeof message?.method !== 'string') return;
    if (message.id === undefined) {
      if (message.method === 'notifications/tools/list_changed') {
        for (const listener of this.toolsChangedListeners) listener();
      }
      return;
    }
    // We declare no client capabilities over HTTP, so only ping has a meaningful answer.
    void this.sendOneWay({
      jsonrpc: '2.0',
      id: message.id,
      ...(message.method === 'ping'
        ? { result: {} }
        : { error: { code: -32601, message: `Unsupported reverse method: ${message.method}` } }),
    });
  }

  private pushDebug(line: string): void {
    this.debugLogs.push(line);
    if (this.debugLogs.length > 200) this.debugLogs.shift();
  }
}

/** Yields the data of each SSE event as it arrives. Leaving the loop closes the stream. */
async function* readSseData(response: Response): AsyncGenerator<string> {
  if (!response.body) return;
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  const takeLines = function* (final: boolean): Generator<string> {
    const lines = buffer.split(/\r?\n/);
    buffer = final ? '' : (lines.pop() ?? '');
    for (const line of lines) {
      if (line === '') {
        if (data.length > 0) yield data.join('\n');
        data = [];
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (final && data.length > 0) yield data.join('\n');
  };
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    const text = decoder.decode(chunk, { stream: true });
    buffer += text;
    if (buffer.length > DEFAULT_MAX_LINE_CHARS) throw new Error('SSE event exceeds the size limit');
    if (text.includes('\n')) yield* takeLines(false);
  }
  buffer += decoder.decode();
  yield* takeLines(true);
}

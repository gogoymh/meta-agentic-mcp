import {
  JsonRpcResponse,
  McpToolCallResult,
  McpToolDefinition,
  SubMcpConfig,
} from '../config/types.js';
import { SubMcpClient, ToolCallOptions } from './client-interface.js';

export class HttpMcpClient implements SubMcpClient {
  public readonly mcpName: string;
  public readonly transport = 'http' as const;
  private readonly config: SubMcpConfig;
  private readonly headers: Record<string, string>;
  private connected = false;
  private nextId = 1;
  private lastActiveAt = 0;
  private readonly debugLogs: string[] = [];
  private readonly closeListeners: Array<() => void> = [];
  private readonly sleepCheckIdleMs = 60_000;

  constructor(config: SubMcpConfig, resolvedHeaders: Record<string, string>) {
    this.mcpName = config.name;
    this.config = config;
    this.headers = resolvedHeaders;
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public getDebugLogs(): string[] {
    return [...this.debugLogs];
  }

  public onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  public async connect(timeoutMs = 10_000): Promise<void> {
    if (!this.config.url) {
      throw new Error(`HTTP sub-MCP "${this.mcpName}" has no url configured`);
    }
    await this.rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'meta-agentic-mcp', version: '0.1.0' },
    }, timeoutMs);
    this.connected = true;
    this.lastActiveAt = Date.now();
  }

  public async listTools(timeoutMs = 10_000): Promise<McpToolDefinition[]> {
    await this.ensureHealthyConnection(timeoutMs);
    const res = (await this.rpc('tools/list', {}, timeoutMs)) as {
      tools?: McpToolDefinition[];
    };
    return res?.tools ?? [];
  }

  public async callTool(
    toolName: string,
    args: Record<string, unknown>,
    options?: ToolCallOptions,
  ): Promise<McpToolCallResult> {
    const timeoutMs = options?.timeoutMs ?? this.config.callTimeoutMs ?? 30_000;
    await this.ensureHealthyConnection(Math.min(timeoutMs, 5_000));
    const res = (await this.rpc(
      'tools/call',
      { name: toolName, arguments: args },
      timeoutMs,
      options?.signal,
    )) as McpToolCallResult;
    return {
      content: Array.isArray(res?.content) ? res.content : [],
      structuredContent: res?.structuredContent,
      isError: res?.isError,
      _meta: res?._meta,
    };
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
   */
  private async ensureHealthyConnection(timeoutMs: number): Promise<void> {
    if (!this.connected) {
      await this.connect(timeoutMs);
      return;
    }
    if (Date.now() - this.lastActiveAt > this.sleepCheckIdleMs) {
      const ok = await this.ping(Math.min(timeoutMs, 3_000));
      if (!ok) {
        this.connected = false;
        await this.connect(timeoutMs);
      }
    }
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.config.url) {
      throw new Error(`HTTP sub-MCP "${this.mcpName}" has no url configured`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
    timer.unref();

    const onExternalAbort = () => controller.abort(new Error('Request cancelled'));
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        throw new Error('Request cancelled');
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const id = this.nextId++;
      const response = await fetch(this.config.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...this.headers,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        throw new Error(
          `Authentication expired or unauthorized for "${this.mcpName}" (HTTP ${response.status}). Run \`meta-agentic-mcp auth ${this.mcpName}\` to re-authenticate.`,
        );
      }
      if (!response.ok) {
        throw new Error(`HTTP sub-MCP "${this.mcpName}" returned HTTP ${response.status}`);
      }

      const contentType = response.headers.get('content-type') ?? '';
      let rpcResponse: JsonRpcResponse;
      if (contentType.includes('text/event-stream')) {
        const text = await response.text();
        rpcResponse = parseSseJsonRpc(text);
      } else {
        rpcResponse = (await response.json()) as JsonRpcResponse;
      }

      this.lastActiveAt = Date.now();
      if (rpcResponse.error) {
        throw new Error(`MCP error (${rpcResponse.error.code}): ${rpcResponse.error.message}`);
      }
      return rpcResponse.result;
    } catch (err) {
      if (externalSignal?.aborted) {
        throw new Error('Request cancelled');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}

function parseSseJsonRpc(sseBody: string): JsonRpcResponse {
  const lines = sseBody.split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const parsed = JSON.parse(payload) as JsonRpcResponse;
        if (parsed.jsonrpc === '2.0') {
          return parsed;
        }
      } catch {
        // skip non-json SSE line
      }
    }
  }
  throw new Error('No valid JSON-RPC message found in SSE stream');
}

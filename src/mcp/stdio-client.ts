import { ChildProcess, spawn } from 'node:child_process';
import {
  JsonRpcRequest,
  JsonRpcResponse,
  McpToolCallResult,
  McpToolDefinition,
  ReverseRequestHandler,
  SubMcpConfig,
} from '../config/types.js';
import { LineBuffer, LineTooLongError } from '../util/line-buffer.js';
import {
  collectPages,
  McpFeature,
  McpRpcError,
  parseFeatures,
  RequestOptions,
  SubMcpClient,
  ToolCallOptions,
} from './client-interface.js';

/** How long a cancelled or timed-out call still counts as a possible source of reverse requests. */
const ABANDONED_CALL_MS = 60_000;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
  /** Restarts the timeout, so time a person spends answering does not count. */
  restartTimer: () => void;
  reverseHandler?: ReverseRequestHandler;
}

export class StdioMcpClient implements SubMcpClient {
  public readonly mcpName: string;
  public readonly transport = 'stdio' as const;
  private readonly config: SubMcpConfig;
  private readonly env: Record<string, string>;
  private readonly effectiveCwd?: string;
  private child: ChildProcess | null = null;
  private connected = false;
  private nextId = 1;
  private readonly buffer = new LineBuffer();
  private features: McpFeature[] = [];
  private readonly pending: Map<number, PendingCall> = new Map();
  private readonly debugLogs: string[] = [];
  private readonly closeListeners: Array<() => void> = [];
  private readonly toolsChangedListeners: Array<() => void> = [];
  /** Calls we gave up on that the server may still be running. */
  private readonly abandoned: Map<number, { handler: ReverseRequestHandler; at: number }> = new Map();

  constructor(config: SubMcpConfig, env: Record<string, string>, effectiveCwd?: string) {
    this.mcpName = config.name;
    this.config = config;
    this.env = env;
    this.effectiveCwd = config.cwd ?? effectiveCwd;
  }

  public get pid(): number | undefined {
    return this.child?.pid;
  }

  public isConnected(): boolean {
    return this.connected && this.child !== null && !this.child.killed && this.child.exitCode === null;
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

  public getFeatures(): McpFeature[] {
    return [...this.features];
  }

  public async connect(timeoutMs = 15_000): Promise<void> {
    if (this.isConnected()) return;
    if (!this.config.command) {
      throw new Error(`Sub-MCP "${this.mcpName}" has no command configured`);
    }

    this.child = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.effectiveCwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Writing to a child that already exited emits 'error' here; unhandled it would crash the daemon.
    this.child.stdin?.on('error', (err) => this.pushDebug(`[stdin] ${err.message}`));
    this.child.stdout?.setEncoding('utf8');
    this.child.stderr?.setEncoding('utf8');

    this.child.stdout?.on('data', (chunk: string) => this.handleStdoutChunk(chunk));
    this.child.stderr?.on('data', (chunk: string) => {
      this.pushDebug(`[stderr] ${chunk.trim()}`);
    });

    const spawnError = new Promise<never>((_resolve, reject) => {
      this.child?.once('error', (err) => {
        reject(new Error(`Failed to spawn sub-MCP "${this.mcpName}": ${err.message}`));
      });
    });

    this.child.on('exit', (code, signal) => {
      this.connected = false;
      const err = new Error(
        `Sub-MCP "${this.mcpName}" exited unexpectedly (code=${code}, signal=${signal})`,
      );
      for (const [id, p] of this.pending.entries()) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(err);
        this.pending.delete(id);
      }
      for (const listener of this.closeListeners) {
        try {
          listener();
        } catch {
          // ignore
        }
      }
    });

    try {
      const result = await Promise.race([
        this.sendRequest(
          'initialize',
          {
            protocolVersion: '2025-03-26',
            capabilities: {
              roots: { listChanged: false },
              elicitation: {},
            },
            clientInfo: { name: 'meta-agentic-mcp', version: '0.1.0' },
          },
          timeoutMs,
        ),
        spawnError,
      ]);
      this.features = parseFeatures(result);
      this.sendNotification('notifications/initialized', {});
      this.connected = true;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  public async listTools(timeoutMs = 15_000): Promise<McpToolDefinition[]> {
    return this.listAll<McpToolDefinition>('tools/list', 'tools', { timeoutMs });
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
    const timeoutMs = options?.timeoutMs ?? this.config.callTimeoutMs ?? 15_000;
    if (!this.isConnected()) {
      await this.connect(timeoutMs);
    }
    return this.sendRequest(method, params, timeoutMs, options?.signal);
  }

  public async callTool(
    toolName: string,
    args: Record<string, unknown>,
    options?: ToolCallOptions,
  ): Promise<McpToolCallResult> {
    if (!this.isConnected()) {
      await this.connect(options?.timeoutMs ?? 15_000);
      await options?.revalidate?.();
    }
    const res = (await this.sendRequest(
      'tools/call',
      { name: toolName, arguments: args },
      options?.timeoutMs ?? this.config.callTimeoutMs ?? 30_000,
      options?.signal,
      options?.reverseHandler,
    )) as McpToolCallResult;
    return {
      content: Array.isArray(res?.content) ? res.content : [],
      structuredContent: res?.structuredContent,
      isError: res?.isError,
      _meta: res?._meta,
    };
  }

  public async ping(timeoutMs = 5_000): Promise<boolean> {
    if (!this.isConnected()) return false;
    try {
      await this.sendRequest('ping', {}, timeoutMs);
      return true;
    } catch {
      return false;
    }
  }

  public async close(): Promise<void> {
    this.connected = false;
    const child = this.child;
    this.child = null;
    for (const [id, p] of this.pending.entries()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error(`Sub-MCP "${this.mcpName}" closed`));
      this.pending.delete(id);
    }
    if (!child || child.exitCode !== null) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      child.once('exit', done);
      try {
        child.stdin?.end();
        child.kill('SIGTERM');
      } catch {
        done();
      }
      setTimeout(() => {
        if (!settled) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          done();
        }
      }, 1500).unref();
    });
  }

  private pushDebug(line: string): void {
    this.debugLogs.push(line);
    if (this.debugLogs.length > 200) {
      this.debugLogs.shift();
    }
  }

  private handleStdoutChunk(chunk: string): void {
    let lines: string[];
    try {
      lines = this.buffer.push(chunk);
    } catch (err) {
      if (!(err instanceof LineTooLongError)) throw err;
      this.pushDebug(`[stdout-overflow] ${err.message}`);
      void this.close();
      return;
    }
    for (const line of lines) this.processLine(line);
  }

  private processLine(line: string): void {
    // Resilience against noisy stdout (banners/logs): non-JSON lines are logged, never crash protocol
    if (!line.startsWith('{')) {
      this.pushDebug(`[stdout-noise] ${line}`);
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.pushDebug(`[stdout-invalid-json] ${line}`);
      return;
    }
    if (msg.jsonrpc !== '2.0') {
      this.pushDebug(`[stdout-non-rpc] ${line}`);
      return;
    }

    // Server -> Client reverse request (e.g., roots/list, elicitation/create)
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      void this.handleReverseRequest(msg as unknown as JsonRpcRequest);
      return;
    }

    if (msg.method === 'notifications/tools/list_changed') {
      for (const listener of this.toolsChangedListeners) listener();
      return;
    }

    // Response to our request
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const numericId = Number(msg.id);
      this.abandoned.delete(numericId);
      const pending = this.pending.get(numericId);
      if (!pending) return;
      this.pending.delete(numericId);
      if (pending.timer) clearTimeout(pending.timer);
      const rpcResp = msg as unknown as JsonRpcResponse;
      if (rpcResp.error) {
        pending.reject(new McpRpcError(rpcResp.error.code, rpcResp.error.message));
      } else {
        pending.resolve(rpcResp.result);
      }
    }
  }

  /**
   * JSON-RPC over stdio does not say which call a reverse request belongs to. It is only routed when
   * every call the server may be working on belongs to one session; otherwise nobody is asked.
   */
  private resolveReverseOwner(): { handler?: ReverseRequestHandler; ambiguous: boolean } {
    const now = Date.now();
    for (const [id, call] of this.abandoned) {
      if (now - call.at > ABANDONED_CALL_MS) this.abandoned.delete(id);
    }
    const live = [...this.pending.values()].flatMap((p) => (p.reverseHandler ? [p.reverseHandler] : []));
    const candidates = [...live, ...[...this.abandoned.values()].map((c) => c.handler)];
    // A handler without an owner id only matches itself.
    const owners = new Set(candidates.map((h) => h.ownerId ?? h));
    if (owners.size > 1) return { ambiguous: true };
    return { handler: live[live.length - 1], ambiguous: false };
  }

  private async handleReverseRequest(req: JsonRpcRequest): Promise<void> {
    const { handler, ambiguous } = this.resolveReverseOwner();
    try {
      if (ambiguous && (req.method === 'roots/list' || req.method === 'elicitation/create')) {
        this.pushDebug(`[reverse-declined] ${req.method}: calls from several sessions are in flight`);
        this.writeMessage(
          req.method === 'elicitation/create'
            ? { jsonrpc: '2.0', id: req.id ?? null, result: { action: 'decline' } }
            : {
                jsonrpc: '2.0',
                id: req.id ?? null,
                error: { code: -32000, message: 'Roots are ambiguous: several sessions are calling this server' },
              },
        );
        return;
      }
      if (req.method === 'roots/list') {
        const roots = handler?.listRoots
          ? await handler.listRoots()
          : this.effectiveCwd
            ? [{ uri: `file://${this.effectiveCwd}`, name: 'workspace' }]
            : [];
        this.writeMessage({ jsonrpc: '2.0', id: req.id ?? null, result: { roots } });
        return;
      }
      if (req.method === 'elicitation/create') {
        if (handler?.elicit) {
          const params = (req.params ?? {}) as {
            message?: string;
            requestedSchema?: Record<string, unknown>;
          };
          const waiting = [...this.pending.values()].filter((p) => p.reverseHandler);
          for (const p of waiting) clearTimeout(p.timer);
          const answer = await handler
            .elicit({
              message: params.message ?? 'User input requested by sub-MCP',
              requestedSchema: params.requestedSchema,
            })
            .finally(() => {
              for (const p of waiting) p.restartTimer();
            });
          this.writeMessage({ jsonrpc: '2.0', id: req.id ?? null, result: answer });
          return;
        }
        this.writeMessage({
          jsonrpc: '2.0',
          id: req.id ?? null,
          result: { action: 'decline' },
        });
        return;
      }
      this.writeMessage({
        jsonrpc: '2.0',
        id: req.id ?? null,
        error: { code: -32601, message: `Unsupported reverse method: ${req.method}` },
      });
    } catch (err) {
      this.writeMessage({
        jsonrpc: '2.0',
        id: req.id ?? null,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (!this.child?.stdin || this.child.stdin.destroyed) return;
    this.child.stdin.write(JSON.stringify(payload) + '\n');
  }

  private sendNotification(method: string, params?: Record<string, unknown>): void {
    this.writeMessage({ jsonrpc: '2.0', method, params });
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
    reverseHandler?: ReverseRequestHandler,
  ): Promise<unknown> {
    if (!this.child?.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error(`Sub-MCP "${this.mcpName}" stdin is not writable`));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error('Request cancelled'));
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const abandon = () => {
        this.pending.delete(id);
        if (reverseHandler) this.abandoned.set(id, { handler: reverseHandler, at: Date.now() });
      };

      const onTimeout = () => {
        abandon();
        cleanup();
        this.sendNotification('notifications/cancelled', {
          requestId: id,
          reason: `Timeout after ${timeoutMs}ms`,
        });
        reject(new Error(`Sub-MCP "${this.mcpName}" timed out after ${timeoutMs}ms on ${method}`));
      };

      const onAbort = () => {
        if (!this.pending.has(id)) return;
        clearTimeout(entry.timer);
        abandon();
        this.sendNotification('notifications/cancelled', {
          requestId: id,
          reason: 'Cancelled by client',
        });
        reject(new Error('Request cancelled'));
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const entry: PendingCall = {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        restartTimer: () => {
          clearTimeout(entry.timer);
          if (this.pending.get(id) !== entry) return;
          entry.timer = setTimeout(onTimeout, timeoutMs);
          entry.timer.unref();
        },
        reverseHandler,
      };
      this.pending.set(id, entry);
      entry.restartTimer();

      this.writeMessage({
        jsonrpc: '2.0',
        id,
        method,
        params,
      });
    });
  }
}

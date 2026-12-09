import { ChildProcess, spawn } from 'node:child_process';
import {
  JsonRpcRequest,
  JsonRpcResponse,
  McpToolCallResult,
  McpToolDefinition,
  ReverseRequestHandler,
  SubMcpConfig,
} from '../config/types.js';
import { SubMcpClient, ToolCallOptions } from './client-interface.js';

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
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
  private buffer = '';
  private readonly pending: Map<number, PendingCall> = new Map();
  private readonly debugLogs: string[] = [];
  private readonly closeListeners: Array<() => void> = [];
  private activeReverseHandler?: ReverseRequestHandler;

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
      await Promise.race([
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
      this.sendNotification('notifications/initialized', {});
      this.connected = true;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  public async listTools(timeoutMs = 15_000): Promise<McpToolDefinition[]> {
    if (!this.isConnected()) {
      await this.connect(timeoutMs);
    }
    const res = (await this.sendRequest('tools/list', {}, timeoutMs)) as {
      tools?: McpToolDefinition[];
    };
    return res?.tools ?? [];
  }

  public async callTool(
    toolName: string,
    args: Record<string, unknown>,
    options?: ToolCallOptions,
  ): Promise<McpToolCallResult> {
    if (!this.isConnected()) {
      await this.connect(options?.timeoutMs ?? 15_000);
    }
    const prevReverse = this.activeReverseHandler;
    if (options?.reverseHandler) {
      this.activeReverseHandler = options.reverseHandler;
    }
    try {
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
    } finally {
      this.activeReverseHandler = prevReverse;
    }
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
    this.buffer += chunk;
    let newlineIdx = this.buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = this.buffer.slice(0, newlineIdx).trim();
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (line.length > 0) {
        this.processLine(line);
      }
      newlineIdx = this.buffer.indexOf('\n');
    }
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

    // Response to our request
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const numericId = Number(msg.id);
      const pending = this.pending.get(numericId);
      if (!pending) return;
      this.pending.delete(numericId);
      if (pending.timer) clearTimeout(pending.timer);
      const rpcResp = msg as unknown as JsonRpcResponse;
      if (rpcResp.error) {
        pending.reject(new Error(`MCP error (${rpcResp.error.code}): ${rpcResp.error.message}`));
      } else {
        pending.resolve(rpcResp.result);
      }
    }
  }

  private async handleReverseRequest(req: JsonRpcRequest): Promise<void> {
    const handler = this.activeReverseHandler;
    try {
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
          const answer = await handler.elicit({
            message: params.message ?? 'User input requested by sub-MCP',
            requestedSchema: params.requestedSchema,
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

      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        this.sendNotification('notifications/cancelled', {
          requestId: id,
          reason: `Timeout after ${timeoutMs}ms`,
        });
        reject(new Error(`Sub-MCP "${this.mcpName}" timed out after ${timeoutMs}ms on ${method}`));
      }, timeoutMs);
      timer.unref();

      const onAbort = () => {
        if (!this.pending.has(id)) return;
        clearTimeout(timer);
        this.pending.delete(id);
        this.sendNotification('notifications/cancelled', {
          requestId: id,
          reason: 'Cancelled by client',
        });
        reject(new Error('Request cancelled'));
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer,
        reverseHandler,
      });

      this.writeMessage({
        jsonrpc: '2.0',
        id,
        method,
        params,
      });
    });
  }
}

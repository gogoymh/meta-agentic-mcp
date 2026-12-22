import { ChildProcess, spawn } from 'node:child_process';
import {
  JsonRpcRequest,
  JsonRpcResponse,
  McpToolCallResult,
  McpToolDefinition,
  ReverseRequestHandler,
  SubMcpConfig,
} from '../config/types.js';
import { isFolder } from '../util/folders.js';
import { packageVersion } from '../util/build-info.js';
import { LineBuffer, LineTooLongError } from '../util/line-buffer.js';
import { forgetGroup, rememberGroup, spawnInGroup, stopGroup } from './process-group.js';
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

/** Tokens are ours, not the client's: sessions sharing this server may use the same ones. */
const PROGRESS_PREFIX = 'hub-';
/** How long a cancelled or timed-out call still counts as a possible source of reverse requests. */
const ABANDONED_CALL_MS = 60_000;
/** How much of a sub-MCP's stderr an error about its exit carries. */
const STDERR_TAIL_CHARS = 500;
/** How long an exit waits for the last stderr output before it is reported. */
const STDERR_DRAIN_MS = 200;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: CallTimer;
  onProgress?: RequestOptions['onProgress'];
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
  private droppedTools = 0;
  private readonly pending: Map<number, PendingCall> = new Map();
  private readonly debugLogs: string[] = [];
  /** The end of what the running process wrote to stderr: often the only reason given for an exit. */
  private stderrTail = '';
  private readonly closeListeners: Array<() => void> = [];
  private readonly toolsChangedListeners: Array<() => void> = [];
  /** Calls we gave up on that the server may still be running. */
  private readonly abandoned: Map<number, { handler: ReverseRequestHandler; at: number }> = new Map();
  private readonly groupCacheDir?: string;
  private serverInstructions = '';

  constructor(config: SubMcpConfig, env: Record<string, string>, effectiveCwd?: string, groupCacheDir?: string) {
    this.mcpName = config.name;
    this.config = config;
    this.env = env;
    this.effectiveCwd = config.cwd ?? effectiveCwd;
    this.groupCacheDir = groupCacheDir;
  }

  /** The folder the sub-MCP runs in; undefined when it takes over the hub's own. */
  public get startFolder(): string | undefined {
    return this.effectiveCwd;
  }

  public getInstructions(): string {
    return this.serverInstructions;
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

  public getDroppedToolCount(): number {
    return this.droppedTools;
  }

  public async connect(timeoutMs = 15_000): Promise<void> {
    if (this.isConnected()) return;
    if (!this.config.command) {
      throw new Error(`Sub-MCP "${this.mcpName}" has no command configured`);
    }

    // spawn blames the program when it is the folder that is missing.
    if (this.effectiveCwd !== undefined && !isFolder(this.effectiveCwd)) {
      throw new Error(`Sub-MCP "${this.mcpName}" cannot start: folder ${this.effectiveCwd} is missing`);
    }
    const argv = [this.config.command, ...(this.config.args ?? [])];
    this.child = spawnInGroup(this.config.command, this.config.args ?? [], {
      cwd: this.effectiveCwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (this.groupCacheDir) {
      await rememberGroup(this.groupCacheDir, this.child, argv);
    }

    // Writing to a child that already exited emits 'error' here; unhandled it would crash the daemon.
    this.child.stdin?.on('error', (err) => this.pushDebug(`[stdin] ${err.message}`));
    this.child.stdout?.setEncoding('utf8');
    this.child.stderr?.setEncoding('utf8');

    this.child.stdout?.on('data', (chunk: string) => this.handleStdoutChunk(chunk));
    this.stderrTail = '';
    const child = this.child;
    this.child.stderr?.on('data', (chunk: string) => {
      this.pushDebug(`[stderr] ${chunk.trim()}`);
      if (this.child === child) this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS * 2);
    });

    const spawnError = new Promise<never>((_resolve, reject) => {
      this.child?.once('error', (err) => {
        reject(new Error(`Failed to spawn sub-MCP "${this.mcpName}": ${err.message}`));
      });
    });

    this.child.on('exit', (code, signal) => {
      this.connected = false;
      // stderr may still hold the reason; it is read up to its end, or briefly.
      const report = () => {
        const tail = this.stderrTail.trim().slice(-STDERR_TAIL_CHARS);
        const err = new Error(
          `Sub-MCP "${this.mcpName}" exited unexpectedly (code=${code}, signal=${signal})` +
            (tail ? `. Its last error output: ${tail}` : ''),
        );
        for (const [id, p] of this.pending.entries()) {
          p.timer.stop();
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
      };
      const stderr = child.stderr;
      if (!stderr || stderr.readableEnded || stderr.destroyed) {
        report();
        return;
      }
      const timer = setTimeout(done, STDERR_DRAIN_MS);
      timer.unref();
      let reported = false;
      function done() {
        if (reported) return;
        reported = true;
        clearTimeout(timer);
        report();
      }
      stderr.once('end', done);
      stderr.once('close', done);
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
            clientInfo: { name: 'meta-agentic-mcp', version: packageVersion() },
          },
          timeoutMs,
        ),
        spawnError,
      ]);
      this.features = parseFeatures(result);
      this.serverInstructions = parseServerInstructions(result);
      this.sendNotification('notifications/initialized', {});
      this.connected = true;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  public async listTools(timeoutMs = 15_000): Promise<McpToolDefinition[]> {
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
    const timeoutMs = options?.timeoutMs ?? this.config.callTimeoutMs ?? 15_000;
    if (!this.isConnected()) {
      await this.connect(timeoutMs);
    }
    return this.sendRequest(method, params, timeoutMs, options);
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
    return normalizeToolResult(
      await this.sendRequest(
        'tools/call',
        { name: toolName, arguments: args },
        options?.timeoutMs ?? this.config.callTimeoutMs ?? 30_000,
        options,
      ),
    );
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
      p.timer.stop();
      p.reject(new Error(`Sub-MCP "${this.mcpName}" closed`));
      this.pending.delete(id);
    }
    if (!child) return;
    const pid = child.pid;
    try {
      // The leader may already be gone; the group (and any helper) is still stopped.
      await stopGroup(child);
    } finally {
      if (this.groupCacheDir) forgetGroup(this.groupCacheDir, pid);
    }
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

    if (msg.method === 'notifications/progress') {
      const update = parseProgress(msg.params);
      const call = update?.token.startsWith(PROGRESS_PREFIX)
        ? this.pending.get(Number(update.token.slice(PROGRESS_PREFIX.length)))
        : undefined;
      if (!call?.onProgress) return;
      call.timer.restart();
      call.onProgress(update!);
      return;
    }

    // Response to our request
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const numericId = Number(msg.id);
      this.abandoned.delete(numericId);
      const pending = this.pending.get(numericId);
      if (!pending) return;
      this.pending.delete(numericId);
      pending.timer.stop();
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
          for (const p of waiting) p.timer.pause();
          const answer = await handler
            .elicit({
              message: params.message ?? 'User input requested by sub-MCP',
              requestedSchema: params.requestedSchema,
            })
            .finally(() => {
              for (const p of waiting) p.timer.resume();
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
    options: ToolCallOptions = {},
  ): Promise<unknown> {
    const { signal, reverseHandler, onProgress } = options;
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

      const onTimeout = (reason: string) => {
        const maxDuration = options.maxDurationMs ?? DEFAULT_MAX_CALL_DURATION_MS;
        const canPromote =
          options.promoteOnShortTimeout &&
          reason.startsWith('timed out after ') &&
          maxDuration > timeoutMs &&
          this.isConnected();
        if (canPromote) {
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          const next = options.onPromote?.();
          if (next) {
            if (next.aborted) onAbort();
            else next.addEventListener('abort', onAbort, { once: true });
          }
          entry.timer.pinToDeadline();
          return;
        }
        abandon();
        cleanup();
        this.sendNotification('notifications/cancelled', {
          requestId: id,
          reason,
        });
        reject(new Error(`Sub-MCP "${this.mcpName}" ${reason} on ${method}`));
      };

      const onAbort = () => {
        if (!this.pending.has(id)) return;
        entry.timer.stop();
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
        timer: new CallTimer(timeoutMs, options.maxDurationMs ?? DEFAULT_MAX_CALL_DURATION_MS, onTimeout),
        onProgress,
        reverseHandler,
      };
      this.pending.set(id, entry);

      this.writeMessage({
        jsonrpc: '2.0',
        id,
        method,
        params: onProgress ? { ...params, _meta: { progressToken: `${PROGRESS_PREFIX}${id}` } } : params,
      });
    });
  }
}

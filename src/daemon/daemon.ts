import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  AgenticConfig,
  JsonRpcRequest,
  JsonRpcResponse,
  McpToolCallResult,
  ReverseRequestHandler,
  RiskLevel,
  SubMcpConfig,
} from '../config/types.js';
import { atomicWriteFile, ConfigStore, normalizeSubMcpConfig } from '../config/store.js';
import { SecretStore } from '../config/secrets.js';
import { AuditLogger } from '../logging/audit.js';
import { SubMcpPool } from '../mcp/pool.js';
import { MemoryStore } from '../memory/memory-store.js';
import { AutoUpdater, VersionResolver } from '../updater/updater.js';
import { InternalRouter } from '../router/router.js';
import { ApprovalManager, detectInlineSecretsInManageArgs } from '../security/approval.js';
import { META_TOOLS } from './meta-tools.js';
import {
  applyIpcPermissions,
  cleanupStaleIpcPath,
  isWindowsNamedPipe,
  resolveIpcPath,
} from './ipc.js';

interface ClientSession {
  id: string;
  socket: net.Socket;
  buffer: string;
  capabilities: Record<string, unknown>;
  inFlightControllers: Map<string | number, AbortController>;
  pendingReverseCalls: Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >;
  nextReverseId: number;
}

export interface DaemonOptions {
  homeDir?: string;
  config?: AgenticConfig;
  versionResolver?: VersionResolver;
  useKeychain?: boolean;
  platform?: NodeJS.Platform;
}

export class AgenticDaemon {
  public readonly configStore: ConfigStore;
  public readonly secretStore: SecretStore;
  public readonly auditLogger: AuditLogger;
  public readonly approvalManager: ApprovalManager;
  public readonly memoryStore: MemoryStore;
  public readonly pool: SubMcpPool;
  public readonly updater: AutoUpdater;
  public readonly router: InternalRouter;
  public config: AgenticConfig;

  private unixServer: net.Server | null = null;
  private httpServer: http.Server | null = null;
  private httpToken: string | null = null;
  private httpPort = 0;
  private readonly platform: NodeJS.Platform;
  private readonly sessions: Map<string, ClientSession> = new Map();
  private started = false;
  private readonly startedAt = new Date().toISOString();
  private readonly version = '0.1.0';

  constructor(options: DaemonOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.configStore = new ConfigStore(options.homeDir);
    this.configStore.ensureDirs();
    this.config = options.config ?? this.configStore.load();
    if (!this.configStore.exists()) {
      this.configStore.save(this.config);
    }

    this.secretStore = new SecretStore({
      homeDir: this.configStore.homeDir,
      useKeychain: options.useKeychain ?? false,
      platform: this.platform,
    });
    this.auditLogger = new AuditLogger({
      logDir: this.config.daemon.logDir,
      secretStore: this.secretStore,
      maxLogSizeBytes: this.config.security.maxLogSizeBytes,
      retentionDays: this.config.security.logRetentionDays,
      maskSecrets: this.config.security.maskSecretsInLogs,
    });
    this.approvalManager = new ApprovalManager();
    this.memoryStore = new MemoryStore({
      cacheDir: this.config.daemon.cacheDir,
      secretStore: this.secretStore,
      config: this.config.memory,
    });
    this.pool = new SubMcpPool(this.config, this.configStore, this.secretStore, this.auditLogger);
    this.updater = new AutoUpdater(
      this.config,
      this.configStore,
      this.pool,
      this.auditLogger,
      this.approvalManager,
      options.versionResolver,
    );
    this.router = new InternalRouter(
      this.config,
      this.pool,
      this.secretStore,
      this.auditLogger,
      this.memoryStore,
    );

    this.pool.setOnToolsChanged(() => {
      this.broadcastNotification('notifications/tools/list_changed', {});
    });
  }

  public getSocketPath(): string {
    return resolveIpcPath(this.config.daemon.socketPath, this.configStore.homeDir, this.platform);
  }

  public getHttpInfo(): { enabled: boolean; host: string; port: number; token?: string } {
    return {
      enabled: Boolean(this.httpServer),
      host: this.config.daemon.httpBridge.host,
      port: this.httpPort,
      token: this.httpToken ?? undefined,
    };
  }

  public getConnectedSessionCount(): number {
    return this.sessions.size;
  }

  public async start(): Promise<void> {
    if (this.started) return;
    this.configStore.ensureDirs();
    this.acquireSingleInstanceLock();

    const socketPath = this.getSocketPath();
    // Clean stale Unix domain socket if present (no-op for Windows Named Pipes)
    cleanupStaleIpcPath(socketPath);

    await this.listenOnIpc(socketPath);

    if (this.config.daemon.httpBridge.enabled) {
      await this.startHttpBridge();
    }

    atomicWriteFile(this.config.daemon.pidPath, String(process.pid) + '\n', 0o600);
    this.pool.startIdleReaper(2_000);
    this.updater.start();
    this.started = true;

    this.auditLogger.log({
      event: 'daemon',
      status: 'ok',
      message: `Daemon started (pid=${process.pid}, ipc=${socketPath})`,
    });
  }

  private async listenOnIpc(socketPath: string): Promise<void> {
    const isPipe = isWindowsNamedPipe(socketPath);
    const maxAttempts = isPipe ? 10 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await new Promise<void>((resolve, reject) => {
          const server = net.createServer((socket) => this.handleUnixConnection(socket));
          server.once('error', reject);
          server.listen(socketPath, () => {
            applyIpcPermissions(socketPath, this.platform);
            this.unixServer = server;
            resolve();
          });
        });
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (isPipe && code === 'EADDRINUSE' && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }
        throw err;
      }
    }
  }

  public async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.updater.stop();
    await this.pool.closeAll();

    for (const session of this.sessions.values()) {
      for (const ctrl of session.inFlightControllers.values()) {
        ctrl.abort(new Error('Daemon shutting down'));
      }
      session.socket.destroy();
    }
    this.sessions.clear();

    if (this.unixServer) {
      await new Promise<void>((resolve) => this.unixServer?.close(() => resolve()));
      this.unixServer = null;
    }
    if (this.httpServer) {
      await new Promise<void>((resolve) => this.httpServer?.close(() => resolve()));
      this.httpServer = null;
    }

    try {
      cleanupStaleIpcPath(this.getSocketPath());
    } catch {
      // ignore
    }
    for (const p of [this.config.daemon.pidPath, this.config.daemon.lockPath]) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }

    this.auditLogger.log({
      event: 'daemon',
      status: 'ok',
      message: 'Daemon stopped cleanly',
    });
  }

  public reloadConfig(): AgenticConfig {
    this.config = this.configStore.load();
    this.pool.updateConfig(this.config);
    this.updater.updateConfig(this.config);
    this.router.updateConfig(this.config);
    this.memoryStore.reload();
    return this.config;
  }

  private acquireSingleInstanceLock(): void {
    const lockPath = this.config.daemon.lockPath;
    const pidPath = this.config.daemon.pidPath;

    const readExistingPid = (): number => {
      if (fs.existsSync(pidPath)) {
        const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
        if (Number.isInteger(pid) && pid > 0) return pid;
      }
      if (fs.existsSync(lockPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: number };
          if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
            return parsed.pid;
          }
        } catch {
          // stale/corrupt lock file
        }
      }
      return 0;
    };

    const existingPid = readExistingPid();
    if (existingPid && existingPid !== process.pid && isProcessAlive(existingPid)) {
      throw new Error(`Another meta-agentic-mcp daemon is already running (pid=${existingPid})`);
    }

    // Stale PID/lock cleanup
    for (const p of [pidPath, lockPath]) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }

    atomicWriteFile(lockPath, JSON.stringify({ pid: process.pid, startedAt: this.startedAt }), 0o600);
  }

  private async startHttpBridge(): Promise<void> {
    const host = this.config.daemon.httpBridge.host || '127.0.0.1';
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      throw new Error(`Security violation: HTTP bridge must bind to loopback (127.0.0.1), got "${host}"`);
    }
    this.httpToken = crypto.randomBytes(24).toString('hex');
    const tokenPath = this.config.daemon.httpBridge.tokenPath ?? path.join(this.configStore.homeDir, 'http.token');
    atomicWriteFile(tokenPath, this.httpToken + '\n', 0o600);

    await new Promise<void>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      server.once('error', reject);
      server.listen(this.config.daemon.httpBridge.port, '127.0.0.1', () => {
        const addr = server.address();
        this.httpPort = typeof addr === 'object' && addr ? addr.port : this.config.daemon.httpBridge.port;
        this.httpServer = server;
        resolve();
      });
    });
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // 1. DNS Rebinding protection via Host header validation
    const hostHeader = (req.headers.host ?? '').toLowerCase();
    if (
      hostHeader &&
      !hostHeader.startsWith('127.0.0.1') &&
      !hostHeader.startsWith('localhost') &&
      !hostHeader.startsWith('[::1]')
    ) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden host header (DNS rebinding blocked)' }));
      return;
    }

    // 2. Browser cross-origin protection via Origin header validation
    const origin = req.headers.origin;
    if (origin) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Cross-origin browser requests are forbidden' }));
      return;
    }

    // 3. Local bearer token verification
    const auth = req.headers.authorization;
    if (!this.httpToken || auth !== `Bearer ${this.httpToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized: invalid or missing local daemon token' }));
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    const body = await new Promise<string>((resolve) => {
      let acc = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        acc += chunk;
      });
      req.on('end', () => resolve(acc));
    });

    let rpcReq: JsonRpcRequest;
    try {
      rpcReq = JSON.parse(body) as JsonRpcRequest;
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }

    const sessionId = (req.headers['x-agentic-session'] as string) || `http_${crypto.randomBytes(4).toString('hex')}`;
    const response = await this.dispatchRpc(rpcReq, sessionId);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response));
  }

  private handleUnixConnection(socket: net.Socket): void {
    const session: ClientSession = {
      id: `sess_${crypto.randomBytes(6).toString('hex')}`,
      socket,
      buffer: '',
      capabilities: {},
      inFlightControllers: new Map(),
      pendingReverseCalls: new Map(),
      nextReverseId: 1,
    };
    this.sessions.set(session.id, session);
    socket.setEncoding('utf8');

    socket.on('data', (chunk: string) => {
      session.buffer += chunk;
      let idx = session.buffer.indexOf('\n');
      while (idx !== -1) {
        const line = session.buffer.slice(0, idx).trim();
        session.buffer = session.buffer.slice(idx + 1);
        if (line) {
          void this.handleSessionLine(session, line);
        }
        idx = session.buffer.indexOf('\n');
      }
    });

    const cleanup = () => {
      if (!this.sessions.has(session.id)) return;
      this.sessions.delete(session.id);
      for (const ctrl of session.inFlightControllers.values()) {
        ctrl.abort(new Error('Client disconnected'));
      }
      session.inFlightControllers.clear();
      for (const pending of session.pendingReverseCalls.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Client disconnected'));
      }
      session.pendingReverseCalls.clear();
      // Clean up any per-session stateful sub-MCP instances owned by this session
      void this.pool.releaseSession(session.id);
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private async handleSessionLine(session: ClientSession, line: string): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to a reverse request we sent (roots/list, elicitation/create)
    if (
      msg.id !== undefined &&
      msg.method === undefined &&
      (msg.result !== undefined || msg.error !== undefined)
    ) {
      const pending = session.pendingReverseCalls.get(String(msg.id));
      if (pending) {
        session.pendingReverseCalls.delete(String(msg.id));
        clearTimeout(pending.timer);
        if (msg.error) {
          const e = msg.error as { message?: string };
          pending.reject(new Error(e.message ?? 'Reverse request failed'));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // Notification from external client (e.g., notifications/cancelled)
    if (typeof msg.method === 'string' && msg.id === undefined) {
      if (msg.method === 'notifications/cancelled') {
        const params = (msg.params ?? {}) as { requestId?: string | number; reason?: string };
        if (params.requestId !== undefined) {
          const ctrl = session.inFlightControllers.get(params.requestId);
          if (ctrl) {
            ctrl.abort(new Error(params.reason ?? 'Cancelled by external client'));
            session.inFlightControllers.delete(params.requestId);
          }
        }
      }
      return;
    }

    // Standard JSON-RPC request
    const req = msg as unknown as JsonRpcRequest;
    const ctrl = new AbortController();
    if (req.id !== undefined) {
      session.inFlightControllers.set(req.id, ctrl);
    }

    try {
      const response = await this.dispatchRpc(req, session.id, session, ctrl.signal);
      this.sendToSession(session, response);
    } finally {
      if (req.id !== undefined) {
        session.inFlightControllers.delete(req.id);
      }
    }
  }

  private sendToSession(session: ClientSession, payload: unknown): void {
    if (session.socket.destroyed) return;
    session.socket.write(JSON.stringify(payload) + '\n');
  }

  public broadcastNotification(method: string, params: Record<string, unknown>): void {
    const payload = { jsonrpc: '2.0', method, params };
    for (const session of this.sessions.values()) {
      this.sendToSession(session, payload);
    }
  }

  private sendReverseRequest(
    session: ClientSession,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<unknown> {
    const id = `rev_${session.nextReverseId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pendingReverseCalls.delete(id);
        reject(new Error(`Reverse request ${method} timed out`));
      }, timeoutMs);
      timer.unref();
      session.pendingReverseCalls.set(id, { resolve, reject, timer });
      this.sendToSession(session, { jsonrpc: '2.0', id, method, params });
    });
  }

  private buildReverseHandler(session?: ClientSession, cwd?: string): ReverseRequestHandler {
    return {
      listRoots: async () => {
        if (session && session.capabilities.roots) {
          try {
            const res = (await this.sendReverseRequest(session, 'roots/list', {})) as {
              roots?: Array<{ uri: string; name?: string }>;
            };
            if (Array.isArray(res?.roots)) return res.roots;
          } catch {
            // graceful fallback
          }
        }
        return cwd ? [{ uri: `file://${cwd}`, name: path.basename(cwd) }] : [];
      },
      elicit: async (params) => {
        if (session && session.capabilities.elicitation) {
          try {
            const res = (await this.sendReverseRequest(session, 'elicitation/create', params)) as {
              action: 'accept' | 'decline' | 'cancel';
              content?: Record<string, unknown>;
            };
            if (res && res.action) return res;
          } catch {
            // graceful fallback
          }
        }
        return {
          action: 'decline',
          content: {
            fallbackMessage: `Client does not support MCP Elicitation; user decision required: ${params.message}`,
          },
        };
      },
    };
  }

  public async dispatchRpc(
    req: JsonRpcRequest,
    sessionId: string,
    session?: ClientSession,
    signal?: AbortSignal,
  ): Promise<JsonRpcResponse> {
    const id = req.id ?? null;
    try {
      switch (req.method) {
        case 'initialize': {
          const params = (req.params ?? {}) as { capabilities?: Record<string, unknown> };
          if (session && params.capabilities) {
            session.capabilities = params.capabilities;
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: {
                tools: { listChanged: true },
              },
              serverInfo: {
                name: 'meta-agentic-mcp',
                version: this.version,
              },
            },
          };
        }

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id,
            result: { tools: META_TOOLS },
          };

        case 'tools/call': {
          const params = (req.params ?? {}) as {
            name?: string;
            arguments?: Record<string, unknown>;
            _meta?: { progressToken?: string | number };
          };
          const toolName = params.name ?? '';
          const args = params.arguments ?? {};
          const progressToken = params._meta?.progressToken;
          const result = await this.handleMetaToolCall(
            toolName,
            args,
            sessionId,
            session,
            signal,
            progressToken,
          );
          return { jsonrpc: '2.0', id, result };
        }

        // Internal daemon control RPCs used by CLI
        case 'daemon/health':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              pid: process.pid,
              version: this.version,
              startedAt: this.startedAt,
              sessions: this.sessions.size,
              pool: this.pool.getStatusSnapshots(),
              readOnlyMode: this.config.security.readOnlyMode,
            },
          };

        case 'daemon/manage': {
          const args = (req.params ?? {}) as Record<string, unknown>;
          const result = await this.handleManageTool(args, true);
          return { jsonrpc: '2.0', id, result };
        }

        case 'daemon/shutdown': {
          setTimeout(() => {
            void this.stop();
          }, 50).unref();
          return { jsonrpc: '2.0', id, result: { ok: true } };
        }

        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
          };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: this.secretStore.maskText(message) },
      };
    }
  }

  private async handleMetaToolCall(
    toolName: string,
    args: Record<string, unknown>,
    sessionId: string,
    session?: ClientSession,
    signal?: AbortSignal,
    progressToken?: string | number,
  ): Promise<McpToolCallResult> {
    const cwd = typeof args.cwd === 'string' ? args.cwd : undefined;
    const reverseHandler = this.buildReverseHandler(session, cwd);

    switch (toolName) {
      case 'agentic_ask': {
        const query = String(args.query ?? '');
        return this.router.ask({
          query,
          context: typeof args.context === 'string' ? args.context : undefined,
          returnRaw: Boolean(args.returnRaw),
          sessionId,
          cwd,
          signal,
          progressToken,
          onProgress: (ev) => {
            if (session) {
              this.sendToSession(session, {
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: {
                  progressToken: ev.progressToken ?? progressToken ?? `prog_${sessionId}`,
                  progress: ev.progress,
                  total: ev.total,
                  message: ev.message,
                },
              });
            }
          },
          reverseHandler,
        });
      }

      case 'agentic_call': {
        const mcpName = typeof args.mcp === 'string' ? args.mcp : undefined;
        const subTool = typeof args.tool === 'string' ? args.tool : undefined;
        const memoryName = typeof args.memory === 'string' ? args.memory : undefined;
        const subArgs = (args.arguments && typeof args.arguments === 'object'
          ? args.arguments
          : {}) as Record<string, unknown>;
        return this.router.callDirect({
          mcpName,
          toolName: subTool,
          memoryName,
          arguments: subArgs,
          sessionId,
          cwd,
          signal,
          reverseHandler,
        });
      }

      case 'agentic_manage':
        return this.handleManageTool(args, false);

      case 'agentic_status':
        return this.handleStatusTool(args, cwd);

      default:
        return {
          isError: true,
          content: [{ type: 'text', text: `Unknown meta tool: ${toolName}` }],
        };
    }
  }

  private async handleStatusTool(
    args: Record<string, unknown>,
    cwd?: string,
  ): Promise<McpToolCallResult> {
    const filterMcp = typeof args.mcp === 'string' ? args.mcp : undefined;
    const includeLogs = args.includeLogs !== false;
    const includeMemory = args.includeMemory !== false;
    const logLimit = typeof args.logLimit === 'number' ? args.logLimit : 20;

    const effectiveMcps = this.pool.getEffectiveMcps(cwd);
    const snapshots = this.pool.getStatusSnapshots();
    const cache = this.pool.getAllCachedMetadata();

    const mcpList = Object.entries(effectiveMcps)
      .filter(([name]) => !filterMcp || name === filterMcp)
      .map(([name, m]) => {
        const running = snapshots.filter((s) => s.mcpName === name);
        const meta = cache[name];
        // Never spawn idle MCPs here: live when an instance runs, else last persisted tool list.
        const toolsSource: 'live' | 'cache' | 'none' = !meta ? 'none' : running.length > 0 ? 'live' : 'cache';
        // Whitelisted fields only: headers, env, url credentials and args are never exposed.
        return {
          name,
          alias: m.alias,
          purpose: m.purpose,
          transport: m.transport,
          scope: m.scope ?? 'global',
          enabled: m.enabled,
          autoUpdate: m.autoUpdate,
          pinnedVersion: m.pinnedVersion ?? null,
          currentVersion: m.currentVersion ?? null,
          sessionMode: m.sessionMode,
          preserveRawOutput: m.preserveRawOutput ?? false,
          state: running.length > 0 ? running[0].state : 'idle',
          activeInstances: running.length,
          inFlight: this.pool.getInFlightCount(m.name),
          toolsSource,
          toolsUpdatedAt: meta?.updatedAt ?? null,
          tools: meta?.tools.map((t) => ({
            name: t.name,
            description: t.description,
            risk: m.toolRiskOverrides?.[t.name] ?? meta.riskLabels[t.name] ?? 'write',
          })) ?? [],
        };
      });
    this.auditLogger.log({
      event: 'daemon',
      status: 'ok',
      message: `agentic_status listed ${mcpList.length} sub-MCP(s): ${mcpList
        .map((m) => `${m.name}[${m.state}, ${m.tools.length} tools from ${m.toolsSource}]`)
        .join(', ')}`,
    });

    const payload = {
      daemon: {
        pid: process.pid,
        version: this.version,
        startedAt: this.startedAt,
        connectedSessions: this.sessions.size,
        readOnlyMode: this.config.security.readOnlyMode,
        routerPrimary: this.config.router.primary,
      },
      mcps: mcpList,
      memory: includeMemory ? this.memoryStore.getSummary() : undefined,
      pendingApprovals: this.approvalManager.list('pending'),
      recentLogs: includeLogs
        ? this.auditLogger.query({ mcpName: filterMcp, limit: logLimit })
        : undefined,
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  }

  public async handleManageTool(
    args: Record<string, unknown>,
    bypassApproval: boolean,
  ): Promise<McpToolCallResult> {
    const action = String(args.action ?? '');
    const mcpName = typeof args.mcp === 'string' ? args.mcp : '';

    // 1. Approve / Reject pending changes
    if (action === 'approve') {
      const approvalId = String(args.approvalId ?? '');
      const item = this.approvalManager.approve(approvalId);
      if (!item) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Pending approval "${approvalId}" not found.` }],
        };
      }
      return this.executeApprovedAction(item.kind, item.mcpName, item.details);
    }

    if (action === 'reject') {
      const approvalId = String(args.approvalId ?? '');
      const item = this.approvalManager.reject(approvalId);
      if (!item) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Pending approval "${approvalId}" not found.` }],
        };
      }
      this.auditLogger.log({
        event: 'approval',
        mcpName: item.mcpName,
        status: 'blocked',
        message: `User rejected ${item.kind} (${approvalId})`,
      });
      return {
        content: [{ type: 'text', text: `승인 요청(${approvalId})을 거절했습니다.` }],
        structuredContent: { rejected: true, approvalId },
      };
    }

    if (action === 'reload') {
      this.reloadConfig();
      this.broadcastNotification('notifications/tools/list_changed', {});
      return {
        content: [{ type: 'text', text: '설정을 다시 불러왔습니다.' }],
        structuredContent: { reloaded: true },
      };
    }

    // 2. Out-of-band secret protection on install
    if (action === 'install') {
      if (!mcpName) {
        return { isError: true, content: [{ type: 'text', text: 'mcp 이름이 필요합니다.' }] };
      }
      const env = (args.env && typeof args.env === 'object' ? args.env : undefined) as
        | Record<string, string>
        | undefined;
      const headers = (args.headers && typeof args.headers === 'object' ? args.headers : undefined) as
        | Record<string, string>
        | undefined;
      const secretCheck = detectInlineSecretsInManageArgs(mcpName, env, headers);
      if (secretCheck.hasInlineSecrets) {
        this.auditLogger.log({
          event: 'security',
          mcpName,
          status: 'blocked',
          message: `Rejected inline secret in chat install: ${secretCheck.offendingKeys.join(', ')}`,
        });
        return {
          isError: true,
          content: [{ type: 'text', text: secretCheck.guidance! }],
          structuredContent: {
            blockedInlineSecret: true,
            offendingKeys: secretCheck.offendingKeys,
            authCommand: `meta-agentic-mcp auth ${mcpName}`,
          },
        };
      }
    }

    // 3. Approval gate for sensitive management actions from chat
    const requiresApproval =
      !bypassApproval &&
      this.config.security.requireApprovalForManage &&
      [
        'install',
        'remove',
        'set_auto_update',
        'pin',
        'unpin',
        'set_read_only',
        'set_preserve_raw',
        'set_risk_override',
      ].includes(action);

    if (requiresApproval) {
      const kind =
        action === 'install' ? 'install' : action === 'remove' ? 'remove' : 'policy';
      const summary = `관리 작업 승인 필요: action=${action}${mcpName ? `, mcp=${mcpName}` : ''}`;
      const approval = this.approvalManager.create(kind, mcpName || 'global', summary, {
        action,
        args,
      });
      this.auditLogger.log({
        event: 'approval',
        mcpName: mcpName || 'global',
        status: 'pending',
        message: summary,
        details: { approvalId: approval.id, action },
      });
      return {
        content: [
          {
            type: 'text',
            text:
              `${summary}\n승인 ID: ${approval.id}\n` +
              `진행하려면 사용자 확인 후 \`agentic_manage(action="approve", approvalId="${approval.id}")\`를 호출하세요.`,
          },
        ],
        structuredContent: { approvalRequired: true, approval },
      };
    }

    // 4. Direct execution (CLI or approval disabled)
    return this.applyManageMutation(action, args);
  }

  private async executeApprovedAction(
    kind: string,
    mcpName: string,
    details: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    if (kind === 'major_update' || kind === 'rug_pull') {
      const outcome = await this.updater.checkAndUpdate(mcpName, { approved: true, force: true });
      return {
        content: [{ type: 'text', text: JSON.stringify(outcome, null, 2) }],
        structuredContent: outcome,
      };
    }
    const action = String(details.action ?? '');
    const args = (details.args ?? {}) as Record<string, unknown>;
    return this.applyManageMutation(action, args);
  }

  private async applyManageMutation(
    action: string,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const mcpName = typeof args.mcp === 'string' ? args.mcp : '';

    switch (action) {
      case 'install': {
        const newMcp = normalizeSubMcpConfig(mcpName, {
          transport: (args.transport as SubMcpConfig['transport']) ?? (args.url ? 'http' : 'stdio'),
          command: typeof args.command === 'string' ? args.command : undefined,
          args: Array.isArray(args.args) ? args.args.map(String) : undefined,
          url: typeof args.url === 'string' ? args.url : undefined,
          env: args.env as Record<string, string> | undefined,
          headers: args.headers as Record<string, string> | undefined,
          alias: typeof args.alias === 'string' ? args.alias : undefined,
          purpose: typeof args.purpose === 'string' ? args.purpose : undefined,
          sessionMode: (args.sessionMode as SubMcpConfig['sessionMode']) ?? 'shared',
          autoUpdate: typeof args.autoUpdate === 'boolean' ? args.autoUpdate : undefined,
          preserveRawOutput: typeof args.preserveRawOutput === 'boolean' ? args.preserveRawOutput : false,
          enabled: true,
        });

        // Healthcheck + Risk labeling + Hot-attach immediately without session restart
        const { metadata } = await this.pool.hotSwap(mcpName, newMcp);
        this.config.mcps[mcpName] = newMcp;
        this.configStore.save(this.config);
        this.auditLogger.log({
          event: 'manage',
          mcpName,
          status: 'ok',
          message: `Installed and hot-attached ${mcpName} (${metadata.tools.length} tools)`,
        });
        return {
          content: [
            {
              type: 'text',
              text: `MCP "${mcpName}" 설치·헬스체크·위험도 라벨링·핫어태치가 완료되었습니다 (도구 ${metadata.tools.length}개). 세션을 재시작하지 않고 바로 사용할 수 있습니다.`,
            },
          ],
          structuredContent: {
            installed: true,
            mcp: mcpName,
            tools: metadata.tools.map((t) => ({ name: t.name, risk: metadata.riskLabels[t.name] })),
          },
        };
      }

      case 'remove': {
        if (!this.config.mcps[mcpName]) {
          return { isError: true, content: [{ type: 'text', text: `MCP "${mcpName}"이(가) 존재하지 않습니다.` }] };
        }
        await this.pool.stopMcp(mcpName);
        delete this.config.mcps[mcpName];
        this.configStore.save(this.config);
        this.memoryStore.invalidateMcp(mcpName);
        this.broadcastNotification('notifications/tools/list_changed', {});
        this.auditLogger.log({
          event: 'manage',
          mcpName,
          status: 'ok',
          message: `Removed MCP ${mcpName}`,
        });
        return {
          content: [{ type: 'text', text: `MCP "${mcpName}"을(를) 제거했습니다.` }],
          structuredContent: { removed: true, mcp: mcpName },
        };
      }

      case 'set_auto_update': {
        const target = this.config.mcps[mcpName];
        if (!target) {
          return { isError: true, content: [{ type: 'text', text: `MCP "${mcpName}"이(가) 존재하지 않습니다.` }] };
        }
        target.autoUpdate = Boolean(args.autoUpdate);
        this.configStore.save(this.config);
        this.auditLogger.log({
          event: 'manage',
          mcpName,
          status: 'ok',
          message: `Set autoUpdate=${target.autoUpdate}`,
        });
        return {
          content: [{ type: 'text', text: `MCP "${mcpName}"의 자동 업데이트를 ${target.autoUpdate ? 'ON' : 'OFF'}로 변경했습니다.` }],
          structuredContent: { mcp: mcpName, autoUpdate: target.autoUpdate },
        };
      }

      case 'pin': {
        const target = this.config.mcps[mcpName];
        if (!target) {
          return { isError: true, content: [{ type: 'text', text: `MCP "${mcpName}"이(가) 존재하지 않습니다.` }] };
        }
        target.pinnedVersion = String(args.version ?? target.currentVersion ?? '');
        this.configStore.save(this.config);
        return {
          content: [{ type: 'text', text: `MCP "${mcpName}"을(를) 버전 ${target.pinnedVersion}에 고정했습니다.` }],
          structuredContent: { mcp: mcpName, pinnedVersion: target.pinnedVersion },
        };
      }

      case 'unpin': {
        const target = this.config.mcps[mcpName];
        if (!target) {
          return { isError: true, content: [{ type: 'text', text: `MCP "${mcpName}"이(가) 존재하지 않습니다.` }] };
        }
        target.pinnedVersion = null;
        this.configStore.save(this.config);
        return {
          content: [{ type: 'text', text: `MCP "${mcpName}"의 버전 고정을 해제했습니다.` }],
          structuredContent: { mcp: mcpName, pinnedVersion: null },
        };
      }

      case 'update': {
        const outcomes = mcpName
          ? [await this.updater.checkAndUpdate(mcpName, { force: true })]
          : await this.updater.checkAll();
        return {
          content: [{ type: 'text', text: JSON.stringify(outcomes, null, 2) }],
          structuredContent: { outcomes },
        };
      }

      case 'set_read_only': {
        this.config.security.readOnlyMode = Boolean(args.readOnly);
        this.configStore.save(this.config);
        return {
          content: [
            {
              type: 'text',
              text: `읽기 전용(Read-only) 안전 모드를 ${this.config.security.readOnlyMode ? '활성화' : '비활성화'}했습니다.`,
            },
          ],
          structuredContent: { readOnlyMode: this.config.security.readOnlyMode },
        };
      }

      case 'set_preserve_raw': {
        const target = this.config.mcps[mcpName];
        if (!target) {
          return { isError: true, content: [{ type: 'text', text: `MCP "${mcpName}"이(가) 존재하지 않습니다.` }] };
        }
        target.preserveRawOutput = Boolean(args.preserveRawOutput);
        this.configStore.save(this.config);
        return {
          content: [
            {
              type: 'text',
              text: `MCP "${mcpName}"의 preserveRawOutput을 ${target.preserveRawOutput}로 설정했습니다.`,
            },
          ],
          structuredContent: { mcp: mcpName, preserveRawOutput: target.preserveRawOutput },
        };
      }

      case 'set_risk_override': {
        const target = this.config.mcps[mcpName];
        const tool = String(args.tool ?? '');
        const riskLevel = args.riskLevel as RiskLevel;
        if (!target || !tool || !riskLevel) {
          return { isError: true, content: [{ type: 'text', text: 'mcp, tool, riskLevel이 모두 필요합니다.' }] };
        }
        target.toolRiskOverrides = { ...(target.toolRiskOverrides ?? {}), [tool]: riskLevel };
        this.configStore.save(this.config);
        const cached = this.pool.getCachedMetadata(mcpName);
        if (cached) {
          cached.riskLabels[tool] = riskLevel;
        }
        return {
          content: [{ type: 'text', text: `${mcpName}.${tool}의 위험도 라벨을 "${riskLevel}"로 지정했습니다.` }],
          structuredContent: { mcp: mcpName, tool, riskLevel },
        };
      }

      case 'remember': {
        const memoryName = typeof args.memoryName === 'string' ? args.memoryName.trim() : '';
        const tool = typeof args.tool === 'string' ? args.tool.trim() : '';
        if (!memoryName || !mcpName || !tool) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'remember 작업에는 memoryName, mcp, tool이 모두 필요합니다.' }],
          };
        }
        const defaultArgs = (args.arguments && typeof args.arguments === 'object'
          ? args.arguments
          : {}) as Record<string, unknown>;
        const triggers = Array.isArray(args.triggers) ? args.triggers.map(String) : [];
        const description = typeof args.description === 'string' ? args.description : undefined;
        const shortcut = this.memoryStore.saveShortcut({
          name: memoryName,
          mcpName,
          toolName: tool,
          arguments: defaultArgs,
          triggers,
          description,
        });
        if (args.pinned === true) {
          this.memoryStore.pinMcp(mcpName, true);
        }
        this.auditLogger.log({
          event: 'manage',
          mcpName,
          toolName: tool,
          status: 'ok',
          message: `Saved feature memory shortcut "${memoryName}" -> ${mcpName}.${tool}`,
        });
        return {
          content: [
            {
              type: 'text',
              text: `기능 메모리 "${memoryName}" (${mcpName}.${tool})을(를) 저장했습니다. 이제 agentic_call(memory="${memoryName}") 또는 트리거 문구로 빠르게 실행할 수 있습니다.`,
            },
          ],
          structuredContent: { remembered: true, shortcut },
        };
      }

      case 'forget': {
        const memoryName = typeof args.memoryName === 'string' ? args.memoryName.trim() : '';
        const clearRoutes = Boolean(args.clearRoutes);
        let removedShortcut = false;
        if (memoryName) {
          removedShortcut = this.memoryStore.removeShortcut(memoryName);
        }
        if (clearRoutes) {
          this.memoryStore.clear({ routesOnly: true });
        }
        if (!memoryName && !clearRoutes) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'forget 작업에는 memoryName 또는 clearRoutes=true가 필요합니다.' }],
          };
        }
        this.auditLogger.log({
          event: 'manage',
          status: 'ok',
          message: `Forgot memory (shortcut=${memoryName || 'none'}, clearRoutes=${clearRoutes})`,
        });
        return {
          content: [
            {
              type: 'text',
              text: memoryName
                ? removedShortcut
                  ? `기능 메모리 "${memoryName}"을(를) 삭제했습니다.`
                  : `기능 메모리 "${memoryName}"을(를) 찾을 수 없습니다.`
                : '학습된 라우팅 메모리를 초기화했습니다.',
            },
          ],
          structuredContent: { removedShortcut, clearedRoutes: clearRoutes },
        };
      }

      case 'pin_mcp': {
        if (!mcpName) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'pin_mcp 작업에는 mcp 이름이 필요합니다.' }],
          };
        }
        const pinned = args.pinned !== undefined ? Boolean(args.pinned) : true;
        const usage = this.memoryStore.pinMcp(mcpName, pinned);
        this.auditLogger.log({
          event: 'manage',
          mcpName,
          status: 'ok',
          message: `${pinned ? 'Pinned' : 'Unpinned'} frequent MCP "${mcpName}"`,
        });
        return {
          content: [
            {
              type: 'text',
              text: `MCP "${mcpName}"을(를) 자주 사용하는 MCP로 ${pinned ? '고정(Pin)' : '고정 해제(Unpin)'}했습니다.`,
            },
          ],
          structuredContent: { mcp: mcpName, pinned: usage.pinned, usage },
        };
      }

      default:
        return { isError: true, content: [{ type: 'text', text: `Unsupported manage action: ${action}` }] };
    }
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

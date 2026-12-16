import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  AgenticConfig,
  JsonRpcRequest,
  JsonRpcResponse,
  CachedToolMetadata,
  McpToolCallResult,
  PendingApproval,
  QuarantineRecord,
  ReverseRequestHandler,
  RiskLevel,
  SubMcpConfig,
} from '../config/types.js';
import { atomicWriteFile, ConfigStore, normalizeSubMcpConfig } from '../config/store.js';
import { SecretStore } from '../config/secrets.js';
import { AuditLogger } from '../logging/audit.js';
import { FeatureItem, featureItemKey, SubMcpPool, toolCacheKey } from '../mcp/pool.js';
import { MemoryStore } from '../memory/memory-store.js';
import { AutoUpdater, VersionResolver } from '../updater/updater.js';
import { InternalRouter, RequestApproval } from '../router/router.js';
import { MAX_BATCH_STEPS, parseArguments, parseBatch, runBatch } from '../router/batch.js';
import { rankTools } from '../router/shortlist.js';
import { localNameFor, RegistryClient } from '../discovery/registry.js';
import { ApprovalManager, detectInlineSecretsInManageArgs, fingerprintCall } from '../security/approval.js';
import { wrapUntrustedData } from '../security/prompt-guard.js';
import { describeLaunch, displaySafe, shellQuote } from '../util/display.js';
import { DEFAULT_MAX_HTTP_BODY_BYTES, DEFAULT_MAX_LINE_CHARS, LineBuffer } from '../util/line-buffer.js';
import { buildStatus, describeTool, searchTools, StatusContext, summarizeApproval } from './status.js';
import { META_TOOLS } from './meta-tools.js';
import {
  applyIpcPermissions,
  cleanupStaleIpcPath,
  isWindowsNamedPipe,
  resolveIpcPath,
} from './ipc.js';

/** Long enough for a person to notice, read and decide. */
const ELICITATION_TIMEOUT_MS = 10 * 60 * 1000;
const ROOTS_TIMEOUT_MS = 15_000;
const MAX_SHOWN_ARGUMENT_CHARS = 4_000;
const MAX_LISTED_ITEMS = 100;
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const PROTOCOL_VERSIONS = new Set([DEFAULT_PROTOCOL_VERSION, '2024-11-05', '2025-06-18', '2025-11-25']);

/** Manage actions that change what runs or what is allowed, so the user decides. */
const APPROVAL_ACTIONS = new Set([
  'install',
  'remove',
  'set_auto_update',
  'pin',
  'unpin',
  'set_read_only',
  'set_preserve_raw',
  'set_risk_override',
]);

interface ClientSession {
  id: string;
  socket: net.Socket;
  buffer: LineBuffer;
  /** Approval questions are asked one at a time. */
  approvalQueue: Promise<unknown>;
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
  maxIpcLineChars?: number;
  maxHttpBodyBytes?: number;
  elicitationTimeoutMs?: number;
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
  private readonly maxIpcLineChars: number;
  private readonly maxHttpBodyBytes: number;
  private readonly elicitationTimeoutMs: number;
  private readonly startedAt = new Date().toISOString();
  private readonly version = '0.1.0';

  constructor(options: DaemonOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.maxIpcLineChars = options.maxIpcLineChars ?? DEFAULT_MAX_LINE_CHARS;
    this.maxHttpBodyBytes = options.maxHttpBodyBytes ?? DEFAULT_MAX_HTTP_BODY_BYTES;
    this.elicitationTimeoutMs = options.elicitationTimeoutMs ?? ELICITATION_TIMEOUT_MS;
    this.configStore = new ConfigStore(options.homeDir);
    this.configStore.ensureDirs();
    this.config = options.config ?? this.configStore.load();
    const droppedLegacyFlag = !options.config && this.configStore.hasLegacyDestructiveFlag();
    if (!this.configStore.exists() || droppedLegacyFlag) {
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
    if (droppedLegacyFlag) {
      this.auditLogger.log({
        event: 'daemon',
        status: 'ok',
        message:
          'security.requireApprovalForDestructive was saved as true by an older version that never enforced it; it is now false. Set it to true in config.json to require approval.',
      });
    }
    this.approvalManager = new ApprovalManager(this.config.security.approvalTtlMinutes * 60_000);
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

    this.pool.setOnQuarantine((mcp, records) => this.requestQuarantineRelease(mcp, records));
    this.router.setQuarantineHint((mcp, meta) => this.describeQuarantineRelease(mcp, meta));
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
    this.approvalManager.setTtl(this.config.security.approvalTtlMinutes * 60_000);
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
        this.handleHttpRequest(req, res).catch((err) => {
          this.auditLogger.log({
            event: 'daemon',
            status: 'error',
            message: `HTTP bridge request failed: ${err instanceof Error ? err.message : String(err)}`,
          });
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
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
    if (!isLoopbackHostHeader(req.headers.host)) {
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
    if (!this.httpToken || !constantTimeEquals(req.headers.authorization ?? '', `Bearer ${this.httpToken}`)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized: invalid or missing local daemon token' }));
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    const body = await readBody(req, this.maxHttpBodyBytes);
    if (body === null) {
      res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ error: `Request body exceeds ${this.maxHttpBodyBytes} bytes` }));
      return;
    }

    const rpcReq = parseRpcObject(body) as JsonRpcRequest | null;
    if (!rpcReq) {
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
      buffer: new LineBuffer(this.maxIpcLineChars),
      approvalQueue: Promise.resolve(),
      capabilities: {},
      inFlightControllers: new Map(),
      pendingReverseCalls: new Map(),
      nextReverseId: 1,
    };
    this.sessions.set(session.id, session);
    socket.setEncoding('utf8');

    socket.on('data', (chunk: string) => {
      try {
        for (const line of session.buffer.push(chunk)) void this.handleSessionLine(session, line);
      } catch (err) {
        this.auditLogger.log({
          event: 'security',
          sessionId: session.id,
          status: 'blocked',
          message: `Closed client connection: ${err instanceof Error ? err.message : String(err)}`,
        });
        socket.destroy();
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
    const msg = parseRpcObject(line);
    if (!msg) return;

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
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const id = `rev_${session.nextReverseId++}`;
    return new Promise((resolve, reject) => {
      const onAbort = () => settle(() => reject(new Error('Request cancelled')));
      const settle = (finish: () => void) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        session.pendingReverseCalls.delete(id);
        finish();
      };
      const timer = setTimeout(
        () => settle(() => reject(new Error(`Reverse request ${method} timed out`))),
        timeoutMs,
      );
      timer.unref();
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      session.pendingReverseCalls.set(id, {
        resolve: (val) => settle(() => resolve(val)),
        reject: (err) => settle(() => reject(err)),
        timer,
      });
      this.sendToSession(session, { jsonrpc: '2.0', id, method, params });
    });
  }

  private buildReverseHandler(
    sessionId: string,
    session?: ClientSession,
    cwd?: string,
    signal?: AbortSignal,
  ): ReverseRequestHandler {
    return {
      ownerId: sessionId,
      listRoots: async () => {
        if (session && session.capabilities.roots) {
          try {
            const res = (await this.sendReverseRequest(session, 'roots/list', {}, ROOTS_TIMEOUT_MS)) as {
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
            const res = (await this.sendReverseRequest(
              session,
              'elicitation/create',
              params,
              this.elicitationTimeoutMs,
              signal,
            )) as {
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
          const params = (req.params ?? {}) as {
            protocolVersion?: string;
            capabilities?: Record<string, unknown>;
          };
          if (session && params.capabilities) {
            session.capabilities = params.capabilities;
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: PROTOCOL_VERSIONS.has(params.protocolVersion ?? '')
                ? params.protocolVersion
                : DEFAULT_PROTOCOL_VERSION,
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

        // Internal daemon control RPCs used by CLI. Those that approve or stop things need the IPC socket.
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

        case 'daemon/approvals': {
          if (!session) return methodNotFound(id, req.method);
          const approvals = this.approvalManager
            .list('pending')
            .map((a) => ({ ...summarizeApproval(a), target: this.secretStore.maskText(a.target ?? '') }));
          return { jsonrpc: '2.0', id, result: { approvals } };
        }

        case 'daemon/manage': {
          if (!session) return methodNotFound(id, req.method);
          const args = (req.params ?? {}) as Record<string, unknown>;
          const result = await this.handleManageTool(args, true);
          return { jsonrpc: '2.0', id, result };
        }

        case 'daemon/shutdown': {
          if (!session) return methodNotFound(id, req.method);
          setTimeout(() => {
            void this.stop();
          }, 50).unref();
          return { jsonrpc: '2.0', id, result: { ok: true } };
        }

        default:
          return methodNotFound(id, req.method);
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
    const reverseHandler = this.buildReverseHandler(sessionId, session, cwd, signal);
    const requestApproval = this.destructiveApprover(session, signal);
    const reportProgress = (progress: number, total: number | undefined, message: string, token = progressToken) => {
      if (!session) return;
      this.sendToSession(session, {
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progressToken: token ?? `prog_${sessionId}`, progress, total, message },
      });
    };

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
          onProgress: (ev) => reportProgress(ev.progress, ev.total, ev.message, ev.progressToken),
          requestApproval,
          reverseHandler,
        });
      }

      case 'agentic_call': {
        const callOne = (step: {
          mcp?: unknown;
          tool?: unknown;
          memory?: unknown;
          resource?: unknown;
          prompt?: unknown;
          arguments?: unknown;
        }) => {
          const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
          return this.router.callDirect({
            mcpName: str(step.mcp),
            toolName: str(step.tool),
            memoryName: str(step.memory),
            resourceUri: str(step.resource),
            promptName: str(step.prompt),
            arguments: parseArguments(step.arguments),
            sessionId,
            cwd,
            signal,
            reverseHandler,
            requestApproval,
          });
        };
        if (args.calls === undefined) return callOne(args);
        if (!Array.isArray(args.calls)) {
          return errorResult(`\`calls\` must be an array of up to ${MAX_BATCH_STEPS} steps.`);
        }
        let plan;
        try {
          plan = parseBatch(args);
        } catch (err) {
          return errorResult(`Batch not started: ${err instanceof Error ? err.message : String(err)}`);
        }
        return runBatch(plan, callOne, {
          signal,
          // Keeps the client's timeout from firing during a long batch.
          onStep: progressToken === undefined ? undefined : reportProgress,
        });
      }

      case 'agentic_manage':
        return this.handleManageTool(args, false, { session, signal });

      case 'agentic_status':
        return this.handleStatusTool(args, { sessionId, cwd, signal });

      default:
        return {
          isError: true,
          content: [{ type: 'text', text: `Unknown meta tool: ${toolName}` }],
        };
    }
  }

  private async handleStatusTool(
    args: Record<string, unknown>,
    opts: { sessionId: string; cwd?: string; signal?: AbortSignal },
  ): Promise<McpToolCallResult> {
    const { cwd } = opts;
    const mcpName = typeof args.mcp === 'string' ? args.mcp : undefined;

    if (args.list === 'resources' || args.list === 'prompts') {
      if (!mcpName) return errorResult('list에는 mcp 이름이 필요합니다.');
      return this.listFeature(mcpName, args.list, typeof args.query === 'string' ? args.query : undefined, opts);
    }

    // Anything withheld keeps an open request, also after a restart or when the last one expired.
    for (const mcp of Object.values(this.pool.getEffectiveMcps(cwd))) {
      const records = this.pool.getCachedMetadata(mcp)?.quarantined ?? {};
      if (Object.keys(records).length > 0) this.requestQuarantineRelease(mcp, records);
    }
    const ctx: StatusContext = {
      config: this.config,
      pool: this.pool,
      memoryStore: this.memoryStore,
      auditLogger: this.auditLogger,
      pendingApprovals: this.approvalManager.list('pending'),
      untrusted: this.pool.getUntrustedProject(cwd),
      daemon: {
        pid: process.pid,
        version: this.version,
        startedAt: this.startedAt,
        connectedSessions: this.sessions.size,
      },
    };

    if (typeof args.tool === 'string') {
      if (mcpName) {
        if (!this.pool.getEffectiveMcps(cwd)[mcpName]) {
          return errorResult(this.pool.describeMissingMcp(mcpName, cwd));
        }
        // Asking for one tool of an MCP that was never listed is a reason to start it.
        await this.pool.ensureToolsKnown(mcpName, opts);
      }
      return describeTool(ctx, args.tool, mcpName, cwd);
    }
    if (typeof args.query === 'string' && args.query.trim()) {
      return searchTools(ctx, args.query, mcpName, cwd);
    }
    return buildStatus(ctx, args, cwd);
  }

  private async listFeature(
    mcpName: string,
    feature: 'resources' | 'prompts',
    query: string | undefined,
    opts: { sessionId: string; cwd?: string; signal?: AbortSignal },
  ): Promise<McpToolCallResult> {
    if (!this.pool.getEffectiveMcps(opts.cwd)[mcpName]) {
      return errorResult(this.pool.describeMissingMcp(mcpName, opts.cwd));
    }
    let listing;
    try {
      listing = await this.pool.useFeature(mcpName, feature, `${feature}/list`, async (_c, l) => l, opts);
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      return errorResult(this.secretStore.maskText(err instanceof Error ? err.message : String(err)));
    }
    const allowed = listing.items.filter((item) => !listing.quarantined[featureItemKey(item)]);
    const matching = query
      ? rankTools(
          query,
          allowed.map((item) => ({
            mcpName: '',
            tool: { name: item.name ?? featureItemKey(item), description: `${item.description ?? ''} ${featureItemKey(item)}` },
            risk: 'read' as const,
            item,
          })),
        )
          .filter((r) => r.score > 0)
          .map((r) => (r.entry as unknown as { item: FeatureItem }).item)
      : allowed;
    const items = matching.slice(0, MAX_LISTED_ITEMS).map((item) => ({
      name: item.name,
      uri: item.uri,
      uriTemplate: item.uriTemplate,
      mimeType: item.mimeType,
      description: item.description ? displaySafe(item.description, 200) : undefined,
      arguments: item.arguments?.map((a) => ({ name: a.name, required: a.required })),
    }));
    const quarantined = Object.keys(listing.quarantined).map((k) => displaySafe(k, 200));
    const payload = this.secretStore.maskUnknown({
      mcp: mcpName,
      total: matching.length,
      [feature]: items,
      ...(quarantined.length > 0 ? { quarantined } : {}),
    });
    return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
  }

  /** The user can answer in their client right now. URL-only elicitation cannot show a yes/no question. */
  private canAskUser(session?: ClientSession): session is ClientSession {
    const elicitation = session?.capabilities.elicitation as Record<string, unknown> | undefined;
    return Boolean(elicitation) && (!('url' in elicitation!) || 'form' in elicitation!);
  }

  /**
   * Gets the user's decision on an open request: through the client when it supports elicitation,
   * otherwise the request stays pending for the CLI. Nothing an agent sends can approve it.
   */
  private async askUser(
    approval: PendingApproval,
    session?: ClientSession,
    signal?: AbortSignal,
  ): Promise<PendingApproval['status']> {
    if (this.config.security.approvalChannel !== 'user' || !this.canAskUser(session)) return approval.status;
    const ask = async () => {
      if (approval.status !== 'pending') return; // decided in the CLI meanwhile
      let action: string | undefined;
      try {
        const answer = (await this.sendReverseRequest(
          session,
          'elicitation/create',
          {
            message: this.secretStore.maskText(
              `[meta-agentic-mcp] ${approval.summary}\n\n${approval.target ?? ''}\n\n허용하시겠습니까?`,
            ),
            requestedSchema: { type: 'object', properties: {} },
          },
          this.elicitationTimeoutMs,
          signal,
        )) as { action?: string } | undefined;
        action = answer?.action;
      } catch (err) {
        if (signal?.aborted) throw err;
        return; // no answer: the request stays open for the CLI
      }
      if (action === 'accept') this.approve(approval.id, 'elicitation');
      else if (action === 'decline') this.reject(approval.id, 'elicitation');
    };
    const turn = session.approvalQueue.then(ask, ask);
    session.approvalQueue = turn.catch(() => {});
    await turn;
    return approval.status;
  }

  private approve(id: string, channel: 'elicitation' | 'cli' | 'chat'): PendingApproval | undefined {
    const item = this.approvalManager.approve(id);
    if (item) {
      this.auditLogger.log({
        event: 'approval',
        mcpName: item.mcpName,
        status: 'ok',
        message: `Approved ${item.kind} (${id}) via ${channel}`,
      });
    }
    return item;
  }

  private reject(id: string, channel: 'elicitation' | 'cli' | 'chat'): PendingApproval | undefined {
    const item = this.approvalManager.reject(id);
    if (item) {
      this.auditLogger.log({
        event: 'approval',
        mcpName: item.mcpName,
        status: 'blocked',
        message: `User rejected ${item.kind} (${id}) via ${channel}`,
      });
    }
    return item;
  }

  private approvalPendingResult(approval: PendingApproval, extra = ''): McpToolCallResult {
    const how =
      this.config.security.approvalChannel === 'chat'
        ? `진행하려면 사용자 확인 후 \`agentic_manage(action="approve", approvalId="${approval.id}")\`를 호출하세요.`
        : `사용자가 터미널에서 \`meta-agentic-mcp approve ${approval.id}\`를 실행해야 진행됩니다. 에이전트가 대신 승인할 수 없습니다.`;
    const target = this.secretStore.maskText(approval.target ?? '');
    return {
      content: [
        {
          type: 'text',
          text: [approval.summary, target, extra, `승인 ID: ${approval.id}`, how].filter(Boolean).join('\n'),
        },
      ],
      structuredContent: { approvalRequired: true, approval: { ...summarizeApproval(approval), target } },
    };
  }

  private rejectedResult(approvalId: string): McpToolCallResult {
    return {
      content: [{ type: 'text', text: `승인 요청(${approvalId})을 거절했습니다.` }],
      structuredContent: { rejected: true, approvalId },
    };
  }

  /** One-time permission for one destructive call with exactly these arguments. */
  private destructiveApprover(session?: ClientSession, signal?: AbortSignal): RequestApproval {
    return async ({ mcp, toolName, arguments: callArgs }) => {
      const fingerprint = fingerprintCall('destructive', toolCacheKey(mcp), describeLaunch(mcp), toolName, callArgs);
      if (this.approvalManager.consume(fingerprint)) return null;

      const shown = displaySafe(JSON.stringify(callArgs));
      const approval = this.approvalManager.create(
        'destructive',
        mcp.name,
        `되돌릴 수 없는 도구 실행 승인 필요: ${mcp.name}.${displaySafe(toolName, 100)}`,
        {},
        {
          target:
            `arguments: ${shown.slice(0, MAX_SHOWN_ARGUMENT_CHARS)}` +
            (shown.length > MAX_SHOWN_ARGUMENT_CHARS ? `… (전체 ${shown.length}자 중 앞부분)` : ''),
          fingerprint,
        },
      );
      const status = await this.askUser(approval, session, signal);
      if (status === 'approved' && this.approvalManager.consume(fingerprint)) return null;
      if (status === 'rejected') return { ...this.rejectedResult(approval.id), isError: true };
      this.auditLogger.log({
        event: 'approval',
        mcpName: mcp.name,
        toolName,
        riskLevel: 'destructive',
        status: 'pending',
        message: approval.summary,
        details: { approvalId: approval.id },
      });
      const pending = this.approvalPendingResult(
        approval,
        '승인되면 같은 인자로 agentic_call을 다시 호출하세요. 1회만 실행됩니다.',
      );
      return {
        ...pending,
        isError: true,
        structuredContent: {
          ...(pending.structuredContent as object),
          retry: { mcp: mcp.name, tool: toolName, arguments: callArgs },
        },
      };
    };
  }

  /** Opens (or finds) the request to release these exact flagged definitions. */
  private requestQuarantineRelease(
    mcp: SubMcpConfig,
    records: Record<string, QuarantineRecord>,
  ): PendingApproval {
    const cacheKey = toolCacheKey(mcp);
    const entries = Object.entries(records).sort(([a], [b]) => (a < b ? -1 : 1));
    const fingerprints = entries.map(([, rec]) => rec.fingerprint);
    return this.approvalManager.create(
      'rug_pull',
      mcp.name,
      `의심스러운 도구 설명 격리: ${mcp.name} (${entries.length}개)`,
      { quarantine: true, cacheKey, fingerprints },
      {
        target: entries.map(([name, rec]) => `${displaySafe(name, 100)}: ${rec.excerpt ?? rec.reason}`).join('\n'),
        fingerprint: fingerprintCall('quarantine', cacheKey, fingerprints),
      },
    );
  }

  private describeQuarantineRelease(mcp: SubMcpConfig, meta: CachedToolMetadata): string {
    const approval = this.requestQuarantineRelease(mcp, meta.quarantined ?? {});
    return `사용자가 \`meta-agentic-mcp approvals\`로 내용을 확인하고 \`meta-agentic-mcp approve ${approval.id}\`를 실행해야 사용할 수 있습니다.`;
  }

  private async discover(args: Record<string, unknown>): Promise<McpToolCallResult> {
    const query = typeof args.query === 'string' ? args.query : '';
    if (!query.trim()) return errorResult('discover 작업에는 query가 필요합니다.');
    try {
      const results = await new RegistryClient(this.config.discovery.registryUrl).search(
        query,
        typeof args.limit === 'number' ? args.limit : 10,
      );
      this.auditLogger.log({ event: 'manage', status: 'ok', message: `Registry search: ${results.length} result(s)` });
      return {
        content: [
          {
            type: 'text',
            text:
              results.length === 0
                ? 'MCP Registry에서 찾지 못했습니다. 이름에 들어갈 만한 영어 단어 하나로 다시 검색해 보세요.'
                : `${wrapUntrustedData('mcp_registry', JSON.stringify(results))}\n` +
                  '누구나 등록할 수 있는 목록입니다. 설치하려면 agentic_manage(action="install", registry="<name>")를 호출하세요. 사용자가 승인해야 설치됩니다.',
          },
        ],
        structuredContent: { source: 'mcp_registry', untrusted: true, results },
      };
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  }

  /** Replaces a registry name with the exact command or URL, which is then what the user approves. */
  private async resolveFromRegistry(
    registryName: string,
    args: Record<string, unknown>,
  ): Promise<{ args: Record<string, unknown>; requiredSecrets: string[] }> {
    const given = typeof args.mcp === 'string' && !args.mcp.includes('/') ? args.mcp : undefined;
    const localName = given ?? localNameFor(registryName);
    if (!given && this.config.mcps[localName]) {
      throw new Error(`MCP "${localName}"이(가) 이미 있습니다. mcp에 다른 이름을 지정하세요.`);
    }
    const resolved = await new RegistryClient(this.config.discovery.registryUrl).resolve(registryName, localName, {
      preferRemote: args.transport === 'http',
    });
    const { config } = resolved;
    if (typeof args.version === 'string' && args.version !== config.pinnedVersion) {
      throw new Error(`레지스트리의 최신 버전은 ${config.pinnedVersion ?? '원격 URL'}입니다. 다른 버전은 command와 args로 설치하세요.`);
    }
    const extraArgs = Array.isArray(args.args) ? args.args.map(String) : [];
    const env = { ...config.env, ...(args.env as Record<string, string> | undefined) };
    const headers = { ...config.headers, ...(args.headers as Record<string, string> | undefined) };
    const missing = resolved.missingInputs.filter((name) =>
      name.startsWith('args:')
        ? extraArgs.length === 0
        : !(name.replace(/^env\./, '') in env) && !(name.replace(/^headers\./, '') in headers),
    );
    if (missing.length > 0) {
      throw new Error(`"${displaySafe(registryName, 200)}" 설치에 필요한 값이 빠졌습니다: ${missing.join(', ')}`);
    }
    const { registry: _registry, transport: _transport, command: _command, url: _url, ...rest } = args;
    return {
      args: {
        ...rest,
        ...config,
        mcp: localName,
        args: config.args ? [...config.args, ...extraArgs] : undefined,
        env: Object.keys(env).length > 0 ? env : undefined,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
      },
      requiredSecrets: resolved.requiredSecrets,
    };
  }

  /** `bypassApproval` is for the CLI, where the user typed the command. */
  public async handleManageTool(
    args: Record<string, unknown>,
    bypassApproval: boolean,
    caller: { session?: ClientSession; signal?: AbortSignal } = {},
  ): Promise<McpToolCallResult> {
    const action = String(args.action ?? '');
    let mcpName = typeof args.mcp === 'string' ? args.mcp : '';
    const chatMayApprove = this.config.security.approvalChannel === 'chat';

    // 1. Approve / Reject pending changes
    if (action === 'approve') {
      const item = this.approvalManager.get(String(args.approvalId ?? ''));
      if (!item || item.status !== 'pending') {
        return errorResult(`Pending approval "${displaySafe(String(args.approvalId ?? ''), 60)}" not found.`);
      }
      if (bypassApproval || chatMayApprove) {
        this.approve(item.id, bypassApproval ? 'cli' : 'chat');
      } else {
        const status = await this.askUser(item, caller.session, caller.signal);
        if (status === 'rejected') return this.rejectedResult(item.id);
        if (status !== 'approved') {
          this.auditLogger.log({
            event: 'security',
            mcpName: item.mcpName,
            status: 'blocked',
            message: `Refused approval from chat for ${item.kind} (${item.id})`,
          });
          return { ...this.approvalPendingResult(item), isError: true };
        }
      }
      return this.executeApprovedAction(item);
    }

    if (action === 'reject') {
      const approvalId = String(args.approvalId ?? '');
      if (!this.reject(approvalId, bypassApproval ? 'cli' : 'chat')) {
        return errorResult(`Pending approval "${displaySafe(approvalId, 60)}" not found.`);
      }
      return this.rejectedResult(approvalId);
    }

    if (action === 'reload') {
      this.reloadConfig();
      this.broadcastNotification('notifications/tools/list_changed', {});
      return {
        content: [{ type: 'text', text: '설정을 다시 불러왔습니다.' }],
        structuredContent: { reloaded: true },
      };
    }

    if (action === 'discover') {
      return this.discover(args);
    }

    // 2. Out-of-band secret protection on install
    let requiredSecrets: string[] = [];
    if (action === 'install') {
      const registryName =
        typeof args.registry === 'string'
          ? args.registry
          : mcpName.includes('/') && !args.command && !args.url
            ? mcpName
            : undefined;
      if (registryName) {
        try {
          ({ args, requiredSecrets } = await this.resolveFromRegistry(registryName, args));
        } catch (err) {
          return errorResult(err instanceof Error ? err.message : String(err));
        }
        mcpName = String(args.mcp);
      }
      if (!mcpName) {
        return { isError: true, content: [{ type: 'text', text: 'mcp 이름이 필요합니다.' }] };
      }
      if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(mcpName)) {
        return errorResult('mcp 이름에는 글자, 숫자, 공백, `.`, `_`, `-`만 64자까지 쓸 수 있습니다.');
      }
      const env = (args.env && typeof args.env === 'object' ? args.env : undefined) as
        | Record<string, string>
        | undefined;
      const headers = (args.headers && typeof args.headers === 'object' ? args.headers : undefined) as
        | Record<string, string>
        | undefined;
      const secretCheck = detectInlineSecretsInManageArgs(mcpName, env, headers, {
        command: args.command,
        args: args.args,
        url: args.url,
      });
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

    const missingSecrets = requiredSecrets.filter((key) => this.secretStore.get(key) === undefined);
    const secretNote =
      missingSecrets.length > 0
        ? `먼저 터미널에서 비밀 값을 저장하세요(채팅에 입력하지 마세요): ${missingSecrets
            .map((key) => `\`meta-agentic-mcp auth ${shellQuote(mcpName)} --key ${key}\``)
            .join(', ')}`
        : '';

    // 3. Approval gate for sensitive management actions from chat
    if (!bypassApproval && this.config.security.requireApprovalForManage && APPROVAL_ACTIONS.has(action)) {
      const kind = action === 'install' ? 'install' : action === 'remove' ? 'remove' : 'policy';
      const summary = `관리 작업 승인 필요: action=${action}${mcpName ? `, mcp=${displaySafe(mcpName, 64)}` : ''}`;
      const approval = this.approvalManager.create(
        kind,
        mcpName || 'global',
        summary,
        { action, args },
        {
          target: this.describeManageTarget(action, mcpName, args),
          fingerprint: fingerprintCall('manage', action, args),
        },
      );
      this.auditLogger.log({
        event: 'approval',
        mcpName: mcpName || 'global',
        status: 'pending',
        message: summary,
        details: { approvalId: approval.id, action },
      });
      const status = await this.askUser(approval, caller.session, caller.signal);
      if (status === 'approved') return this.executeApprovedAction(approval);
      if (status === 'rejected') return this.rejectedResult(approval.id);
      const pending = this.approvalPendingResult(approval, secretNote);
      return missingSecrets.length === 0
        ? pending
        : { ...pending, structuredContent: { ...(pending.structuredContent as object), missingSecrets } };
    }

    // 4. Direct execution (CLI or approval disabled)
    const result = await this.applyManageMutation(action, args);
    return action === 'update' && !bypassApproval ? this.settleUpdateApprovals(result, caller) : result;
  }

  /** Updates that stopped for approval are put to the user right away when their client allows it. */
  private async settleUpdateApprovals(
    result: McpToolCallResult,
    caller: { session?: ClientSession; signal?: AbortSignal },
  ): Promise<McpToolCallResult> {
    const { outcomes } = result.structuredContent as { outcomes: Array<{ approval?: PendingApproval }> };
    const replies: McpToolCallResult[] = [];
    for (const { approval } of outcomes) {
      if (!approval) continue;
      const status = await this.askUser(approval, caller.session, caller.signal);
      replies.push(
        status === 'approved'
          ? await this.executeApprovedAction(approval)
          : status === 'rejected'
            ? this.rejectedResult(approval.id)
            : this.approvalPendingResult(approval),
      );
    }
    if (replies.length === 0) return result;
    const visible = outcomes.map((o) => (o.approval ? { ...o, approval: summarizeApproval(o.approval) } : o));
    return {
      content: [{ type: 'text', text: JSON.stringify(visible, null, 2) }, ...replies.flatMap((r) => r.content)],
      structuredContent: { outcomes: visible },
    };
  }

  private describeManageTarget(action: string, mcpName: string, args: Record<string, unknown>): string {
    const current = this.config.mcps[mcpName];
    if (action === 'install') {
      return [
        describeLaunch(args as Partial<SubMcpConfig>),
        typeof args.source === 'string' ? `source: ${displaySafe(args.source, 200)}` : '',
        current ? `replaces: ${describeLaunch(current)}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    }
    if (action === 'remove') return current ? describeLaunch(current) : '';
    return Object.entries(args)
      .filter(([k]) => k !== 'action')
      .map(([k, v]) => `${displaySafe(k, 60)}: ${displaySafe(JSON.stringify(v) ?? '', 300)}`)
      .join('\n');
  }

  private async executeApprovedAction(item: PendingApproval): Promise<McpToolCallResult> {
    const { kind, mcpName, details } = item;
    if (kind === 'destructive') {
      return {
        content: [
          { type: 'text', text: '승인했습니다. 에이전트가 같은 인자로 다시 호출하면 1회 실행됩니다.' },
        ],
        structuredContent: { approved: true, approvalId: item.id },
      };
    }
    if (details.quarantine === true) {
      const released = this.pool.acceptQuarantined(String(details.cacheKey), details.fingerprints as string[]);
      return {
        content: [
          { type: 'text', text: `격리를 해제했습니다: ${released.map((n) => displaySafe(n, 100)).join(', ') || mcpName}` },
        ],
        structuredContent: { released },
      };
    }
    if (kind === 'major_update' || kind === 'rug_pull') {
      const outcome = await this.updater.checkAndUpdate(mcpName, {
        approved: true,
        force: true,
        approvedVersion: details.toVersion as string | undefined,
        acceptFingerprints: details.fingerprints as string[] | undefined,
      });
      const visible = outcome.approval ? { ...outcome, approval: summarizeApproval(outcome.approval) } : outcome;
      return {
        content: [{ type: 'text', text: JSON.stringify(visible, null, 2) }],
        structuredContent: visible,
      };
    }
    try {
      return await this.applyManageMutation(String(details.action ?? ''), details.args as Record<string, unknown>);
    } catch (err) {
      // Usually a missing secret or a typo in the environment: keep the request so the user can retry.
      this.approvalManager.reopen(item.id);
      const reason = this.secretStore.maskText(err instanceof Error ? err.message : String(err));
      return errorResult(
        `적용하지 못했습니다: ${reason}\n원인을 고친 뒤 터미널에서 \`meta-agentic-mcp approve ${item.id}\`를 다시 실행하면 됩니다.`,
      );
    }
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
          pinnedVersion: typeof args.pinnedVersion === 'string' ? args.pinnedVersion : undefined,
          source: typeof args.source === 'string' ? args.source : undefined,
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
        const quarantined = Object.keys(metadata.quarantined ?? {});
        return {
          content: [
            {
              type: 'text',
              text: `MCP "${mcpName}" 설치·헬스체크·위험도 라벨링·핫어태치가 완료되었습니다 (도구 ${metadata.tools.length}개). 세션을 재시작하지 않고 바로 사용할 수 있습니다.${
                quarantined.length > 0
                  ? ` 설명에 모델을 조종하려는 지시문이 있는 도구 ${quarantined.length}개는 격리했습니다: ${quarantined.map((n) => displaySafe(n, 100)).join(', ')}`
                  : ''
              }`,
            },
          ],
          structuredContent: {
            installed: true,
            mcp: mcpName,
            ...(quarantined.length > 0 ? { quarantined } : {}),
            tools: metadata.tools.filter((t) => !metadata.quarantined?.[t.name]).map((t) => ({ name: t.name, risk: metadata.riskLabels[t.name] })),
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
        this.pool.forgetMetadata(mcpName);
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

function errorResult(text: string): McpToolCallResult {
  return { isError: true, content: [{ type: 'text', text }] };
}

function methodNotFound(id: string | number | null, method: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

/** Parses one message. Valid JSON that is not an object (`null`, `1`, `[]`) is no message either. */
function parseRpcObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Exact match on the host name: `127.0.0.1.evil.com` is not loopback. */
export function isLoopbackHostHeader(header: string | undefined): boolean {
  const match = (header ?? '').toLowerCase().match(/^(\[[0-9a-f:]+\]|[^:[\]]+)(?::\d{1,5})?$/);
  return match !== null && ['127.0.0.1', 'localhost', '[::1]'].includes(match[1]);
}

/** Hashing first makes both sides equally long, so neither length nor content leaks through timing. */
function constantTimeEquals(a: string, b: string): boolean {
  const digest = (v: string) => crypto.createHash('sha256').update(v).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

/** The request body, or null when it is larger than allowed. */
async function readBody(req: http.IncomingMessage, maxBytes: number): Promise<string | null> {
  if (Number(req.headers['content-length'] ?? 0) > maxBytes) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  return new Promise((resolve, reject) => {
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.pause();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

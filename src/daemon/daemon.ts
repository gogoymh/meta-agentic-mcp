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
  McpToolDefinition,
  PendingApproval,
  QuarantineRecord,
  ReverseRequestHandler,
  RiskLevel,
  SubMcpConfig,
} from '../config/types.js';
import { atomicWriteFile, ConfigStore, normalizeSubMcpConfig } from '../config/store.js';
import { SecretStore } from '../config/secrets.js';
import { AuditLogger } from '../logging/audit.js';
import type { ProgressUpdate } from '../mcp/client-interface.js';
import { FeatureItem, featureItemKey, SubMcpPool, toolCacheKey } from '../mcp/pool.js';
import { MemoryStore } from '../memory/memory-store.js';
import { AutoUpdater, VersionResolver } from '../updater/updater.js';
import { InternalRouter, RequestApproval } from '../router/router.js';
import { BatchStep, MAX_BATCH_STEPS, parseArguments, parseBatch, runBatch } from '../router/batch.js';
import { buildMacro, createCallGrouping, describeParameters, expandMacro, findRepeatedSequence } from '../router/macros.js';
import { openApiConfigFromInput } from '../mcp/openapi-client.js';
import {
  autoMacroToEvict,
  buildAutoMacro,
  completedSequence,
  freeAutoName,
  isAutoMacro,
  macroSignature,
  RecentCalls,
} from '../router/auto-macro.js';
import { stepValues } from '../router/step-values.js';
import { hasRelativePath, sharedCwdNote } from '../router/shared-cwd.js';
import { fitReply, parseMaxChars, parseSelect, readKept, ResultStore, selectReply } from '../router/results.js';
import { withRedactionNotice } from '../router/redaction.js';
import { rankTools } from '../router/shortlist.js';
import { localNameFor, RegistryClient } from '../discovery/registry.js';
import { ApprovalManager, detectInlineSecretsInManageArgs, fingerprintCall } from '../security/approval.js';
import { wrapUntrustedData } from '../security/prompt-guard.js';
import { BuildInfo, describeBuild, installedBuild, PACKAGE_ROOT, packageVersion, runningBuild } from '../util/build-info.js';
import { describeLaunch, displaySafe, shellQuote } from '../util/display.js';
import { DEFAULT_MAX_HTTP_BODY_BYTES, DEFAULT_MAX_LINE_CHARS, LineBuffer } from '../util/line-buffer.js';
import { buildStatus, describeTool, searchTools, StatusContext, summarizeApproval } from './status.js';
import { META_TOOLS } from './meta-tools.js';
import { JobRegistry, jobStatusReply, jobVisible, runningJobReply } from './jobs.js';
import { buildHubInstructions, connectedNamesBlurb } from './instructions.js';
import { reapOrphans } from '../mcp/process-group.js';
import {
  applyIpcPermissions,
  isWindowsNamedPipe,
  resolveIpcPath,
} from './ipc.js';
import { InstanceLock } from './instance-lock.js';
import { checkInstalledSource, installedSourceSignature } from '../updater/install-source.js';
import { failureSummary, rollbackInstall, UpdateOutcome, updateFromSource } from '../updater/self-update.js';
import { clearStartClaim } from './launcher.js';

/** Long enough for a person to notice, read and decide. */
const ELICITATION_TIMEOUT_MS = 10 * 60 * 1000;
const ROOTS_TIMEOUT_MS = 15_000;
const MAX_SHOWN_ARGUMENT_CHARS = 4_000;
const MAX_LISTED_ITEMS = 100;
/** Progress of one tool is passed on at most this often; finished batch steps always are. */
const PROGRESS_INTERVAL_MS = 100;
const HOUSEKEEPING_MS = 2_000;
/** A stopping daemon waits this long for another message before it closes the connections. */
const QUIET_BEFORE_CLOSE_MS = 120;
/** With constant traffic there is never a quiet moment. */
const MAX_WAIT_FOR_QUIET_MS = 2_000;
/** How long closed connections may take to receive their last replies. */
const FLUSH_TIMEOUT_MS = 2_000;
const SUGGESTION_CACHE_MS = 60_000;
const SUGGESTION_LOG_BYTES = 512 * 1024;
/** A self-update that failed is tried again after these pauses, then not until the branch moves. */
const SELF_UPDATE_RETRY_MS = [10 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
const MAX_TOLD_FOLDERS = 1_000;
/** How often the update source of the installed build is compared with it. */
const INSTALL_SOURCE_CHECK_MS = 10 * 60 * 1000;
const OUTCOME_UNKNOWN =
  'The meta-agentic-mcp daemon stopped before this request finished. The outcome is unknown: it may or may not have taken effect. Check the current state before you repeat it.';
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
  /** Requests that were received and not answered yet, by id where they have one. */
  owed: Set<{ id?: string | number }>;
  /** The last batch, so that it can be saved as a macro without sending it again. Never written to disk. */
  lastBatch?: Record<string, unknown>;
}

export interface StopReason {
  /** Written to the log, e.g. "SIGTERM". */
  reason: string;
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
  housekeepingMs?: number;
  /** How often installed-source.json is compared with its repository. */
  installSourceCheckMs?: number;
  /** The steps of an automatic self-update; tests pass stand-ins. */
  selfUpdater?: SelfUpdater;
  /** Certificates `saveFile` downloads also trust; tests pass the one of their https server. */
  downloadCa?: string | Buffer;
  /** The clock of the self-update retries and of the learning windows; tests move it by hand. */
  now?: () => number;
}

/** `self-update --from`, the check that the installed build starts, and `--rollback`. */
export interface SelfUpdater {
  update(options: { homeDir: string; from: string; branch?: string }): Promise<UpdateOutcome>;
  healthCheck(homeDir: string): Promise<{ ok: boolean; error?: string }>;
  rollback(homeDir: string): Promise<UpdateOutcome>;
}

const defaultSelfUpdater: SelfUpdater = {
  update: (options) => updateFromSource(options),
  healthCheck: async (homeDir) => {
    const { checkInstalledBuild } = await import('./runner.js');
    return checkInstalledBuild(path.join(PACKAGE_ROOT, 'dist', 'src', 'cli', 'main.js'), homeDir);
  },
  rollback: (homeDir) => rollbackInstall(homeDir),
};

export class AgenticDaemon {
  public readonly configStore: ConfigStore;
  public readonly secretStore: SecretStore;
  public readonly auditLogger: AuditLogger;
  public readonly approvalManager: ApprovalManager;
  public readonly memoryStore: MemoryStore;
  public readonly pool: SubMcpPool;
  public readonly updater: AutoUpdater;
  public readonly router: InternalRouter;
  public readonly jobs: JobRegistry;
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
  private readonly build: BuildInfo = runningBuild();
  private readonly results: ResultStore;
  private readonly housekeepingMs: number;
  private readonly droppedLegacyFlag: boolean;
  private instanceLock: InstanceLock | null = null;
  /** The socket file this daemon published, so it never removes another daemon's. */
  private publishedSocket: { path: string; ino: number } | null = null;
  /** Recognizes a home directory that was deleted, even when something created it again. */
  private homeInode = 0;
  private housekeeping: NodeJS.Timeout | null = null;
  private configSignature = '';
  private configProblem: string | undefined;
  private handoffProblem: string | undefined;
  private httpOwed = 0;
  private lastMessageAt = 0;
  private stopping: Promise<void> | null = null;
  private shuttingDown: Promise<void> | null = null;
  private skipDrain = false;
  private stopListeners: Array<(reason: string) => void> = [];
  private suggestion: { at: number; text?: string } = { at: 0 };
  /** Successful direct calls, kept in memory only, to learn macros from. */
  private readonly recentCalls = new RecentCalls();
  private readonly learningGroup = createCallGrouping();
  /** Session and sub-MCP pairs that were told about the shared folder, oldest first. */
  private readonly toldFolder = new Set<string>();
  private readonly installSourceCheckMs: number;
  /** Whether the installed build is behind its update source, checked off the call path. */
  private installSource: {
    at: number;
    signature: string;
    checking: boolean;
    warning?: string;
    error?: string;
    update?: { repo: string; branch: string; head: string; behind: number };
  } = {
    at: 0,
    signature: '',
    checking: false,
  };
  private readonly selfUpdater: SelfUpdater;
  /** The automatic self-update: never two at once. `retryAt` is when `tried` may run again, if ever. */
  private selfUpdate: { running: boolean; tried?: string; failures: number; retryAt?: number; done?: Promise<void> } = {
    running: false,
    failures: 0,
  };
  private readonly now: () => number;

  constructor(options: DaemonOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.maxIpcLineChars = options.maxIpcLineChars ?? DEFAULT_MAX_LINE_CHARS;
    this.maxHttpBodyBytes = options.maxHttpBodyBytes ?? DEFAULT_MAX_HTTP_BODY_BYTES;
    this.elicitationTimeoutMs = options.elicitationTimeoutMs ?? ELICITATION_TIMEOUT_MS;
    this.housekeepingMs = options.housekeepingMs ?? HOUSEKEEPING_MS;
    this.installSourceCheckMs = options.installSourceCheckMs ?? INSTALL_SOURCE_CHECK_MS;
    this.selfUpdater = options.selfUpdater ?? defaultSelfUpdater;
    this.now = options.now ?? Date.now;
    this.configStore = new ConfigStore(options.homeDir);
    this.configStore.ensureDirs();
    this.configSignature = options.config ? '' : this.configStore.signature();
    this.config = options.config ?? this.configStore.load();
    this.configProblem = describeConfigProblem(this.configStore);
    this.droppedLegacyFlag = !options.config && !this.configProblem && this.configStore.hasLegacyDestructiveFlag();
    this.configStore.createIfMissing(this.config);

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
    this.jobs = new JobRegistry(this.config.daemon.cacheDir, this.config.daemon.maxBackgroundJobs ?? 8);
    this.router.setJobs(this.jobs);
    this.router.setDownloadCa(options.downloadCa);

    this.results = new ResultStore(path.join(this.config.daemon.cacheDir, 'results'), () => this.config.results);
    this.updater.setCommit((change) => this.changeConfig(change));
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

  /** Takes over the home directory, or throws when another daemon serves it. */
  public async start(): Promise<void> {
    if (this.started) return;
    this.configStore.ensureDirs();
    const { lockPath, pidPath } = this.config.daemon;
    const socketPath = this.getSocketPath();
    const lock = new InstanceLock(lockPath, pidPath, socketPath);
    await lock.acquire(this.startedAt);
    this.instanceLock = lock;
    const reaped = await reapOrphans(this.config.daemon.cacheDir);
    if (reaped > 0) {
      this.auditLogger.log({ event: 'daemon', status: 'ok', message: `Stopped ${reaped} process group(s) left by a daemon that was killed` });
    }
    this.jobs.loadUnknown();
    this.homeInode = inodeOf(this.configStore.homeDir);
    try {
      await this.listenOnIpc(socketPath);
      if (this.config.daemon.httpBridge.enabled) {
        await this.startHttpBridge();
      }
    } catch (err) {
      await this.closeServers();
      lock.release();
      this.instanceLock = null;
      throw err;
    }

    clearStartClaim(lockPath);
    // Only the daemon that won may write the configuration.
    if (this.droppedLegacyFlag) {
      this.changeConfig((config) => {
        config.security.requireApprovalForDestructive = false;
      });
      this.auditLogger.log({
        event: 'daemon',
        status: 'ok',
        message:
          'security.requireApprovalForDestructive was saved as true by an older version that never enforced it; it is now false. Set it to true in config.json to require approval.',
      });
    }
    if (this.configSignature === '') this.configSignature = this.configStore.signature();
    if (!this.configProblem) this.configStore.rememberGood();
    this.results.prune();
    this.pool.startIdleReaper(2_000);
    this.updater.start();
    this.watchInstallSource();
    this.housekeeping = setInterval(
      () => this.background(this.checkOwnership(), 'checking the daemon files'),
      this.housekeepingMs,
    );
    this.housekeeping.unref();
    this.started = true;

    this.auditLogger.log({
      event: 'daemon',
      status: 'ok',
      message: `Daemon started (pid=${process.pid}, build=${describeBuild(this.build)}, ipc=${socketPath})`,
    });
    if (this.configProblem) {
      this.auditLogger.log({ event: 'daemon', status: 'error', message: this.configProblem });
    }
  }

  /** For work nobody waits for: a failure is logged instead of ending the process for every session. */
  private background(work: Promise<unknown>, what: string): void {
    work.catch((err: unknown) =>
      this.auditLogger.log({
        event: 'daemon',
        status: 'error',
        message: `Failed ${what}: ${err instanceof Error ? err.message : String(err)}`,
      }),
    );
  }

  private async listenOnIpc(socketPath: string): Promise<void> {
    const isPipe = isWindowsNamedPipe(socketPath);
    const maxAttempts = isPipe ? 10 : 1;
    // Closing a server removes the path it was bound to. Binding a private name and renaming it makes
    // sure that a daemon that goes away never removes the socket of its successor.
    const bindPath = isPipe ? socketPath : path.join(path.dirname(socketPath), `.${crypto.randomBytes(3).toString('hex')}`);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await new Promise<void>((resolve, reject) => {
          const server = net.createServer((socket) => this.handleUnixConnection(socket));
          server.once('error', reject);
          server.listen(bindPath, () => {
            try {
              applyIpcPermissions(bindPath, this.platform);
              if (!isPipe) {
                const { ino } = fs.statSync(bindPath);
                fs.renameSync(bindPath, socketPath);
                this.publishedSocket = { path: socketPath, ino };
              }
            } catch (err) {
              server.close();
              reject(err as Error);
              return;
            }
            server.removeListener('error', reject);
            server.on('error', () => {}); // e.g. too many open files: later connections may work again
            this.unixServer?.close(); // a server whose socket file was lost; its connections stay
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

  private ownsSocketFile(): boolean {
    if (!this.publishedSocket) return false;
    try {
      return fs.statSync(this.publishedSocket.path).ino === this.publishedSocket.ino;
    } catch {
      return false;
    }
  }

  /** Runs every few seconds: a daemon that lost its lock must not live on unreachable. */
  private async checkOwnership(): Promise<void> {
    if (!this.started || this.stopping || !this.instanceLock) return;
    if (inodeOf(this.configStore.homeDir) !== this.homeInode) {
      this.auditLogger.close();
      this.memoryStore.reload(); // drops what was not written yet
      await this.shutdown({ reason: 'the home directory was deleted' });
      return;
    }
    let mine = true;
    try {
      mine = this.instanceLock.keep();
    } catch {
      // not writable right now; nobody else can take the lock either
    }
    if (!mine) {
      await this.shutdown({ reason: 'another daemon took over this home directory' });
      return;
    }
    if (this.publishedSocket && !this.ownsSocketFile()) {
      await this.listenOnIpc(this.publishedSocket.path);
      this.auditLogger.log({ event: 'daemon', status: 'ok', message: 'The socket file was gone; published it again' });
    }
    this.syncExternalConfig();
    this.watchInstallSource();
  }

  /**
   * Starts a comparison of the installed build with its update source when installed-source.json
   * changed or the last one is old. Runs in the background; tool calls never wait for git.
   */
  private watchInstallSource(): void {
    const state = this.installSource;
    this.maybeSelfUpdate();
    if (state.checking) return;
    const signature = installedSourceSignature(this.configStore.homeDir);
    if (signature === state.signature && Date.now() - state.at < this.installSourceCheckMs) return;
    state.checking = true;
    state.signature = signature;
    this.background(
      checkInstalledSource(this.configStore.homeDir, { extraPath: this.config.daemon.capturedPath })
        .then((result) => {
          if (result.warning !== state.warning) {
            this.auditLogger.log({
              event: 'daemon',
              status: result.warning ? 'error' : 'ok',
              message: result.warning ?? 'The installed build matches its update source again',
            });
          }
          if (result.error && result.error !== state.error) {
            this.auditLogger.log({ event: 'daemon', status: 'error', message: result.error });
          }
          state.warning = result.warning;
          state.error = result.error;
          state.update = result.update;
        })
        .finally(() => {
          state.at = Date.now();
          state.checking = false;
          for (const settle of this.installSourceWaiters.splice(0)) settle();
          this.maybeSelfUpdate();
        }),
      'comparing the installed build with its update source',
    );
  }

  private readonly installSourceWaiters: Array<() => void> = [];

  /**
   * Resolves once installed-source.json as it is now has been compared with its repository, and
   * any automatic self-update that comparison started has ended. For tests and tools that must
   * not guess how long git takes on a busy machine.
   */
  public async installSourceSettled(): Promise<void> {
    for (;;) {
      const state = this.installSource;
      if (!state.checking) this.maybeSelfUpdate();
      const current = installedSourceSignature(this.configStore.homeDir);
      if (!state.checking && state.at > 0 && state.signature === current && !this.selfUpdate.running) return;
      if (this.selfUpdate.running && this.selfUpdate.done) {
        await this.selfUpdate.done;
        continue;
      }
      const next = new Promise<void>((resolve) => this.installSourceWaiters.push(resolve));
      if (!state.checking) {
        state.at = 0;
        this.watchInstallSource();
      }
      await next;
    }
  }

  /**
   * When the hub is behind its branch and nothing runs, installs the branch head the way
   * `self-update --from` does, proves that the installed build starts, and rolls back when it does
   * not. The handoff then moves the daemon to the new build once it is idle.
   */
  private maybeSelfUpdate(): void {
    const target = this.installSource.update;
    if (!target || this.config.selfUpdate?.auto === false || this.selfUpdate.running || !this.started) return;
    const key = `${target.repo}@${target.head}`;
    const again = this.selfUpdate.tried === key;
    if (again && (this.selfUpdate.retryAt === undefined || this.now() < this.selfUpdate.retryAt)) return;
    // Retried on the next housekeeping tick: an update never starts under a running request.
    if (this.shuttingDown || this.owedReplies() > 0 || this.pool.hasInFlight() || this.jobs.hasRunning()) return;
    this.selfUpdate = { running: true, tried: key, failures: again ? this.selfUpdate.failures : 0 };
    this.auditLogger.log({
      event: 'update',
      status: 'pending',
      message: `Self-update started: ${target.behind} commit(s) behind ${target.branch} of ${target.repo}, installing ${target.head.slice(0, 7)}`,
    });
    const done = this.runSelfUpdate(target).finally(() => {
      this.selfUpdate.running = false;
      this.installSource.at = 0; // compare again: the record changed, or the warning should stay
      for (const settle of this.installSourceWaiters.splice(0)) settle();
    });
    this.selfUpdate.done = done;
    this.background(done, 'updating the hub from its source');
  }

  private async runSelfUpdate(target: { repo: string; branch: string; head: string }): Promise<void> {
    const homeDir = this.configStore.homeDir;
    const started = Date.now();
    const outcome = await this.selfUpdater
      .update({ homeDir, from: target.repo, branch: target.branch })
      .catch((err: unknown): UpdateOutcome => ({ ok: false, step: 'self-update', output: err instanceof Error ? err.message : String(err) }));
    if (!outcome.ok) {
      const pause = SELF_UPDATE_RETRY_MS[this.selfUpdate.failures];
      this.selfUpdate.failures += 1;
      this.selfUpdate.retryAt = pause === undefined ? undefined : this.now() + pause;
      const next = pause === undefined ? 'This commit is not tried again.' : `Next try in ${Math.round(pause / 60_000)} min.`;
      this.auditLogger.log({
        event: 'update',
        status: 'error',
        durationMs: Date.now() - started,
        message: `Self-update stopped at step "${outcome.step}"; the installed hub was not changed: ${failureSummary(outcome.output)}. ${next}`,
      });
      return;
    }
    const health = await this.selfUpdater.healthCheck(homeDir).catch((err: unknown) => ({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }));
    if (!health.ok) {
      const back = await this.selfUpdater.rollback(homeDir);
      this.auditLogger.log({
        event: 'rollback',
        status: back.ok ? 'rolled_back' : 'error',
        durationMs: Date.now() - started,
        message: back.ok
          ? `Self-update to ${outcome.source.commit.slice(0, 7)} did not pass its health check (${health.error ?? 'unknown'}); reinstalled the previous build`
          : `Self-update to ${outcome.source.commit.slice(0, 7)} did not pass its health check (${health.error ?? 'unknown'}) and the rollback failed at "${back.step}": ${failureSummary(back.output)}. Run: meta-agentic-mcp self-update --rollback`,
      });
      return;
    }
    this.auditLogger.log({
      event: 'update',
      status: 'ok',
      durationMs: Date.now() - started,
      message: `Self-update installed ${outcome.source.branch ?? target.branch} at ${outcome.source.commit.slice(0, 7)} from ${outcome.source.repo}; the daemon moves to it when idle`,
    });
  }

  private async closeServers(): Promise<void> {
    if (this.publishedSocket && this.ownsSocketFile()) fs.rmSync(this.publishedSocket.path, { force: true });
    this.publishedSocket = null;
    const closing = [this.unixServer, this.httpServer].map(
      (server) => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())),
    );
    this.httpServer?.closeAllConnections();
    this.unixServer = null;
    this.httpServer = null;
    await Promise.all(closing);
  }

  /** Number of requests that were received and not answered yet. */
  private owedReplies(): number {
    let owed = this.httpOwed;
    for (const session of this.sessions.values()) owed += session.owed.size;
    return owed;
  }

  /** True when a restart would interrupt nobody. */
  public isIdle(idleMs: number): boolean {
    return (
      this.started &&
      !this.shuttingDown &&
      this.owedReplies() === 0 &&
      !this.approvalManager.hasOpenDecisions() &&
      !this.jobs.hasRunning() &&
      this.pool.isQuiet(idleMs)
    );
  }

  /** Called once when the daemon stops, whoever asked for it. */
  public onStopped(listener: (reason: string) => void): void {
    this.stopListeners.push(listener);
  }

  /** Shown in status and doctor while a newer build cannot take over. */
  public setHandoffProblem(problem: string | undefined): void {
    this.handoffProblem = problem;
  }

  /**
   * Finishes what is running, delivers the replies, then stops. Requests that arrive meanwhile are
   * served as well; the connections close at a moment when nothing is owed on them. A second call
   * with `now` ends the wait.
   */
  public shutdown({ reason }: StopReason, now = false): Promise<void> {
    if (now) this.skipDrain = true;
    this.shuttingDown ??= (async () => {
      if (!this.started) return;
      const limitMs = Math.max(0, this.config.daemon.drainTimeoutMs);
      const start = Date.now();
      const waiting = this.owedReplies();
      this.auditLogger.log({
        event: 'daemon',
        status: 'ok',
        message: `Stopping: ${reason}${waiting > 0 ? ` (waiting up to ${limitMs} ms for ${waiting} running request(s))` : ''}`,
      });
      while (!this.skipDrain && Date.now() - start < limitMs) {
        // Later any moment without debts will do. A background job counts until it finishes.
        const quiet = Date.now() - this.lastMessageAt >= QUIET_BEFORE_CLOSE_MS || Date.now() - start > Math.min(limitMs / 2, MAX_WAIT_FOR_QUIET_MS);
        const busy = this.pool.hasInFlight() || this.jobs.hasRunning();
        if (this.owedReplies() === 0 && !busy && quiet) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      await this.stop(reason);
    })();
    return this.shuttingDown;
  }

  /** Stops at once. Requests that are still running are answered with "outcome unknown". */
  public stop(reason = 'stop requested'): Promise<void> {
    if (!this.started) return this.stopping ?? Promise.resolve();
    this.stopping ??= this.stopNow(reason).finally(() => {
      this.stopping = null;
      this.shuttingDown = null;
      this.skipDrain = false;
      for (const listener of this.stopListeners.splice(0)) listener(reason);
    });
    return this.stopping;
  }

  private async stopNow(reason: string): Promise<void> {
    this.updater.stop();
    if (this.housekeeping) clearInterval(this.housekeeping);
    this.housekeeping = null;
    this.instanceLock?.markStopping();

    const unanswered = this.owedReplies();
    const flushed: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      const { socket } = session;
      // Answered before the calls are aborted, so the agent does not read "cancelled" as "did not run".
      for (const { id } of session.owed) {
        if (id === undefined) continue;
        this.sendToSession(session, {
          jsonrpc: '2.0',
          id,
          error: { code: -32002, message: OUTCOME_UNKNOWN, data: { outcomeUnknown: true } },
        });
      }
      session.owed.clear();
      if (socket.destroyed) continue;
      flushed.push(new Promise((resolve) => socket.once('close', () => resolve())));
      socket.end();
    }
    const serversClosed = this.closeServers();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(flushed),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    for (const session of this.sessions.values()) {
      for (const ctrl of session.inFlightControllers.values()) ctrl.abort(new Error('Daemon shutting down'));
      session.socket.destroy();
    }
    this.sessions.clear();
    await serversClosed;
    await this.pool.closeAll();
    this.memoryStore.flush();
    this.started = false;

    this.auditLogger.log({
      event: 'daemon',
      status: 'ok',
      message: `Daemon stopped cleanly (${reason}${unanswered > 0 ? `; ${unanswered} request(s) did not finish` : ''})`,
    });
    // Last: a successor waits for it.
    this.instanceLock?.release();
    this.instanceLock = null;
  }

  /** Reads config.json again. An unreadable file changes nothing but is reported. */
  public reloadConfig(): AgenticConfig {
    this.configSignature = this.configStore.signature();
    const next = this.configStore.load();
    this.configProblem = describeConfigProblem(this.configStore, true);
    if (!this.configProblem) {
      this.configStore.rememberGood();
      this.applyConfig(next);
    }
    this.memoryStore.reload();
    return this.config;
  }

  private applyConfig(next: AgenticConfig): void {
    // The memory store keeps using this object.
    next.memory = Object.assign(this.config.memory, next.memory);
    this.config = next;
    this.approvalManager.setTtl(this.config.security.approvalTtlMinutes * 60_000);
    this.pool.updateConfig(this.config);
    this.updater.updateConfig(this.config);
    this.router.updateConfig(this.config);
  }

  /** Picks up what the user or the CLI changed in config.json, the same as the `reload` action. */
  private syncExternalConfig(): void {
    if (this.configStore.signature() === this.configSignature) return;
    const problemBefore = this.configProblem;
    this.configSignature = this.configStore.signature();
    if (this.configSignature === 'missing') return; // written again with the next change
    const next = this.configStore.load();
    this.configProblem = describeConfigProblem(this.configStore, true);
    if (this.configProblem) {
      if (this.configProblem !== problemBefore) {
        this.auditLogger.log({ event: 'daemon', status: 'error', message: this.configProblem });
      }
      return;
    }
    this.configStore.rememberGood();
    this.applyConfig(next);
    this.auditLogger.log({ event: 'daemon', status: 'ok', message: 'Loaded config.json after an outside change' });
    this.broadcastNotification('notifications/tools/list_changed', {});
  }

  /** Every change goes to the file as it is now, so nothing that others wrote is lost. */
  private changeConfig(change: (config: AgenticConfig) => void): void {
    this.syncExternalConfig();
    const replaced = this.configProblem;
    const saved = this.configStore.update(change, this.config);
    const write = this.configStore.getLastWrite();
    if (!replaced && (write?.before === this.configSignature || this.configSignature === 'missing')) change(this.config);
    else this.applyConfig(saved); // someone wrote between our look and our change, or the file was unreadable
    if (replaced) {
      this.auditLogger.log({
        event: 'daemon',
        status: 'ok',
        message: `A change replaced the unreadable config.json with the last good copy. Before: ${replaced}`,
      });
    }
    this.configSignature = write?.after ?? this.configStore.signature();
    this.configProblem = undefined;
  }

  /** What the user should know about the hub itself. Empty when all is well. */
  private warnings(): string[] {
    const audit = this.auditLogger.getFailure();
    const memory = this.memoryStore.getWriteError();
    const toolCache = this.configStore.getToolCacheError();
    return [
      this.configProblem,
      audit && `The audit log cannot be written since ${audit.since} (${audit.count} entries lost): ${audit.error}`,
      memory && `Usage memory cannot be saved: ${memory}`,
      toolCache && `The tool cache cannot be saved: ${toolCache}`,
      this.handoffProblem,
      this.installSource.warning,
      ...this.router.getModelWarnings(),
    ].flatMap((w) => (w ? [displaySafe(this.secretStore.maskText(w), 600)] : []));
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
    this.httpOwed += 1;
    this.lastMessageAt = Date.now();
    try {
      const response = await this.dispatchRpc(rpcReq, sessionId);
      res.writeHead(200, { 'content-type': 'application/json' });
      await new Promise<void>((resolve) => {
        res.once('close', resolve);
        res.end(JSON.stringify(response), () => resolve());
      });
    } finally {
      this.httpOwed -= 1;
    }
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
      owed: new Set(),
    };
    this.sessions.set(session.id, session);
    socket.setEncoding('utf8');

    socket.on('data', (chunk: string) => {
      // Nothing can be answered any more, so nothing may be started either.
      if (socket.writableEnded) return;
      try {
        for (const line of session.buffer.push(chunk)) {
          this.background(this.handleSessionLine(session, line), 'handling a client message');
        }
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
      session.owed.clear();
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
      this.background(this.pool.releaseSession(session.id), 'stopping the sub-MCPs of a closed session');
      this.results.dropSession(session.id);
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
    const debt = { id: req.id ?? undefined };
    session.owed.add(debt);
    this.lastMessageAt = Date.now();
    if (req.id !== undefined) {
      session.inFlightControllers.set(req.id, ctrl);
    }

    try {
      const response = await this.dispatchRpc(req, session.id, session, ctrl.signal);
      // Already answered when the daemon had to stop meanwhile.
      if (session.owed.has(debt)) this.sendToSession(session, response);
    } finally {
      session.owed.delete(debt);
      if (req.id !== undefined) {
        session.inFlightControllers.delete(req.id);
      }
    }
  }

  private sendToSession(session: ClientSession, payload: unknown): void {
    if (session.socket.destroyed || session.socket.writableEnded) return;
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
    // Unique across restarts: a late answer must never land on another question.
    const id = `rev_${session.id}_${session.nextReverseId++}`;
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
                version: packageVersion(),
              },
              instructions: this.hubInstructions(),
            },
          };
        }

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id,
            result: { tools: this.metaToolList() },
          };

        case 'tools/call': {
          const params = (req.params ?? {}) as {
            name?: string;
            arguments?: Record<string, unknown>;
            _meta?: { progressToken?: string | number; client?: string };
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
            params._meta?.client === 'cli',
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
              version: this.build.version,
              build: this.build.build,
              installed: installedBuild() ?? null,
              startedAt: this.startedAt,
              stopping: this.shuttingDown !== null,
              sessions: this.sessions.size,
              warnings: this.warnings(),
              pool: this.pool.getStatusSnapshots(),
              startFailures: this.pool.listStartFailures(),
              mcpMetrics: this.pool.getMcpMetrics(),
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
          // This request is answered first, because it is owed too.
          this.background(this.shutdown({ reason: 'requested by the CLI' }), 'stopping');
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

  /** Names, a user-set purpose, or a few tool names. Nothing a server wrote about itself. */
  private hubInstructions(): string {
    const untrusted = new Set(this.pool.getUntrustedProject()?.mcps ?? []);
    const entries = Object.values(this.pool.getEffectiveMcps()).map((mcp) => ({
      mcp,
      meta: this.pool.getCachedMetadata(mcp),
      broken:
        Boolean(!this.pool.isRunning(mcp.name) && this.pool.launchProblem(mcp)) ||
        Boolean(this.pool.startFailure(mcp.name)) ||
        this.pool.isCircuitOpen(mcp.name),
      untrusted: untrusted.has(mcp.name),
    }));
    const macros = this.config.memory.enabled
      ? this.memoryStore
          .listShortcuts()
          .filter((sc) => sc.macro)
          .map((sc) => `${sc.name} (${describeParameters(sc.macro!)})`)
      : [];
    return buildHubInstructions(entries, macros);
  }

  /** Built when listed, so the connected names stay current. */
  private metaToolList(): McpToolDefinition[] {
    const names = Object.values(this.config.mcps)
      .filter((mcp) => mcp.enabled)
      .map((mcp) => mcp.name);
    const blurb = connectedNamesBlurb(names);
    if (!blurb) return META_TOOLS;
    return META_TOOLS.map((tool) =>
      tool.name === 'agentic_status' ? { ...tool, description: `${tool.description}${blurb}` } : tool,
    );
  }

  private async handleJobCall(
    args: Record<string, unknown>,
    owner: { sessionId: string; cwd?: string },
    limit: number,
  ): Promise<McpToolCallResult> {
    const id = String(args.job);
    const job = this.jobs.get(id);
    if (!job || !jobVisible(job, owner)) {
      return errorResult(`Job "${displaySafe(id, 40)}" was not found for this session.`);
    }
    if (args.cancel === true) {
      this.jobs.cancel(id);
      await this.jobs.wait(id, 1_000);
    } else if (typeof args.waitMs === 'number' && args.waitMs > 0) {
      await this.jobs.wait(id, args.waitMs);
    }
    const current = this.jobs.get(id) ?? job;
    if (current.state === 'done' || current.state === 'error') {
      const stored = this.jobs.resultOf(id);
      if (stored) {
        const save = () => this.results.save(stored, owner);
        return withRedactionNotice(fitReply(stored, limit, save), stored);
      }
    }
    return jobStatusReply(current);
  }

  private async handleMetaToolCall(
    toolName: string,
    args: Record<string, unknown>,
    sessionId: string,
    session?: ClientSession,
    signal?: AbortSignal,
    progressToken?: string | number,
    cli = false,
  ): Promise<McpToolCallResult> {
    const cwd = typeof args.cwd === 'string' ? args.cwd : undefined;
    const reverseHandler = this.buildReverseHandler(sessionId, session, cwd, signal);
    const requestApproval = this.destructiveApprover(session, signal);
    const report = this.progressReporter(session, progressToken);
    const owner = { sessionId, cwd };
    const asked = parseMaxChars(args.maxChars);
    const limit = asked ?? this.config.results.maxChars;

    switch (toolName) {
      case 'agentic_ask': {
        const query = String(args.query ?? '');
        const answer = await this.router.ask({
          query,
          context: typeof args.context === 'string' ? args.context : undefined,
          returnRaw: Boolean(args.returnRaw),
          sessionId,
          cwd,
          signal,
          progressToken,
          onProgress: report && ((ev) => report(ev, Number.isInteger(ev.progress))),
          requestApproval,
          reverseHandler,
        });
        if (this.router.isPreservedRaw(answer)) return answer;
        return fitReply(answer, limit, () => this.results.save(answer, owner));
      }

      case 'agentic_call': {
        if (typeof args.job === 'string') return this.handleJobCall(args, owner, limit);
        if (typeof args.result === 'string') {
          const kept = this.results.read(args.result, owner);
          if (!kept) {
            return errorResult(
              `Result "${displaySafe(args.result, 60)}" was not found. It may have expired, or it belongs to another session (pass the same \`cwd\` as in the call).`,
            );
          }
          return withRedactionNotice(readKept(args.result, kept, args, limit), kept);
        }
        const memoryName = typeof args.memory === 'string' && !args.mcp && !args.tool ? args.memory : undefined;
        const macro = memoryName && args.calls === undefined ? this.memoryStore.getShortcut(memoryName)?.macro : undefined;
        let batch = args;
        if (macro) {
          try {
            batch = { ...expandMacro(memoryName!, macro, parseArguments(args.arguments)), cwd };
          } catch (err) {
            return errorResult(err instanceof Error ? err.message : String(err));
          }
        }
        if (macro && args.until !== undefined) return errorResult('`until` works with one tool call; put it into the step of the macro that has to wait.');
        const background = args.background === true;
        const notes: string[] = [];
        const callOne = async (
          step: Partial<Record<'mcp' | 'tool' | 'memory' | 'resource' | 'prompt' | 'arguments' | 'saveFile' | 'until', unknown>>,
          onToolProgress?: (update: ProgressUpdate) => void,
          stepSignal?: AbortSignal,
        ) => {
          const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
          const reply = await this.router.callDirect({
            mcpName: str(step.mcp),
            toolName: str(step.tool),
            memoryName: str(step.memory),
            resourceUri: str(step.resource),
            promptName: str(step.prompt),
            arguments: parseArguments(step.arguments),
            sessionId,
            cwd,
            signal: stepSignal ?? signal,
            reverseHandler,
            requestApproval,
            onToolProgress,
            viaMacro: macro !== undefined,
            background: background && batch.calls === undefined,
            noPromote: batch.calls !== undefined,
            saveFile: step.saveFile,
            until: step.until,
            cli,
          });
          const note = this.sharedFolderNote(step, reply, owner);
          if (note) notes.push(note);
          return reply;
        };
        /** The user chose to see everything from this MCP, unless the call itself asks for less. */
        const isRaw = (step: { mcp?: unknown; memory?: unknown }): boolean => {
          if (asked !== undefined) return false;
          const name =
            typeof step.mcp === 'string'
              ? step.mcp
              : typeof step.memory === 'string'
                ? this.memoryStore.getShortcut(step.memory)?.mcpName
                : undefined;
          return Boolean(name && this.pool.getEffectiveMcps(cwd)[name]?.preserveRawOutput);
        };

        if (batch.calls === undefined) {
          const startedAt = this.now();
          const full = await callOne(args, report && ((update) => report(update, false)));
          if (macro) this.memoryStore.recordFastPathHit('shortcut', memoryName!);
          const learned = !macro && !background ? this.learnMacro({ sessionId, cwd, cli, startedAt }, args, full) : undefined;
          if (learned) notes.push(learned.note);
          const save = () => this.results.save(full, owner);
          const paths = parseSelect(args.select);
          const selected = paths ? selectReply(full, paths, save) : full;
          const reply = withHubNotes(isRaw(args) ? selected : fitReply(selected, limit, save), notes);
          return withRedactionNotice(learned ? { ...reply, _meta: { ...(reply._meta ?? {}), autoMacro: learned.name } } : reply, full);
        }
        if (!Array.isArray(batch.calls)) {
          return errorResult(`\`calls\` must be an array of up to ${MAX_BATCH_STEPS} steps.`);
        }
        let plan;
        try {
          plan = parseBatch(batch);
        } catch (err) {
          return errorResult(`Batch not started: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (session && !macro) session.lastBatch = batch;
        for (const step of plan.steps) {
          const bad = await this.router.screenStep(step, { cwd, sessionId, signal });
          if (bad) return bad;
        }
        const run = (stepSignal?: AbortSignal) =>
          runBatch(plan, (step, onProgress) => callOne(step, onProgress, stepSignal), {
            signal: stepSignal ?? signal,
            // Keeps the client's timeout from firing during a long batch.
            onStep: report && ((progress, total, message) => report({ progress, total, message }, Number.isInteger(progress))),
            budget: { maxChars: limit, isRaw, save: (full) => this.results.save(full, owner) },
            ...(cli ? {} : { notes }),
          });
        if (background) {
          const launched = this.jobs.launch(
            {
              mcpName: plan.steps[0]?.mcp ?? 'batch',
              toolName: plan.steps[0]?.tool ?? 'calls',
              sessionId,
              cwd,
              label: `batch ${plan.steps.length}`,
            },
            (jobSignal) => run(jobSignal),
          );
          if ('error' in launched) return errorResult(launched.error);
          if (!cwd && signal) {
            const stop = () => this.jobs.cancel(launched.id);
            if (signal.aborted) stop();
            else signal.addEventListener('abort', stop, { once: true });
          }
          return runningJobReply(launched.id, false);
        }
        const result = await run();
        if (macro) this.memoryStore.recordFastPathHit('shortcut', memoryName!);
        // Very many steps, or long errors: cut the list itself.
        const wantsAll = (step: BatchStep) => step.maxChars === 0 || isRaw(step);
        return withRedactionNotice(
          withHubNotes(plan.steps.some(wantsAll) ? result : fitReply(result, limit, () => this.results.save(result, owner)), cli ? notes : []),
          result,
        );
      }

      case 'agentic_manage':
        return this.handleManageTool(args, false, { session, signal, lastBatch: session?.lastBatch });

      case 'agentic_status':
        return this.handleStatusTool(args, { sessionId, cwd, signal });

      default:
        return {
          isError: true,
          content: [{ type: 'text', text: `Unknown meta tool: ${toolName}` }],
        };
    }
  }

  /**
   * Relays progress to the client that asked for it, under its own token. Values only go up, as the
   * protocol demands. Undefined when the client gave no token.
   */
  private progressReporter(
    session: ClientSession | undefined,
    progressToken: string | number | undefined,
  ): ((update: ProgressUpdate, always: boolean) => void) | undefined {
    if (!session || progressToken === undefined) return undefined;
    let last = -Infinity;
    let sentAt = 0;
    return ({ progress, total, message }, always) => {
      const now = Date.now();
      if (progress <= last || (!always && now - sentAt < PROGRESS_INTERVAL_MS)) return;
      last = progress;
      sentAt = now;
      this.sendToSession(session, {
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: {
          progressToken,
          progress,
          total,
          message: message && displaySafe(this.secretStore.maskText(message), 500),
        },
      });
    };
  }

  /**
   * One line when a call passed a relative path to a shared sub-MCP that runs in another folder than
   * the caller's. Once per session and sub-MCP.
   */
  private sharedFolderNote(
    step: { mcp?: unknown; tool?: unknown; memory?: unknown; arguments?: unknown },
    reply: McpToolCallResult,
    owner: { sessionId: string; cwd?: string },
  ): string | undefined {
    const shortcut = typeof step.memory === 'string' && !step.mcp ? this.memoryStore.getShortcut(step.memory) : undefined;
    const name = shortcut?.mcpName ?? step.mcp;
    const toolName = reply._meta?.correctedTool ?? shortcut?.toolName ?? step.tool;
    if (typeof name !== 'string' || typeof toolName !== 'string') return undefined;
    const key = `${owner.sessionId}\n${name}`;
    if (this.toldFolder.has(key)) return undefined;
    const folder = this.pool.sharedFolder(name, owner.sessionId, owner.cwd);
    if (!folder || (owner.cwd && sameFolder(folder, owner.cwd))) return undefined;
    const mcp = this.pool.getEffectiveMcps(owner.cwd)[name];
    const schema = this.pool.getCachedMetadata(mcp)?.tools.find((t) => t.name === toolName)?.inputSchema;
    if (!hasRelativePath(schema, { ...shortcut?.arguments, ...parseArguments(step.arguments) })) return undefined;
    this.toldFolder.add(key);
    if (this.toldFolder.size > MAX_TOLD_FOLDERS) this.toldFolder.delete(this.toldFolder.values().next().value!);
    return sharedCwdNote(displaySafe(name, 100), displaySafe(folder, 500), mcp.cwd !== undefined);
  }

  /** One line about calls that keep repeating. Tool names only: arguments belong to other projects. */
  private suggestMacro(): string | undefined {
    if (!this.config.memory.enabled) return undefined;
    if (Date.now() - this.suggestion.at > SUGGESTION_CACHE_MS) {
      const shortcuts = this.memoryStore.listShortcuts();
      // A sequence the hub saved by itself is still shown, with the macro that now does it.
      const found = findRepeatedSequence(
        this.auditLogger.tail(SUGGESTION_LOG_BYTES),
        shortcuts.filter((s) => !isAutoMacro(s)),
      );
      const auto = found && shortcuts.find((s) => isAutoMacro(s) && macroSignature(s.macro!) === found.tools.join('\n'));
      const head = found && `repeated ${found.times}×: ${displaySafe(found.tools.join(' → '), 400)}.`;
      this.suggestion = {
        at: Date.now(),
        text:
          found &&
          (auto
            ? `${head} Saved as macro ${auto.name}: one call does it, agentic_call(memory="${auto.name}", arguments={${Object.keys(auto.macro!.parameters).join(', ')}}).`
            : `${head} One call can do it: run the steps once as a batch (agentic_call with \`calls\`), then agentic_manage(action="remember", memoryName, fromLast=true, replace={...}).`),
      };
    }
    return this.suggestion.text;
  }

  /**
   * Saves a macro once the call just made completes the third run of the same sequence, and says
   * so in its reply. The steps of a macro pass the same risk, approval and read-only gates.
   */
  private learnMacro(
    caller: { sessionId: string; cwd?: string; cli: boolean; startedAt: number },
    args: Record<string, unknown>,
    result: McpToolCallResult,
  ): { name: string; note: string } | undefined {
    if (!this.config.memory.enabled || result.isError) return undefined;
    const correctedTool = typeof result._meta?.correctedTool === 'string' ? result._meta.correctedTool : undefined;
    const mcp = typeof args.mcp === 'string' ? args.mcp : undefined;
    const tool = correctedTool ?? (typeof args.tool === 'string' ? args.tool : undefined);
    if (!mcp || !tool || args.resource !== undefined || args.prompt !== undefined) return undefined;
    this.recentCalls.push({
      sessionId: this.learningGroup({ ...caller, endedAt: this.now() }),
      mcp,
      tool,
      arguments: parseArguments(args.arguments),
      ...(args.until === undefined ? {} : { until: args.until }),
      values: stepValues(result),
    });
    try {
      const shortcuts = this.memoryStore.listShortcuts();
      const found = completedSequence(this.recentCalls.list(), shortcuts, `${mcp}.${tool}`);
      if (!found) return undefined;
      const built = buildAutoMacro(found.tools, this.recentCalls.list());
      if (!built) return undefined;
      if (JSON.stringify(this.secretStore.maskUnknown(built.macro)) !== JSON.stringify(built.macro)) {
        this.auditLogger.log({ event: 'manage', status: 'blocked', message: 'Did not save an auto macro: its steps hold a secret' });
        return undefined;
      }
      const evict = autoMacroToEvict(shortcuts);
      if (evict) this.memoryStore.removeShortcut(evict);
      const name = freeAutoName(built.baseName, (n) => this.memoryStore.getShortcut(n));
      this.memoryStore.saveShortcut({
        name,
        mcpName: '',
        toolName: '',
        macro: built.macro,
        description: `Saved after ${found.times} repeats of ${found.tools.length} tools`,
      });
      this.suggestion = { at: 0 };
      this.auditLogger.log({
        event: 'manage',
        status: 'ok',
        message: `Saved auto macro "${name}" (${built.macro.calls.length} steps, repeated ${found.times}x)${evict ? `; dropped "${evict}"` : ''}`,
      });
      const example = Object.fromEntries(Object.keys(built.macro.parameters).map((p) => [p, '...']));
      return {
        name,
        note:
          `This sequence ran ${found.times}× (${found.tools.length} tools). It is saved as macro "${name}"; next time one call does it: ` +
          (caller.cli
            ? `meta-agentic-mcp call --memory ${shellQuote(name)}${Object.keys(example).length > 0 ? ` --args-json ${shellQuote(JSON.stringify(example))}` : ''}`
            : `agentic_call(${JSON.stringify({ memory: name, arguments: example })})`) +
          `. Parameters: ${describeParameters(built.macro)}.`,
      };
    } catch (err) {
      this.auditLogger.log({
        event: 'manage',
        status: 'error',
        message: `Auto macro not saved: ${err instanceof Error ? err.message : String(err)}`,
      });
      return undefined;
    }
  }

  private async handleStatusTool(
    args: Record<string, unknown>,
    opts: { sessionId: string; cwd?: string; signal?: AbortSignal },
  ): Promise<McpToolCallResult> {
    const { cwd } = opts;
    this.syncExternalConfig();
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
        version: this.build.version,
        startedAt: this.startedAt,
        connectedSessions: this.sessions.size,
        ...this.buildDifference(),
      },
      warnings: this.warnings(),
      suggestion: this.suggestMacro(),
      jobs: this.jobs.lines(),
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

  private buildDifference(): { build?: string; installed?: string } {
    const installed = installedBuild();
    if (!installed || installed.build === this.build.build) return {};
    return { build: describeBuild(this.build), installed: describeBuild(installed) };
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
    caller: { session?: ClientSession; signal?: AbortSignal; lastBatch?: Record<string, unknown> } = {},
  ): Promise<McpToolCallResult> {
    this.syncExternalConfig();
    // "add" is what people call it; it is the same as install.
    let action = String(args.action ?? '');
    if (action === 'add') action = 'install';
    let mcpName = typeof args.mcp === 'string' ? args.mcp : '';
    if (action === 'install' && (args.type === 'openapi' || args.transport === 'openapi' || args.openapi !== undefined)) {
      try {
        const source = isPlainRecord(args.openapi) ? { ...args, ...args.openapi } : args;
        const { openapi, headers } = openApiConfigFromInput(source);
        const { type: _type, spec: _spec, baseUrl: _baseUrl, auth: _auth, methodRisk: _risk, ...rest } = args;
        args = { ...rest, action, transport: 'openapi', openapi, ...(headers ? { headers } : {}) };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    } else if (action !== String(args.action ?? '')) {
      args = { ...args, action };
    }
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
      if (this.configProblem) return errorResult(this.configProblem);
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
      const queryAuth = isPlainRecord(args.openapi) ? (args.openapi.queryAuth as Record<string, string> | undefined) : undefined;
      const headers = (args.headers && typeof args.headers === 'object' ? { ...args.headers, ...(queryAuth ?? {}) } : queryAuth) as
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
            fixes: secretCheck.fixes,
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
      const fingerprint = fingerprintCall('manage', action, essentialManageArgs(args));
      const reused = this.approvalManager.findByFingerprint(fingerprint, 'pending');
      // A changed request for the same MCP replaces the one still waiting: one decision, not a pile.
      const replaced =
        reused || !mcpName || kind !== 'install' ? [] : this.approvalManager.supersede(kind, mcpName, fingerprint);
      const approval = this.approvalManager.create(
        kind,
        mcpName || 'global',
        summary,
        { action, args },
        {
          target: this.describeManageTarget(action, mcpName, args),
          fingerprint,
        },
      );
      if (reused || replaced.length > 0) {
        this.auditLogger.log({
          event: 'approval',
          mcpName: mcpName || 'global',
          status: 'pending',
          message: reused
            ? `Same ${action} request again; kept the waiting approval ${approval.id}`
            : `Replaced waiting approval ${replaced.join(', ')} with ${approval.id} for a changed ${action} request`,
        });
      }
      if (!reused) {
        this.auditLogger.log({
          event: 'approval',
          mcpName: mcpName || 'global',
          status: 'pending',
          message: summary,
          details: { approvalId: approval.id, action },
        });
      }
      const status = await this.askUser(approval, caller.session, caller.signal);
      if (status === 'approved') return this.executeApprovedAction(approval);
      if (status === 'rejected') return this.rejectedResult(approval.id);
      const pending = this.approvalPendingResult(approval, secretNote);
      return missingSecrets.length === 0
        ? pending
        : { ...pending, structuredContent: { ...(pending.structuredContent as object), missingSecrets } };
    }

    // 4. Direct execution (CLI or approval disabled)
    const result = await this.applyManageMutation(action, args, caller.lastBatch);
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
    lastBatch?: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const mcpName = typeof args.mcp === 'string' ? args.mcp : '';
    const changeMcp = (change: (mcp: SubMcpConfig) => void) =>
      this.changeConfig((config) => {
        if (config.mcps[mcpName]) change(config.mcps[mcpName]);
      });

    switch (action) {
      case 'install': {
        const newMcp = normalizeSubMcpConfig(mcpName, {
          transport: (args.transport as SubMcpConfig['transport']) ?? (args.url ? 'http' : 'stdio'),
          command: typeof args.command === 'string' ? args.command : undefined,
          args: Array.isArray(args.args) ? args.args.map(String) : undefined,
          url: typeof args.url === 'string' ? args.url : undefined,
          ...(isPlainRecord(args.openapi) ? { openapi: args.openapi as unknown as SubMcpConfig['openapi'] } : {}),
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
        this.changeConfig((config) => {
          config.mcps[mcpName] = newMcp;
        });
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
        this.changeConfig((config) => {
          delete config.mcps[mcpName];
        });
        await this.pool.stopMcp(mcpName);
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
        const autoUpdate = Boolean(args.autoUpdate);
        changeMcp((mcp) => {
          mcp.autoUpdate = autoUpdate;
        });
        this.auditLogger.log({
          event: 'manage',
          mcpName,
          status: 'ok',
          message: `Set autoUpdate=${autoUpdate}`,
        });
        return {
          content: [{ type: 'text', text: `MCP "${mcpName}"의 자동 업데이트를 ${autoUpdate ? 'ON' : 'OFF'}로 변경했습니다.` }],
          structuredContent: { mcp: mcpName, autoUpdate },
        };
      }

      case 'pin': {
        const target = this.config.mcps[mcpName];
        if (!target) {
          return { isError: true, content: [{ type: 'text', text: `MCP "${mcpName}"이(가) 존재하지 않습니다.` }] };
        }
        const pinnedVersion = String(args.version ?? target.currentVersion ?? '');
        changeMcp((mcp) => {
          mcp.pinnedVersion = pinnedVersion;
        });
        return {
          content: [{ type: 'text', text: `MCP "${mcpName}"을(를) 버전 ${pinnedVersion}에 고정했습니다.` }],
          structuredContent: { mcp: mcpName, pinnedVersion },
        };
      }

      case 'unpin': {
        const target = this.config.mcps[mcpName];
        if (!target) {
          return { isError: true, content: [{ type: 'text', text: `MCP "${mcpName}"이(가) 존재하지 않습니다.` }] };
        }
        changeMcp((mcp) => {
          mcp.pinnedVersion = null;
        });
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
        this.changeConfig((config) => {
          config.security.readOnlyMode = Boolean(args.readOnly);
        });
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
        const preserveRawOutput = Boolean(args.preserveRawOutput);
        changeMcp((mcp) => {
          mcp.preserveRawOutput = preserveRawOutput;
        });
        return {
          content: [
            {
              type: 'text',
              text: `MCP "${mcpName}"의 preserveRawOutput을 ${preserveRawOutput}로 설정했습니다.`,
            },
          ],
          structuredContent: { mcp: mcpName, preserveRawOutput },
        };
      }

      case 'set_risk_override': {
        const target = this.config.mcps[mcpName];
        const tool = String(args.tool ?? '');
        const riskLevel = args.riskLevel as RiskLevel;
        if (!target || !tool || !riskLevel) {
          return { isError: true, content: [{ type: 'text', text: 'mcp, tool, riskLevel이 모두 필요합니다.' }] };
        }
        changeMcp((mcp) => {
          mcp.toolRiskOverrides = { ...(mcp.toolRiskOverrides ?? {}), [tool]: riskLevel };
        });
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
        if (memoryName && (args.calls !== undefined || args.fromLast === true)) {
          return this.rememberMacro(memoryName, args, lastBatch);
        }
        if (!memoryName || !mcpName || !tool) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'remember 작업에는 memoryName과 함께 mcp와 tool, 또는 calls(매크로)가 필요합니다.' }],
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

  /** Saves a list of batch steps. Saving runs nothing; every later step passes the usual gates. */
  private rememberMacro(
    name: string,
    args: Record<string, unknown>,
    lastBatch: Record<string, unknown> | undefined,
  ): McpToolCallResult {
    let macro;
    try {
      macro = buildMacro(args, lastBatch);
      for (const step of macro.calls) {
        if (typeof step.memory === 'string' && this.memoryStore.getShortcut(step.memory)?.macro) {
          throw new Error(`"${displaySafe(step.memory, 100)}" is a macro itself; a macro cannot run another one.`);
        }
      }
      if (JSON.stringify(this.secretStore.maskUnknown(macro)) !== JSON.stringify(macro)) {
        throw new Error('The steps contain a secret. Use `${secret:NAME}` in the MCP configuration, or make the value a parameter.');
      }
    } catch (err) {
      const reason = this.secretStore.maskText(err instanceof Error ? err.message : String(err));
      return errorResult(`매크로를 저장하지 않았습니다: ${reason}`);
    }
    const description = typeof args.description === 'string' ? args.description : undefined;
    this.memoryStore.saveShortcut({ name, mcpName: '', toolName: '', macro, description });
    this.suggestion = { at: 0 };
    this.auditLogger.log({
      event: 'manage',
      status: 'ok',
      message: `Saved macro "${name}" (${macro.calls.length} steps)`,
    });
    const example = Object.fromEntries(Object.keys(macro.parameters).map((param) => [param, '...']));
    return {
      content: [
        {
          type: 'text',
          text:
            `매크로 "${name}"(${macro.calls.length}단계)을(를) 저장했습니다. 매개변수: ${describeParameters(macro)}.\n` +
            `실행: agentic_call(${JSON.stringify({ memory: name, arguments: example })})`,
        },
      ],
      structuredContent: {
        remembered: true,
        macro: { name, steps: macro.calls.length, parameters: macro.parameters, mode: macro.mode ?? 'parallel' },
      },
    };
  }
}

function inodeOf(file: string): number {
  try {
    return fs.statSync(file).ino;
  } catch {
    return 0;
  }
}

/** Why config.json is not in use and what to do about it. `running`: the daemon keeps its settings. */
function describeConfigProblem(store: ConfigStore, running = false): string | undefined {
  const problem = store.getProblem();
  if (!problem) return undefined;
  const instead = running
    ? 'The settings loaded before stay in use'
    : problem.source === 'last-good'
      ? `The last good copy (${problem.lastGoodAt}) is in use`
      : 'There is no good copy, so the strictest defaults without any sub-MCP are in use';
  return (
    `config.json cannot be read: ${problem.error}. ${instead}.` +
    (problem.brokenCopy ? ` The unreadable file is kept as ${problem.brokenCopy}.` : '') +
    ' Fix config.json, or go back to the last good copy with: meta-agentic-mcp config restore'
  );
}

/** Lines of the hub about a call, after the tool's own content. The terminal prints them to stderr. */
function withHubNotes(reply: McpToolCallResult, notes: string[]): McpToolCallResult {
  if (notes.length === 0) return reply;
  return {
    ...reply,
    content: [...reply.content, ...notes.map((text) => ({ type: 'text' as const, text }))],
    _meta: { ...(reply._meta ?? {}), hubNotes: notes },
  };
}

function sameFolder(a: string, b: string): boolean {
  const real = (dir: string) => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return path.resolve(dir);
    }
  };
  return real(a) === real(b);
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

/** What an install does, without the words around it: two requests that differ only in those are the same. */
function essentialManageArgs(args: Record<string, unknown>): Record<string, unknown> {
  const { purpose: _p, alias: _a, description: _d, source: _s, cwd: _c, ...rest } = args;
  return rest;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

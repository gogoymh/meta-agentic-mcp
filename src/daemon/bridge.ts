import net from 'node:net';
import { Readable, Writable } from 'node:stream';
import { ConfigStore } from '../config/store.js';
import { LineBuffer } from '../util/line-buffer.js';
import { canProbeIpcPath, resolveIpcPath } from './ipc.js';
import { startDaemonOnce, startProblemSuffix } from './launcher.js';

export { sendSingleDaemonRpc } from './ipc-client.js';

/** The id of an initialize the bridge repeats for the client after a reconnect. */
const REINIT_ID = '__bridge_reinit__';
const START_TIMEOUT_MS = 20_000;
/** A daemon that hands over to a new build is back well within this time. */
const RESPAWN_AFTER_MS = 1_000;
const MAX_RESPAWN_DELAY_MS = 15_000;
const MAX_RECONNECT_DELAY_MS = 1_000;
const QUEUE_TIMEOUT_MS = 30_000;
/** A request that keeps ending the daemon must not be repeated forever. */
const MAX_RESENDS = 2;
const MAX_QUEUED_MESSAGES = 512;
const MAX_QUEUED_CHARS = 16 * 1024 * 1024;

export interface BridgeOptions {
  homeDir?: string;
  socketPath?: string;
  platform?: NodeJS.Platform;
  input?: Readable;
  output?: Writable;
  autoStartDaemon?: boolean;
  daemonEntryScript?: string;
  reconnectIntervalMs?: number;
  /** How long the socket stays dead before the bridge starts a daemon itself. */
  respawnAfterMs?: number;
  /** How long a request waits for a daemon before it is answered with an error. */
  queueTimeoutMs?: number;
  /** How long `start` waits for a daemon before it gives up. */
  startTimeoutMs?: number;
}

type RpcId = string | number;

interface ClientMessage {
  line: string;
  id?: RpcId;
  method?: string;
  /** What the request does, for an error message. */
  label: string;
  /** Running it twice changes nothing. */
  repeatable: boolean;
  queuedAt: number;
  /** How often it was sent again after a broken connection. */
  resent?: number;
}

/**
 * Lightweight stdio-to-Unix-socket MCP bridge.
 * Stays alive across daemon restarts and crashes, so external AI clients (Claude Code, Codex,
 * Antigravity, Grok) keep their MCP session: it starts the daemon again and answers every request.
 */
export class StdioBridge {
  private readonly socketPath: string;
  private readonly lockPath: string;
  private readonly homeDir: string;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly autoStartDaemon: boolean;
  private readonly daemonEntryScript?: string;
  private readonly reconnectIntervalMs: number;
  private readonly respawnAfterMs: number;
  private readonly queueTimeoutMs: number;
  private readonly startTimeoutMs: number;

  private socket: net.Socket | null = null;
  private closed = false;
  private readonly inputBuffer = new LineBuffer();
  private readonly socketBuffer = new LineBuffer();
  /** Messages the daemon has not received yet. */
  private queue: ClientMessage[] = [];
  private queuedChars = 0;
  /** Requests the daemon received and still has to answer. */
  private readonly inFlight = new Map<RpcId, ClientMessage>();
  private initHandshakeMessage: string | null = null;
  private reconnecting = false;
  private connectionGeneration = 0;

  constructor(options: BridgeOptions = {}) {
    const store = new ConfigStore(options.homeDir);
    const cfg = store.load();
    const platform = options.platform ?? process.platform;
    this.homeDir = store.homeDir;
    this.socketPath = resolveIpcPath(options.socketPath ?? cfg.daemon.socketPath, this.homeDir, platform);
    this.lockPath = cfg.daemon.lockPath;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.autoStartDaemon = options.autoStartDaemon ?? true;
    this.daemonEntryScript = options.daemonEntryScript;
    this.reconnectIntervalMs = options.reconnectIntervalMs ?? 150;
    this.respawnAfterMs = options.respawnAfterMs ?? RESPAWN_AFTER_MS;
    this.queueTimeoutMs = options.queueTimeoutMs ?? QUEUE_TIMEOUT_MS;
    this.startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
  }

  public getSocketPath(): string {
    return this.socketPath;
  }

  public async start(): Promise<void> {
    await this.ensureDaemonAndConnect();

    this.input.setEncoding('utf8');
    this.input.on('data', (chunk: string) => {
      try {
        for (const line of this.inputBuffer.push(chunk)) this.handleIncomingClientLine(line);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        this.close();
      }
    });

    this.input.on('end', () => {
      this.close();
    });
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }

  public isConnectedToDaemon(): boolean {
    return Boolean(this.socket && !this.socket.destroyed && !this.socket.writableEnded);
  }

  public getConnectionGeneration(): number {
    return this.connectionGeneration;
  }

  private handleIncomingClientLine(line: string): void {
    const message = describeClientMessage(line);
    if (message.method === 'initialize') {
      this.initHandshakeMessage = line;
    } else if (message.method?.startsWith('daemon/')) {
      // Control methods skip user approval; they belong to the CLI, not to an AI client.
      this.answerWithError(message.id ?? null, -32601, `Method not found: ${message.method}`);
      return;
    } else if (message.method === 'notifications/cancelled') {
      const cancelled = cancelledRequestId(line);
      const waiting = this.queue.findIndex((m) => m.id !== undefined && m.id === cancelled);
      if (waiting !== -1) {
        this.queuedChars -= this.queue.splice(waiting, 1)[0].line.length;
        return;
      }
    }
    if (this.isConnectedToDaemon()) {
      this.send(message);
    } else {
      this.enqueue(message);
      void this.scheduleReconnect();
    }
  }

  private send(message: ClientMessage): void {
    if (message.id !== undefined && message.method !== undefined) this.inFlight.set(message.id, message);
    this.socket!.write(message.line + '\n');
  }

  private enqueue(message: ClientMessage): void {
    if (
      this.queue.length >= MAX_QUEUED_MESSAGES ||
      this.queuedChars + message.line.length > MAX_QUEUED_CHARS
    ) {
      this.rejectUnsent(message, 'too many requests are waiting for it');
      return;
    }
    this.queue.push(message);
    this.queuedChars += message.line.length;
  }

  private answerWithError(id: RpcId | null, code: number, message: string, data?: unknown): void {
    this.output.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } }) + '\n');
  }

  private rejectUnsent(message: ClientMessage, reason: string): void {
    if (message.id === undefined || message.method === undefined) return;
    this.answerWithError(
      message.id,
      -32001,
      `The meta-agentic-mcp daemon is not available (${reason}). ${message.label} was not run, so it is safe to try again.${startProblemSuffix(this.homeDir)} Diagnose with: meta-agentic-mcp doctor`,
      { notRun: true },
    );
  }

  private async ensureDaemonAndConnect(): Promise<void> {
    try {
      await this.connectSocket();
      return;
    } catch {
      if (!this.autoStartDaemon) {
        throw new Error(`Unable to connect to meta-agentic-mcp daemon at ${this.socketPath}`);
      }
    }

    const deadline = Date.now() + this.startTimeoutMs;
    const respawn = this.respawner(0);
    while (Date.now() < deadline && !this.closed) {
      respawn();
      await sleep(100);
      try {
        await this.connectSocket();
        return;
      } catch {
        // retry until daemon socket is ready
      }
    }
    throw new Error(`Timed out waiting for meta-agentic-mcp daemon socket at ${this.socketPath}.${startProblemSuffix(this.homeDir)}`);
  }

  /** Starts a daemon after `firstDelayMs`, then again with growing pauses while none answers. */
  private respawner(firstDelayMs: number): () => void {
    const entry = this.daemonEntryScript ?? process.argv[1];
    let next = Date.now() + firstDelayMs;
    let pause = 3_000;
    return () => {
      if (!this.autoStartDaemon || !entry || Date.now() < next) return;
      try {
        if (!startDaemonOnce(entry, this.homeDir, this.lockPath)) {
          next = Date.now() + 250; // another session is at it
          return;
        }
      } catch {
        // try again after the pause
      }
      next = Date.now() + pause * (0.75 + Math.random() / 2);
      pause = Math.min(pause * 2, MAX_RESPAWN_DELAY_MS);
    };
  }

  private connectSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!canProbeIpcPath(this.socketPath)) {
        reject(new Error(`Socket not found: ${this.socketPath}`));
        return;
      }
      const sock = net.createConnection(this.socketPath);
      sock.setEncoding('utf8');

      const onError = (err: Error) => {
        sock.destroy();
        reject(err);
      };
      sock.once('error', onError);

      sock.once('connect', () => {
        sock.removeListener('error', onError);
        sock.on('error', () => {
          // close event will handle reconnect
        });
        if (this.closed) {
          sock.destroy();
          resolve();
          return;
        }
        this.socket = sock;
        this.connectionGeneration += 1;
        this.socketBuffer.clear();

        sock.on('data', (chunk: string) => {
          try {
            for (const line of this.socketBuffer.push(chunk)) this.handleDaemonLine(line);
          } catch {
            sock.destroy(); // oversized message: reconnect with a clean buffer
          }
        });
        // The daemon sends nothing more after it ended its side, so stop sending as well.
        sock.on('end', () => this.handleDisconnect(sock));
        sock.on('close', () => this.handleDisconnect(sock));

        this.resume();
        resolve();
      });
    });
  }

  private handleDaemonLine(line: string): void {
    const id = responseId(line);
    if (id === REINIT_ID) return; // answer to our own replay
    if (id !== undefined) this.inFlight.delete(id);
    this.output.write(line + '\n');
  }

  private handleDisconnect(sock: net.Socket): void {
    if (this.socket !== sock) return;
    this.socket = null;
    sock.destroy();
    if (this.closed) return;
    this.settleInFlight();
    void this.scheduleReconnect();
  }

  /** Nothing the daemon had received will be answered any more. */
  private settleInFlight(): void {
    const lost = [...this.inFlight.values()];
    this.inFlight.clear();
    const now = Date.now();
    const mayRepeat = (m: ClientMessage) => m.repeatable && (m.resent ?? 0) < MAX_RESENDS;
    const again = lost.filter(mayRepeat).map((m) => ({ ...m, queuedAt: now, resent: (m.resent ?? 0) + 1 }));
    this.queue.unshift(...again);
    for (const m of again) this.queuedChars += m.line.length;
    for (const m of lost) {
      if (mayRepeat(m)) continue;
      this.answerWithError(
        m.id!,
        -32002,
        `The meta-agentic-mcp daemon stopped while ${m.label} was running. The outcome is unknown: it may or may not have taken effect. Check the current state before you repeat it.`,
        { outcomeUnknown: true },
      );
    }
  }

  /** Brings a new connection to the state the client expects: handshake first, then what waited. */
  private resume(): void {
    const waiting = this.queue;
    this.queue = [];
    this.queuedChars = 0;
    const handshakeWaits = waiting.some((m) => m.method === 'initialize');
    if (this.initHandshakeMessage && !handshakeWaits) {
      const init = JSON.parse(this.initHandshakeMessage) as Record<string, unknown>;
      this.socket!.write(JSON.stringify({ ...init, id: REINIT_ID }) + '\n');
    }
    for (const message of waiting) this.send(message);
  }

  private dropExpired(): void {
    const limit = Date.now() - this.queueTimeoutMs;
    const expired = this.queue.filter((m) => m.queuedAt < limit);
    if (expired.length === 0) return;
    this.queue = this.queue.filter((m) => m.queuedAt >= limit);
    this.queuedChars = this.queue.reduce((n, m) => n + m.line.length, 0);
    for (const m of expired) this.rejectUnsent(m, 'it did not start in time');
  }

  private async scheduleReconnect(): Promise<void> {
    if (this.reconnecting || this.closed) return;
    this.reconnecting = true;
    const respawn = this.respawner(this.respawnAfterMs);
    let delay = this.reconnectIntervalMs;
    try {
      while (!this.closed && !this.isConnectedToDaemon()) {
        try {
          await this.connectSocket();
        } catch {
          this.dropExpired();
          respawn();
          await sleep(delay);
          delay = Math.min(delay * 1.5, MAX_RECONNECT_DELAY_MS);
        }
      }
    } finally {
      this.reconnecting = false;
    }
  }
}

function describeClientMessage(line: string): ClientMessage {
  const message: ClientMessage = { line, label: 'The request', repeatable: false, queuedAt: Date.now() };
  try {
    const parsed = JSON.parse(line) as {
      id?: RpcId | null;
      method?: string;
      params?: { name?: string; arguments?: { mcp?: unknown; tool?: unknown; memory?: unknown; action?: unknown } };
    } | null;
    if (!parsed || typeof parsed !== 'object') return message;
    if (parsed.id !== undefined && parsed.id !== null) message.id = parsed.id;
    if (typeof parsed.method !== 'string') return message;
    message.method = parsed.method;
    if (parsed.method === 'tools/call') {
      const { name, arguments: args } = parsed.params ?? {};
      const detail = [args?.mcp, args?.tool, args?.memory, args?.action]
        .filter((v) => typeof v === 'string')
        .join('.')
        .slice(0, 120);
      message.label = `${name}${detail ? `(${detail})` : ''}`;
      message.repeatable = name === 'agentic_status';
    } else {
      message.label = parsed.method;
      message.repeatable = /^(initialize|ping|.+\/list)$/.test(parsed.method);
    }
  } catch {
    // not JSON: passed on as it is
  }
  return message;
}

function cancelledRequestId(line: string): RpcId | undefined {
  return (JSON.parse(line) as { params?: { requestId?: RpcId } }).params?.requestId;
}

/** The daemon writes `jsonrpc` and `id` first, so a large result need not be parsed to find its id. */
const RESPONSE_HEAD = /^\{"jsonrpc":"2\.0","id":("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?),"(?:result|error)":/;

/** The id of a response; undefined for requests and notifications from the daemon. */
function responseId(line: string): RpcId | undefined {
  const head = RESPONSE_HEAD.exec(line);
  if (head) return JSON.parse(head[1]) as RpcId;
  if (line.startsWith('{"jsonrpc":"2.0","method":')) return undefined;
  try {
    const parsed = JSON.parse(line) as { id?: RpcId; method?: string } | null;
    return parsed && typeof parsed === 'object' && parsed.method === undefined ? (parsed.id ?? undefined) : undefined;
  } catch {
    return undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

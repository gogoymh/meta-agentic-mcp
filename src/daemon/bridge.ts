import net from 'node:net';
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { ConfigStore } from '../config/store.js';
import { LineBuffer } from '../util/line-buffer.js';
import { canProbeIpcPath, resolveIpcPath } from './ipc.js';

export interface BridgeOptions {
  homeDir?: string;
  socketPath?: string;
  platform?: NodeJS.Platform;
  input?: Readable;
  output?: Writable;
  autoStartDaemon?: boolean;
  daemonEntryScript?: string;
  reconnectIntervalMs?: number;
}

/**
 * Lightweight stdio-to-Unix-socket MCP bridge.
 * Stays alive across daemon restarts / self-updates so external AI clients
 * (Claude Code, Codex, Antigravity, Grok) never lose their MCP session!
 */
export class StdioBridge {
  private readonly socketPath: string;
  private readonly homeDir: string;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly autoStartDaemon: boolean;
  private readonly daemonEntryScript?: string;
  private readonly reconnectIntervalMs: number;

  private socket: net.Socket | null = null;
  private closed = false;
  private readonly inputBuffer = new LineBuffer();
  private readonly socketBuffer = new LineBuffer();
  private readonly outboundQueue: string[] = [];
  private initHandshakeMessage: string | null = null;
  private reconnecting = false;
  private connectionGeneration = 0;

  constructor(options: BridgeOptions = {}) {
    const store = new ConfigStore(options.homeDir);
    const cfg = store.load();
    const platform = options.platform ?? process.platform;
    this.homeDir = store.homeDir;
    this.socketPath = resolveIpcPath(options.socketPath ?? cfg.daemon.socketPath, this.homeDir, platform);
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.autoStartDaemon = options.autoStartDaemon ?? true;
    this.daemonEntryScript = options.daemonEntryScript;
    this.reconnectIntervalMs = options.reconnectIntervalMs ?? 150;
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
    try {
      const parsed = JSON.parse(line) as { id?: string | number; method?: string } | null;
      if (parsed?.method === 'initialize') {
        this.initHandshakeMessage = line;
      } else if (parsed?.method?.startsWith('daemon/')) {
        // Control methods skip user approval; they belong to the CLI, not to an AI client.
        const error = { code: -32601, message: `Method not found: ${parsed.method}` };
        this.output.write(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? null, error }) + '\n');
        return;
      }
    } catch {
      // pass through
    }
    if (this.socket && !this.socket.destroyed) {
      this.socket.write(line + '\n');
    } else {
      this.outboundQueue.push(line);
      void this.scheduleReconnect();
    }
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

    // Auto-start daemon in background
    this.spawnDaemonProcess();
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !this.closed) {
      await sleep(100);
      try {
        await this.connectSocket();
        return;
      } catch {
        // retry until daemon socket is ready
      }
    }
    throw new Error(`Timed out waiting for meta-agentic-mcp daemon socket at ${this.socketPath}`);
  }

  private spawnDaemonProcess(): void {
    const entry = this.daemonEntryScript ?? process.argv[1];
    if (!entry) return;
    const child = spawn(process.execPath, [entry, 'daemon', 'run'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        META_AGENTIC_MCP_HOME: this.homeDir,
      },
    });
    child.unref();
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
        this.socket = sock;
        this.connectionGeneration += 1;
        this.socketBuffer.clear();

        sock.on('data', (chunk: string) => {
          try {
            for (const line of this.socketBuffer.push(chunk)) {
              // Suppress replayed internal initialize response on reconnect
              if (!line.includes('"__bridge_reinit__"')) this.output.write(line + '\n');
            }
          } catch {
            sock.destroy(); // oversized message: reconnect with a clean buffer
          }
        });

        sock.on('close', () => {
          if (this.socket === sock) {
            this.socket = null;
          }
          if (!this.closed) {
            void this.scheduleReconnect();
          }
        });

        sock.on('error', () => {
          // close event will handle reconnect
        });

        // Flush any queued messages
        while (this.outboundQueue.length > 0 && !sock.destroyed) {
          const next = this.outboundQueue.shift()!;
          sock.write(next + '\n');
        }
        resolve();
      });
    });
  }

  private async scheduleReconnect(): Promise<void> {
    if (this.reconnecting || this.closed) return;
    this.reconnecting = true;
    try {
      while (!this.closed && !this.isConnectedToDaemon()) {
        try {
          await this.connectSocket();
          // Re-send client capabilities silently if we had an initialize handshake
          if (this.initHandshakeMessage && this.socket && !this.socket.destroyed) {
            try {
              const initObj = JSON.parse(this.initHandshakeMessage) as Record<string, unknown>;
              initObj.id = '__bridge_reinit__';
              this.socket.write(JSON.stringify(initObj) + '\n');
            } catch {
              // ignore
            }
          }
          break;
        } catch {
          await sleep(this.reconnectIntervalMs);
        }
      }
    } finally {
      this.reconnecting = false;
    }
  }
}

export function sendSingleDaemonRpc(
  socketPath: string,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    sock.setEncoding('utf8');
    const buffer = new LineBuffer();
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`Daemon RPC "${method}" timed out`));
    }, timeoutMs);
    timer.unref();

    sock.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    sock.once('connect', () => {
      sock.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params ?? {} }) + '\n');
    });

    sock.on('data', (chunk: string) => {
      try {
        for (const line of buffer.push(chunk)) {
          const parsed = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
          // The daemon may broadcast notifications (tool list changed) before it answers
          if (parsed.id !== 1) continue;
          clearTimeout(timer);
          sock.end();
          if (parsed.error) reject(new Error(parsed.error.message ?? 'Daemon RPC error'));
          else resolve(parsed.result);
          return;
        }
      } catch (err) {
        clearTimeout(timer);
        sock.destroy();
        reject(err);
      }
    });

    // Without this a daemon that stops mid-request would leave the caller waiting for the timeout
    sock.once('close', () => {
      clearTimeout(timer);
      reject(new Error(`Daemon closed the connection during "${method}"`));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

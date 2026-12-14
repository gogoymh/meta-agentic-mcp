import net from 'node:net';
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { ConfigStore } from '../config/store.js';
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
  private inputBuffer = '';
  private socketBuffer = '';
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
      this.inputBuffer += chunk;
      let idx = this.inputBuffer.indexOf('\n');
      while (idx !== -1) {
        const line = this.inputBuffer.slice(0, idx).trim();
        this.inputBuffer = this.inputBuffer.slice(idx + 1);
        if (line) {
          this.handleIncomingClientLine(line);
        }
        idx = this.inputBuffer.indexOf('\n');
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
      const parsed = JSON.parse(line) as { method?: string };
      if (parsed.method === 'initialize') {
        this.initHandshakeMessage = line;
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
        this.socketBuffer = '';

        sock.on('data', (chunk: string) => {
          this.socketBuffer += chunk;
          let idx = this.socketBuffer.indexOf('\n');
          while (idx !== -1) {
            const line = this.socketBuffer.slice(0, idx).trim();
            this.socketBuffer = this.socketBuffer.slice(idx + 1);
            if (line) {
              // Suppress replayed internal initialize response on reconnect
              if (line.includes('"__bridge_reinit__"')) {
                idx = this.socketBuffer.indexOf('\n');
                continue;
              }
              this.output.write(line + '\n');
            }
            idx = this.socketBuffer.indexOf('\n');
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
    let buffer = '';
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
      buffer += chunk;
      const idx = buffer.indexOf('\n');
      if (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        clearTimeout(timer);
        sock.end();
        try {
          const parsed = JSON.parse(line) as { result?: unknown; error?: { message?: string } };
          if (parsed.error) {
            reject(new Error(parsed.error.message ?? 'Daemon RPC error'));
          } else {
            resolve(parsed.result);
          }
        } catch (err) {
          reject(err);
        }
      }
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

import net from 'node:net';
import { LineBuffer } from '../util/line-buffer.js';
import type { McpMetricSummary } from '../mcp/pool.js';
import { canProbeIpcPath } from './ipc.js';

/** One request over its own connection. `timeoutMs` 0 waits as long as the daemon does. */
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
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            sock.destroy();
            reject(new Error(`Daemon RPC "${method}" timed out`));
          }, timeoutMs)
        : undefined;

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

export interface HubHealth {
  pid: number;
  version?: string;
  /** Missing in builds before the fingerprint was introduced. */
  build?: string;
  warnings?: string[];
  startFailures?: Array<{ mcpName: string; reason: string; nextTryAt: number }>;
  mcpMetrics?: McpMetricSummary[];
}

/** The answering daemon, or undefined when none does. */
export async function getDaemonHealth(socketPath: string, timeoutMs = 3_000): Promise<HubHealth | undefined> {
  if (!canProbeIpcPath(socketPath)) return undefined;
  try {
    return (await sendSingleDaemonRpc(socketPath, 'daemon/health', undefined, timeoutMs)) as HubHealth;
  } catch {
    return undefined;
  }
}

export async function isDaemonReachable(socketPath: string): Promise<boolean> {
  return (await getDaemonHealth(socketPath)) !== undefined;
}

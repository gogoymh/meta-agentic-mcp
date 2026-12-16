import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { JsonRpcNotification, JsonRpcRequest, JsonRpcResponse } from '../../src/config/types.js';

const tempDirs: string[] = [];
process.on('exit', () => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** Removed when the test file ends. */
export function createTempDir(prefix = 'meta-agentic-mcp-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function getMockStdioScriptPath(): string {
  // Compiled JS path under dist/test/helpers/mock-stdio-mcp.js
  return path.resolve(import.meta.dirname, 'mock-stdio-mcp.js');
}

export interface MockHttpMcpHandle {
  url: string;
  port: number;
  callCount: () => number;
  close: () => Promise<void>;
}

export async function startMockHttpMcpServer(name = 'remote-http'): Promise<MockHttpMcpHandle> {
  let calls = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const rpc = JSON.parse(body) as JsonRpcRequest;
      const id = rpc.id ?? null;
      if (rpc.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name, version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (rpc.method === 'ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
        return;
      }
      if (rpc.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              tools: [
                {
                  name: 'remote_status',
                  description: 'Check remote HTTP MCP status',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          }),
        );
        return;
      }
      if (rpc.method === 'tools/call') {
        calls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `remote_http_ok:${name}:calls=${calls}` }],
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    port,
    callCount: () => calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export interface TestSocketClient {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  notify(method: string, params?: Record<string, unknown>): void;
  notifications: JsonRpcNotification[];
  close(): void;
}

export interface ElicitAnswer {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, unknown>;
}

export async function connectTestClient(
  socketPath: string,
  options?: {
    capabilities?: Record<string, unknown>;
    onRootsList?: () => Array<{ uri: string; name?: string }>;
    onElicit?: (params: Record<string, unknown>) => ElicitAnswer | Promise<ElicitAnswer>;
  },
): Promise<TestSocketClient> {
  const socket = net.createConnection(socketPath);
  socket.setEncoding('utf8');
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });

  let nextId = 1;
  let buffer = '';
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const notifications: JsonRpcNotification[] = [];

  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) {
        const msg = JSON.parse(line) as Record<string, unknown>;
        // Reverse request from daemon -> external client
        if (typeof msg.method === 'string' && msg.id !== undefined) {
          if (msg.method === 'roots/list') {
            const roots = options?.onRootsList ? options.onRootsList() : [];
            socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { roots } }) + '\n');
          } else if (msg.method === 'elicitation/create') {
            const ans = options?.onElicit
              ? options.onElicit((msg.params ?? {}) as Record<string, unknown>)
              : { action: 'decline' as const };
            void Promise.resolve(ans).then((result) =>
              socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n'),
            );
          }
        } else if (typeof msg.method === 'string' && msg.id === undefined) {
          notifications.push(msg as unknown as JsonRpcNotification);
        } else if (msg.id !== undefined) {
          const p = pending.get(Number(msg.id));
          if (p) {
            pending.delete(Number(msg.id));
            const resp = msg as unknown as JsonRpcResponse;
            if (resp.error) {
              p.reject(new Error(resp.error.message));
            } else {
              p.resolve(resp.result);
            }
          }
        }
      }
      idx = buffer.indexOf('\n');
    }
  });

  const client: TestSocketClient = {
    notifications,
    request(method: string, params: Record<string, unknown> = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method: string, params: Record<string, unknown> = {}) {
      socket.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    close() {
      socket.destroy();
    },
  };

  await client.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: options?.capabilities ?? {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  });

  return client;
}

/**
 * A Scholar-Monster-like download: an https server that wants a one-file Bearer credential, and a
 * fixture tool whose result describes the download as {url, headers, curl, fileName, sizeBytes, sha256, expiresAt}.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createDefaultConfig, McpToolCallResult } from '../../src/index.js';
import { runCallCommand, CallCommand } from '../../src/cli/tools.js';
import { createFixtureMcp, Fixture, Harness, startHarness, tool } from './fixtures.js';
import { makeSelfSignedCert, startTlsServer, TlsFixture, TlsServer } from './tls-fixture.js';

export const TOKEN = `smpdf_${crypto.randomBytes(16).toString('hex')}`;
export const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(150_000)]);
export const PDF_SHA = crypto.createHash('sha256').update(PDF).digest('hex');

export const sha256Of = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export interface DownloadWorld {
  tls: TlsFixture;
  /** Serves /cv.pdf with the Bearer credential, /open.pdf to anyone, /deny with 401, /to/<url> as a redirect. */
  server: TlsServer;
  /** A second origin (another port) that serves /open.pdf. */
  other: TlsServer;
  fx: Fixture;
  h: Harness;
  /** Makes the `get_pdf` tool describe this download; `info` overrides fields. */
  describe(info?: Record<string, unknown>): Record<string, unknown>;
  stop(): Promise<void>;
}

function handler(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) {
  const url = req.url ?? '';
  if (url.startsWith('/to/')) {
    res.writeHead(302, { location: decodeURIComponent(url.slice(4)) });
    res.end();
  } else if (url === '/cv.pdf') {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"unauthorized"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': PDF.length });
    res.end(PDF);
  } else if (url === '/open.pdf') {
    res.writeHead(200, { 'content-type': 'application/pdf' });
    res.end(PDF);
  } else {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"error":"unauthorized"}');
  }
}

export async function startDownloadWorld(options: { tweak?: NonNullable<Parameters<typeof startHarness>[1]>['tweak'] } = {}): Promise<DownloadWorld> {
  const tls = makeSelfSignedCert();
  const server = await startTlsServer(tls, handler);
  const other = await startTlsServer(tls, handler);
  const GET_PDF = [tool('get_pdf', { description: 'Get the compiled PDF' })];
  const fx = createFixtureMcp({ tools: GET_PDF, results: { get_pdf: '{}' } });
  const h = await startHarness({ sm: fx.config }, { daemon: { downloadCa: tls.cert }, tweak: options.tweak });
  const describe = (info: Record<string, unknown> = {}) => {
    const url = (info.url as string | undefined) ?? `${server.origin}/cv.pdf`;
    const pdfDownload = {
      url,
      method: 'GET',
      headers: { Authorization: `Bearer ${TOKEN}` },
      curl: `curl -fsSL -H "Authorization: Bearer ${TOKEN}" -o cv.pdf "${url}"`,
      fileName: 'cv.pdf',
      sizeBytes: PDF.length,
      sha256: PDF_SHA,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      ...info,
    };
    const body = { projectId: 'p-1', jobId: 'j-1', status: 'succeeded', pdfDownload };
    fx.set({ tools: GET_PDF, results: { get_pdf: JSON.stringify(body) } });
    return body;
  };
  describe();
  return {
    tls,
    server,
    other,
    fx,
    h,
    describe,
    stop: async () => {
      await h.stop();
      await server.close();
      await other.close();
    },
  };
}

/** Every file under `dir` whose bytes contain `needle`. */
export function filesContaining(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile() && fs.readFileSync(p).includes(needle)) hits.push(p);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return hits;
}

/** Files and leftover `.part` files in `dir`. */
export const listDir = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

/** `meta-agentic-mcp call` against the harness daemon, with stdout and stderr apart. */
export async function cliCall(
  h: Harness,
  cmd: Partial<CallCommand> & { cwd: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const { log, error } = console;
  const out: string[] = [];
  const err: string[] = [];
  console.log = (...a: unknown[]) => void out.push(a.join(' '));
  console.error = (...a: unknown[]) => void err.push(a.join(' '));
  const config = createDefaultConfig(h.homeDir);
  try {
    const code = await runCallCommand(
      { homeDir: h.homeDir, socketPath: h.daemon.getSocketPath(), lockPath: config.daemon.lockPath, entryScript: '' },
      { select: [], json: false, ...cmd },
      async () => '',
    );
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}

export const textOf = (r: McpToolCallResult) => r.content.map((b) => b.text ?? '').join('\n');

/**
 * `saveFile`: the hub downloads a file that a tool result describes ({url, headers, sizeBytes, sha256,
 * expiresAt, fileName}) with the values from before masking, and answers only with the path, size and
 * SHA-256. The credentials stay in this call's memory: nothing here writes them to disk or a log.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage } from 'node:http';
import { getPath } from '../util/json-path.js';

export interface SaveFileRequest {
  /** JSON path of the download description inside the result, e.g. "pdfDownload". */
  from: string;
  /** Where to write it: a file, or an existing folder (then the result's fileName is used). */
  path: string;
  overwrite?: boolean;
}

export interface SavedFile {
  path: string;
  sizeBytes: number;
  sha256: string;
  /** Which values of the result the file was checked against. */
  verified: string[];
  origin: string;
  redirects: number;
}

export interface SaveContext {
  cwd?: string;
  homeDir: string;
  /** Extra trusted certificates (tests). */
  ca?: string | Buffer;
  signal?: AbortSignal;
  /** Host of an http/openapi sub-MCP; undefined for stdio, which already runs on this computer. */
  mcpHost?: string;
  timeoutMs?: number;
}

const MAX_REDIRECTS = 5;
const MAX_HEADERS = 20;
const DEFAULT_LIMIT = 512 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const DROPPED_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'accept-encoding']);

/** The `saveFile` argument, or the reason it cannot be used. */
export function parseSaveFile(value: unknown): SaveFileRequest | { error: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: '`saveFile` must be an object: {"from": "<path in the result>", "path": "<file>"}.' };
  }
  const v = value as Record<string, unknown>;
  if (typeof v.from !== 'string' || !v.from.trim()) return { error: '`saveFile.from` must name where the download is in the result, e.g. "pdfDownload".' };
  if (typeof v.path !== 'string' || !v.path.trim()) return { error: '`saveFile.path` must be the local file to write.' };
  if (v.overwrite !== undefined && typeof v.overwrite !== 'boolean') return { error: '`saveFile.overwrite` must be true or false.' };
  return { from: v.from.trim(), path: v.path, overwrite: v.overwrite === true };
}

/** Where the file goes. Checks that need no download; repeated after the download is described. */
export function resolveTarget(req: SaveFileRequest, ctx: Pick<SaveContext, 'cwd' | 'homeDir'>, fileName?: string): string {
  if (!path.isAbsolute(req.path) && !ctx.cwd) {
    throw new Error('a relative `saveFile.path` needs `cwd`; pass an absolute path or `cwd`.');
  }
  let target = path.resolve(ctx.cwd ?? '/', req.path);
  const stat = lstat(target);
  if (stat?.isSymbolicLink()) throw new Error(`${target} is a symbolic link; it is not followed.`);
  if (stat?.isDirectory()) {
    if (fileName === undefined) return target;
    const base = path.basename(fileName.replace(/\\/g, '/'));
    if (!base || base === '.' || base === '..') throw new Error(`${target} is a folder and the result has no usable fileName; give a file path.`);
    target = path.join(target, base);
  }
  const home = realOrSelf(ctx.homeDir);
  const real = realParent(target);
  if (real === home || real.startsWith(home + path.sep)) {
    throw new Error('the hub home folder is not a place to save files; choose another path.');
  }
  const final = lstat(target);
  if (final?.isSymbolicLink()) throw new Error(`${target} is a symbolic link; it is not followed.`);
  if (final?.isDirectory()) throw new Error(`${target} is a folder.`);
  if (final && !req.overwrite) throw new Error(`${target} already exists; pass "overwrite": true to replace it.`);
  return target;
}

/** Downloads what `source` (the unmasked result data) describes at `req.from`. Messages hold no URL path or header value. */
export async function saveDownload(source: unknown, req: SaveFileRequest, ctx: SaveContext): Promise<SavedFile> {
  const info = readDownload(source, req.from);
  const target = resolveTarget(req, ctx, info.fileName);
  let url: URL;
  try {
    url = new URL(info.url);
  } catch {
    throw new Error(`${req.from}.url is not a valid address.`);
  }
  if (url.protocol !== 'https:') throw new Error(`only https addresses are downloaded; ${req.from}.url uses ${url.protocol.replace(':', '')}.`);
  if (info.expiresAt !== undefined && info.expiresAt <= Date.now()) {
    throw new Error(`the download expired at ${new Date(info.expiresAt).toISOString()}; call the tool again for a new one.`);
  }
  checkHost(url, ctx.mcpHost);
  const firstOrigin = url.origin;
  const limit = info.sizeBytes ?? DEFAULT_LIMIT;

  const controller = new AbortController();
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(new Error(`the download took longer than ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort(new Error('the call was cancelled'));
  if (ctx.signal?.aborted) onAbort();
  else ctx.signal?.addEventListener('abort', onAbort, { once: true });

  const dir = path.dirname(target);
  const part = path.join(dir, `.${path.basename(target)}.${crypto.randomBytes(6).toString('hex')}.part`);
  let partMade = false;
  try {
    let headers: Record<string, string> = { ...info.headers, 'accept-encoding': 'identity' };
    let redirects = 0;
    let res: IncomingMessage;
    for (;;) {
      res = await get(url, headers, ctx.ca, controller.signal);
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (++redirects > MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects from ${firstOrigin}.`);
        const next = new URL(res.headers.location, url);
        if (next.protocol !== 'https:') throw new Error(`${url.origin} redirected to a ${next.protocol.replace(':', '')} address; only https is followed.`);
        checkHost(next, ctx.mcpHost);
        // Credentials meant for one server never go to another.
        if (next.origin !== firstOrigin) headers = { 'accept-encoding': 'identity' };
        url = next;
        continue;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        throw new Error(`${url.origin} answered ${status}${status === 401 || status === 403 ? ' (the download link may need a fresh credential; call the tool again)' : ''}.`);
      }
      break;
    }
    const announced = Number(res.headers['content-length']);
    if (Number.isFinite(announced) && announced > limit) {
      res.resume();
      throw new Error(info.sizeBytes !== undefined ? `${url.origin} sent ${announced} bytes, not the ${info.sizeBytes} the result names.` : `the file is larger than ${limit} bytes.`);
    }
    fs.mkdirSync(dir, { recursive: true });
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const count = new Transform({
      transform(chunk: Buffer, _enc, done) {
        bytes += chunk.length;
        if (bytes > limit) {
          done(new Error(info.sizeBytes !== undefined ? `the server sent more than the ${info.sizeBytes} bytes the result names.` : `the file is larger than ${limit} bytes.`));
          return;
        }
        hash.update(chunk);
        done(null, chunk);
      },
    });
    partMade = true;
    await pipeline(res, count, fs.createWriteStream(part, { flags: 'wx', mode: 0o600 }), { signal: controller.signal });
    const sha256 = hash.digest('hex');
    const verified: string[] = [];
    if (info.sizeBytes !== undefined) {
      if (bytes !== info.sizeBytes) throw new Error(`got ${bytes} bytes, but the result names ${info.sizeBytes}.`);
      verified.push('sizeBytes');
    }
    if (info.sha256 !== undefined) {
      if (sha256 !== info.sha256) throw new Error(`the SHA-256 of the file (${sha256}) is not the one the result names (${info.sha256}).`);
      verified.push('sha256');
    }
    if (req.overwrite) fs.renameSync(part, target);
    else {
      try {
        fs.linkSync(part, target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${target} appeared while downloading; pass "overwrite": true to replace it.`);
        throw err;
      }
      fs.rmSync(part, { force: true });
    }
    partMade = false;
    return { path: target, sizeBytes: bytes, sha256, verified, origin: url.origin, redirects };
  } catch (err) {
    const reason = controller.signal.aborted && controller.signal.reason instanceof Error ? controller.signal.reason : err;
    throw new Error(safeMessage(reason));
  } finally {
    clearTimeout(timer);
    ctx.signal?.removeEventListener('abort', onAbort);
    if (partMade) fs.rmSync(part, { force: true });
  }
}

interface DownloadInfo {
  url: string;
  headers: Record<string, string>;
  sizeBytes?: number;
  sha256?: string;
  expiresAt?: number;
  fileName?: string;
}

function readDownload(source: unknown, from: string): DownloadInfo {
  let found: unknown;
  try {
    found = getPath(source, from);
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : String(err));
  }
  if (!found || typeof found !== 'object' || Array.isArray(found)) {
    const keys = source && typeof source === 'object' ? Object.keys(source).slice(0, 30) : [];
    throw new Error(
      source === undefined
        ? 'the result is not JSON, so `saveFile.from` finds nothing.'
        : `nothing to download at "${from}". Top level: ${keys.join(', ') || '(none)'}.`,
    );
  }
  const d = found as Record<string, unknown>;
  if (typeof d.url !== 'string') throw new Error(`"${from}" has no url.`);
  const headers: Record<string, string> = {};
  if (d.headers !== undefined) {
    if (!d.headers || typeof d.headers !== 'object' || Array.isArray(d.headers)) throw new Error(`${from}.headers is not an object.`);
    const entries = Object.entries(d.headers as Record<string, unknown>);
    if (entries.length > MAX_HEADERS) throw new Error(`${from}.headers has more than ${MAX_HEADERS} headers.`);
    for (const [name, value] of entries) {
      if (typeof value !== 'string') continue;
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n\0]/.test(value)) throw new Error(`${from}.headers has an invalid header.`);
      if (DROPPED_HEADERS.has(name.toLowerCase())) continue;
      headers[name] = value;
    }
  }
  // A value that cannot be checked must not pass for a file that was checked.
  if (given(d.sizeBytes) && !(Number.isSafeInteger(d.sizeBytes) && (d.sizeBytes as number) >= 0)) {
    throw new Error(`${from}.sizeBytes is not a valid size (a whole number of bytes); nothing was downloaded.`);
  }
  if (given(d.sha256) && !(typeof d.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(d.sha256))) {
    throw new Error(`${from}.sha256 is not a valid SHA-256 (64 hex digits); nothing was downloaded.`);
  }
  const sizeBytes = given(d.sizeBytes) ? (d.sizeBytes as number) : undefined;
  const sha256 = given(d.sha256) ? (d.sha256 as string).toLowerCase() : undefined;
  return {
    url: d.url,
    headers,
    sizeBytes,
    sha256,
    expiresAt: parseTime(d.expiresAt),
    fileName: typeof d.fileName === 'string' ? d.fileName : undefined,
  };
}

const given = (value: unknown): boolean => value !== undefined && value !== null;

/** ISO text, or epoch seconds or milliseconds. */
function parseTime(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && value.trim()) {
    const t = Date.parse(value);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

/**
 * A remote sub-MCP must not make the hub fetch from this computer or its network: a loopback,
 * private or link-local address is allowed only when it is the sub-MCP's own host. Names that
 * resolve to such addresses are not checked.
 */
function checkHost(url: URL, mcpHost: string | undefined): void {
  if (mcpHost === undefined) return;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const internal = host === 'localhost' || host.endsWith('.localhost') || (net.isIP(host) !== 0 && isInternalIp(host));
  if (internal && host !== mcpHost.replace(/^\[|\]$/g, '').toLowerCase()) {
    throw new Error(`${url.origin} is an address on this computer or its network, and not the sub-MCP's own host.`);
  }
}

function isInternalIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return isInternalIp(v6.slice(7));
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe8') || v6.startsWith('fe9') || v6.startsWith('fea') || v6.startsWith('feb');
}

function get(url: URL, headers: Record<string, string>, ca: string | Buffer | undefined, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'GET', headers, signal, ...(ca ? { ca } : {}) }, resolve);
    req.on('error', reject);
    req.end();
  });
}

/** The reason without a URL path, query or header value. */
function safeMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/(https?:\/\/[^\s/?#]+)[^\s]*/gi, '$1');
}

function lstat(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
}

function realOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** The real path of `p`, following links in the folders that already exist. */
function realParent(p: string): string {
  const rest: string[] = [];
  let dir = path.dirname(p);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) {
    rest.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }
  return path.join(realOrSelf(dir), ...rest, path.basename(p));
}

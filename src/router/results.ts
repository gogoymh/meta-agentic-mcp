import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { McpToolCallResult, ResultsConfig } from '../config/types.js';
import { atomicWriteFile } from '../config/store.js';
import { getPath } from '../util/json-path.js';

const MAX_FILES = 200;
const MAX_UNSAVED = 10;
const MIN_REPLY_CHARS = 200;
const MAX_MATCHES = 20;
const MATCH_CHARS = 500;
/** Detail levels for long strings in an outline, most first. */
const STRING_LIMITS = [2_000, 300, 60];

/** Who may read a kept result: the session that made the call, or calls for the same project. */
export interface ResultOwner {
  sessionId: string;
  cwd?: string;
}

interface ResultMeta {
  id: string;
  sessionId: string;
  project?: string;
  createdAt: number;
  bytes: number;
}

/** Keeps replies that were too long to send whole, in owner-only files with a size and age limit. */
export class ResultStore {
  private index: Map<string, ResultMeta> | undefined;
  /** Results that could not be written; losing them would force the agent to repeat the call. */
  private readonly unsaved = new Map<string, { meta: ResultMeta; result: McpToolCallResult }>();

  constructor(
    private readonly dir: string,
    private readonly limits: () => ResultsConfig,
  ) {}

  public save(result: McpToolCallResult, owner: ResultOwner): string {
    const meta: ResultMeta = {
      id: `r_${crypto.randomBytes(8).toString('hex')}`,
      sessionId: owner.sessionId,
      project: owner.cwd ? path.resolve(owner.cwd) : undefined,
      createdAt: Date.now(),
      bytes: 0,
    };
    const body = JSON.stringify(result);
    meta.bytes = Buffer.byteLength(body);
    try {
      const index = this.load();
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      atomicWriteFile(this.file(meta.id), `${JSON.stringify(meta)}\n${body}\n`, 0o600);
      index.set(meta.id, meta);
      this.prune(true);
    } catch {
      this.unsaved.set(meta.id, { meta, result });
      for (const id of [...this.unsaved.keys()].slice(0, -MAX_UNSAVED)) this.unsaved.delete(id);
    }
    return meta.id;
  }

  /** Undefined when it is unknown, expired or belongs to someone else. */
  public read(id: string, owner: ResultOwner): McpToolCallResult | undefined {
    const kept = this.unsaved.get(id);
    const meta = kept?.meta ?? this.load().get(id);
    if (!meta || this.isExpired(meta) || !ownedBy(meta, owner)) return undefined;
    if (kept) return kept.result;
    try {
      const content = fs.readFileSync(this.file(id), 'utf8');
      return JSON.parse(content.slice(content.indexOf('\n') + 1)) as McpToolCallResult;
    } catch {
      return undefined;
    }
  }

  /** Results without a project can only be read by their session, so they end with it. */
  public dropSession(sessionId: string): void {
    for (const [id, { meta }] of this.unsaved) if (meta.sessionId === sessionId && !meta.project) this.unsaved.delete(id);
    for (const meta of this.index?.values() ?? []) {
      if (meta.sessionId === sessionId && !meta.project) this.remove(meta.id);
    }
  }

  /** `keepNewest`: its id was just handed out. */
  public prune(keepNewest = false): void {
    const { maxStoreMb } = this.limits();
    let bytes = 0;
    let count = 0;
    for (const meta of [...this.load().values()].sort((a, b) => b.createdAt - a.createdAt)) {
      bytes += meta.bytes;
      count += 1;
      if (keepNewest && count === 1) continue;
      if (count > MAX_FILES || bytes > maxStoreMb * 1024 * 1024 || this.isExpired(meta)) this.remove(meta.id);
    }
  }

  private isExpired(meta: ResultMeta): boolean {
    return Date.now() - meta.createdAt > this.limits().keepHours * 3_600_000;
  }

  private file(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  private remove(id: string): void {
    this.index?.delete(id);
    removeFile(this.file(id));
  }

  private load(): Map<string, ResultMeta> {
    if (this.index) return this.index;
    this.index = new Map();
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir).filter((f) => /^r_[0-9a-f]{16}\.json$/.test(f));
    } catch {
      // nothing kept yet
    }
    for (const name of names) {
      const meta = readMeta(path.join(this.dir, name));
      if (meta && `${meta.id}.json` === name) this.index.set(meta.id, meta);
      else removeFile(path.join(this.dir, name));
    }
    return this.index;
  }
}

function removeFile(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // tried again at the next start
  }
}

function readMeta(file: string): ResultMeta | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(8_192);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return JSON.parse(buffer.toString('utf8', 0, length).split('\n', 1)[0]) as ResultMeta;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function ownedBy(meta: ResultMeta, owner: ResultOwner): boolean {
  if (meta.sessionId === owner.sessionId) return true;
  return meta.project !== undefined && owner.cwd !== undefined && path.resolve(owner.cwd) === meta.project;
}

export function joinText(result: McpToolCallResult): string {
  return result.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n');
}

export function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** What a reply costs the reader: its text and structuredContent. Media and resources do not count. */
export function countChars(result: McpToolCallResult): number {
  let total = 0;
  for (const block of result.content) if (block.type === 'text') total += block.text?.length ?? 0;
  if (result.structuredContent !== undefined) total += JSON.stringify(result.structuredContent)?.length ?? 0;
  return total;
}

/** The `maxChars` of a call: undefined = not given, 0 = no limit. */
export function parseMaxChars(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value === 0 ? 0 : Math.max(MIN_REPLY_CHARS, Math.floor(value));
}

export function parseSelect(value: unknown): string[] | undefined {
  const paths = (Array.isArray(value) ? value : [value]).filter((p): p is string => typeof p === 'string' && p.trim() !== '');
  return paths.length > 0 ? paths.slice(0, 50) : undefined;
}

/** The data of a reply as JSON: structuredContent, or text that is a JSON object or list. */
export function jsonOf(result: McpToolCallResult): object | undefined {
  const value = result.structuredContent ?? tryParse(joinText(result));
  return value && typeof value === 'object' ? value : undefined;
}

/** The whole reply as one text, which `offset` counts in. */
function fullText(result: McpToolCallResult): string {
  const text = joinText(result);
  if (result.structuredContent === undefined) return text;
  const json = JSON.stringify(result.structuredContent);
  if (!text || JSON.stringify(tryParse(text)) === json) return json;
  return `${text}\n${json}`;
}

function shorten(value: unknown, items: number, chars: number): unknown {
  if (typeof value === 'string') {
    return value.length > chars ? `${value.slice(0, chars)}… (${value.length} chars)` : value;
  }
  if (Array.isArray(value)) {
    const head = value.slice(0, items).map((v) => shorten(v, items, chars));
    return value.length > items ? [...head, `… ${value.length - items} more of ${value.length} items`] : head;
  }
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value);
  // Objects are usually records whose keys all matter; only huge ones are maps.
  const shown = Math.max(items, 30);
  const head = entries.slice(0, shown).map(([k, v]) => [k, shorten(v, items, chars)]);
  if (entries.length > shown) head.push(['…', `${entries.length - shown} more of ${entries.length} keys`]);
  return Object.fromEntries(head);
}

/** The same data with long lists and strings shortened until it fits, or undefined when it cannot. */
function outline(value: object, maxChars: number): unknown {
  for (const chars of STRING_LIMITS) {
    const attempt = (items: number) => {
      const short = shorten(value, items, chars);
      return JSON.stringify(short).length <= maxChars ? short : undefined;
    };
    let best = attempt(1);
    if (best === undefined) continue;
    let low = 1;
    let high = 2;
    for (let next = attempt(high); next !== undefined && high < maxChars; next = attempt(high)) {
      best = next;
      low = high;
      high *= 2;
    }
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      const next = attempt(middle);
      if (next === undefined) high = middle;
      else {
        best = next;
        low = middle;
      }
    }
    return best;
  }
  return undefined;
}

/** The start of a long reply: a JSON outline when it is data, otherwise whole lines. */
export function beginning(result: McpToolCallResult, maxChars: number): unknown {
  const json = jsonOf(result);
  const text = joinText(result);
  const separate = json !== undefined && result.structuredContent !== undefined && text !== '' && tryParse(text) === undefined;
  const intro = separate ? text.slice(0, Math.floor(maxChars / 4)) : '';
  const short = json && outline(json, maxChars - intro.length - 1);
  if (short !== undefined) return intro ? `${intro}\n${JSON.stringify(short)}` : short;
  const head = fullText(result).slice(0, maxChars);
  const lastLine = head.lastIndexOf('\n');
  return lastLine > maxChars / 2 ? head.slice(0, lastLine) : head;
}

const asText = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

/** How an agent reads the rest. */
export function readHint(id: string): string {
  return `agentic_call({"result":"${id}"}) with "select" (JSON path such as "items[0:20].name"), "search" (words) or "offset" (character position)`;
}

/** Cuts a reply that is over the limit; `save` keeps the full one and returns its id. */
export function fitReply(result: McpToolCallResult, maxChars: number, save: () => string): McpToolCallResult {
  const total = countChars(result);
  if (maxChars === 0 || total <= maxChars) return result;
  const id = save();
  const note = `[Cut: this reply has ${total} characters, more than the limit of ${maxChars}. Below is its beginning; long lists and strings are shortened. The full result is kept as ${id}. Read the part you need: ${readHint(id)}.]`;
  const body = asText(beginning(result, Math.max(0, maxChars - note.length))).slice(0, Math.max(0, maxChars - note.length));
  const { structuredContent: _full, ...rest } = result;
  return {
    ...rest,
    content: [
      { type: 'text', text: note },
      ...(body ? [{ type: 'text', text: body }] : []),
      ...result.content.filter((b) => b.type !== 'text'),
    ],
    _meta: { ...(result._meta ?? {}), truncated: { result: id, totalChars: total } },
  };
}

/** Picks paths out of a reply. `missing` lists the ones that found nothing. */
export function selectPaths(
  result: McpToolCallResult,
  paths: string[],
): { value: unknown; missing: string[]; keys: string[] } | undefined {
  const json = jsonOf(result);
  if (!json) return undefined;
  const found = paths.map((p): [string, unknown] => {
    try {
      return [p, getPath(json, p)];
    } catch {
      return [p, undefined];
    }
  });
  const missing = found.filter(([, v]) => v === undefined || (Array.isArray(v) && v.length === 0)).map(([p]) => p);
  return {
    value: paths.length === 1 ? found[0][1] : Object.fromEntries(found.map(([p, v]) => [p, v ?? null])),
    missing,
    keys: Array.isArray(json) ? [`(list of ${json.length})`] : Object.keys(json).slice(0, 30),
  };
}

/** Applies `select` to a reply. The call has run, so a path that finds nothing is not an error. */
export function selectReply(result: McpToolCallResult, paths: string[], save: () => string): McpToolCallResult {
  if (result.isError) return result;
  const media = result.content.filter((b) => b.type !== 'text');
  const picked = selectPaths(result, paths);
  const { structuredContent: _full, ...rest } = result;
  if (!picked) {
    const note = { type: 'text', text: '[`select` was ignored: the reply is not JSON.]' };
    return { ...result, content: [...result.content, note] };
  }
  const content = [];
  if (picked.value !== undefined) content.push({ type: 'text', text: JSON.stringify(picked.value) });
  if (picked.missing.length > 0) {
    const id = save();
    content.push({
      type: 'text',
      text: `[Nothing at ${picked.missing.join(', ')}. Top level: ${picked.keys.join(', ')}. The call did run; do not repeat it. Full result: ${readHint(id)}.]`,
    });
  }
  return { ...rest, content: [...content, ...media] };
}

/** Reads a part of a kept result. */
export function readKept(
  id: string,
  result: McpToolCallResult,
  args: Record<string, unknown>,
  maxChars: number,
): McpToolCallResult {
  const reply = (...texts: string[]): McpToolCallResult => ({ content: texts.map((text) => ({ type: 'text', text })) });
  const limit = maxChars === 0 ? Infinity : maxChars;
  const paths = parseSelect(args.select);
  if (paths) {
    const picked = selectPaths(result, paths);
    if (!picked) return { isError: true, ...reply('This result is not JSON. Use `search` or `offset`.') };
    if (picked.missing.length === paths.length) {
      return { isError: true, ...reply(`Nothing at ${paths.join(', ')}. Top level: ${picked.keys.join(', ')}.`) };
    }
    const text = JSON.stringify(picked.value);
    if (text.length <= limit) return reply(text);
    const note = `[Cut: the selection has ${text.length} characters. Narrow it, e.g. with a slice such as [0:20].]`;
    const part = typeof picked.value === 'object' ? outline(picked.value as object, limit - note.length) : undefined;
    return reply(note, part === undefined ? text.slice(0, limit - note.length) : JSON.stringify(part));
  }
  if (typeof args.search === 'string' && args.search.trim()) return reply(searchKept(result, args.search, limit));

  const text = fullText(result);
  const offset = typeof args.offset === 'number' ? Math.min(Math.max(0, Math.floor(args.offset)), text.length) : 0;
  const end = Math.min(text.length, offset + Math.max(MIN_REPLY_CHARS / 2, limit - 120));
  const next = end < text.length ? ` Next: "offset": ${end}.` : '';
  return reply(text.slice(offset, end), `[${id}: characters ${offset}-${end} of ${text.length}.${next}]`);
}

function searchKept(result: McpToolCallResult, search: string, limit: number): string {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const hasAll = (text: string) => {
    const lower = text.toLowerCase();
    return words.every((w) => lower.includes(w));
  };
  const matches: string[] = [];
  /** Windows of a long text around each place where the first word occurs and all words are near. */
  const snippets = (text: string, label: (at: number) => string) => {
    const lower = text.toLowerCase();
    let from = 0;
    let found = false;
    while (matches.length < MAX_MATCHES) {
      const hit = lower.indexOf(words[0], from);
      if (hit === -1) break;
      const start = Math.max(0, hit - MATCH_CHARS / 2);
      const end = Math.min(text.length, hit + MATCH_CHARS / 2);
      if (hasAll(text.slice(start, end))) {
        matches.push(`${label(hit)}: ${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`);
        found = true;
        from = end;
      } else from = hit + words[0].length;
    }
    return found;
  };
  const json = jsonOf(result);
  if (json) {
    // The smallest value that holds every word, with its path for `select`; inside a long string, the
    // places where they occur.
    const visit = (value: unknown, at: string): boolean => {
      const text = asText(value) ?? '';
      if (matches.length >= MAX_MATCHES || !hasAll(`${at} ${text}`)) return false;
      // Short values are shown whole; a long one is opened down to its strings and numbers.
      const long = text.length > MATCH_CHARS;
      let deeper = false;
      if (value && typeof value === 'object') {
        for (const [key, child] of Object.entries(value)) {
          const childPath = Array.isArray(value)
            ? `${at}[${key}]`
            : /^[^.[\]]+$/.test(key)
              ? `${at ? `${at}.` : ''}${key}`
              : `${at}[${JSON.stringify(key)}]`;
          if ((long || (child && typeof child === 'object')) && visit(child, childPath)) deeper = true;
        }
      }
      if (deeper || matches.length >= MAX_MATCHES) return true;
      const where = at || '$';
      if (text.length <= MATCH_CHARS || !(typeof value === 'string' && snippets(value, (i) => `${where} @${i}`))) {
        matches.push(`${where}: ${text.length > MATCH_CHARS ? `${text.slice(0, MATCH_CHARS)}…` : text}`);
      }
      return true;
    };
    visit(json, '');
  } else {
    snippets(fullText(result), (i) => `offset ${Math.max(0, i - MATCH_CHARS / 2)}`);
  }
  if (matches.length === 0) return `No match for "${search.slice(0, 100)}".`;
  const shown: string[] = [];
  let used = 100;
  for (const match of matches) {
    if (shown.length > 0 && used + match.length > limit) break;
    shown.push(match.slice(0, limit));
    used += match.length + 1;
  }
  const more = shown.length < matches.length || matches.length >= MAX_MATCHES ? ' There may be more; add words to narrow it.' : '';
  return `${shown.length} match(es).${more}\n${shown.join('\n')}`;
}

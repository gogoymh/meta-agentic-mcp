import os from 'node:os';
import path from 'node:path';
import { looksLikeSecretKey, looksLikeSecretValue, SecretStore } from '../config/secrets.js';
import { normalizeSubMcpConfig } from '../config/store.js';
import { SubMcpConfig } from '../config/types.js';

/**
 * Strips // and /* *\/ comments and trailing commas from JSONC while respecting string literals.
 */
export function stripJsoncComments(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  /** Position in `out` of a comma followed only by whitespace so far. */
  let pendingComma = -1;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      pendingComma = -1;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    // Trailing commas are dropped here, where strings are known, so "a,]" inside one stays intact
    if (ch === ',') {
      pendingComma = out.length;
    } else if (!/\s/.test(ch)) {
      if ((ch === '}' || ch === ']') && pendingComma >= 0) {
        out = out.slice(0, pendingComma) + out.slice(pendingComma + 1);
      }
      pendingComma = -1;
    }

    out += ch;
    i += 1;
  }
  return out;
}

export function parseJsonc<T = Record<string, unknown>>(raw: string): T {
  const cleaned = stripJsoncComments(raw).trim();
  if (!cleaned) return {} as T;
  return JSON.parse(cleaned) as T;
}

/**
 * Preserves leading header comments when replacing mcpServers in a JSONC file.
 */
export type WarningSink = (message: string) => void;

const BOM = String.fromCharCode(0xfeff);

function rewriteWhole(
  raw: string,
  updated: Record<string, unknown>,
  propertyName: string,
  onWarning?: WarningSink,
): string {
  if (raw.trim()) {
    onWarning?.(
      `"${propertyName}" could not be edited in place, so the whole file was rewritten. Comments below the header were lost; the original is in the backup.`,
    );
  }
  return writeJsoncWithPreservedHeader(raw, updated);
}

export function writeJsoncWithPreservedHeader(
  originalRaw: string,
  updatedObj: Record<string, unknown>,
): string {
  const lines = originalRaw.split(/\r?\n/);
  const headerComments: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (t === '' || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.endsWith('*/')) {
      headerComments.push(line);
    } else {
      break;
    }
  }
  let header = headerComments.length > 0 ? headerComments.join('\n') + '\n' : '';
  if (originalRaw.startsWith(BOM) && !header.startsWith(BOM)) header = BOM + header;
  return header + JSON.stringify(updatedObj, null, 2) + '\n';
}

interface JsoncPropertyLocation {
  propStart: number;
  valueStart: number;
  valueEnd: number;
  indent: string;
}

function skipJsoncWhitespaceAndComments(raw: string, start: number): number {
  let i = start;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i = Math.min(raw.length, i + 2);
      continue;
    }
    break;
  }
  return i;
}

function readJsoncStringToken(raw: string, start: number): { value: string; end: number } | null {
  if (raw[start] !== '"') return null;
  let i = start + 1;
  let escaped = false;
  while (i < raw.length) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === '"') {
      const end = i + 1;
      try {
        return { value: JSON.parse(raw.slice(start, end)) as string, end };
      } catch {
        return null;
      }
    }
    i += 1;
  }
  return null;
}

function skipJsoncValue(raw: string, start: number): number {
  const ch = raw[start];
  if (ch === '"') {
    const str = readJsoncStringToken(raw, start);
    return str ? str.end : -1;
  }
  if (ch === '{' || ch === '[') {
    let depth = 0;
    let i = start;
    while (i < raw.length) {
      i = skipJsoncWhitespaceAndComments(raw, i);
      if (i >= raw.length) return -1;
      const cur = raw[i];
      if (cur === '"') {
        const str = readJsoncStringToken(raw, i);
        if (!str) return -1;
        i = str.end;
        continue;
      }
      if (cur === '{' || cur === '[') {
        depth += 1;
        i += 1;
        continue;
      }
      if (cur === '}' || cur === ']') {
        depth -= 1;
        i += 1;
        if (depth === 0) return i;
        continue;
      }
      i += 1;
    }
    return -1;
  }
  // Primitive value (number, boolean, null)
  let i = start;
  while (i < raw.length) {
    const cur = raw[i];
    if (
      cur === ',' ||
      cur === '}' ||
      cur === ']' ||
      cur === ' ' ||
      cur === '\t' ||
      cur === '\r' ||
      cur === '\n' ||
      (cur === '/' && (raw[i + 1] === '/' || raw[i + 1] === '*'))
    ) {
      break;
    }
    i += 1;
  }
  return i > start ? i : -1;
}

function findRootJsoncProperty(raw: string, propertyName: string): JsoncPropertyLocation | null {
  // Windows editors put a byte order mark first; it is not part of the document
  let i = skipJsoncWhitespaceAndComments(raw, raw.startsWith(BOM) ? 1 : 0);
  if (raw[i] !== '{') return null;
  i += 1;

  while (i < raw.length) {
    i = skipJsoncWhitespaceAndComments(raw, i);
    if (i >= raw.length || raw[i] === '}') return null;
    if (raw[i] === ',') {
      i += 1;
      continue;
    }

    const propStart = i;
    const keyToken = readJsoncStringToken(raw, i);
    if (!keyToken) return null;
    i = skipJsoncWhitespaceAndComments(raw, keyToken.end);
    if (raw[i] !== ':') return null;
    i = skipJsoncWhitespaceAndComments(raw, i + 1);

    const valueStart = i;
    const valueEnd = skipJsoncValue(raw, valueStart);
    if (valueEnd < 0) return null;

    if (keyToken.value === propertyName) {
      const lineStart = raw.lastIndexOf('\n', propStart - 1) + 1;
      const linePrefix = raw.slice(lineStart, propStart);
      const indentMatch = linePrefix.match(/^([ \t]*)/);
      const indent = indentMatch ? indentMatch[1] : '';
      return { propStart, valueStart, valueEnd, indent };
    }

    i = valueEnd;
  }

  return null;
}

/**
 * Surgically replaces a top-level property value in a JSONC document while preserving
 * all surrounding comments, formatting, and non-MCP settings verbatim.
 */
export function replaceJsoncProperty(
  raw: string,
  propertyName: string,
  replacementValue: unknown,
  onWarning?: WarningSink,
): string {
  const loc = findRootJsoncProperty(raw, propertyName);
  if (loc) {
    const formatted = JSON.stringify(replacementValue, null, 2)
      .split('\n')
      .map((line, idx) => (idx === 0 ? line : loc.indent + line))
      .join('\n');
    return raw.slice(0, loc.valueStart) + formatted + raw.slice(loc.valueEnd);
  }
  const parsed = parseJsonc<Record<string, unknown>>(raw);
  parsed[propertyName] = replacementValue;
  return rewriteWhole(raw, parsed, propertyName, onWarning);
}

/**
 * Surgically removes a top-level property from a JSONC document while preserving
 * surrounding comments and other settings. Falls back safely if JSONC structure is unusual.
 */
export function removeJsoncProperty(raw: string, propertyName: string, onWarning?: WarningSink): string {
  const loc = findRootJsoncProperty(raw, propertyName);
  if (!loc) return raw;

  const afterValue = skipJsoncWhitespaceAndComments(raw, loc.valueEnd);
  let candidate: string;

  if (raw[afterValue] === ',') {
    const lineStart = raw.lastIndexOf('\n', loc.propStart - 1) + 1;
    const removeStart = /^[ \t]*$/.test(raw.slice(lineStart, loc.propStart)) ? lineStart : loc.propStart;
    let removeEnd = afterValue + 1;
    if (raw[removeEnd] === '\r' && raw[removeEnd + 1] === '\n') removeEnd += 2;
    else if (raw[removeEnd] === '\n') removeEnd += 1;
    candidate = raw.slice(0, removeStart) + raw.slice(removeEnd);
  } else {
    // Look backwards for a preceding comma before this property
    let prev = loc.propStart - 1;
    while (prev >= 0 && (raw[prev] === ' ' || raw[prev] === '\t' || raw[prev] === '\r' || raw[prev] === '\n')) {
      prev -= 1;
    }
    const removeStart = prev >= 0 && raw[prev] === ',' ? prev : loc.propStart;
    candidate = raw.slice(0, removeStart) + raw.slice(loc.valueEnd);
  }

  try {
    parseJsonc(candidate);
    return candidate;
  } catch {
    const parsed = parseJsonc<Record<string, unknown>>(raw);
    delete parsed[propertyName];
    return rewriteWhole(raw, parsed, propertyName, onWarning);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Extracts MCP server definitions from one or more top-level JSONC keys (e.g. `mcpServers`, `servers`).
 */
export function parseJsoncMcpServers(
  raw: string,
  serverKeys: readonly string[] = ['mcpServers'],
): Record<string, Record<string, unknown>> {
  const parsed = parseJsonc<Record<string, unknown>>(raw);
  const servers: Record<string, Record<string, unknown>> = {};
  for (const key of serverKeys) {
    const section = parsed[key];
    if (!isPlainRecord(section)) continue;
    for (const [name, entry] of Object.entries(section)) {
      if (isPlainRecord(entry) && !servers[name]) {
        servers[name] = entry;
      }
    }
  }
  return servers;
}

export interface RewriteJsoncMcpOptions {
  serverKeys?: readonly string[];
  preferredKey?: string;
  agenticCommand?: string;
  agenticArgs?: string[];
  buildEntry?: (targetKey: string, command: string, args: string[]) => Record<string, unknown>;
  onWarning?: WarningSink;
}

/**
 * Rewrites a JSONC client config file so its MCP servers section points solely to
 * `meta-agentic-mcp`, preserving comments and non-MCP settings.
 */
export function rewriteJsoncMcpServers(raw: string, options: RewriteJsoncMcpOptions = {}): string {
  const serverKeys = options.serverKeys ?? ['mcpServers'];
  const agenticCommand = options.agenticCommand ?? 'npx';
  const agenticArgs = options.agenticArgs ?? ['-y', 'meta-agentic-mcp'];

  const parsed = parseJsonc<Record<string, unknown>>(raw);
  const presentKeys = serverKeys.filter((k) => isPlainRecord(parsed[k]));
  const targetKey =
    (options.preferredKey && presentKeys.includes(options.preferredKey) ? options.preferredKey : undefined) ??
    presentKeys[0] ??
    options.preferredKey ??
    serverKeys[0];

  const entry = options.buildEntry
    ? options.buildEntry(targetKey, agenticCommand, agenticArgs)
    : { command: agenticCommand, args: agenticArgs };

  let updated = replaceJsoncProperty(raw, targetKey, { 'meta-agentic-mcp': entry }, options.onWarning);

  for (const extraKey of presentKeys) {
    if (extraKey !== targetKey) {
      updated = removeJsoncProperty(updated, extraKey, options.onWarning);
    }
  }

  return updated;
}

/**
 * Normalizes a Zed `context_servers` entry (supporting both direct `{ command, args, env }`
 * and structured `{ command: { path, args, env } }` forms) into a flat server record.
 */
function normalizeZedServerEntry(entry: Record<string, unknown>): Record<string, unknown> {
  if (isPlainRecord(entry.command)) {
    const cmdObj = entry.command;
    const normalized: Record<string, unknown> = { ...entry };
    if (typeof cmdObj.path === 'string') {
      normalized.command = cmdObj.path;
    } else if (typeof cmdObj.command === 'string') {
      normalized.command = cmdObj.command;
    } else {
      delete normalized.command;
    }
    if (Array.isArray(cmdObj.args) && !Array.isArray(normalized.args)) {
      normalized.args = cmdObj.args;
    }
    if (isPlainRecord(cmdObj.env)) {
      normalized.env = {
        ...(isPlainRecord(normalized.env) ? normalized.env : {}),
        ...cmdObj.env,
      };
    }
    return normalized;
  }
  return entry;
}

/**
 * Parses Zed `settings.json` `context_servers` entries.
 */
export function parseZedContextServers(raw: string): Record<string, Record<string, unknown>> {
  const rawServers = parseJsoncMcpServers(raw, ['context_servers']);
  const normalized: Record<string, Record<string, unknown>> = {};
  for (const [name, entry] of Object.entries(rawServers)) {
    normalized[name] = normalizeZedServerEntry(entry);
  }
  return normalized;
}

/**
 * Rewrites Zed `settings.json` `context_servers` to point solely to `meta-agentic-mcp`,
 * preserving all existing non-MCP settings and JSONC comments.
 */
export function replaceZedContextServersWithAgentic(
  raw: string,
  agenticCommand = 'npx',
  agenticArgs = ['-y', 'meta-agentic-mcp'],
  onWarning?: WarningSink,
): string {
  return replaceJsoncProperty(
    raw,
    'context_servers',
    { 'meta-agentic-mcp': { command: agenticCommand, args: agenticArgs } },
    onWarning,
  );
}

export interface ParsedTomlMcpServer {
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

/**
 * Parses Codex TOML `[mcp_servers.<name>]` and `[mcp_servers.<name>.env]` tables.
 */
export function parseCodexTomlMcps(raw: string): Record<string, ParsedTomlMcpServer> {
  const servers: Record<string, ParsedTomlMcpServer> = {};
  let currentServer: string | null = null;
  let currentSubTable: 'env' | 'headers' | null = null;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = stripTomlInlineComment(rawLine).trim();
    if (!line) continue;

    const sectionMatch = line.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      const section = sectionMatch[1].trim();
      const envMatch = section.match(/^mcp_servers\.([A-Za-z0-9_.-]+)\.(env|headers)$/);
      const srvMatch = section.match(/^mcp_servers\.([A-Za-z0-9_.-]+)$/);
      if (envMatch) {
        currentServer = envMatch[1].replace(/^["']|["']$/g, '');
        currentSubTable = envMatch[2] as 'env' | 'headers';
        servers[currentServer] = servers[currentServer] ?? {};
        servers[currentServer][currentSubTable] = servers[currentServer][currentSubTable] ?? {};
      } else if (srvMatch) {
        currentServer = srvMatch[1].replace(/^["']|["']$/g, '');
        currentSubTable = null;
        servers[currentServer] = servers[currentServer] ?? {};
      } else {
        currentServer = null;
        currentSubTable = null;
      }
      continue;
    }

    if (!currentServer) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    const rawVal = line.slice(eq + 1).trim();
    const parsedVal = parseTomlValue(rawVal);

    if (currentSubTable) {
      servers[currentServer][currentSubTable]![key] = String(parsedVal);
    } else if (key === 'command') {
      servers[currentServer].command = String(parsedVal);
    } else if (key === 'url') {
      servers[currentServer].url = String(parsedVal);
    } else if (key === 'args' && Array.isArray(parsedVal)) {
      servers[currentServer].args = parsedVal.map(String);
    } else if (key === 'env' && parsedVal && typeof parsedVal === 'object' && !Array.isArray(parsedVal)) {
      servers[currentServer].env = {
        ...(servers[currentServer].env ?? {}),
        ...(parsedVal as Record<string, string>),
      };
    }
  }

  return servers;
}

/**
 * Replaces all `[mcp_servers.*]` sections in Codex TOML with a single `meta-agentic-mcp` entry,
 * preserving all other user settings and comments.
 */
export function replaceCodexTomlWithAgentic(raw: string, agenticCommand = 'npx', agenticArgs = ['-y', 'meta-agentic-mcp']): string {
  const keptLines: string[] = [];
  let skippingMcpSection = false;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      const section = sectionMatch[1].trim();
      skippingMcpSection = section === 'mcp_servers' || section.startsWith('mcp_servers.');
      if (skippingMcpSection) continue;
    }
    if (!skippingMcpSection) {
      keptLines.push(line);
    }
  }

  while (keptLines.length > 0 && keptLines[keptLines.length - 1].trim() === '') {
    keptLines.pop();
  }

  const argsToml = `[${agenticArgs.map((a) => JSON.stringify(a)).join(', ')}]`;
  const agenticBlock = [
    '',
    '[mcp_servers.meta-agentic-mcp]',
    `command = ${JSON.stringify(agenticCommand)}`,
    `args = ${argsToml}`,
    '',
  ].join('\n');

  return keptLines.join('\n') + agenticBlock;
}

function stripTomlInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else {
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === '#') return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlValue(raw: string): unknown {
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const inner = raw.slice(1, -1).trim();
    if (!inner) return [];
    const items: string[] = [];
    let current = '';
    let inQuote: string | null = null;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (inQuote) {
        if (ch === inQuote && inner[i - 1] !== '\\') {
          inQuote = null;
        }
        current += ch;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
        current += ch;
      } else if (ch === ',') {
        if (current.trim()) items.push(String(parseTomlValue(current.trim())));
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) items.push(String(parseTomlValue(current.trim())));
    return items;
  }
  if (raw.startsWith('{') && raw.endsWith('}')) {
    const obj: Record<string, string> = {};
    const inner = raw.slice(1, -1).trim();
    if (!inner) return obj;
    for (const part of inner.split(',')) {
      const eq = part.indexOf('=');
      if (eq > 0) {
        const k = part.slice(0, eq).trim().replace(/^["']|["']$/g, '');
        const v = String(parseTomlValue(part.slice(eq + 1).trim()));
        obj[k] = v;
      }
    }
    return obj;
  }
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (!Number.isNaN(Number(raw))) return Number(raw);
  return raw;
}

/**
 * Normalizes a raw MCP server definition from an external client:
 * - Expands ~ and relative ./ paths to absolute paths
 * - Normalizes ${env:VAR} / $VAR to ${secret:VAR}
 * - Extracts plaintext secrets into SecretStore (unless dryRun)
 * - Classifies versioned packages (npx/uvx) as autoUpdate: true, custom scripts/docker as autoUpdate: false
 */
export function normalizeMigratedServer(
  name: string,
  raw: Record<string, unknown>,
  baseDir: string,
  secretStore: SecretStore,
  options?: { dryRun?: boolean; userHome?: string; source?: string },
): { config: SubMcpConfig; extractedSecrets: string[] } {
  const userHome = options?.userHome ?? os.homedir();
  const extractedSecrets: string[] = [];

  const expandPathToken = (token: string): string => {
    if (token === '~') return userHome;
    if (token.startsWith('~/')) return path.join(userHome, token.slice(2));
    if (token.startsWith('./') || token.startsWith('../')) {
      return path.resolve(baseDir, token);
    }
    return token;
  };

  const normalizeEnvValue = (envKey: string, val: string): string => {
    // Convert ${env:VAR} or ${VAR} to ${secret:VAR}
    const envVarMatch = val.match(/^\$\{(?:env:)?([A-Za-z0-9_.-]+)\}$/);
    if (envVarMatch) {
      return `\${secret:${envVarMatch[1]}}`;
    }
    const dollarMatch = val.match(/^\$([A-Za-z_][A-Za-z0-9_]*)$/);
    if (dollarMatch) {
      return `\${secret:${dollarMatch[1]}}`;
    }
    if (looksLikeSecretKey(envKey) || looksLikeSecretValue(val)) {
      const secretName = `${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${envKey.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
      extractedSecrets.push(secretName);
      if (!options?.dryRun) {
        secretStore.set(secretName, val);
      }
      return `\${secret:${secretName}}`;
    }
    return expandPathToken(val);
  };

  const effectiveRaw = normalizeZedServerEntry(raw);
  const rawCommand = typeof effectiveRaw.command === 'string' ? expandPathToken(effectiveRaw.command) : undefined;
  const rawArgs = Array.isArray(effectiveRaw.args) ? effectiveRaw.args.map((a) => expandPathToken(String(a))) : undefined;
  const rawUrl =
    typeof effectiveRaw.url === 'string'
      ? effectiveRaw.url
      : typeof effectiveRaw.serverUrl === 'string'
        ? effectiveRaw.serverUrl
        : undefined;

  let normalizedEnv: Record<string, string> | undefined;
  if (effectiveRaw.env && typeof effectiveRaw.env === 'object') {
    normalizedEnv = {};
    for (const [k, v] of Object.entries(effectiveRaw.env as Record<string, unknown>)) {
      normalizedEnv[k] = normalizeEnvValue(k, String(v));
    }
  }

  let normalizedHeaders: Record<string, string> | undefined;
  if (effectiveRaw.headers && typeof effectiveRaw.headers === 'object') {
    normalizedHeaders = {};
    for (const [k, v] of Object.entries(effectiveRaw.headers as Record<string, unknown>)) {
      normalizedHeaders[k] = normalizeEnvValue(k, String(v));
    }
  }

  const config = normalizeSubMcpConfig(name, {
    transport: rawUrl ? 'http' : 'stdio',
    command: rawCommand,
    args: rawArgs,
    cwd: typeof effectiveRaw.cwd === 'string' ? expandPathToken(effectiveRaw.cwd) : undefined,
    env: normalizedEnv,
    url: rawUrl,
    headers: normalizedHeaders,
    source: options?.source,
  });

  // Explicitly ensure docker / custom local scripts never get autoUpdate: true
  if (rawCommand && path.basename(rawCommand) === 'docker') {
    config.autoUpdate = false;
  }

  return { config, extractedSecrets };
}

export function isSelfReferenceMcp(name: string, raw: Record<string, unknown>): boolean {
  const n = name.toLowerCase();
  if (n === 'meta-agentic-mcp' || n === 'meta_agentic_mcp' || n === 'agentic-mcp' || n === 'agentic_mcp') return true;
  const effective = normalizeZedServerEntry(raw);
  const cmd = typeof effective.command === 'string' ? effective.command.toLowerCase() : '';
  const args = Array.isArray(effective.args) ? effective.args.map((a) => String(a).toLowerCase()).join(' ') : '';
  return (
    cmd.includes('meta-agentic-mcp') ||
    args.includes('meta-agentic-mcp') ||
    cmd.includes('agentic-mcp') ||
    args.includes('agentic-mcp')
  );
}

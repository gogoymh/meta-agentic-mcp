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

    out += ch;
    i += 1;
  }

  // Remove trailing commas before } or ]
  return out.replace(/,\s*([}\]])/g, '$1');
}

export function parseJsonc<T = Record<string, unknown>>(raw: string): T {
  const cleaned = stripJsoncComments(raw).trim();
  if (!cleaned) return {} as T;
  return JSON.parse(cleaned) as T;
}

/**
 * Preserves leading header comments when replacing mcpServers in a JSONC file.
 */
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
  const header = headerComments.length > 0 ? headerComments.join('\n') + '\n' : '';
  return header + JSON.stringify(updatedObj, null, 2) + '\n';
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

  const rawCommand = typeof raw.command === 'string' ? expandPathToken(raw.command) : undefined;
  const rawArgs = Array.isArray(raw.args) ? raw.args.map((a) => expandPathToken(String(a))) : undefined;
  const rawUrl = typeof raw.url === 'string' ? raw.url : undefined;

  let normalizedEnv: Record<string, string> | undefined;
  if (raw.env && typeof raw.env === 'object') {
    normalizedEnv = {};
    for (const [k, v] of Object.entries(raw.env as Record<string, unknown>)) {
      normalizedEnv[k] = normalizeEnvValue(k, String(v));
    }
  }

  let normalizedHeaders: Record<string, string> | undefined;
  if (raw.headers && typeof raw.headers === 'object') {
    normalizedHeaders = {};
    for (const [k, v] of Object.entries(raw.headers as Record<string, unknown>)) {
      normalizedHeaders[k] = normalizeEnvValue(k, String(v));
    }
  }

  const config = normalizeSubMcpConfig(name, {
    transport: rawUrl ? 'http' : 'stdio',
    command: rawCommand,
    args: rawArgs,
    cwd: typeof raw.cwd === 'string' ? expandPathToken(raw.cwd) : undefined,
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
  const cmd = typeof raw.command === 'string' ? raw.command.toLowerCase() : '';
  const args = Array.isArray(raw.args) ? raw.args.map((a) => String(a).toLowerCase()).join(' ') : '';
  return (
    cmd.includes('meta-agentic-mcp') ||
    args.includes('meta-agentic-mcp') ||
    cmd.includes('agentic-mcp') ||
    args.includes('agentic-mcp')
  );
}

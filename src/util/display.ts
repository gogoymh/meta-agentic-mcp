import { SubMcpConfig } from '../config/types.js';

// Control, zero-width and bidirectional characters can make a command look like a different one.
const DECEPTIVE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const SECRET_REF = /\$\{secret:([A-Za-z0-9_.-]+)\}/g;

/** Makes untrusted text safe to show to a person on one line. */
export function displaySafe(text: string, maxChars = Infinity): string {
  const escaped = text.replace(
    DECEPTIVE_CHARS,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return escaped.length > maxChars ? `${escaped.slice(0, maxChars)}…` : escaped;
}

export function shellQuote(arg: string): string {
  const safe = displaySafe(arg);
  if (/^[\w@%+=:,./~-]+$/.test(safe)) return safe;
  return `'${safe.replace(/'/g, `'\\''`)}'`;
}

export function collectSecretRefs(mcp: Partial<SubMcpConfig>): string[] {
  const found = new Set<string>();
  for (const value of [...Object.values(mcp.env ?? {}), ...Object.values(mcp.headers ?? {})]) {
    for (const m of String(value).matchAll(SECRET_REF)) found.add(m[1]);
  }
  return [...found];
}

/** The exact command or URL a sub-MCP definition would use, with everything that changes what it does. */
export function describeLaunch(mcp: Partial<SubMcpConfig>): string {
  const parts = [
    mcp.openapi
      ? `OpenAPI: ${displaySafe(typeof mcp.openapi.spec === 'string' ? mcp.openapi.spec : '(inline spec)')}${mcp.openapi.baseUrl ? ` at ${displaySafe(mcp.openapi.baseUrl)}` : ''}`
      : mcp.url
      ? `URL: ${displaySafe(mcp.url)}`
      : `command: ${[mcp.command ?? '(none)', ...(mcp.args ?? [])].map((a) => shellQuote(String(a))).join(' ')}`,
  ];
  if (mcp.cwd) parts.push(`cwd: ${displaySafe(mcp.cwd)}`);
  const env = Object.entries(mcp.env ?? {});
  if (env.length > 0) parts.push(`env: ${env.map(([k, v]) => shellQuote(`${k}=${v}`)).join(' ')}`);
  const headers = Object.entries(mcp.headers ?? {});
  if (headers.length > 0) {
    parts.push(`headers: ${headers.map(([k, v]) => shellQuote(`${k}: ${v}`)).join(' ')}`);
  }
  const secrets = collectSecretRefs(mcp);
  if (secrets.length > 0) parts.push(`secrets: ${secrets.join(', ')}`);
  return parts.join('\n');
}

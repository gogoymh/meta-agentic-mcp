import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { SubMcpConfig } from './types.js';

const SECRET_REF_REGEX = /\$\{secret:([A-Za-z0-9_.-]+)\}/g;
const GENERIC_SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bgho_[A-Za-z0-9]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
];

const SAFE_BASE_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'TERM',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
];

export interface SecretStoreOptions {
  homeDir: string;
  useKeychain?: boolean;
  keychainService?: string;
}

export class SecretStore {
  private readonly envFilePath: string;
  private readonly useKeychain: boolean;
  private readonly keychainService: string;
  private cache: Map<string, string> = new Map();

  constructor(options: SecretStoreOptions) {
    this.envFilePath = path.join(options.homeDir, '.env');
    this.useKeychain =
      options.useKeychain ?? (process.platform === 'darwin' && process.env.META_AGENTIC_MCP_DISABLE_KEYCHAIN !== '1' &&
        process.env.AGENTIC_MCP_DISABLE_KEYCHAIN !== '1' /* legacy */);
    this.keychainService = options.keychainService ?? 'meta-agentic-mcp';
    this.loadFromEnvFile();
  }

  private loadFromEnvFile(): void {
    this.cache.clear();
    if (!fs.existsSync(this.envFilePath)) {
      return;
    }
    const content = fs.readFileSync(this.envFilePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      this.cache.set(key, val);
    }
  }

  private persistEnvFile(): void {
    fs.mkdirSync(path.dirname(this.envFilePath), { recursive: true, mode: 0o700 });
    const lines = ['# meta-agentic-mcp managed secrets (mode 0600)'];
    for (const [k, v] of [...this.cache.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const escaped = v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      lines.push(`${k}="${escaped}"`);
    }
    const tmpPath = `${this.envFilePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, lines.join('\n') + '\n', { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, this.envFilePath);
    fs.chmodSync(this.envFilePath, 0o600);
  }

  private readKeychain(key: string): string | undefined {
    if (!this.useKeychain || process.platform !== 'darwin') return undefined;
    // Fall back to the legacy 'agentic-mcp' service so secrets stored by older versions keep resolving.
    const services = this.keychainService === 'meta-agentic-mcp' ? ['meta-agentic-mcp', 'agentic-mcp' /* legacy */] : [this.keychainService];
    for (const service of services) {
      try {
        const out = execFileSync(
          'security',
          ['find-generic-password', '-s', service, '-a', key, '-w'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 },
        );
        return out.trim();
      } catch {
        // try next service
      }
    }
    return undefined;
  }

  private writeKeychain(key: string, value: string): boolean {
    if (!this.useKeychain || process.platform !== 'darwin') return false;
    try {
      execFileSync(
        'security',
        ['add-generic-password', '-U', '-s', this.keychainService, '-a', key, '-w', value],
        { stdio: ['ignore', 'ignore', 'ignore'], timeout: 2000 },
      );
      return true;
    } catch {
      return false;
    }
  }

  private deleteKeychain(key: string): void {
    if (!this.useKeychain || process.platform !== 'darwin') return;
    try {
      execFileSync(
        'security',
        ['delete-generic-password', '-s', this.keychainService, '-a', key],
        { stdio: ['ignore', 'ignore', 'ignore'], timeout: 2000 },
      );
    } catch {
      // ignore if not found
    }
  }

  public get(key: string): string | undefined {
    this.loadFromEnvFile();
    if (this.cache.has(key)) {
      return this.cache.get(key);
    }
    const kc = this.readKeychain(key);
    if (kc !== undefined) {
      this.cache.set(key, kc);
      return kc;
    }
    return undefined;
  }

  public set(key: string, value: string): { storedIn: 'keychain' | 'env' } {
    this.loadFromEnvFile();
    const savedInKeychain = this.writeKeychain(key, value);
    // Always keep in cache and .env (0600) if keychain is disabled/unavailable
    this.cache.set(key, value);
    if (!savedInKeychain) {
      this.persistEnvFile();
      return { storedIn: 'env' };
    }
    return { storedIn: 'keychain' };
  }

  public delete(key: string): void {
    this.loadFromEnvFile();
    this.cache.delete(key);
    this.deleteKeychain(key);
    if (fs.existsSync(this.envFilePath)) {
      this.persistEnvFile();
    }
  }

  public listKeys(): string[] {
    this.loadFromEnvFile();
    return [...this.cache.keys()].sort();
  }

  public getAllValues(): string[] {
    this.loadFromEnvFile();
    return [...this.cache.values()].filter((v) => v.length >= 4);
  }

  public resolveTemplate(input: string): string {
    return input.replace(SECRET_REF_REGEX, (_match, secretName: string) => {
      const val = this.get(secretName);
      return val !== undefined ? val : '';
    });
  }

  public resolveHeaders(headers?: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    if (!headers) return out;
    for (const [k, v] of Object.entries(headers)) {
      out[k] = this.resolveTemplate(v);
    }
    return out;
  }

  /**
   * Least-privilege environment isolation for sub-MCP child processes.
   * NEVER leaks parent process.env secrets or other MCPs' secrets.
   */
  public buildIsolatedEnv(mcp: SubMcpConfig, capturedPath?: string): Record<string, string> {
    const isolated: Record<string, string> = {};
    for (const key of SAFE_BASE_ENV_KEYS) {
      const val = process.env[key];
      if (val !== undefined) {
        isolated[key] = val;
      }
    }
    if (capturedPath) {
      const existing = isolated.PATH ? `:${isolated.PATH}` : '';
      isolated.PATH = `${capturedPath}${existing}`;
    }
    if (mcp.env) {
      for (const [k, rawVal] of Object.entries(mcp.env)) {
        isolated[k] = this.resolveTemplate(rawVal);
      }
    }
    return isolated;
  }

  public maskText(text: string): string {
    if (!text) return text;
    let masked = text;
    for (const secretVal of this.getAllValues()) {
      if (secretVal.length >= 4 && masked.includes(secretVal)) {
        masked = masked.split(secretVal).join('[REDACTED]');
      }
    }
    for (const pattern of GENERIC_SECRET_PATTERNS) {
      masked = masked.replace(pattern, '[REDACTED]');
    }
    return masked;
  }

  public maskUnknown<T>(value: T): T {
    if (typeof value === 'string') {
      return this.maskText(value) as unknown as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.maskUnknown(item)) as unknown as T;
    }
    if (value && typeof value === 'object') {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (/token|secret|password|apikey|api_key|authorization/i.test(k) && typeof v === 'string' && v.length > 0) {
          result[k] = '[REDACTED]';
        } else {
          result[k] = this.maskUnknown(v);
        }
      }
      return result as T;
    }
    return value;
  }
}

export function looksLikeSecretKey(key: string): boolean {
  return /(token|secret|api[_-]?key|password|passwd|auth|credential|private[_-]?key)/i.test(key);
}

export function looksLikeSecretValue(value: string): boolean {
  if (!value || value.startsWith('${secret:')) return false;
  return GENERIC_SECRET_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(value);
  });
}

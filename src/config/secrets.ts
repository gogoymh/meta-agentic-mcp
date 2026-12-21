import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { SubMcpConfig } from './types.js';

const SECRET_REF_REGEX = /\$\{secret:([A-Za-z0-9_.-]+)\}/g;
const URL_CREDENTIAL_PATTERN = /(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi;
/**
 * Secrets that carry a provider prefix, the kind GitHub push protection refuses.
 * scripts/check-secret-literals.mjs scans tracked files and unpushed commits with these.
 */
export const PROVIDER_SECRET_PATTERNS: ReadonlyArray<{ kind: string; re: RegExp }> = [
  { kind: 'private-key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g },
  { kind: 'github-pat', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { kind: 'github-token', re: /\bghp_[A-Za-z0-9]{20,}\b/g },
  { kind: 'github-oauth', re: /\bgho_[A-Za-z0-9]{20,}\b/g },
  { kind: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'stripe-live-key', re: /\b[sr]k_live_[A-Za-z0-9]{16,}\b/g },
  { kind: 'huggingface-token', re: /\bhf_[A-Za-z0-9]{20,}\b/g },
  { kind: 'slack-webhook', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g },
  { kind: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g },
  { kind: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
];

const provider = (kind: string): RegExp => PROVIDER_SECRET_PATTERNS.find((p) => p.kind === kind)!.re;

// Masking keeps its original order; the unprefixed shapes (JWT, generic sk-, Bearer) are masking-only.
const GENERIC_SECRET_PATTERNS: RegExp[] = [
  provider('private-key'),
  provider('github-pat'),
  provider('github-token'),
  provider('github-oauth'),
  provider('aws-access-key'),
  provider('google-api-key'),
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  provider('stripe-live-key'),
  provider('huggingface-token'),
  provider('slack-webhook'),
  provider('anthropic-key'),
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  provider('slack-token'),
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
  // Windows base runtime variables (non-secret)
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PATHEXT',
];

export type KeychainBackend = 'macos-keychain' | 'linux-libsecret' | 'windows-dpapi' | 'env';

export type SecretCommandRunner = (
  file: string,
  args: string[],
  options?: { input?: string; timeout?: number },
) => string;

export interface SecretStoreOptions {
  homeDir: string;
  useKeychain?: boolean;
  keychainService?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execCommand?: SecretCommandRunner;
}

export function isKeychainDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.META_AGENTIC_MCP_DISABLE_KEYCHAIN === '1' ||
    env.AGENTIC_MCP_DISABLE_KEYCHAIN === '1' /* legacy */
  );
}

function defaultExecCommand(
  file: string,
  args: string[],
  options?: { input?: string; timeout?: number },
): string {
  return execFileSync(file, args, {
    encoding: 'utf8',
    input: options?.input,
    stdio: [options?.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    timeout: options?.timeout ?? 2000,
  });
}

const WINDOWS_DPAPI_ENCRYPT_SCRIPT = [
  '$s = [Console]::In.ReadToEnd()',
  '$sec = ConvertTo-SecureString -String $s -AsPlainText -Force',
  '[Console]::Out.Write((ConvertFrom-SecureString -SecureString $sec))',
].join('; ');

const WINDOWS_DPAPI_DECRYPT_SCRIPT = [
  '$enc = [Console]::In.ReadToEnd().Trim()',
  'if (-not $enc) { exit 1 }',
  '$sec = ConvertTo-SecureString -String $enc',
  '$ptr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)',
  'try { [Console]::Out.Write([System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)) } finally { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }',
].join('; ');

export class SecretStore {
  public readonly homeDir: string;
  private readonly envFilePath: string;
  private readonly dpapiFilePath: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly execCommand: SecretCommandRunner;
  private readonly useKeychain: boolean;
  private readonly keychainService: string;
  private readonly envCache: Map<string, string> = new Map();
  private readonly keychainCache: Map<string, string> = new Map();
  private envFileMtimeMs = -1;
  private envFileCtimeMs = -1;
  private envFileSize = -1;
  private envFileIno = -1;

  constructor(options: SecretStoreOptions) {
    this.homeDir = options.homeDir;
    this.envFilePath = path.join(options.homeDir, '.env');
    this.dpapiFilePath = path.join(options.homeDir, 'secrets.dpapi.json');
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.execCommand = options.execCommand ?? defaultExecCommand;
    const disabledByEnv = isKeychainDisabledByEnv(this.env);
    const supportedPlatform =
      this.platform === 'darwin' || this.platform === 'linux' || this.platform === 'win32';
    this.useKeychain = disabledByEnv ? false : (options.useKeychain ?? supportedPlatform);
    this.keychainService = options.keychainService ?? 'meta-agentic-mcp';
    this.loadFromEnvFile(true);
  }

  public getKeychainBackend(): KeychainBackend {
    if (!this.useKeychain) return 'env';
    if (this.platform === 'darwin') return 'macos-keychain';
    if (this.platform === 'linux') return 'linux-libsecret';
    if (this.platform === 'win32') return 'windows-dpapi';
    return 'env';
  }

  private getCandidateServices(): string[] {
    // Fall back to the legacy 'agentic-mcp' service so secrets stored by older versions keep resolving.
    return this.keychainService === 'meta-agentic-mcp'
      ? ['meta-agentic-mcp', 'agentic-mcp' /* legacy */]
      : [this.keychainService];
  }

  private loadFromEnvFile(force = false): void {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.envFilePath);
    } catch {
      this.envCache.clear();
      this.envFileMtimeMs = -1;
      this.envFileCtimeMs = -1;
      this.envFileSize = -1;
      this.envFileIno = -1;
      return;
    }
    if (
      !force &&
      stat.mtimeMs === this.envFileMtimeMs &&
      stat.ctimeMs === this.envFileCtimeMs &&
      stat.size === this.envFileSize &&
      stat.ino === this.envFileIno
    ) {
      return;
    }
    const content = fs.readFileSync(this.envFilePath, 'utf8');
    this.envCache.clear();
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if (val.length > 1 && val.startsWith('"') && val.endsWith('"')) {
        // Undo the escaping of persistEnvFile, or a value grows on every save
        val = val.slice(1, -1).replace(/\\(["\\])/g, '$1');
      } else if (val.length > 1 && val.startsWith("'") && val.endsWith("'")) {
        val = val.slice(1, -1);
      }
      this.envCache.set(key, val);
    }
    this.envFileMtimeMs = stat.mtimeMs;
    this.envFileCtimeMs = stat.ctimeMs;
    this.envFileSize = stat.size;
    this.envFileIno = stat.ino;
  }

  private persistEnvFile(): void {
    fs.mkdirSync(path.dirname(this.envFilePath), { recursive: true, mode: 0o700 });
    const lines = ['# meta-agentic-mcp managed secrets (mode 0600)'];
    for (const [k, v] of [...this.envCache.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const escaped = v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      lines.push(`${k}="${escaped}"`);
    }
    const tmpPath = `${this.envFilePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, lines.join('\n') + '\n', { mode: 0o600 });
    if (this.platform !== 'win32') {
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // ignore on filesystems without POSIX chmod
      }
    }
    fs.renameSync(tmpPath, this.envFilePath);
    if (this.platform !== 'win32') {
      try {
        fs.chmodSync(this.envFilePath, 0o600);
      } catch {
        // ignore on filesystems without POSIX chmod
      }
    }
    try {
      const stat = fs.statSync(this.envFilePath);
      this.envFileMtimeMs = stat.mtimeMs;
      this.envFileCtimeMs = stat.ctimeMs;
      this.envFileSize = stat.size;
      this.envFileIno = stat.ino;
    } catch {
      this.envFileMtimeMs = -1;
      this.envFileCtimeMs = -1;
      this.envFileSize = -1;
      this.envFileIno = -1;
    }
  }

  private readDpapiStore(): Record<string, Record<string, string>> {
    if (!fs.existsSync(this.dpapiFilePath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(this.dpapiFilePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, Record<string, string>>;
      }
    } catch {
      // ignore corrupted file
    }
    return {};
  }

  private writeDpapiStore(store: Record<string, Record<string, string>>): void {
    fs.mkdirSync(path.dirname(this.dpapiFilePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.dpapiFilePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
    if (this.platform !== 'win32') {
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // ignore
      }
    }
    fs.renameSync(tmpPath, this.dpapiFilePath);
  }

  private readKeychain(key: string): string | undefined {
    if (!this.useKeychain) return undefined;
    const services = this.getCandidateServices();

    if (this.platform === 'darwin') {
      for (const service of services) {
        try {
          const out = this.execCommand(
            'security',
            ['find-generic-password', '-s', service, '-a', key, '-w'],
            { timeout: 2000 },
          );
          return out.trim();
        } catch {
          // try next service
        }
      }
      return undefined;
    }

    if (this.platform === 'linux') {
      for (const service of services) {
        try {
          const out = this.execCommand(
            'secret-tool',
            ['lookup', 'service', service, 'account', key],
            { timeout: 2000 },
          );
          const trimmed = out.replace(/\r?\n$/, '');
          if (trimmed.length > 0) return trimmed;
        } catch {
          // try next service or fall back
        }
      }
      return undefined;
    }

    if (this.platform === 'win32') {
      const store = this.readDpapiStore();
      for (const service of services) {
        const encrypted = store[service]?.[key];
        if (!encrypted) continue;
        try {
          return this.execCommand(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_DPAPI_DECRYPT_SCRIPT],
            { input: encrypted, timeout: 5000 },
          );
        } catch {
          // try next service or fall back
        }
      }
      return undefined;
    }

    return undefined;
  }

  private writeKeychain(key: string, value: string): boolean {
    if (!this.useKeychain) return false;

    if (this.platform === 'darwin') {
      try {
        this.execCommand(
          'security',
          ['add-generic-password', '-U', '-s', this.keychainService, '-a', key, '-w', value],
          { timeout: 2000 },
        );
        return true;
      } catch {
        return false;
      }
    }

    if (this.platform === 'linux') {
      try {
        this.execCommand(
          'secret-tool',
          [
            'store',
            `--label=${this.keychainService}: ${key}`,
            'service',
            this.keychainService,
            'account',
            key,
          ],
          { input: value, timeout: 2000 },
        );
        return true;
      } catch {
        return false;
      }
    }

    if (this.platform === 'win32') {
      try {
        const encrypted = this.execCommand(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_DPAPI_ENCRYPT_SCRIPT],
          { input: value, timeout: 5000 },
        ).trim();
        if (!encrypted) return false;
        const store = this.readDpapiStore();
        if (!store[this.keychainService]) {
          store[this.keychainService] = {};
        }
        store[this.keychainService][key] = encrypted;
        this.writeDpapiStore(store);
        return true;
      } catch {
        return false;
      }
    }

    return false;
  }

  private deleteKeychain(key: string): void {
    if (!this.useKeychain) return;

    if (this.platform === 'darwin') {
      try {
        this.execCommand(
          'security',
          ['delete-generic-password', '-s', this.keychainService, '-a', key],
          { timeout: 2000 },
        );
      } catch {
        // ignore if not found
      }
      return;
    }

    if (this.platform === 'linux') {
      try {
        this.execCommand(
          'secret-tool',
          ['clear', 'service', this.keychainService, 'account', key],
          { timeout: 2000 },
        );
      } catch {
        // ignore if not found or unavailable
      }
      return;
    }

    if (this.platform === 'win32') {
      const store = this.readDpapiStore();
      if (store[this.keychainService] && key in store[this.keychainService]) {
        delete store[this.keychainService][key];
        this.writeDpapiStore(store);
      }
    }
  }

  public get(key: string): string | undefined {
    this.loadFromEnvFile();
    if (this.envCache.has(key)) {
      return this.envCache.get(key);
    }
    if (this.keychainCache.has(key)) {
      return this.keychainCache.get(key);
    }
    const kc = this.readKeychain(key);
    if (kc !== undefined) {
      this.keychainCache.set(key, kc);
      return kc;
    }
    return undefined;
  }

  public set(key: string, value: string): { storedIn: 'keychain' | 'env' } {
    this.loadFromEnvFile();
    const savedInKeychain = this.writeKeychain(key, value);
    if (savedInKeychain) {
      this.keychainCache.set(key, value);
      if (this.envCache.delete(key) && fs.existsSync(this.envFilePath)) {
        this.persistEnvFile();
      }
      return { storedIn: 'keychain' };
    }
    this.keychainCache.delete(key);
    this.envCache.set(key, value);
    this.persistEnvFile();
    return { storedIn: 'env' };
  }

  public delete(key: string): void {
    this.loadFromEnvFile();
    this.envCache.delete(key);
    this.keychainCache.delete(key);
    this.deleteKeychain(key);
    if (fs.existsSync(this.envFilePath)) {
      this.persistEnvFile();
    }
  }

  public listKeys(): string[] {
    this.loadFromEnvFile();
    return [...new Set([...this.envCache.keys(), ...this.keychainCache.keys()])].sort();
  }

  public getAllValues(): string[] {
    this.loadFromEnvFile();
    const all = new Set<string>();
    for (const v of this.envCache.values()) {
      if (v.length >= 4) all.add(v);
    }
    for (const v of this.keychainCache.values()) {
      if (v.length >= 4) all.add(v);
    }
    return [...all].sort((a, b) => b.length - a.length);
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
      const sep = this.platform === 'win32' ? ';' : ':';
      const existing = isolated.PATH ? `${sep}${isolated.PATH}` : '';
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
    URL_CREDENTIAL_PATTERN.lastIndex = 0;
    masked = masked.replace(URL_CREDENTIAL_PATTERN, '$1[REDACTED]@');
    for (const pattern of GENERIC_SECRET_PATTERNS) {
      pattern.lastIndex = 0;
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

  /**
   * What a caller is shown. Known secret values, secret-looking patterns, and exact credential
   * keys are hidden. Page tokens, cursors, counts and types are not. Logs and memory use
   * `maskUnknown`, which stays stricter.
   */
  public maskReply<T>(value: T): T {
    if (typeof value === 'string') {
      return this.maskText(value) as unknown as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.maskReply(item)) as unknown as T;
    }
    if (value && typeof value === 'object') {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (isCredentialKey(k) && typeof v === 'string' && v.length > 0) {
          result[k] = '[REDACTED]';
        } else {
          result[k] = this.maskReply(v);
        }
      }
      return result as T;
    }
    return value;
  }
}

const CREDENTIAL_KEYS = new Set([
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'clientsecret',
  'password',
  'passwd',
  'apikey',
  'authorization',
  'privatekey',
]);

/** Exact credential names and their spelling variants, not page tokens or counts. */
export function isCredentialKey(key: string): boolean {
  return CREDENTIAL_KEYS.has(key.toLowerCase().replace(/[^a-z0-9]/g, ''));
}

export function looksLikeSecretKey(key: string): boolean {
  return /(token|secret|api[_-]?key|password|passwd|auth|credential|private[_-]?key)/i.test(key);
}

/** Only a stored-secret reference, with at most an auth scheme: `${secret:KEY}` or `Bearer ${secret:KEY}`. */
export function isSecretReference(value: string): boolean {
  return /^((bearer|basic|token)\s+)?\$\{secret:[A-Za-z0-9_.-]+\}$/i.test(value.trim());
}

export function looksLikeSecretValue(value: string): boolean {
  if (!value || isSecretReference(value)) return false;
  const withoutRefs = value.replace(SECRET_REF_REGEX, '');
  URL_CREDENTIAL_PATTERN.lastIndex = 0;
  if (URL_CREDENTIAL_PATTERN.test(withoutRefs)) return true;
  return GENERIC_SECRET_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(withoutRefs);
  });
}

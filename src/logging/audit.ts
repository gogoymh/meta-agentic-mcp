import fs from 'node:fs';
import path from 'node:path';
import { AuditLogEntry } from '../config/types.js';
import { SecretStore } from '../config/secrets.js';

export interface AuditLoggerOptions {
  logDir: string;
  secretStore: SecretStore;
  maxLogSizeBytes?: number;
  retentionDays?: number;
  maskSecrets?: boolean;
}

export class AuditLogger {
  private readonly logDir: string;
  private readonly logFile: string;
  private readonly secretStore: SecretStore;
  private readonly maxLogSizeBytes: number;
  private readonly retentionDays: number;
  private readonly maskSecrets: boolean;

  constructor(options: AuditLoggerOptions) {
    this.logDir = options.logDir;
    this.logFile = path.join(options.logDir, 'audit.jsonl');
    this.secretStore = options.secretStore;
    this.maxLogSizeBytes = options.maxLogSizeBytes ?? 10 * 1024 * 1024;
    this.retentionDays = options.retentionDays ?? 14;
    this.maskSecrets = options.maskSecrets ?? true;
    fs.mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
  }

  public log(entry: Omit<AuditLogEntry, 'timestamp'> & { timestamp?: string }): void {
    const fullEntry: AuditLogEntry = {
      timestamp: entry.timestamp ?? new Date().toISOString(),
      ...entry,
    };
    const sanitized = this.maskSecrets ? this.secretStore.maskUnknown(fullEntry) : fullEntry;
    this.rotateIfNeeded();
    fs.mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(this.logFile, JSON.stringify(sanitized) + '\n', { encoding: 'utf8', mode: 0o600 });
  }

  public rotateIfNeeded(): void {
    if (!fs.existsSync(this.logFile)) return;
    const stat = fs.statSync(this.logFile);
    if (stat.size >= this.maxLogSizeBytes) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const rotated = path.join(this.logDir, `audit-${stamp}.jsonl`);
      fs.renameSync(this.logFile, rotated);
      this.cleanupOldLogs();
    }
  }

  public cleanupOldLogs(): void {
    if (!fs.existsSync(this.logDir)) return;
    const cutoff = Date.now() - this.retentionDays * 24 * 60 * 60 * 1000;
    for (const file of fs.readdirSync(this.logDir)) {
      if (!file.startsWith('audit-') || !file.endsWith('.jsonl')) continue;
      const fullPath = path.join(this.logDir, file);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoff) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // ignore race
      }
    }
  }

  public query(filter?: {
    mcpName?: string;
    event?: AuditLogEntry['event'];
    limit?: number;
  }): AuditLogEntry[] {
    if (!fs.existsSync(this.logFile)) return [];
    const lines = fs
      .readFileSync(this.logFile, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    const entries: AuditLogEntry[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as AuditLogEntry;
        if (filter?.mcpName && parsed.mcpName !== filter.mcpName) continue;
        if (filter?.event && parsed.event !== filter.event) continue;
        entries.push(parsed);
      } catch {
        // skip corrupted line
      }
    }
    const limit = filter?.limit ?? 50;
    return entries.slice(-limit);
  }
}

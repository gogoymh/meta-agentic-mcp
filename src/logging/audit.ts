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
  private closed = false;
  private failure: { since: string; count: number; error: string } | undefined;

  constructor(options: AuditLoggerOptions) {
    this.logDir = options.logDir;
    this.logFile = path.join(options.logDir, 'audit.jsonl');
    this.secretStore = options.secretStore;
    this.maxLogSizeBytes = options.maxLogSizeBytes ?? 10 * 1024 * 1024;
    this.retentionDays = options.retentionDays ?? 14;
    this.maskSecrets = options.maskSecrets ?? true;
  }

  /** Writes nothing more, so a directory that was deleted does not come back. */
  public close(): void {
    this.closed = true;
  }

  /** Set while entries are being lost, so status and doctor can say so. */
  public getFailure(): { since: string; count: number; error: string } | undefined {
    return this.failure;
  }

  /** Never throws: what is being logged has already happened and must be reported as it did. */
  public log(entry: Omit<AuditLogEntry, 'timestamp'> & { timestamp?: string }): void {
    if (this.closed) return;
    try {
      this.append(entry);
      this.failure = undefined;
    } catch (err) {
      this.failure = {
        since: this.failure?.since ?? new Date().toISOString(),
        count: (this.failure?.count ?? 0) + 1,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private append(entry: Omit<AuditLogEntry, 'timestamp'> & { timestamp?: string }): void {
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
    let content: string;
    try {
      content = fs.readFileSync(this.logFile, 'utf8');
    } catch {
      return [];
    }
    const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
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

  /** The newest entries without reading the whole file. */
  public tail(maxBytes: number): AuditLogEntry[] {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.logFile, 'r');
      const { size } = fs.fstatSync(fd);
      const length = Math.min(size, maxBytes);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      const lines = buffer.toString('utf8').split('\n');
      if (length < size) lines.shift(); // cut in the middle
      return lines.flatMap((line) => {
        try {
          return [JSON.parse(line) as AuditLogEntry];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
}

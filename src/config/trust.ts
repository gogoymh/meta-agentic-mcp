import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteFile } from './store.js';

interface TrustRecord {
  sha256: string;
  trustedAt: string;
}

export function hashContent(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Remembers which project config files the user allowed to run commands.
 * Lives in the home dir, never in the repo. A record holds the SHA-256 of the file,
 * so any later edit (including a `git pull`) revokes it.
 */
export class TrustStore {
  public readonly filePath: string;

  constructor(homeDir: string) {
    this.filePath = path.join(homeDir, 'trusted-projects.json');
  }

  /**
   * Real directory plus file name. The file itself is not followed when it is a symlink: its relative
   * commands run in *this* directory, so a link to a trusted file elsewhere must not inherit that trust.
   */
  public static keyFor(projectFile: string): string {
    const dir = path.dirname(path.resolve(projectFile));
    let realDir = dir;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      // deleted project: keep the resolved path so it can still be revoked
    }
    return path.join(realDir, path.basename(projectFile));
  }

  public isTrusted(projectFile: string, sha256: string): boolean {
    const files = this.read();
    const key = TrustStore.keyFor(projectFile);
    return Object.hasOwn(files, key) && files[key].sha256 === sha256;
  }

  public trust(projectFile: string, sha256: string): void {
    const files = this.read();
    files[TrustStore.keyFor(projectFile)] = { sha256, trustedAt: new Date().toISOString() };
    this.write(files);
  }

  public revoke(projectFile: string): boolean {
    const files = this.read();
    const key = TrustStore.keyFor(projectFile);
    if (!Object.hasOwn(files, key)) return false;
    delete files[key];
    this.write(files);
    return true;
  }

  public list(): Array<{ file: string } & TrustRecord> {
    return Object.entries(this.read()).map(([file, rec]) => ({ file, ...rec }));
  }

  private read(): Record<string, TrustRecord> {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as {
        files?: Record<string, TrustRecord>;
      };
      return parsed.files && typeof parsed.files === 'object' ? parsed.files : {};
    } catch {
      return {}; // missing or corrupt means nothing is trusted
    }
  }

  private write(files: Record<string, TrustRecord>): void {
    atomicWriteFile(this.filePath, JSON.stringify({ version: 1, files }, null, 2) + '\n', 0o600);
  }
}

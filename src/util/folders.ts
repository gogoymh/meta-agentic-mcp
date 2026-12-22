import fs from 'node:fs';
import os from 'node:os';

export function isFolder(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * A folder that exists, for a helper program that needs none in particular. The folder this process
 * was started in may be deleted while it runs, and programs such as npm then end at once.
 */
export function lastingFolder(): string {
  return [os.homedir(), os.tmpdir()].find(isFolder) ?? '/';
}

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const WINDOWS_NAMED_PIPE_RE = /^(\\\\|\/\/)\.\\pipe\\/i;

export function isWindowsNamedPipe(ipcPath: string): boolean {
  return WINDOWS_NAMED_PIPE_RE.test(ipcPath);
}

export function resolveDefaultIpcPath(
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    const normalized = homeDir.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
    return `\\\\.\\pipe\\meta-agentic-mcp-${hash}`;
  }
  return path.join(homeDir, 'daemon.sock');
}

export function resolveIpcPath(
  configuredPath: string | undefined,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!configuredPath) {
    return resolveDefaultIpcPath(homeDir, platform);
  }
  if (platform === 'win32') {
    if (isWindowsNamedPipe(configuredPath)) {
      return configuredPath;
    }
    const isDefaultSock =
      path.win32.basename(configuredPath) === 'daemon.sock' ||
      path.posix.basename(configuredPath) === 'daemon.sock';
    const base = isDefaultSock ? path.win32.dirname(configuredPath) : configuredPath;
    return resolveDefaultIpcPath(base || homeDir, 'win32');
  }
  return configuredPath;
}

/**
 * Returns true if the IPC endpoint should be probed with net.createConnection().
 * Windows Named Pipes cannot be reliably checked with fs.existsSync(), so we
 * always attempt to connect directly on win32 pipes.
 */
export function canProbeIpcPath(ipcPath: string, existsSync: (p: string) => boolean = fs.existsSync): boolean {
  if (isWindowsNamedPipe(ipcPath)) {
    return true;
  }
  return existsSync(ipcPath);
}

/**
 * Removes a stale Unix domain socket file. No-op for Windows Named Pipes, which
 * are kernel-managed and cannot be unlinked from the filesystem.
 */
export function cleanupStaleIpcPath(
  ipcPath: string,
  fsOps: Pick<typeof fs, 'existsSync' | 'unlinkSync'> = fs,
): boolean {
  if (isWindowsNamedPipe(ipcPath)) {
    return false;
  }
  if (fsOps.existsSync(ipcPath)) {
    fsOps.unlinkSync(ipcPath);
    return true;
  }
  return false;
}

/**
 * Applies POSIX 0600 permissions to a Unix domain socket.
 * Skipped on Windows and for Windows Named Pipes where POSIX chmod does not apply.
 */
export function applyIpcPermissions(
  ipcPath: string,
  platform: NodeJS.Platform = process.platform,
  chmodSync: (p: string, mode: number) => void = fs.chmodSync,
): boolean {
  if (platform === 'win32' || isWindowsNamedPipe(ipcPath)) {
    return false;
  }
  try {
    chmodSync(ipcPath, 0o600);
    return true;
  } catch {
    return false;
  }
}

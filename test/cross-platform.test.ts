import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  AgenticDaemon,
  applyIpcPermissions,
  canProbeIpcPath,
  cleanupStaleIpcPath,
  createDefaultConfig,
  isKeychainDisabledByEnv,
  isWindowsNamedPipe,
  resolveDefaultIpcPath,
  resolveIpcPath,
  SecretCommandRunner,
  SecretStore,
  StdioBridge,
} from '../src/index.js';
import { createTempDir } from './helpers/test-utils.js';

test('SecretStore: macOS Keychain backend uses security CLI and supports legacy agentic-mcp lookup', () => {
  const homeDir = createTempDir('agentic-xp-darwin-');
  const calls: Array<{ file: string; args: string[] }> = [];
  const keychainData = new Map<string, string>();
  keychainData.set('agentic-mcp:LEGACY_TOKEN', 'legacy-mac-secret');

  const execCommand: SecretCommandRunner = (file, args) => {
    calls.push({ file, args });
    assert.equal(file, 'security');
    const sub = args[0];
    const svc = args[args.indexOf('-s') + 1];
    const acct = args[args.indexOf('-a') + 1];
    if (sub === 'add-generic-password') {
      const val = args[args.indexOf('-w') + 1];
      keychainData.set(`${svc}:${acct}`, val);
      return '';
    }
    if (sub === 'find-generic-password') {
      const found = keychainData.get(`${svc}:${acct}`);
      if (found === undefined) throw new Error('Item not found');
      return `${found}\n`;
    }
    if (sub === 'delete-generic-password') {
      keychainData.delete(`${svc}:${acct}`);
      return '';
    }
    throw new Error(`Unexpected security args: ${args.join(' ')}`);
  };

  try {
    const store = new SecretStore({ homeDir, platform: 'darwin', env: {}, execCommand });
    assert.equal(store.getKeychainBackend(), 'macos-keychain');

    const res = store.set('API_KEY', 'mac-secret-123');
    assert.equal(res.storedIn, 'keychain');
    assert.equal(fs.existsSync(path.join(homeDir, '.env')), false);

    // Fresh store instance reads back from keychain
    const store2 = new SecretStore({ homeDir, platform: 'darwin', env: {}, execCommand });
    assert.equal(store2.get('API_KEY'), 'mac-secret-123');
    // Legacy service fallback
    assert.equal(store2.get('LEGACY_TOKEN'), 'legacy-mac-secret');

    store2.delete('API_KEY');
    const store3 = new SecretStore({ homeDir, platform: 'darwin', env: {}, execCommand });
    assert.equal(store3.get('API_KEY'), undefined);
    assert.ok(calls.some((c) => c.args[0] === 'delete-generic-password'));
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('SecretStore: Linux libsecret backend uses secret-tool with stdin input and falls back to 0600 .env when unavailable', () => {
  const homeDir = createTempDir('agentic-xp-linux-');
  const libsecretData = new Map<string, string>();
  libsecretData.set('agentic-mcp:OLD_LINUX_KEY', 'legacy-linux-val');

  const execCommand: SecretCommandRunner = (file, args, options) => {
    assert.equal(file, 'secret-tool');
    const sub = args[0];
    const svc = args[args.indexOf('service') + 1];
    const acct = args[args.indexOf('account') + 1];
    if (sub === 'store') {
      // Secret value must be passed via stdin, never in argv
      assert.ok(!args.includes('linux-secret-xyz'));
      assert.equal(options?.input, 'linux-secret-xyz');
      libsecretData.set(`${svc}:${acct}`, options.input);
      return '';
    }
    if (sub === 'lookup') {
      const found = libsecretData.get(`${svc}:${acct}`);
      if (found === undefined) throw new Error('Not found');
      return `${found}\n`;
    }
    if (sub === 'clear') {
      libsecretData.delete(`${svc}:${acct}`);
      return '';
    }
    throw new Error(`Unexpected secret-tool args: ${args.join(' ')}`);
  };

  try {
    const store = new SecretStore({ homeDir, platform: 'linux', env: {}, execCommand });
    assert.equal(store.getKeychainBackend(), 'linux-libsecret');

    const res = store.set('LINUX_TOKEN', 'linux-secret-xyz');
    assert.equal(res.storedIn, 'keychain');

    const store2 = new SecretStore({ homeDir, platform: 'linux', env: {}, execCommand });
    assert.equal(store2.get('LINUX_TOKEN'), 'linux-secret-xyz');
    assert.equal(store2.get('OLD_LINUX_KEY'), 'legacy-linux-val');

    store2.delete('LINUX_TOKEN');
    const store3 = new SecretStore({ homeDir, platform: 'linux', env: {}, execCommand });
    assert.equal(store3.get('LINUX_TOKEN'), undefined);

    // Headless / absent secret-tool falls back gracefully to 0600 .env
    const failingExec: SecretCommandRunner = () => {
      const err = new Error('spawnSync secret-tool ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    };
    const fallbackStore = new SecretStore({
      homeDir,
      platform: 'linux',
      env: {},
      execCommand: failingExec,
    });
    const fbRes = fallbackStore.set('HEADLESS_KEY', 'headless-secret-999');
    assert.equal(fbRes.storedIn, 'env');
    const envPath = path.join(homeDir, '.env');
    assert.equal(fs.existsSync(envPath), true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
    }
    const verifyFallback = new SecretStore({
      homeDir,
      platform: 'linux',
      env: {},
      execCommand: failingExec,
    });
    assert.equal(verifyFallback.get('HEADLESS_KEY'), 'headless-secret-999');
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('SecretStore: Windows DPAPI backend encrypts/decrypts via PowerShell stdin and falls back to .env on failure', () => {
  const homeDir = createTempDir('agentic-xp-win-');

  const execCommand: SecretCommandRunner = (file, args, options) => {
    assert.equal(file, 'powershell.exe');
    const script = args[args.length - 1];
    // Secret plaintext must never be embedded in CLI args
    assert.ok(!script.includes('win-secret-value'));
    if (script.includes('ConvertFrom-SecureString')) {
      assert.equal(typeof options?.input, 'string');
      return `DPAPI:${Buffer.from(options!.input!, 'utf8').toString('base64')}`;
    }
    if (script.includes('SecureStringToBSTR')) {
      const enc = (options?.input ?? '').trim();
      assert.ok(enc.startsWith('DPAPI:'));
      return Buffer.from(enc.slice('DPAPI:'.length), 'base64').toString('utf8');
    }
    throw new Error(`Unexpected PowerShell script: ${script}`);
  };

  try {
    const store = new SecretStore({ homeDir, platform: 'win32', env: {}, execCommand });
    assert.equal(store.getKeychainBackend(), 'windows-dpapi');

    const res = store.set('WIN_TOKEN', 'win-secret-value');
    assert.equal(res.storedIn, 'keychain');

    // DPAPI file should exist and NOT contain plaintext secret
    const dpapiFile = path.join(homeDir, 'secrets.dpapi.json');
    assert.equal(fs.existsSync(dpapiFile), true);
    const rawDpapi = fs.readFileSync(dpapiFile, 'utf8');
    assert.ok(!rawDpapi.includes('win-secret-value'));
    assert.ok(rawDpapi.includes('DPAPI:'));

    // Fresh store decrypts via PowerShell
    const store2 = new SecretStore({ homeDir, platform: 'win32', env: {}, execCommand });
    assert.equal(store2.get('WIN_TOKEN'), 'win-secret-value');

    store2.delete('WIN_TOKEN');
    const store3 = new SecretStore({ homeDir, platform: 'win32', env: {}, execCommand });
    assert.equal(store3.get('WIN_TOKEN'), undefined);

    // Graceful fallback to .env when PowerShell fails
    const failingPs: SecretCommandRunner = () => {
      throw new Error('powershell.exe unavailable');
    };
    const fbStore = new SecretStore({
      homeDir,
      platform: 'win32',
      env: {},
      execCommand: failingPs,
    });
    const fbRes = fbStore.set('WIN_FALLBACK_KEY', 'win-env-fallback');
    assert.equal(fbRes.storedIn, 'env');
    assert.equal(fbStore.get('WIN_FALLBACK_KEY'), 'win-env-fallback');
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('SecretStore: META_AGENTIC_MCP_DISABLE_KEYCHAIN=1 and legacy AGENTIC_MCP_DISABLE_KEYCHAIN=1 disable OS keychain across all platforms', () => {
  const platforms: NodeJS.Platform[] = ['darwin', 'linux', 'win32'];
  const envCases: Array<Record<string, string>> = [
    { META_AGENTIC_MCP_DISABLE_KEYCHAIN: '1' },
    { AGENTIC_MCP_DISABLE_KEYCHAIN: '1' },
  ];

  for (const platform of platforms) {
    for (const env of envCases) {
      const homeDir = createTempDir(`agentic-xp-disable-${platform}-`);
      let execCalls = 0;
      const execCommand: SecretCommandRunner = () => {
        execCalls += 1;
        throw new Error('OS keychain should not be invoked when disabled by env');
      };

      try {
        assert.equal(isKeychainDisabledByEnv(env), true);
        const store = new SecretStore({ homeDir, platform, env, execCommand });
        assert.equal(store.getKeychainBackend(), 'env');
        const res = store.set('DISABLED_KEY', 'env-only-secret');
        assert.equal(res.storedIn, 'env');
        assert.equal(store.get('DISABLED_KEY'), 'env-only-secret');
        store.delete('DISABLED_KEY');
        assert.equal(execCalls, 0);
      } finally {
        fs.rmSync(homeDir, { recursive: true, force: true });
      }
    }
  }
});

test('IPC: resolves Windows Named Pipes on win32 and Unix domain sockets on darwin and linux', () => {
  const winHome = 'C:\\Users\\Alice\\.meta-agentic-mcp';
  const winPipe = resolveDefaultIpcPath(winHome, 'win32');
  assert.match(winPipe, /^\\\\\.\\pipe\\meta-agentic-mcp-[0-9a-f]{16}$/);
  assert.equal(isWindowsNamedPipe(winPipe), true);

  // Deterministic across slash styles and casing on Windows
  assert.equal(resolveDefaultIpcPath('c:/users/alice/.meta-agentic-mcp/', 'win32'), winPipe);
  assert.notEqual(
    resolveDefaultIpcPath('C:\\Users\\Bob\\.meta-agentic-mcp', 'win32'),
    winPipe,
  );

  // POSIX platforms use daemon.sock
  const darwinSock = resolveDefaultIpcPath('/Users/alice/.meta-agentic-mcp', 'darwin');
  const linuxSock = resolveDefaultIpcPath('/home/alice/.meta-agentic-mcp', 'linux');
  assert.equal(darwinSock, path.join('/Users/alice/.meta-agentic-mcp', 'daemon.sock'));
  assert.equal(linuxSock, path.join('/home/alice/.meta-agentic-mcp', 'daemon.sock'));
  assert.equal(isWindowsNamedPipe(darwinSock), false);
  assert.equal(isWindowsNamedPipe(linuxSock), false);

  // createDefaultConfig honors platform
  const winCfg = createDefaultConfig(winHome, 'win32');
  assert.equal(winCfg.daemon.socketPath, winPipe);

  // resolveIpcPath preserves explicit named pipe and converts legacy .sock path on win32
  assert.equal(
    resolveIpcPath('\\\\.\\pipe\\custom-meta-pipe', winHome, 'win32'),
    '\\\\.\\pipe\\custom-meta-pipe',
  );
  assert.equal(resolveIpcPath(`${winHome}\\daemon.sock`, winHome, 'win32'), winPipe);

  // Daemon and Bridge resolve identical Windows Named Pipe when given platform='win32'
  const tmpHome = createTempDir('agentic-xp-ipc-');
  try {
    const daemon = new AgenticDaemon({ homeDir: tmpHome, platform: 'win32', useKeychain: false });
    const bridge = new StdioBridge({ homeDir: tmpHome, platform: 'win32', autoStartDaemon: false });
    assert.equal(isWindowsNamedPipe(daemon.getSocketPath()), true);
    assert.equal(daemon.getSocketPath(), bridge.getSocketPath());
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('IPC: stale cleanup, chmod guard, and probe logic avoid POSIX-only fs operations on Windows Named Pipes', () => {
  const pipePath = '\\\\.\\pipe\\meta-agentic-mcp-0123456789abcdef';
  const unixPath = '/tmp/meta-agentic-mcp-test.sock';

  // Probe logic: named pipes always probe directly (fs.existsSync is not used)
  assert.equal(canProbeIpcPath(pipePath, () => false), true);
  assert.equal(canProbeIpcPath(unixPath, () => false), false);
  assert.equal(canProbeIpcPath(unixPath, () => true), true);

  // Stale cleanup: never unlinks named pipes; unlinks stale unix socket
  const unlinked: string[] = [];
  const mockFs = {
    existsSync: () => true,
    unlinkSync: (p: fs.PathLike) => {
      unlinked.push(String(p));
    },
  };
  assert.equal(cleanupStaleIpcPath(pipePath, mockFs), false);
  assert.deepEqual(unlinked, []);
  assert.equal(cleanupStaleIpcPath(unixPath, mockFs), true);
  assert.deepEqual(unlinked, [unixPath]);

  // Permissions: never calls chmodSync on win32 or on named pipes; applies 0600 on darwin/linux
  const chmodCalls: Array<{ p: string; mode: number }> = [];
  const mockChmod = (p: string, mode: number) => {
    chmodCalls.push({ p, mode });
  };
  assert.equal(applyIpcPermissions(pipePath, 'win32', mockChmod), false);
  assert.equal(applyIpcPermissions(pipePath, 'darwin', mockChmod), false);
  assert.equal(applyIpcPermissions(unixPath, 'win32', mockChmod), false);
  assert.deepEqual(chmodCalls, []);

  assert.equal(applyIpcPermissions(unixPath, 'linux', mockChmod), true);
  assert.equal(applyIpcPermissions(unixPath, 'darwin', mockChmod), true);
  assert.deepEqual(chmodCalls, [
    { p: unixPath, mode: 0o600 },
    { p: unixPath, mode: 0o600 },
  ]);
});

test('IPC: stale lock/socket cleanup, single-instance locking, and bridge self-update reconnection work cleanly', async () => {
  const homeDir = createTempDir('agentic-xp-lifecycle-');
  const cfg = createDefaultConfig(homeDir);

  // Plant stale PID, lock, and (on POSIX) stale socket file
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(cfg.daemon.pidPath, '999999\n', 'utf8');
  fs.writeFileSync(cfg.daemon.lockPath, JSON.stringify({ pid: 999999, startedAt: '2020-01-01T00:00:00Z' }), 'utf8');
  if (!isWindowsNamedPipe(cfg.daemon.socketPath)) {
    fs.writeFileSync(cfg.daemon.socketPath, 'stale', 'utf8');
  }

  const daemon1 = new AgenticDaemon({ homeDir, config: cfg, useKeychain: false });
  let daemon2: AgenticDaemon | null = null;
  const clientIn = new PassThrough();
  const clientOut = new PassThrough();
  const responses: Array<Record<string, unknown>> = [];
  let outBuf = '';
  clientOut.setEncoding('utf8');
  clientOut.on('data', (chunk: string) => {
    outBuf += chunk;
    let idx = outBuf.indexOf('\n');
    while (idx !== -1) {
      const line = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
      idx = outBuf.indexOf('\n');
    }
  });

  const bridge = new StdioBridge({
    homeDir,
    socketPath: daemon1.getSocketPath(),
    input: clientIn,
    output: clientOut,
    autoStartDaemon: false,
    reconnectIntervalMs: 40,
  });

  try {
    await daemon1.start();

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(daemon1.getSocketPath()).mode & 0o777, 0o600);
    }

    // Single-instance lock rejects startup when another live PID holds the lock
    const lockHome = createTempDir('agentic-xp-lock-');
    try {
      const lockCfg = createDefaultConfig(lockHome);
      fs.mkdirSync(lockHome, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        lockCfg.daemon.lockPath,
        JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString() }),
        'utf8',
      );
      const conflictingDaemon = new AgenticDaemon({ homeDir: lockHome, config: lockCfg, useKeychain: false });
      await assert.rejects(() => conflictingDaemon.start(), /already running/);
    } finally {
      fs.rmSync(lockHome, { recursive: true, force: true });
    }

    await bridge.start();
    assert.equal(bridge.getConnectionGeneration(), 1);

    clientIn.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    await waitFor(() => responses.some((r) => r.id === 1));

    // Simulate self-update: stop daemon1, start daemon2 on same IPC path
    await daemon1.stop();
    daemon2 = new AgenticDaemon({ homeDir, config: cfg, useKeychain: false });
    await daemon2.start();

    await waitFor(() => bridge.getConnectionGeneration() >= 2 && bridge.isConnectedToDaemon());

    clientIn.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }) + '\n');
    await waitFor(() => responses.some((r) => r.id === 2));
  } finally {
    bridge.close();
    await daemon1.stop();
    if (daemon2) await daemon2.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

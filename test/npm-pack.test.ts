import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..', '..');

function runCmd(
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeout?: number },
) {
  const isWin = process.platform === 'win32';
  return spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: options.timeout ?? 25_000,
    shell: isWin,
  });
}

test('installed npm tarball executes meta-agentic-mcp init --dry-run via bin symlink', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-agentic-mcp-pack-'));
  const packDir = path.join(tmpRoot, 'pack');
  const installDir = path.join(tmpRoot, 'install');
  const fakeHome = path.join(tmpRoot, 'home');

  fs.mkdirSync(packDir, { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  try {
    const packRes = runCmd('npm', ['pack', '--pack-destination', packDir, '--silent'], {
      cwd: PACKAGE_ROOT,
    });
    assert.equal(
      packRes.status,
      0,
      `npm pack failed (status=${packRes.status}): ${packRes.stderr || packRes.stdout}`,
    );

    const tarballs = fs.readdirSync(packDir).filter((f) => f.endsWith('.tgz'));
    assert.equal(tarballs.length, 1, `Expected 1 tarball in ${packDir}, found: ${tarballs.join(', ')}`);
    const tarballPath = path.join(packDir, tarballs[0]);

    const initPkg = runCmd('npm', ['init', '-y'], { cwd: installDir });
    assert.equal(initPkg.status, 0, `npm init failed: ${initPkg.stderr || initPkg.stdout}`);

    const installRes = runCmd(
      'npm',
      ['install', tarballPath, '--no-audit', '--no-fund', '--silent'],
      { cwd: installDir },
    );
    assert.equal(
      installRes.status,
      0,
      `npm install failed (status=${installRes.status}): ${installRes.stderr || installRes.stdout}`,
    );

    const binName = process.platform === 'win32' ? 'meta-agentic-mcp.cmd' : 'meta-agentic-mcp';
    const binPath = path.join(installDir, 'node_modules', '.bin', binName);
    assert.ok(fs.existsSync(binPath), `Expected installed bin at ${binPath}`);

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
    };
    delete childEnv.META_AGENTIC_MCP_HOME;
    delete childEnv.AGENTIC_MCP_HOME;

    const cliRes = runCmd(binPath, ['init', '--dry-run'], {
      cwd: installDir,
      env: childEnv,
    });
    assert.equal(
      cliRes.status,
      0,
      `meta-agentic-mcp init --dry-run failed (status=${cliRes.status}): stderr=${cliRes.stderr} stdout=${cliRes.stdout}`,
    );
    assert.ok(
      cliRes.stdout.includes('"dryRun"'),
      `Expected stdout to contain "dryRun", got: ${cliRes.stdout}`,
    );

    const parsed = JSON.parse(cliRes.stdout) as { dryRun?: boolean };
    assert.equal(parsed.dryRun, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

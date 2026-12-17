import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { packageVersion, runCli } from '../src/index.js';
import { CLI } from './helpers/sessions.js';
import { captureCli } from './helpers/fixtures.js';
import { createTempDir } from './helpers/test-utils.js';

/** Runs the CLI like a person at a terminal: stdin stays open, so a started bridge would never end. */
function runOpen(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  const home = createTempDir('mam-user-');
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, HOME: home, USERPROFILE: home, META_AGENTIC_MCP_HOME: path.join(home, '.meta-agentic-mcp') },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`meta-agentic-mcp ${args.join(' ')} did not end: ${stdout}${stderr}`));
    }, 5_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: Date.now() - started });
    });
  });
}

test('E: help and version print and exit 0 without a bridge, a daemon or files in --home', async () => {
  for (const flag of ['--help', '-h', 'help']) {
    const home = createTempDir('mam-home-');
    const out = await runOpen([flag, '--home', home]);
    assert.equal(out.code, 0, `${flag}: ${out.stderr}`);
    assert.match(out.stdout, /^Usage: meta-agentic-mcp/, flag);
    assert.match(out.stdout, /self-update --from <repo-dir>/);
    assert.deepEqual(fs.readdirSync(home), [], `${flag} created nothing`);
  }
  for (const flag of ['--version', '-v', 'version']) {
    const home = createTempDir('mam-home-');
    const out = await runOpen([flag, '--home', home]);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout.trim(), new RegExp(`^meta-agentic-mcp ${packageVersion().replace(/\./g, '\\.')} \\(build [0-9a-f]{12}|unknown\\)$`));
    assert.deepEqual(fs.readdirSync(home), []);
  }
  // Help of a command is help too.
  const home = createTempDir('mam-home-');
  const sub = await runOpen(['status', '--help', '--home', home]);
  assert.equal(sub.code, 0);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('E: an unknown command prints the usage and exits 1; a flag value is never taken for --help', async () => {
  const home = createTempDir('mam-home-');
  const out = await runOpen(['frobnicate', '--home', home]);
  assert.equal(out.code, 1);
  assert.match(out.stderr, /Unknown command: frobnicate\n\nUsage: meta-agentic-mcp/);

  const add = await captureCli(runCli, ['add', 'tool', '--command', 'node', '--args', '--help', '--home', home]);
  assert.equal(add.code, 0, add.out);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).mcps.tool.args, ['--help']);
});

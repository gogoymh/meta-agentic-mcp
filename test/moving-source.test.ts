import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startHarness, textOf, SIMPLE_TOOLS } from './helpers/fixtures.js';
import { createTempDir } from './helpers/test-utils.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

/** A repository with a linked worktree on branch `feature`, holding the fixture MCP. */
function worktreeWithMcp(): { worktree: string; script: string; specPath: string } {
  const root = fs.realpathSync(createTempDir('mam-moving-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  const worktree = path.join(root, 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', worktree);
  const script = path.join(worktree, 'fixture-mcp.js');
  fs.copyFileSync(path.resolve(import.meta.dirname, 'helpers', 'fixture-mcp.js'), script);
  const specPath = path.join(root, 'spec.json');
  fs.writeFileSync(specPath, JSON.stringify({ tools: SIMPLE_TOOLS }));
  return { worktree, script, specPath };
}

test('a worktree sub-MCP is pinned to its branch: another branch blocks the start, a new commit is only logged', async () => {
  const { worktree, script, specPath } = worktreeWithMcp();
  const h = await startHarness({ wt: { transport: 'stdio', command: process.execPath, args: [script, specPath] } });
  const healthLog = () =>
    h.daemon.auditLogger
      .query({ event: 'healthcheck', limit: 200 })
      .map((e) => e.message ?? '');
  try {
    const first = await h.call('agentic_call', { mcp: 'wt', tool: 'echo', arguments: { a: 1 } });
    assert.ok(!first.isError, textOf(first));
    assert.ok(healthLog().some((m) => m.startsWith(`Pinned worktree ${worktree} to feature at `)), healthLog().join('\n'));
    const pins = JSON.parse(fs.readFileSync(path.join(h.homeDir, 'source-pins.json'), 'utf8')) as Record<string, { branch: string }>;
    assert.equal(Object.values(pins)[0].branch, 'feature');

    // Another task reuses the slot on another branch
    await h.daemon.pool.stopMcp('wt');
    git(worktree, 'checkout', '-q', '-b', 'someone-else');
    const blocked = await h.call('agentic_call', { mcp: 'wt', tool: 'echo', arguments: { a: 2 } });
    assert.equal(blocked.isError, true);
    const text = textOf(blocked);
    assert.match(text, new RegExp(`its worktree ${worktree} moved from branch feature \\([0-9a-f]{7}\\) to someone-else`));
    assert.match(text, /Fix: switch it back \(git -C .* checkout feature\).*"allowMovingSource": true/);
    assert.equal(h.daemon.pool.isRunning('wt'), false, 'not started');
    const status = JSON.parse(textOf(await h.call('agentic_status', { detail: 'full' }))) as {
      mcps: Array<{ name: string; state: string; problem?: string }>;
    };
    const wt = status.mcps.find((m) => m.name === 'wt')!;
    assert.equal(wt.state, 'broken');
    assert.match(wt.problem ?? '', /moved from branch feature/);
    const logged = h.daemon.auditLogger.query({ event: 'healthcheck', limit: 200 }).find((e) => /^Not started: /.test(e.message ?? ''));
    assert.equal(logged?.details?.pinnedBranch, 'feature');
    assert.equal(logged?.details?.branch, 'someone-else');
    assert.equal(logged?.details?.path, worktree);

    // Back on its branch with a new commit: it starts, and the commit is logged
    git(worktree, 'checkout', '-q', 'feature');
    fs.writeFileSync(path.join(worktree, 'change.txt'), 'y\n');
    git(worktree, 'add', 'change.txt');
    git(worktree, 'commit', '-qm', 'more');
    const again = await h.call('agentic_call', { mcp: 'wt', tool: 'echo', arguments: { a: 3 } });
    assert.ok(!again.isError, textOf(again));
    assert.ok(healthLog().some((m) => /^Worktree .* moved on feature from [0-9a-f]{7} to [0-9a-f]{7}$/.test(m)));

    // allowMovingSource lets it follow the worktree
    await h.daemon.pool.stopMcp('wt');
    git(worktree, 'checkout', '-q', 'someone-else');
    h.daemon.config.mcps.wt.allowMovingSource = true;
    const allowed = await h.call('agentic_call', { mcp: 'wt', tool: 'echo', arguments: { a: 4 } });
    assert.ok(!allowed.isError, textOf(allowed));
    assert.ok(healthLog().some((m) => m.includes('changed from feature to someone-else; allowed by allowMovingSource')));
  } finally {
    await h.stop();
  }
});

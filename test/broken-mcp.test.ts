import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runDoctor } from '../src/cli/doctor.js';
import { ConfigStore } from '../src/index.js';
import type { RouterBackend, RouterPlanInput } from '../src/router/backends.js';
import { createFixtureMcp, SIMPLE_TOOLS, startHarness, textOf } from './helpers/fixtures.js';
import { createTempDir } from './helpers/test-utils.js';

const REASON = 'error: No such file or directory (os error 2)';
/** A server that answers the handshake, then dies on the first call with the reason on stderr only. */
const DIES_ON_CALL = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'dies', version: '1' } } });
  else if (msg.method === 'tools/list') send({ id: msg.id, result: { tools: [{ name: 'boom', description: 'Read a thing', inputSchema: { type: 'object', properties: {} } }] } });
  else if (msg.method === 'tools/call') { process.stderr.write('n'.repeat(2000) + '\\n${REASON}\\n'); process.exit(2); }
});`;

function seedToolCache(home: string, name: string): void {
  const tools = [{ name: 'compose', description: 'Compose a document', inputSchema: { type: 'object', properties: {} } }];
  new ConfigStore(home).saveToolCache({
    [name]: { mcpName: name, schemaHash: 'seed', updatedAt: new Date().toISOString(), tools, riskLabels: { compose: 'read' }, scope: 'global' },
  });
}

test('C: a sub-MCP whose --directory is gone is broken in status, doctor, the router and calls, without being started', async () => {
  const home = createTempDir('mam-home-');
  const missing = path.join(createTempDir('mam-wt-'), 'composing-mcp', 'preconquer-gogoymh');
  seedToolCache(home, 'composing');
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const h = await startHarness(
    { composing: { transport: 'stdio', command: process.execPath, args: ['run', '--directory', missing, 'server.py'] }, fx: fx.config },
    { daemon: { homeDir: home } },
  );
  try {
    const status = await h.call('agentic_status', {});
    const line = `composing cannot start: folder ${missing} is missing. Fix the path or remove it: meta-agentic-mcp remove composing`;
    assert.ok(textOf(status).split('\n').includes(`WARNING: ${line}`), textOf(status));
    assert.match(textOf(status), /^composing \[broken\] 1 tools/m);
    const mcp = (status.structuredContent as { mcps: Array<{ name: string; state: string; problem?: string }> }).mcps.find(
      (m) => m.name === 'composing',
    )!;
    assert.equal(mcp.state, 'broken');
    assert.equal(mcp.problem, `folder ${missing} is missing`);
    assert.equal(textOf(status).match(/WARNING/g)?.length, 1, 'one line per problem');

    const started = Date.now();
    const call = await h.call('agentic_call', { mcp: 'composing', tool: 'compose', arguments: {} });
    assert.ok(call.isError);
    assert.equal(textOf(call), line);
    assert.ok(Date.now() - started < 1_000, 'answered at once');
    assert.deepEqual(
      h.daemon.pool.getStatusSnapshots().map((s) => s.mcpName),
      [],
      'nothing was started for status or the call',
    );

    let offered: string[] = [];
    const spy: RouterBackend = {
      name: 'spy',
      type: 'heuristic',
      planStep: async (input: RouterPlanInput) => {
        offered = [...new Set(input.catalog.map((c) => c.mcpName))];
        return { action: 'final', answer: 'done' };
      },
      summarize: async () => ({ text: '' }),
    };
    h.daemon.router.setCustomBackends([spy]);
    await h.call('agentic_ask', { query: 'compose a document' });
    assert.deepEqual(offered, ['fx'], 'the broken MCP is not offered to the router');

    const check = runDoctor(home).checks.find((c) => c.component === 'mcp:composing');
    assert.equal(check?.status, 'red');
    assert.equal(check?.message, `Cannot start: folder ${missing} is missing`);
    assert.match(check!.fixCommand!, /meta-agentic-mcp remove composing$/);

    // Fixed on disk and reloaded: usable again at once.
    fs.mkdirSync(missing, { recursive: true });
    await h.call('agentic_manage', { action: 'reload' });
    const after = await h.call('agentic_status', { mcp: 'composing' });
    assert.doesNotMatch(textOf(after), /broken|WARNING/);
  } finally {
    await h.stop();
  }
});

test('C: a program that is not on PATH is broken; a worktree or pool slot only warns', async () => {
  const worktree = createTempDir('mam-linked-');
  fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: /somewhere/main/.git/worktrees/drawing\n');
  const slot = path.join(createTempDir('mam-pool-'), 'worktrees', 'drawing-mcp', '.pool', '1');
  fs.mkdirSync(path.join(slot, 'src'), { recursive: true });
  const link = path.join(createTempDir('mam-link-'), 'drawing-mcp');
  fs.symlinkSync(path.join(slot, 'src'), link);
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const h = await startHarness({
    ghost: { transport: 'stdio', command: 'mam-no-such-program-xyz', args: [] },
    drawing: { ...fx.config, cwd: link },
    linked: { ...fx.config, cwd: worktree },
  });
  try {
    const text = textOf(await h.call('agentic_status', {}));
    assert.match(
      text,
      /^WARNING: ghost cannot start: program "mam-no-such-program-xyz" is not on PATH\. Fix the path or remove it: meta-agentic-mcp remove ghost$/m,
    );
    assert.ok(text.includes(`WARNING: drawing runs from a worktree (${fs.realpathSync(slot)}) that other work may replace`), text);
    assert.ok(text.includes(`WARNING: linked runs from a worktree (${fs.realpathSync(worktree)}) that other work may replace`), text);
    assert.match(text, /^ghost \[broken\]/m);
    assert.match(text, /^drawing \[idle\]/m, 'a worktree is a warning, not broken');

    const works = await h.call('agentic_call', { mcp: 'drawing', tool: 'echo', arguments: { ok: 1 } });
    assert.ok(!works.isError, textOf(works));
    const ghost = await h.call('agentic_call', { mcp: 'ghost', tool: 'anything', arguments: {} });
    assert.match(textOf(ghost), /^ghost cannot start: program "mam-no-such-program-xyz" is not on PATH/);

    const doctor = runDoctor(h.homeDir).checks;
    assert.equal(doctor.find((c) => c.component === 'mcp:ghost')?.status, 'red');
    assert.equal(doctor.find((c) => c.component === 'mcp:drawing')?.status, 'yellow');
  } finally {
    await h.stop();
  }
});

test('C: when a sub-MCP exits during start or a call, the error carries the end of its stderr', async () => {
  const h = await startHarness({
    dies: { transport: 'stdio', command: process.execPath, args: ['-e', DIES_ON_CALL] },
    nostart: {
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', `process.stderr.write('x'.repeat(3000) + '\\n${REASON}\\n'); process.exit(2)`],
    },
  });
  try {
    /** The failure as the agent sees it: an error reply or a JSON-RPC error. */
    const failure = async (args: Record<string, unknown>) => {
      try {
        const reply = await h.call('agentic_call', args);
        assert.ok(reply.isError);
        return textOf(reply);
      } catch (err) {
        return (err as Error).message;
      }
    };
    const text = await failure({ mcp: 'dies', tool: 'boom', arguments: {} });
    assert.match(text, /exited unexpectedly \(code=2, signal=null\)\. Its last error output: n+\nerror: No such file or directory \(os error 2\)/);
    const tail = text.split('Its last error output: ')[1].split('\n').slice(0, 2).join('\n');
    assert.ok(tail.length <= 500, `${tail.length} chars of stderr`);

    const start = await failure({ mcp: 'nostart', tool: 'x', arguments: {} });
    assert.match(start, /code=2.*Its last error output: x+\nerror: No such file or directory \(os error 2\)/s);
  } finally {
    await h.stop();
  }
});

test('G: agentic_status with an unknown mcp suggests names, as agentic_call does', async () => {
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const h = await startHarness({ composing: fx.config, drawing: fx.config });
  try {
    const close = await h.call('agentic_status', { mcp: 'composin' });
    assert.ok(close.isError);
    assert.equal(textOf(close), 'Unknown sub-MCP "composin". Closest names: composing.');
    const far = await h.call('agentic_status', { mcp: 'goa' });
    assert.equal(textOf(far), 'Unknown sub-MCP "goa". Known names: composing, drawing.');
    const viaCall = await h.call('agentic_call', { mcp: 'goa', tool: 'x', arguments: {} });
    assert.equal(textOf(viaCall), textOf(far));
  } finally {
    await h.stop();
  }
});

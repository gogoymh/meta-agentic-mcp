/**
 * Long calls become jobs inside agentic_call. A restart does not run them again.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgenticDaemon,
  createDefaultConfig,
  McpToolCallResult,
  normalizeSubMcpConfig,
  RouterBackend,
} from '../src/index.js';
import { createFixtureMcp, Harness, SIMPLE_TOOLS, startHarness, textOf, tool } from './helpers/fixtures.js';
import { createHome, runCommand } from './helpers/sessions.js';
import { connectTestClient, createTempDir } from './helpers/test-utils.js';

const TOOLS = [...SIMPLE_TOOLS!, tool('fail', { description: 'Delete a record permanently' })];

async function untilSettled(h: Harness, id: string): Promise<McpToolCallResult> {
  const deadline = Date.now() + 20_000;
  let job = await h.call('agentic_call', { job: id, waitMs: 2_000 });
  while (job._meta?.jobState === 'running' && Date.now() < deadline) {
    job = await h.call('agentic_call', { job: id, waitMs: 2_000 });
  }
  return job;
}

test('C: background: true returns a job id, and polling returns the result', async () => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ fx: fx.config });
  try {
    await h.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: {} });
    const started = Date.now();
    const queued = await h.call('agentic_call', {
      mcp: 'fx',
      tool: 'sleep',
      arguments: { ms: 8_000 },
      background: true,
    });
    assert.ok(Date.now() - started < 5_000, 'the reply does not wait for the sleep');
    assert.equal(queued.isError, undefined, textOf(queued));
    assert.match(textOf(queued), /Job /);
    const id = queued._meta?.jobId;
    assert.equal(typeof id, 'string');
    const done = await untilSettled(h, String(id));
    assert.match(textOf(done), /slept/);
    assert.notEqual(done._meta?.jobState, 'running');

    const status = textOf(await h.call('agentic_status', {}));
    assert.match(status, new RegExp(String(id)));
  } finally {
    await h.stop();
  }
});

test('C: cancel stops a background call, and a second job past the limit does not start', async () => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ fx: fx.config }, { tweak: (cfg) => { cfg.daemon.maxBackgroundJobs = 1; } });
  try {
    await h.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: {} });
    const first = await h.call('agentic_call', {
      mcp: 'fx',
      tool: 'sleep',
      arguments: { ms: 30_000 },
      background: true,
    });
    const id = String(first._meta?.jobId);
    const second = await h.call('agentic_call', {
      mcp: 'fx',
      tool: 'sleep',
      arguments: { ms: 30_000 },
      background: true,
    });
    assert.equal(second.isError, true);
    assert.match(textOf(second), /Too many background jobs/);
    const startedBy = Date.now() + 10_000;
    while (!fx.log().some((line) => line.startsWith('start sleep')) && Date.now() < startedBy) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(fx.log().filter((line) => line.startsWith('start sleep')).length, 1);
    const cancelled = await h.call('agentic_call', { job: id, cancel: true, waitMs: 2_000 });
    const deadline = Date.now() + 10_000;
    let job = cancelled;
    while (job._meta?.jobState === 'running' && Date.now() < deadline) {
      job = await h.call('agentic_call', { job: id, waitMs: 1_000 });
    }
    assert.match(textOf(job), /cancelled/);
  } finally {
    await h.stop();
  }
});

test('C: a call that outlives its timeout becomes a job, including one made by agentic_ask', async () => {
  const fx = createFixtureMcp({ tools: TOOLS }, { callTimeoutMs: 1_500 });
  const h = await startHarness({ fx: fx.config });
  const backend: RouterBackend = {
    name: 'spy:router',
    type: 'heuristic',
    async planStep() {
      return { action: 'call_tool', mcpName: 'fx', toolName: 'sleep', arguments: { ms: 4_000 } };
    },
    async summarize(input) {
      return { text: input.rawText };
    },
  };
  h.daemon.router.setCustomBackends([backend]);
  try {
    const asked = await h.call('agentic_ask', { query: 'sleep for a bit' });
    assert.equal(asked.isError, undefined, textOf(asked));
    assert.match(textOf(asked), /still running, do not repeat it/);
    const id = asked._meta?.jobId;
    assert.equal(typeof id, 'string');
    const done = await untilSettled(h, String(id));
    assert.match(textOf(done), /slept/);
  } finally {
    await h.stop();
  }
});

test('C: read-only mode blocks a background write before it starts', async () => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ fx: fx.config });
  try {
    await h.daemon.handleManageTool({ action: 'set_read_only', readOnly: true }, true);
    const blocked = await h.call('agentic_call', {
      mcp: 'fx',
      tool: 'delete_item',
      arguments: { id: '1' },
      background: true,
    });
    assert.equal(blocked.isError, true);
    assert.match(textOf(blocked), /Read-only/);
    assert.equal(blocked._meta?.jobId, undefined);
    assert.deepEqual(fx.log(), []);
  } finally {
    await h.stop();
  }
});

test('C: a background batch is one job, screened before the first step', async () => {
  const counted = {
    name: 'echo',
    description: 'Read back the given arguments',
    inputSchema: { type: 'object', properties: { msg: { type: 'string' }, count: { type: 'number' } } },
  };
  const fx = createFixtureMcp({ tools: [counted, tool('sleep')] });
  const h = await startHarness({ fx: fx.config });
  try {
    const bad = await h.call('agentic_call', {
      background: true,
      calls: [
        { id: 'a', mcp: 'fx', tool: 'echo', arguments: { msg: 'first' } },
        { id: 'b', mcp: 'fx', tool: 'echo', arguments: { coutn: 2 } },
      ],
    });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /Nothing was run/);
    assert.deepEqual(fx.log(), []);

    const queued = await h.call('agentic_call', {
      background: true,
      calls: [
        { id: 'a', mcp: 'fx', tool: 'sleep', arguments: { ms: 400 } },
        { id: 'b', mcp: 'fx', tool: 'echo', arguments: { msg: 'after' } },
      ],
    });
    assert.equal(queued.isError, undefined, textOf(queued));
    const done = await untilSettled(h, String(queued._meta?.jobId));
    assert.match(textOf(done), /after/);
    assert.equal(fx.log().filter((line) => line.startsWith('start ')).length, 2);
  } finally {
    await h.stop();
  }
});

test('C: a job that was running when the daemon stopped is outcome unknown and is not repeated', async () => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const homeDir = createTempDir('mam-jobs-');
  const config = createDefaultConfig(homeDir);
  config.router.primary = { type: 'heuristic' };
  config.router.fallbacks = [];
  config.mcps.fx = normalizeSubMcpConfig('fx', fx.config);
  fs.mkdirSync(path.join(homeDir, 'cache'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, 'cache', 'jobs.json'),
    JSON.stringify({
      jobs: [
        {
          id: 'job_deadbeef',
          state: 'running',
          mcpName: 'fx',
          toolName: 'sleep',
          cwd: homeDir,
          startedAt: Date.now(),
        },
      ],
    }),
  );
  const daemon = new AgenticDaemon({ homeDir, config, useKeychain: false });
  await daemon.start();
  const client = await connectTestClient(daemon.getSocketPath());
  try {
    const res = (await client.request('tools/call', {
      name: 'agentic_call',
      arguments: { job: 'job_deadbeef', cwd: homeDir },
    })) as McpToolCallResult;
    assert.match(textOf(res), /outcome unknown/);
    assert.match(textOf(res), /not repeated/);
    assert.deepEqual(fx.log(), []);
    const status = (await client.request('tools/call', {
      name: 'agentic_status',
      arguments: {},
    })) as McpToolCallResult;
    assert.match(textOf(status), /job_deadbeef/);
    assert.match(textOf(status), /unknown/);
  } finally {
    client.close();
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('C: the terminal call command waits for a call that became a job', async (t) => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const home = createHome(t, { fx: { ...fx.config, callTimeoutMs: 1_500 } });
  const result = await runCommand(home, ['call', 'fx', 'sleep', '--args-json', '{"ms":4000}']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /slept/);
  assert.equal(result.stdout.includes('still running'), false);
});

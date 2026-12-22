import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AuditLogEntry } from '../src/index.js';
import { createCallGrouping, findRepeatedSequence } from '../src/router/macros.js';
import { createFixtureMcp, startHarness, tool } from './helpers/fixtures.js';
import { createHome, runCommand } from './helpers/sessions.js';
import { createTempDir } from './helpers/test-utils.js';

const STEPS = ['submit_changes', 'get_compile_result', 'request_review'];
const NAME = 'auto:ci-request_review';
const MINUTE = 60_000;

test('calls made one by one in a terminal are learned per folder; the note goes to stderr', async (t) => {
  const fx = createFixtureMcp({ tools: STEPS.map((n) => tool(n)) });
  const home = createHome(t, { ci: fx.config });
  const [a, b] = [createTempDir('mam-cli-a-'), createTempDir('mam-cli-b-')].map((d) => fs.realpathSync(d));
  const call = (name: string, branch: string, cwd: string) =>
    runCommand(home, ['call', 'ci', name, '--args-json', JSON.stringify({ branch })], { cwd });
  let last;
  for (const branch of ['x1', 'y2', 'z3']) {
    for (const name of STEPS) {
      last = await call(name, branch, a);
      assert.equal(last.stdout, `${JSON.stringify({ tool: name, args: { branch } })}\n`, 'stdout is the result alone');
      // Another project in between does not break the sequence.
      if (name === 'submit_changes') assert.equal((await call(name, branch, b)).code, 0);
      if (branch !== 'z3') assert.equal(last.stderr, '');
    }
  }
  assert.match(last!.stderr, new RegExp(`ran 3× .* saved as macro "${NAME}"`));
  assert.match(last!.stderr, new RegExp(`meta-agentic-mcp call --memory ${NAME} --args-json '\\{"branch":"\\.\\.\\."\\}'`));

  const run = await runCommand(home, ['call', '--memory', NAME, '--args-json', '{"branch":"w4"}'], { cwd: a });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).ok, 3);

  const entries = fs.readFileSync(path.join(home, 'logs', 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as AuditLogEntry);
  const calls = entries.filter((e) => e.event === 'tool_call' && !e.details?.macro);
  assert.equal(calls.length, 12);
  assert.equal(new Set(calls.map((e) => e.sessionId)).size, 12, 'the log keeps the session of each call');
  assert.match((await runCommand(home, ['tools'])).stdout, /ci/);
});

test('a pause of more than ten minutes starts a new group, and sessions stay apart', async () => {
  const group = createCallGrouping();
  const cli = (startMin: number, endMin = startMin, cwd = '/p') => group({ cli: true, cwd, sessionId: `s${startMin}`, startedAt: startMin * MINUTE, endedAt: endMin * MINUTE });
  const first = cli(0);
  assert.match(first, /^cli:\/p/);
  assert.equal(cli(10), first);
  assert.notEqual(cli(10, 10, '/q'), first);
  assert.equal(cli(20, 45), first, 'a call that took long');
  assert.equal(cli(55), first, 'is measured from its end');
  assert.notEqual(cli(65.1), first);
  assert.equal(group({ cli: false, cwd: '/p', sessionId: 'agent', startedAt: 0, endedAt: 0 }), 'agent');
});

test('the daemon applies the pause with its own clock', async () => {
  const fx = createFixtureMcp({ tools: STEPS.map((n) => tool(n)) });
  const clock = { now: Date.parse('2026-12-22T00:00:00Z') };
  const h = await startHarness({ ci: fx.config }, { daemon: { now: () => clock.now } });
  const cwd = createTempDir('mam-cli-c-');
  const call = async (name: string) => {
    const client = await h.connect(); // a session per call, as the terminal command opens
    const params = { name: 'agentic_call', arguments: { mcp: 'ci', tool: name, cwd }, _meta: { client: 'cli' } };
    const reply = (await client.request('tools/call', params)) as { _meta?: { autoMacro?: string } };
    client.close();
    return reply._meta?.autoMacro;
  };
  try {
    // Eleven minutes inside each round: no two calls belong together.
    for (let i = 0; i < 9; i++) {
      assert.equal(await call(STEPS[i % 3]), undefined);
      clock.now += 11 * MINUTE;
    }
    const saved = [];
    for (let i = 0; i < 9; i++) {
      saved.push(await call(STEPS[i % 3]));
      clock.now += 9 * MINUTE;
    }
    assert.deepEqual(saved, [...Array(8).fill(undefined), NAME]);
  } finally {
    await h.stop();
  }
});

test('the suggestion in status groups the log by the same rule', () => {
  const at = Date.parse('2026-12-21T10:00:00Z');
  const entry = (toolName: string, i: number, extra: Partial<AuditLogEntry> = {}): AuditLogEntry => ({
    timestamp: new Date(at + i * MINUTE).toISOString(),
    event: 'tool_call',
    status: 'ok',
    sessionId: `one-call-${i}`,
    cwd: '/p',
    mcpName: 'ci',
    toolName,
    details: { cli: true },
    ...extra,
  });
  const nine = (minutes: number, extra?: Partial<AuditLogEntry>) => Array.from({ length: 9 }, (_, i) => entry(STEPS[i % 3], i * minutes, extra));
  assert.deepEqual(findRepeatedSequence(nine(1)), { tools: STEPS.map((s) => `ci.${s}`), times: 3 });
  assert.equal(findRepeatedSequence(nine(11)), undefined);
  assert.equal(findRepeatedSequence(nine(1, { details: undefined })), undefined, 'sessions of an agent are not joined');
});

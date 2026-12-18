/**
 * A learned route runs with no model only when every safety fact holds.
 * A plan that looks like JSON but does not parse is never returned as the answer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RouterBackend, RouterDecision, RouterPlanInput } from '../src/index.js';
import { createFixtureMcp, startHarness, textOf, Harness } from './helpers/fixtures.js';
import { createTempDir } from './helpers/test-utils.js';

const schema = (properties: Record<string, unknown>, required?: string[]) => ({
  type: 'object',
  properties,
  ...(required ? { required } : {}),
});

const TOOLS = [
  { name: 'delete_invoice', description: 'Delete an invoice permanently', inputSchema: schema({ id: { type: 'string' } }, ['id']) },
  { name: 'get_pr', description: 'Get pull request status', inputSchema: schema({}) },
  { name: 'post_slack', description: 'Post a message to slack', inputSchema: schema({ text: { type: 'string' } }) },
  { name: 'read_note', description: 'Read a note to the team', inputSchema: schema({ note: { type: 'string' } }) },
  { name: 'list_events', description: 'List events for a day', inputSchema: schema({ date: { type: 'string' } }) },
  { name: 'deploy', description: 'Deploy the service', inputSchema: schema({ env: { type: 'string' } }) },
  { name: 'read_ledger', description: 'Read the ledger', inputSchema: schema({}) },
];

function spyBackend(plan: (input: RouterPlanInput) => RouterDecision, calls: { n: number }): RouterBackend {
  return {
    name: 'spy:router',
    type: 'heuristic',
    async planStep(input) {
      calls.n += 1;
      return plan(input);
    },
    async summarize(input) {
      return { text: input.rawText };
    },
  };
}

async function withSpy(
  plan: (input: RouterPlanInput) => RouterDecision,
): Promise<{ h: Harness; fx: ReturnType<typeof createFixtureMcp>; calls: { n: number } }> {
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ fx: fx.config });
  const calls = { n: 0 };
  h.daemon.router.setCustomBackends([spyBackend(plan, calls)]);
  return { h, fx, calls };
}

const argsOf = (line: string) => JSON.parse(line.slice(line.indexOf('{'))) as Record<string, unknown>;

test('A1: a learned delete is not replayed for the next invoice', async () => {
  const { h, fx } = await withSpy((input) => {
    const last = input.history.at(-1);
    if (last && !last.isError) return { action: 'final', answer: last.resultText };
    const id = /invoice (\d+)/.exec(input.query)?.[1] ?? '0';
    return { action: 'call_tool', mcpName: 'fx', toolName: 'delete_invoice', arguments: { id } };
  });
  try {
    for (const query of [
      'delete invoice 1 from the customer database',
      'delete invoice 1 from the customer database',
      'delete invoice 2 from the customer database',
      'delete invoice 3 from the customer database',
    ]) {
      const res = await h.call('agentic_ask', { query });
      assert.equal(res.isError, undefined, textOf(res));
    }
    const ids = fx.log().filter((line) => line.startsWith('start delete_invoice')).map((line) => argsOf(line).id);
    assert.deepEqual(ids, ['1', '1', '2', '3']);
  } finally {
    await h.stop();
  }
});

test('A2: the first step of a multi-step ask is not learned as the whole request', async () => {
  const { h, fx } = await withSpy((input) => {
    const last = input.history.at(-1);
    if (last?.toolName === 'post_slack') return { action: 'final', answer: 'posted' };
    if (last?.toolName === 'get_pr') {
      return { action: 'call_tool', mcpName: 'fx', toolName: 'post_slack', arguments: { text: 'open' } };
    }
    return { action: 'call_tool', mcpName: 'fx', toolName: 'get_pr', arguments: {} };
  });
  try {
    const query = 'check the pull request status then post it to slack';
    for (let i = 0; i < 3; i++) {
      const res = await h.call('agentic_ask', { query });
      assert.equal(res.isError, undefined, textOf(res));
    }
    const posts = fx.log().filter((line) => line.startsWith('start post_slack'));
    assert.equal(posts.length, 3);
  } finally {
    await h.stop();
  }
});

test('A3: the same words with a different context do not resend the previous note', async () => {
  const { h, fx } = await withSpy((input) => {
    const last = input.history.at(-1);
    if (last && !last.isError) return { action: 'final', answer: last.resultText };
    return { action: 'call_tool', mcpName: 'fx', toolName: 'read_note', arguments: { note: input.context ?? '' } };
  });
  try {
    const query = 'send this note to the team';
    for (const context of ['alpha', 'beta', 'gamma']) {
      const res = await h.call('agentic_ask', { query, context });
      assert.equal(res.isError, undefined, textOf(res));
    }
    const notes = fx.log().filter((line) => line.startsWith('start read_note')).map((line) => argsOf(line).note);
    assert.deepEqual(notes, ['alpha', 'beta', 'gamma']);
  } finally {
    await h.stop();
  }
});

test('A4: a date the model worked out is not replayed on a later day', async () => {
  let day = 0;
  const { h, fx } = await withSpy((input) => {
    const last = input.history.at(-1);
    if (last && !last.isError) return { action: 'final', answer: last.resultText };
    day += 1;
    return {
      action: 'call_tool',
      mcpName: 'fx',
      toolName: 'list_events',
      arguments: { date: `2026-12-${String(day).padStart(2, '0')}` },
    };
  });
  try {
    for (let i = 0; i < 3; i++) {
      const res = await h.call('agentic_ask', { query: "show today's events" });
      assert.equal(res.isError, undefined, textOf(res));
    }
    const dates = fx.log().filter((line) => line.startsWith('start list_events')).map((line) => argsOf(line).date);
    assert.deepEqual(dates, ['2026-12-01', '2026-12-02', '2026-12-03']);
  } finally {
    await h.stop();
  }
});

test('A5: a shortcut runs only for its exact name or trigger, plus key=value', async () => {
  const calls = { n: 0 };
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ fx: fx.config });
  h.daemon.router.setCustomBackends([
    spyBackend((input) => {
      const last = input.history.at(-1);
      if (last && !last.isError) return { action: 'final', answer: 'would change the rollout window' };
      return { action: 'final', answer: 'would change the rollout window' };
    }, calls),
  ]);
  try {
    const saved = await h.call('agentic_manage', {
      action: 'remember',
      memoryName: 'deploy_prod',
      mcp: 'fx',
      tool: 'deploy',
      arguments: { env: 'prod' },
      triggers: ['deploy to prod'],
    });
    assert.equal(saved.isError, undefined, textOf(saved));
    const before = calls.n;
    const loose = await h.call('agentic_ask', {
      query: 'do not deploy to prod yet, just tell me what would change',
    });
    assert.equal(loose.isError, undefined, textOf(loose));
    assert.match(textOf(loose), /would change the rollout window/);
    assert.ok(calls.n > before);
    assert.equal(fx.log().some((line) => line.includes('deploy')), false);

    const at = calls.n;
    const exact = await h.call('agentic_ask', { query: 'deploy to prod' });
    assert.equal(exact.isError, undefined, textOf(exact));
    assert.equal(calls.n, at, 'an exact trigger does not ask the model');
    assert.equal((exact._meta as { fastPath?: boolean })?.fastPath, true);
    const staged = await h.call('agentic_ask', { query: 'deploy to prod env=staging' });
    assert.equal(staged.isError, undefined, textOf(staged));
    assert.equal(calls.n, at);
    const deploys = fx.log().filter((line) => line.startsWith('start deploy')).map((line) => argsOf(line).env);
    assert.deepEqual(deploys, ['prod', 'staging']);
  } finally {
    await h.stop();
  }
});

test('A: an exact finished one-step read is reused, and a route without the new facts is not', async () => {
  const { h, fx, calls } = await withSpy((input) => {
    const last = input.history.at(-1);
    if (last && !last.isError) return { action: 'final', answer: last.resultText };
    if (input.query === 'read the ledger') {
      return { action: 'call_tool', mcpName: 'fx', toolName: 'read_ledger', arguments: {} };
    }
    return { action: 'call_tool', mcpName: 'fx', toolName: 'read_ledger', arguments: { extra: 'from-the-model' } };
  });
  try {
    for (let i = 0; i < 2; i++) {
      const res = await h.call('agentic_ask', { query: 'read the ledger' });
      assert.equal(res.isError, undefined, textOf(res));
    }
    const learned = calls.n;
    const third = await h.call('agentic_ask', { query: 'read the ledger' });
    assert.equal(third.isError, undefined, textOf(third));
    assert.equal(calls.n, learned, 'the exact read runs with no model');
    assert.equal((third._meta as { fastPath?: boolean })?.fastPath, true);

    h.daemon.memoryStore.recordLearnedRoute('read the ledger now', 'fx', 'read_ledger', {
      args: { extra: 'stale' },
      backendKey: 'custom:spy:router',
    });
    h.daemon.memoryStore.recordLearnedRoute('read the ledger now', 'fx', 'read_ledger', {
      args: { extra: 'stale' },
      backendKey: 'custom:spy:router',
    });
    const old = await h.call('agentic_ask', { query: 'read the ledger now' });
    assert.equal(old.isError, undefined, textOf(old));
    assert.ok(calls.n > learned);
    assert.equal(fx.log().some((line) => line.includes('stale')), false);
    assert.equal(fx.log().filter((line) => line.startsWith('start read_ledger')).at(-1)?.includes('from-the-model'), true);
  } finally {
    await h.stop();
  }
});

function planScript(body: string): string {
  const file = path.join(createTempDir('mam-plan-'), 'plan.js');
  fs.writeFileSync(
    file,
    `let buf = '';
process.stdin.on('data', (c) => { buf += c; });
process.stdin.on('end', () => { ${body} });
`,
  );
  return file;
}

async function askWithCli(script: string, args: string[] = []): Promise<{ h: Harness; fx: ReturnType<typeof createFixtureMcp> }> {
  const fx = createFixtureMcp({ tools: TOOLS });
  const h = await startHarness({ fx: fx.config });
  h.daemon.config.router.primary = {
    type: 'cli-custom',
    cliCommand: process.execPath,
    cliArgs: [script, ...args],
  };
  h.daemon.config.router.fallbacks = [];
  return { h, fx };
}

test('A6: a truncated plan is not the answer, and one retry can recover', async () => {
  const counter = path.join(createTempDir('mam-plan-'), 'n');
  const script = planScript(`
    const fs = require('node:fs');
    const file = process.argv[2];
    let n = 0;
    try { n = Number(fs.readFileSync(file, 'utf8')); } catch {}
    fs.writeFileSync(file, String(n + 1));
    if (n === 0) process.stdout.write('{"action":"call_tool","mcpName":"fx","toolName":"read_ledger","date":"20');
    else process.stdout.write('{"action":"final","answer":"recovered"}');
  `);
  const broken = planScript(
    `process.stdout.write('{"action":"call_tool","mcpName":"fx","toolName":"read_ledger","date":"20');`,
  );
  const prose = planScript(`process.stdout.write('The ledger is balanced.');`);
  const two = planScript(
    `process.stdout.write('{"action":"final","answer":"first wins"}\\n{"action":"call_tool","mcpName":"fx","toolName":"read_ledger","arguments":{}}');`,
  );
  const runs = [
    await askWithCli(script, [counter]),
    await askWithCli(broken),
    await askWithCli(prose),
    await askWithCli(two),
  ];
  try {
    const recovered = await runs[0].h.call('agentic_ask', { query: 'read the ledger' });
    assert.equal(recovered.isError, undefined, textOf(recovered));
    assert.match(textOf(recovered), /recovered/);
    assert.equal(fs.readFileSync(counter, 'utf8'), '2');
    assert.equal(runs[0].fx.log().length, 0);

    const bad = await runs[1].h.call('agentic_ask', { query: 'read the ledger' });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /The router returned a plan that could not be read\. Nothing was run\./);
    assert.equal(textOf(bad).includes('date'), false);
    assert.equal(textOf(bad).includes('call_tool'), false);
    assert.equal(runs[1].fx.log().length, 0);

    const words = await runs[2].h.call('agentic_ask', { query: 'read the ledger' });
    assert.equal(words.isError, undefined, textOf(words));
    assert.match(textOf(words), /The ledger is balanced/);

    const first = await runs[3].h.call('agentic_ask', { query: 'read the ledger' });
    assert.equal(first.isError, undefined, textOf(first));
    assert.match(textOf(first), /first wins/);
    assert.equal(runs[3].fx.log().length, 0);
  } finally {
    for (const run of runs) await run.h.stop();
  }
});

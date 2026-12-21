import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  ConfigStore,
  createRouterBackend,
  McpToolDefinition,
  RouterBackendConfig,
  SecretStore,
} from '../src/index.js';
import { createTempDir } from './helpers/test-utils.js';
import { createFixtureMcp, SIMPLE_TOOLS, startHarness, textOf } from './helpers/fixtures.js';
import { fakeSecrets } from './helpers/fake-secrets.js';

const RETIRED = 'claude-3-5-haiku-latest';
const PLAN_INPUT = { query: 'hello', catalog: [], history: [] };

/** An OpenAI-compatible model that records each prompt and answers with the next scripted decision. */
async function startModel(decide: (prompt: string, n: number) => Record<string, unknown> | number) {
  const prompts: string[] = [];
  const bodies: Array<{ model: string }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body) as { model: string; messages: Array<{ content: string }> };
      bodies.push(parsed);
      prompts.push(parsed.messages.map((m) => m.content).join('\n'));
      const decision = decide(prompts.at(-1)!, prompts.length);
      if (typeof decision === 'number') {
        res.writeHead(decision).end('overloaded');
        return;
      }
      const content = JSON.stringify(decision);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }], content: [{ type: 'text', text: content }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    prompts,
    bodies,
    baseUrl,
    backend: { type: 'openai-compatible', model: 'test', baseUrl } as RouterBackendConfig,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function bigCatalog(): McpToolDefinition[] {
  const nouns = ['invoice', 'contract', 'shipment', 'meeting', 'calendar_event', 'ticket', 'page', 'image'];
  const verbs = ['get', 'list', 'create', 'update', 'delete', 'export', 'archive', 'share', 'copy', 'search'];
  return verbs.flatMap((v) =>
    nouns.map((n) => ({
      name: `${v}_${n}`,
      description: `${v} ${n.replace('_', ' ')} records. ` + 'Returns a JSON document with all fields and links. '.repeat(8),
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(
          Array.from({ length: 10 }, (_, i) => [`option_${i}`, { type: 'string', description: 'An option of the request. '.repeat(4) }]),
        ),
        required: ['option_0'],
      },
    })),
  );
}

test('B4: the retired default model is gone, and a saved copy of it counts as not set', async () => {
  const homeDir = createTempDir('mam-model-');
  const model = await startModel(() => ({ action: 'final', answer: 'ok' }));
  try {
    fs.writeFileSync(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ router: { primary: { type: 'anthropic', model: RETIRED }, fallbacks: [{ type: 'cli-claude', model: RETIRED }] } }),
    );
    const store = new ConfigStore(homeDir);
    const cfg = store.load();
    assert.ok(!JSON.stringify(cfg.router).includes(RETIRED));

    const secrets = new SecretStore({ homeDir, useKeychain: false });
    secrets.set('ANTHROPIC_API_KEY', fakeSecrets.anthropic('test-1234567890'));
    for (const primary of [{ type: 'anthropic' }, { type: 'anthropic', model: RETIRED }] as RouterBackendConfig[]) {
      const backend = createRouterBackend({ ...primary, baseUrl: model.baseUrl }, secrets);
      await backend.planStep(PLAN_INPUT);
    }
    const explicit = createRouterBackend({ type: 'anthropic', model: 'claude-custom', baseUrl: model.baseUrl }, secrets);
    await explicit.planStep(PLAN_INPUT);
    assert.deepEqual(model.bodies.map((b) => b.model), ['claude-haiku-5-5', 'claude-haiku-5-5', 'claude-custom']);
  } finally {
    await model.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('B4: CLI backends run isolated, honour the model and report errors printed on stdout', { skip: process.platform === 'win32' }, async () => {
  const homeDir = createTempDir('mam-cli-');
  const record = path.join(homeDir, 'record.json');
  const fake = path.join(homeDir, 'fake-cli');
  fs.writeFileSync(
    fake,
    `#!${process.execPath}
const fs = require('fs');
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin }));
if (process.argv.includes('broken')) { console.log('Invalid API key: run login'); process.exit(1); }
console.log('{"action":"final","answer":"ok"}');
`,
    { mode: 0o755 },
  );
  const secrets = new SecretStore({ homeDir, useKeychain: false });
  const run = async (cfg: Partial<RouterBackendConfig>) => {
    const backend = createRouterBackend({ type: 'cli-claude', cliCommand: fake, ...cfg }, secrets);
    await backend.planStep(PLAN_INPUT);
    return JSON.parse(fs.readFileSync(record, 'utf8')) as { argv: string[]; cwd: string; stdin: string };
  };
  try {
    const claude = await run({});
    assert.deepEqual(claude.argv, ['-p', '--model', 'haiku', '--strict-mcp-config', '--tools', '', '--no-session-persistence']);
    assert.ok(claude.stdin.includes('hello'));
    assert.notEqual(claude.cwd, process.cwd(), 'runs in a neutral directory');
    assert.deepEqual(fs.readdirSync(claude.cwd), []);
    assert.equal((await run({ model: 'opus' })).argv[2], 'opus');
    assert.equal((await run({ model: RETIRED })).argv[2], 'haiku');

    const codex = await run({ type: 'cli-codex', model: 'gpt-x' });
    const line = codex.argv.join(' ');
    for (const part of ['exec', '--skip-git-repo-check', '--sandbox read-only', '--ephemeral', '--model gpt-x']) {
      assert.ok(line.includes(part), part);
    }
    assert.deepEqual((await run({ cliArgs: ['my', 'args'], model: 'x' })).argv, ['my', 'args'], 'custom args stay untouched');

    await assert.rejects(() => run({ cliArgs: ['broken'] }), /Invalid API key: run login/);
    await assert.rejects(() => run({ cliCommand: process.execPath, cliArgs: ['-e', ''] }), Error, 'a CLI that ignores stdin is no crash');
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('B5: the router prompt is a tenth of the catalog, in Korean too, and the rest stays reachable', async () => {
  const tools = bigCatalog();
  const catalogChars = JSON.stringify(tools).length;
  let decide: (prompt: string, n: number) => Record<string, unknown> = () => ({ action: 'final', answer: 'ok' });
  const model = await startModel((p, n) => decide(p, n));
  const fixture = createFixtureMcp({ tools: tools as never });
  const h = await startHarness({ work: fixture.config }, { tweak: (cfg) => {
    cfg.router.primary = model.backend;
    cfg.memory.fastPathEnabled = false;
  } });
  const ask = (query: string) => h.call('agentic_ask', { query });
  try {
    await h.daemon.pool.ensureToolsKnown('work');
    for (const query of ['delete the calendar event of tomorrow', '내일 캘린더 일정 삭제해줘']) {
      await ask(query);
      const prompt = model.prompts.at(-1)!;
      assert.ok(prompt.length < catalogChars / 10 + 4_000, `${prompt.length} of ${catalogChars} characters`);
      const detailed = prompt.slice(0, prompt.indexOf('Name index'));
      assert.ok(detailed.includes('"toolName":"delete_calendar_event"'), query);
      for (const t of tools) assert.ok(prompt.includes(t.name), `${t.name} is reachable by name`);
    }

    // The model asks for a tool it only knows by name
    const start = model.prompts.length;
    decide = (_p, n) =>
      n === start + 1
        ? { action: 'expand', tools: ['work.archive_shipment'] }
        : n === start + 2
          ? { action: 'call_tool', mcpName: 'work', toolName: 'archive_shipment', arguments: { option_0: 'x' } }
          : { action: 'final', answer: 'done' };
    await ask('delete the calendar event of tomorrow');
    assert.ok(!model.prompts[start].includes('"toolName":"archive_shipment"'));
    assert.ok(model.prompts[start + 1].includes('"toolName":"archive_shipment"'));
    assert.deepEqual(fixture.log().filter((l) => l.startsWith('start')), ['start archive_shipment {"option_0":"x"}']);

    // It calls one blindly with arguments that do not fit: shown the schema first, nothing ran
    const again = model.prompts.length;
    decide = (_p, n) =>
      n === again + 1
        ? { action: 'call_tool', mcpName: 'work', toolName: 'copy_contract', arguments: {} }
        : { action: 'final', answer: 'done' };
    await ask('delete the calendar event of tomorrow');
    assert.ok(model.prompts[again + 1].includes('"toolName":"copy_contract"'));
    assert.ok(!fixture.log().some((l) => l.includes('copy_contract')));

    // A model that keeps expanding cannot loop forever
    decide = () => ({ action: 'expand', tools: ['work.archive_shipment'] });
    const before = model.prompts.length;
    await ask('delete the calendar event of tomorrow');
    assert.ok(model.prompts.length - before <= h.daemon.config.router.maxSteps + 2);
  } finally {
    await h.stop();
    await model.close();
  }
});

test('B5: a failed backend is skipped for a while, and tried again when nothing else is left', async () => {
  const broken = await startModel(() => 500);
  const good = await startModel(() => ({ action: 'final', answer: 'ok' }));
  const h = await startHarness(
    { m: createFixtureMcp({ tools: SIMPLE_TOOLS }).config },
    { tweak: (cfg) => {
      cfg.router.primary = { ...broken.backend, model: 'broken' };
      cfg.router.fallbacks = [{ ...good.backend, model: 'good' }];
      cfg.memory.fastPathEnabled = false;
    } },
  );
  const ask = () => h.call('agentic_ask', { query: 'something' });
  try {
    for (let i = 0; i < 3; i++) assert.ok(textOf(await ask()).includes('ok'));
    assert.equal(broken.prompts.length, 1, 'only the first question paid for the broken backend');
    assert.equal(good.prompts.length, 3);

    h.daemon.config.router.backendCooldownMs = 30;
    h.daemon.router.updateConfig(h.daemon.config);
    await ask();
    await new Promise((r) => setTimeout(r, 60));
    await ask();
    assert.equal(broken.prompts.length, 3, 'back after the cooldown');

    h.daemon.config.router.backendCooldownMs = 60_000;
    h.daemon.config.router.fallbacks = [];
    h.daemon.router.updateConfig(h.daemon.config);
    for (let i = 0; i < 2; i++) await ask().catch(() => {});
    assert.equal(broken.prompts.length, 5, 'the only backend is not skipped');
  } finally {
    await h.stop();
    await broken.close();
    await good.close();
  }
});

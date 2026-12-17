import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { runCli } from '../src/index.js';
import { DEFAULT_OPENROUTER_MODEL, isModelUnavailable } from '../src/router/backends.js';
import { createFakeBin } from './helpers/fake-bin.js';
import { captureCli, createFixtureMcp, Harness, SIMPLE_TOOLS, startHarness, textOf } from './helpers/fixtures.js';
import { createTempDir } from './helpers/test-utils.js';

const RETIRED = 'claude-3-7-sonnet-20250219';
const claude = path.join(createFakeBin({ claude: 'fake-claude.js' }), 'claude');
const claudeLog = path.join(createTempDir('mam-claude-log-'), 'calls.log');
process.env.FAKE_CLAUDE_LOG = claudeLog;
test.after(() => delete process.env.FAKE_CLAUDE_LOG);

const models = () => (fs.existsSync(claudeLog) ? fs.readFileSync(claudeLog, 'utf8').trim().split('\n').filter(Boolean) : []);
const health = async (h: Harness) => ((await h.client.request('daemon/health')) as { warnings: string[] }).warnings;

async function hubWithClaude(model: string): Promise<Harness> {
  fs.writeFileSync(claudeLog, '');
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  return startHarness(
    { fx: fx.config },
    {
      tweak: (cfg) => {
        cfg.router.primary = { type: 'cli-claude', model, cliCommand: claude };
        cfg.router.fallbacks = [];
        cfg.router.backendCooldownMs = 0;
      },
    },
  );
}

test('D: a retired router model is replaced by haiku within the same ask, logged and kept as a warning', async () => {
  const h = await hubWithClaude(RETIRED);
  try {
    const first = await h.call('agentic_ask', { query: 'what can you do' });
    assert.ok(!first.isError, textOf(first));
    assert.match(textOf(first), /healed answer from haiku/);
    assert.deepEqual(models(), [RETIRED, 'haiku'], 'one failing try, then the built-in default');

    const warning = `Router model ${RETIRED} is unavailable; using haiku. Set another with meta-agentic-mcp config set router.primary.model <model>`;
    assert.deepEqual(await health(h), [warning]);
    assert.ok(textOf(await h.call('agentic_status', {})).split('\n').includes(`WARNING: ${warning}`));
    const log = h.daemon.auditLogger.query({ event: 'routing', limit: 50 }).map((e) => e.message ?? '');
    assert.ok(log.some((m) => m.startsWith(`Router model ${RETIRED} of cli-claude is unavailable; retrying with haiku`)), log.join('\n'));

    // Later asks go straight to the working model.
    await h.call('agentic_ask', { query: 'what else can you do' });
    assert.deepEqual(models(), [RETIRED, 'haiku', 'haiku']);

    // The command the warning names exists and ends it.
    const set = await captureCli(runCli, ['config', 'set', 'router.primary.model', 'haiku', '--home', h.homeDir]);
    assert.equal(set.code, 0, set.out);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.homeDir, 'config.json'), 'utf8')).router.primary.model, 'haiku');
    assert.deepEqual(await health(h), []);
    const reset = await captureCli(runCli, ['config', 'set', 'router.primary.model', 'default', '--home', h.homeDir]);
    assert.equal(reset.code, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.homeDir, 'config.json'), 'utf8')).router.primary.model, undefined);
    assert.equal((await captureCli(runCli, ['config', 'set', 'router.fallbacks.3.model', 'x', '--home', h.homeDir])).code, 1);
  } finally {
    await h.stop();
  }
});

test('D: other failures are not mistaken for a missing model', async () => {
  const h = await hubWithClaude(RETIRED);
  process.env.FAKE_CLAUDE_DOWN = '1';
  try {
    await h.call('agentic_ask', { query: 'what can you do' }).catch(() => undefined);
    assert.deepEqual(models(), [RETIRED], 'no second try with another model');
    assert.deepEqual(await health(h), []);
  } finally {
    delete process.env.FAKE_CLAUDE_DOWN;
    await h.stop();
  }
  assert.equal(isModelUnavailable('ENOENT: no such file or directory, open /x/y', 'haiku'), false);
  assert.equal(isModelUnavailable('model_not_found: The model `gpt-9` does not exist', 'gpt-9'), true);
  assert.equal(isModelUnavailable('{"error":{"message":"No endpoints found for x/y."}}', 'x/y', 404), true);
});

test('D: an HTTP backend that answers 404 for its model retries with the served default', async () => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { model } = JSON.parse(body) as { model: string };
      seen.push(model);
      if (model !== DEFAULT_OPENROUTER_MODEL) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `No endpoints found for ${model}.`, code: 404 } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"action":"final","answer":"served by the default"}' } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  process.env.OPENROUTER_API_KEY = 'test-key';
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const h = await startHarness(
    { fx: fx.config },
    {
      tweak: (cfg) => {
        cfg.router.primary = { type: 'openrouter', model: 'anthropic/claude-3.5-haiku', baseUrl: `http://127.0.0.1:${port}/api` };
        cfg.router.fallbacks = [];
      },
    },
  );
  try {
    assert.equal(DEFAULT_OPENROUTER_MODEL, 'anthropic/claude-haiku-4.5');
    const reply = await h.call('agentic_ask', { query: 'what can you do' });
    assert.match(textOf(reply), /served by the default/);
    assert.deepEqual(seen, ['anthropic/claude-3.5-haiku', DEFAULT_OPENROUTER_MODEL]);
    assert.match((await health(h))[0], /^Router model anthropic\/claude-3\.5-haiku is unavailable; using anthropic\/claude-haiku-4\.5\./);
  } finally {
    delete process.env.OPENROUTER_API_KEY;
    await h.stop();
    server.close();
  }
});

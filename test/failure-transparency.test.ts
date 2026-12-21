import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRouterBackend, SecretStore } from '../src/index.js';
import { classifyFailure } from '../src/logging/failure.js';
import { describeCliExit } from '../src/router/backends.js';
import { createFixtureMcp, startHarness, tool } from './helpers/fixtures.js';
import { createTempDir } from './helpers/test-utils.js';

const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';

test('every failed tool call leaves a masked message and an error kind in the audit log', async () => {
  const fx = createFixtureMcp({
    tools: [
      tool('empty_error', { returns: '', returnsError: true }),
      tool('secret_error', { returns: `upstream refused key ${SECRET}`, returnsError: true }),
      tool('needs_id', {
        description: 'Read an item',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      }),
      tool('sleep'),
      tool('delete_item', { description: 'Delete an item permanently' }),
    ],
  });
  const h = await startHarness(
    { fx: { ...fx.config, callTimeoutMs: 300 } },
    {
      tweak: (c) => {
        c.security.requireApprovalForDestructive = true;
        c.daemon.maxCallDurationMs = 300;
      },
    },
  );
  try {
    await h.call('agentic_call', { mcp: 'fx', tool: 'empty_error' });
    await h.call('agentic_call', { mcp: 'fx', tool: 'secret_error' });
    await h.call('agentic_call', { mcp: 'fx', tool: 'needs_id', arguments: {} });
    await h.call('agentic_call', { mcp: 'fx', tool: 'sleep', arguments: { ms: 2_000 } }).catch(() => undefined);
    await h.call('agentic_call', { mcp: 'fx', tool: 'delete_item', arguments: {} });
    await h.call('agentic_call', { mcp: 'fx', tool: 'delete_iten', arguments: {} });

    const failed = h.daemon.auditLogger.query({ limit: 200 }).filter((e) => e.event === 'tool_call' && e.status !== 'ok');
    const by = (name: string) => failed.find((e) => e.toolName === name);
    for (const e of failed) {
      assert.ok(e.message && e.message.length > 0 && e.message.length <= 300, JSON.stringify(e));
      assert.ok(e.errorKind, JSON.stringify(e));
    }
    assert.match(by('empty_error')!.message!, /no text/);
    assert.equal(by('empty_error')!.errorKind, 'sub-mcp');
    assert.equal(by('secret_error')!.errorKind, 'sub-mcp');
    assert.doesNotMatch(JSON.stringify(failed), new RegExp(SECRET));
    assert.equal(by('needs_id')!.errorKind, 'argument');
    assert.equal(by('sleep')!.errorKind, 'timeout');
    assert.equal(by('delete_item')!.errorKind, 'blocked');
    assert.equal(by('delete_item')!.status, 'blocked');
    assert.ok(failed.some((e) => e.errorKind === 'unknown-tool'));
    const raw = fs.readFileSync(path.join(h.homeDir, 'logs', 'audit.jsonl'), 'utf8');
    assert.doesNotMatch(raw, new RegExp(SECRET));
  } finally {
    await h.stop();
  }
});

test('error kinds come from the text', () => {
  assert.equal(classifyFailure('MCP error (-32602): Unknown tool'), 'unknown-tool');
  assert.equal(classifyFailure('Invalid params: missing required argument id'), 'argument');
  assert.equal(classifyFailure('timed out after 300ms'), 'timeout');
  assert.equal(classifyFailure('disk is full'), 'sub-mcp');
});

test('a CLI router that fails with an empty stderr says so, with the command it ran and no secret', { skip: process.platform === 'win32' }, async () => {
  const described = describeCliExit('claude', ['-p', '--api-key', SECRET, '--model', 'haiku'], 1, '', '');
  assert.match(described.reason, /stderr was empty; stdout was empty; ran: claude -p --api-key \*\*\* --model haiku/);
  assert.equal(described.details.exitCode, 1);
  assert.equal(described.details.stderrEmpty, true);
  assert.equal(describeCliExit('codex', [], 2, 'first\nlast line\n', '').reason, 'last line');

  const homeDir = createTempDir('mam-cli-fail-');
  const fake = path.join(homeDir, 'fake-cli');
  fs.writeFileSync(fake, `#!${process.execPath}\nrequire('fs').readFileSync(0);\nprocess.exit(1);\n`, { mode: 0o755 });
  const backend = createRouterBackend({ type: 'cli-claude', cliCommand: fake }, new SecretStore({ homeDir, useKeychain: false }));
  await assert.rejects(
    () => backend.planStep({ query: 'hello', catalog: [], history: [] } as never),
    /exited with code 1: stderr was empty; stdout was empty; ran: .*fake-cli -p --model haiku/,
  );

  // Through the hub: the routing entry carries the exit code and the reason
  const fx = createFixtureMcp({ tools: [tool('echo')] });
  const h = await startHarness(
    { fx: fx.config },
    {
      tweak: (c) => {
        c.router.primary = { type: 'cli-claude', cliCommand: fake };
        c.router.fallbacks = [];
        c.memory.fastPathEnabled = false;
      },
    },
  );
  try {
    await h.daemon.pool.ensureToolsKnown('fx');
    await h.call('agentic_ask', { query: 'echo something please' }).catch((err: Error) => {
      assert.match(err.message, /stderr was empty/);
    });
    const routing = h.daemon.auditLogger
      .query({ limit: 100 })
      .filter((e) => e.event === 'routing' && e.status === 'error' && /exited with code 1/.test(e.message ?? ''));
    assert.ok(routing.length > 0, 'the router failure is in the audit log');
    assert.equal(routing[0].details?.exitCode, 1);
    assert.equal(routing[0].details?.stderrEmpty, true);
    assert.match(String(routing[0].details?.command), /fake-cli -p --model haiku/);
  } finally {
    await h.stop();
  }
});

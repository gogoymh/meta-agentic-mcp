import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { SubMcpConfig } from '../src/index.js';
import { hasRelativePath } from '../src/router/shared-cwd.js';
import { createFixtureMcp, Harness, startHarness, textOf, tool } from './helpers/fixtures.js';
import { createHome, runCommand } from './helpers/sessions.js';
import { createTempDir } from './helpers/test-utils.js';

const TOOLS = [
  tool('where'),
  tool('echo'),
  tool('render', { inputSchema: { type: 'object', properties: { target: { type: 'string', description: 'File to write' }, title: { type: 'string' } } } }),
];
const real = (dir: string) => fs.realpathSync(dir);
const NOTE = /relative paths are resolved there/;

async function withProjects(extra: Partial<SubMcpConfig>, run: (h: Harness, a: string, b: string) => Promise<void>) {
  const fx = createFixtureMcp({ tools: TOOLS }, extra);
  const h = await startHarness({ fx: fx.config });
  try {
    await run(h, real(createTempDir('mam-proj-a-')), real(createTempDir('mam-proj-b-')));
  } finally {
    await h.stop();
  }
}

test('a relative path sent to a shared sub-MCP of another folder is answered with the real folder, once', async () => {
  await withProjects({}, async (h, a, b) => {
    const call = (name: string, args: Record<string, unknown>, cwd: string, client = h.client) =>
      h.call('agentic_call', { mcp: 'fx', tool: name, arguments: args, cwd }, client);
    assert.equal(textOf(await call('where', {}, a)), a, 'the first caller decides the folder');
    assert.doesNotMatch(textOf(await call('render', { target: 'out/a.wav' }, a)), NOTE, 'its own folder is no surprise');

    const other = await h.connect();
    assert.equal(textOf(await call('where', {}, b, other)), a, 'still one instance for all folders');
    assert.doesNotMatch(textOf(await call('render', { target: '/tmp/a.wav', title: 'and/or' }, b, other)), NOTE);
    const told = await call('render', { target: 'out/a.wav' }, b, other);
    const line = told.content.at(-1)!.text!;
    assert.ok(line.includes(a), line);
    assert.match(line, /Use absolute paths/);
    assert.match(line, /sessionMode: "per-session"/);
    assert.doesNotMatch(line, /\n/);
    assert.equal(told.content[0].text, '{"tool":"render","args":{"target":"out/a.wav"}}', 'the result itself is as it was');
    assert.doesNotMatch(textOf(await call('render', { target: 'out/b.wav' }, b, other)), NOTE, 'once per session');

    // A step of a batch says it as well, and later steps still read the result as JSON.
    const third = await h.connect();
    const batch = await h.call(
      'agentic_call',
      {
        cwd: b,
        calls: [
          { id: 'r', mcp: 'fx', tool: 'render', arguments: { target: './x.wav' } },
          { mcp: 'fx', tool: 'echo', arguments: { got: { $from: 'r', path: 'args.target' } } },
        ],
      },
      third,
    );
    const summary = JSON.parse(textOf(batch)) as { ok: number; notes: string[] };
    assert.equal(summary.ok, 2, textOf(batch));
    assert.match(summary.notes.join(), NOTE);
  });
});

test('a per-session sub-MCP starts in the folder of its caller and needs no notice', async () => {
  await withProjects({ sessionMode: 'per-session' }, async (h, a, b) => {
    for (const cwd of [a, b]) {
      const client = await h.connect();
      assert.equal(textOf(await h.call('agentic_call', { mcp: 'fx', tool: 'where', cwd }, client)), cwd);
      assert.doesNotMatch(textOf(await h.call('agentic_call', { mcp: 'fx', tool: 'render', arguments: { target: 'a.wav' }, cwd }, client)), NOTE);
    }
  });
});

test('the CLI prints the notice to stderr only', async (t) => {
  const fx = createFixtureMcp({ tools: TOOLS });
  const home = createHome(t, { fx: fx.config });
  const [a, b] = [createTempDir('mam-proj-a-'), createTempDir('mam-proj-b-')].map(real);
  assert.equal((await runCommand(home, ['call', 'fx', 'where'], { cwd: a })).stdout, `${a}\n`);
  for (const json of [[], ['--json']]) {
    const r = await runCommand(home, ['call', 'fx', 'render', '--args-json', '{"target":"out/a.wav"}', ...json], { cwd: b });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stderr.includes(a) && NOTE.test(r.stderr), r.stderr);
    assert.doesNotMatch(r.stdout, NOTE);
  }
  assert.ok(path.isAbsolute(a));
});

test('what counts as a relative file path', () => {
  const schema = {
    properties: {
      source: { type: 'string', description: 'Path of the source' },
      nested: { type: 'object', properties: { items: { type: 'array', items: { properties: { audio: { description: 'Audio file' } } } } } },
    },
  };
  const relative = (args: Record<string, unknown>) => hasRelativePath(schema, args);
  for (const args of [
    { outputFile: 'take.wav' },
    { file_path: 'src/main.ts' },
    { output_dir: 'dist' },
    { source: 'a b/c.txt' },
    { anything: './x' },
    { anything: '../x' },
    { anything: 'src/main.ts' },
    { nested: { items: [{ audio: 'a.wav' }] } },
    { files: ['/abs/a.txt', 'b.txt'] },
  ]) assert.equal(relative(args), true, JSON.stringify(args));
  for (const args of [
    { outputFile: '/tmp/take.wav' },
    { outputFile: '~/take.wav' },
    { file: 'C:\\takes\\a.wav' },
    { file: 'https://example.com/a.wav' },
    { file: 'file:///tmp/a.wav' },
    { output_format: 'audio/wav' },
    { file: 'main' },
    { direction: 'left' },
    { repo: 'owner/repo' },
    { host: 'example.com' },
    { text: 'Read src/main.ts and fix it' },
    { n: 3 },
  ]) assert.equal(relative(args), false, JSON.stringify(args));
});

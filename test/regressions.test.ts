import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ClientMigrator,
  ConfigStore,
  parseJsonc,
  replaceJsoncProperty,
  removeJsoncProperty,
  replaceZedContextServersWithAgentic,
  runDoctor,
  SecretStore,
} from '../src/index.js';
import { createTempDir } from './helpers/test-utils.js';

const BOM = String.fromCharCode(0xfeff);
const ZED = `// Zed settings
{
  // keep: theme comment
  "theme": "One Dark", /* keep: inline */
  "context_servers": {
    "files": { "command": "npx", "args": ["-y", "files-mcp"] }
  },
  // keep: after
  "vim_mode": true
}
`;

function withConfig<T>(config: unknown, run: (store: ConfigStore) => T): T {
  const homeDir = createTempDir('mam-reg-');
  try {
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify(config));
    return run(new ConfigStore(homeDir));
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
}

test('#7: loading a config does not give a primary router the default model of another type', () => {
  for (const type of ['gemini', 'openai', 'ollama', 'cli-claude', 'openai-compatible', 'anthropic'] as const) {
    const primary = withConfig({ router: { primary: { type } } }, (s) => s.load().router.primary);
    assert.deepEqual(primary, { type }, type);
  }
  const custom = withConfig({ router: { primary: { type: 'gemini', model: 'mine' } } }, (s) => s.load().router.primary);
  assert.deepEqual(custom, { type: 'gemini', model: 'mine' });
  const other = withConfig({ router: { maxSteps: 3 } }, (s) => s.load().router);
  assert.equal(other.maxSteps, 3);
  assert.ok(other.primary.type, 'a config without a primary still gets one');
});

test('#8: comments survive when the file starts with a byte order mark', () => {
  for (const raw of [ZED, BOM + ZED, BOM + ZED.replace(/\n/g, '\r\n')]) {
    const warnings: string[] = [];
    const out = replaceZedContextServersWithAgentic(raw, 'npx', ['-y', 'meta-agentic-mcp'], (m) => warnings.push(m));
    for (const kept of ['// Zed settings', 'keep: theme comment', 'keep: inline', 'keep: after']) {
      assert.ok(out.includes(kept), kept);
    }
    assert.equal(out.startsWith(BOM), raw.startsWith(BOM));
    const parsed = parseJsonc<{ theme: string; context_servers: Record<string, unknown> }>(out);
    assert.equal(parsed.theme, 'One Dark');
    assert.deepEqual(Object.keys(parsed.context_servers), ['meta-agentic-mcp']);
    assert.deepEqual(warnings, []);

    const removed = removeJsoncProperty(raw, 'context_servers');
    assert.ok(removed.includes('keep: after') && !removed.includes('files-mcp'));
  }
});

test('#8: a full rewrite is announced, and init reports it', () => {
  const warnings: string[] = [];
  const raw = '{\n  // lost\n  "theme": "dark"\n}\n';
  const out = replaceJsoncProperty(BOM + raw, 'mcpServers', {}, (m) => warnings.push(m));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /mcpServers/);
  assert.ok(out.startsWith(BOM));
  assert.deepEqual(parseJsonc(out), { theme: 'dark', mcpServers: {} });

  const userHome = createTempDir('mam-reg-user-');
  const homeDir = createTempDir('mam-reg-');
  try {
    const file = path.join(userHome, '.config', 'zed', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, BOM + ZED, { mode: 0o600 });
    const store = new ConfigStore(homeDir);
    const secrets = new SecretStore({ homeDir, useKeychain: false });
    const result = new ClientMigrator(store, secrets, { userHome, platform: 'linux', env: {} }).migrate();
    assert.deepEqual(result.migratedMcps, ['files']);
    assert.deepEqual(result.warnings, []);
    assert.ok(fs.readFileSync(file, 'utf8').includes('keep: after'));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'a private client config stays private');
    }
  } finally {
    fs.rmSync(userHome, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('Commas inside strings are not mistaken for trailing commas', () => {
  assert.deepEqual(parseJsonc('{ "a": "x,]", "b": ["1, }", 2,], /* c */ }'), { a: 'x,]', b: ['1, }', 2] });
});

test('A secret with quotes and backslashes survives repeated saves', () => {
  const homeDir = createTempDir('mam-reg-');
  const value = 'p"a\\s\\\\s"';
  try {
    new SecretStore({ homeDir, useKeychain: false }).set('A', value);
    for (const key of ['B', 'C']) new SecretStore({ homeDir, useKeychain: false }).set(key, 'x');
    assert.equal(new SecretStore({ homeDir, useKeychain: false }).get('A'), value);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('#11: doctor flags a baseUrl that is malformed or has no http(s) scheme', () => {
  const check = (router: unknown, component = 'internal-router') =>
    withConfig({ router }, (s) => runDoctor(s.homeDir).checks.find((c) => c.component === component));
  for (const baseUrl of ['localhost:11434', '127.0.0.1:8000/v1', 'not a url', 'http//x', 'ftp://host', 'file:///etc/passwd']) {
    for (const type of ['ollama', 'openai-compatible']) {
      const bad = check({ primary: { type, baseUrl } });
      assert.equal(bad?.status, 'red', `${type} ${baseUrl}`);
      assert.match(bad!.message, /baseUrl/);
    }
    const fallback = check({ primary: { type: 'heuristic' }, fallbacks: [{ type: 'ollama', baseUrl }] }, 'router-fallback:1');
    assert.equal(fallback?.status, 'red');
  }
  for (const baseUrl of ['http://localhost:11434', 'https://llm.example.com/v1']) {
    assert.equal(check({ primary: { type: 'openai-compatible', baseUrl } })?.status, 'green');
  }
});

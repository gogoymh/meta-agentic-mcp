import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigStore, getDefaultHomeDir } from '../src/config/store.js';
import { createTempDir } from './helpers/test-utils.js';

function withEnv(env: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('Home dir uses meta-agentic-mcp names and still honors legacy agentic-mcp installs', () => {
  const fakeHome = createTempDir();
  withEnv({ HOME: fakeHome, USERPROFILE: fakeHome, META_AGENTIC_MCP_HOME: undefined, AGENTIC_MCP_HOME: undefined }, () => {
    // Fresh install: new name.
    assert.equal(getDefaultHomeDir(), path.join(fakeHome, '.meta-agentic-mcp'));

    // Only a legacy home exists: keep using it so existing config is not lost.
    fs.mkdirSync(path.join(fakeHome, '.agentic-mcp'));
    assert.equal(getDefaultHomeDir(), path.join(fakeHome, '.agentic-mcp'));

    // Both exist: the new home wins.
    fs.mkdirSync(path.join(fakeHome, '.meta-agentic-mcp'));
    assert.equal(getDefaultHomeDir(), path.join(fakeHome, '.meta-agentic-mcp'));
  });

  withEnv({ META_AGENTIC_MCP_HOME: undefined, AGENTIC_MCP_HOME: '/tmp/legacy-home' }, () => {
    assert.equal(getDefaultHomeDir(), '/tmp/legacy-home');
  });
  withEnv({ META_AGENTIC_MCP_HOME: '/tmp/new-home', AGENTIC_MCP_HOME: '/tmp/legacy-home' }, () => {
    assert.equal(getDefaultHomeDir(), '/tmp/new-home');
  });
  fs.rmSync(fakeHome, { recursive: true, force: true });
});

test('Project config reads .meta-agentic-mcp.json, falls back to legacy .agentic-mcp.json, and exports the new schema', () => {
  const home = createTempDir();
  const proj = createTempDir();
  const store = new ConfigStore(home);
  const write = (file: string, name: string) =>
    fs.writeFileSync(path.join(proj, file), JSON.stringify({ mcps: { [name]: { transport: 'stdio', command: 'echo' } } }));

  write('.agentic-mcp.json', 'legacy-only');
  assert.ok(store.loadProjectConfig(path.join(proj))?.mcps['legacy-only'], 'legacy project file must still load');

  write('.meta-agentic-mcp.json', 'new-name');
  const loaded = store.loadProjectConfig(proj);
  assert.ok(loaded?.mcps['new-name'], 'new project file must win over legacy');
  assert.equal(loaded?.mcps['legacy-only'], undefined);

  assert.equal(store.exportPortable(store.load()).schema, 'meta-agentic-mcp-export/v1');
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(proj, { recursive: true, force: true });
});

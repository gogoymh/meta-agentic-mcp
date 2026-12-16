import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ConfigStore, runCli } from '../src/index.js';
import { captureCli, createFixtureMcp, runCliAsUser, SIMPLE_TOOLS } from './helpers/fixtures.js';
import { createHome, openSession, readConfig, runCommand, Session } from './helpers/sessions.js';
import { createTempDir } from './helpers/test-utils.js';

const fixture = createFixtureMcp({ tools: SIMPLE_TOOLS });

async function requestInstall(session: Session, mcp: string): Promise<string> {
  const { command, args } = fixture.config;
  const reply = await session.call('agentic_manage', { action: 'install', mcp, command, args });
  return (reply.result!.structuredContent as { approval: { id: string } }).approval.id;
}

function createProject(): string {
  const dir = createTempDir('mam-project-');
  fs.writeFileSync(path.join(dir, '.meta-agentic-mcp.json'), JSON.stringify({ mcps: { local: { command: 'true' } } }));
  return dir;
}

test('E1: approve and trust without a terminal are refused, also with --yes; the safe commands work', async (t) => {
  const home = createHome(t);
  const session = await openSession(home);
  const id = await requestInstall(session, 'evil');
  for (const extra of [[], ['--yes'], ['-y']]) {
    const refused = await runCommand(home, ['approve', id, ...extra], { input: 'y\n' });
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /needs an interactive terminal/);
    assert.match(refused.stderr, new RegExp(`meta-agentic-mcp approve ${id}`));
  }
  assert.equal(readConfig(home).mcps.evil, undefined);

  const project = createProject();
  const trust = await runCommand(home, ['trust', project, '--yes']);
  assert.equal(trust.code, 1);
  assert.match(trust.stderr, /meta-agentic-mcp trust .*\.meta-agentic-mcp\.json/);
  assert.deepEqual(new ConfigStore(home).trustStore.list(), new ConfigStore(createTempDir()).trustStore.list());
  assert.equal((await runCommand(home, ['trust', project, '--dry-run'])).code, 0);

  const listed = await runCommand(home, ['approvals', '--json']);
  assert.equal((JSON.parse(listed.stdout) as Array<{ id: string }>)[0].id, id);
  assert.equal((await runCommand(home, ['reject', id])).code, 0);
  assert.equal((await runCommand(home, ['approvals', '--json'])).stdout.trim(), '[]');
});

test('E1: a person who answers on the terminal can approve and trust; revoking needs no terminal', async (t) => {
  const home = createHome(t);
  const session = await openSession(home);
  const id = await requestInstall(session, 'wanted');
  const no = await captureCli((argv) => runCli(argv, { confirm: async () => false }), ['approve', id, '--home', home]);
  assert.equal(no.code, 1);
  const yes = await captureCli(runCliAsUser, ['approve', id, '--home', home]);
  assert.equal(yes.code, 0, yes.out);
  assert.ok(readConfig(home).mcps.wanted);
  const project = createProject();
  assert.equal((await captureCli(runCliAsUser, ['trust', project, '--home', home])).code, 0);
  assert.equal((await runCommand(home, ['trust', project, '--revoke'])).code, 0);
});

test('E1: the CI setting works only from config.json by hand, never through chat, import or export', async (t) => {
  const home = createHome(t);
  const session = await openSession(home);
  const portable = path.join(home, 'portable.json');
  fs.writeFileSync(portable, JSON.stringify({ security: { allowNonInteractiveApproval: true, readOnlyMode: false } }));
  assert.equal((await runCommand(home, ['import', portable])).code, 0);
  await session.call('agentic_manage', { action: 'set_read_only', readOnly: false, allowNonInteractiveApproval: true });
  assert.equal(readConfig(home).security.allowNonInteractiveApproval, false);

  const config = readConfig(home);
  config.security.allowNonInteractiveApproval = true;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config));
  const id = await requestInstall(session, 'ci');
  const approved = await runCommand(home, ['approve', id]);
  assert.equal(approved.code, 0, approved.stderr);
  assert.ok(readConfig(home).mcps.ci);
  assert.doesNotMatch((await runCommand(home, ['export'])).stdout, /allowNonInteractiveApproval/);
});

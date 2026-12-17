import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runDoctor } from '../src/cli/doctor.js';
import { checkInstalledSource } from '../src/updater/install-source.js';
import { createFakeBin, createFakeRepo, prependPath } from './helpers/fake-bin.js';
import { createFixtureMcp, Harness, SIMPLE_TOOLS, startHarness, textOf } from './helpers/fixtures.js';
import { until } from './helpers/sessions.js';
import { createTempDir } from './helpers/test-utils.js';

const restorePath = prependPath(createFakeBin({ git: 'fake-git.js' }));
test.after(restorePath);

function writeSource(home: string, record: Record<string, unknown>): void {
  fs.writeFileSync(path.join(home, 'installed-source.json'), JSON.stringify({ installedAt: '2026-12-10T00:00:00Z', by: 'preconquer', ...record }));
}

async function hub(home: string): Promise<Harness> {
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  return startHarness({ fx: fx.config }, { daemon: { homeDir: home, housekeepingMs: 50 } });
}

const statusText = async (h: Harness) => textOf(await h.call('agentic_status', {}));
const healthWarnings = async (h: Harness) => ((await h.client.request('daemon/health')) as { warnings: string[] }).warnings;
const logged = (h: Harness, text: string) =>
  h.daemon.auditLogger.query({ event: 'daemon', limit: 1000 }).filter((e) => e.message?.includes(text)).length;

test('A: a missing update source folder is reported in health, status and doctor with the fix command', async () => {
  const home = createTempDir('mam-home-');
  const missing = path.join(createTempDir('mam-gone-'), 'projects', 'agentic-mcp');
  writeSource(home, { commit: 'afac116', branch: 'main', repo: missing });
  const h = await hub(home);
  try {
    const expected = `Update source folder is missing: ${missing}. Merged changes will not reach this hub.`;
    await until('the warning', async () => (await healthWarnings(h)).includes(expected) || undefined, 5_000);
    assert.ok((await statusText(h)).split('\n').includes(`WARNING: ${expected}`));

    const doctor = runDoctor(home, undefined, null, { installSource: await checkInstalledSource(home) });
    const check = doctor.checks.find((c) => c.component === 'install-source');
    assert.equal(check?.status, 'yellow');
    assert.equal(check?.message, expected);
    assert.match(check!.fixCommand!, /^meta-agentic-mcp self-update --from /);

    // The state is logged once, not on every look.
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(logged(h, 'Update source folder is missing'), 1);
  } finally {
    await h.stop();
  }
});

test('A: a hub behind its branch names how many commits and both short shas; catching up clears it', async () => {
  const home = createTempDir('mam-home-');
  const repo = createFakeRepo({ 'package.json': '{"name":"meta-agentic-mcp"}' }, 'main', 1);
  const installed = repo.commits[0];
  repo.commit();
  const head = repo.commit();
  writeSource(home, { commit: installed, branch: 'main', repo: repo.dir });
  const h = await hub(home);
  try {
    const warning = await until('the warning', async () => (await healthWarnings(h)).find((w) => w.includes('behind')), 5_000);
    assert.equal(
      warning,
      `This hub is 2 commits behind main of ${repo.dir} (installed ${installed.slice(0, 7)}, latest ${head.slice(0, 7)}). Update: meta-agentic-mcp self-update --from ${repo.dir}`,
    );
    assert.match(await statusText(h), /^WARNING: This hub is 2 commits behind main/m);

    const source = await checkInstalledSource(home);
    const check = runDoctor(home, undefined, null, { installSource: source }).checks.find((c) => c.component === 'install-source');
    assert.equal(check?.status, 'yellow');
    assert.equal(check?.fixCommand, `meta-agentic-mcp self-update --from ${repo.dir}`);

    // A new install writes the record again; the daemon looks at once instead of after 10 minutes.
    writeSource(home, { commit: head, branch: 'main', repo: repo.dir });
    await until('the warning to clear', async () => !(await healthWarnings(h)).some((w) => w.includes('behind')) || undefined, 5_000);
    assert.doesNotMatch(await statusText(h), /WARNING/);
    assert.equal(logged(h, 'commits behind'), 1);
    assert.equal(logged(h, 'matches its update source again'), 1);
  } finally {
    await h.stop();
  }
});

test('A: no record means no warning, and a slow git never holds up a tool call', async () => {
  const home = createTempDir('mam-home-');
  const h = await hub(home);
  try {
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(await healthWarnings(h), []);
    assert.equal((await checkInstalledSource(home)).warning, undefined);
  } finally {
    await h.stop();
  }

  const slowHome = createTempDir('mam-home-');
  const repo = createFakeRepo({}, 'main', 3);
  writeSource(slowHome, { commit: repo.commits[0], branch: 'main', repo: repo.dir });
  process.env.FAKE_GIT_DELAY_MS = '1500';
  const slow = await hub(slowHome);
  try {
    const started = Date.now();
    const reply = await slow.call('agentic_call', { mcp: 'fx', tool: 'echo', arguments: { a: 1 } });
    assert.ok(!reply.isError);
    await slow.call('agentic_status', {});
    assert.ok(Date.now() - started < 1_000, `calls waited ${Date.now() - started} ms for git`);
    await until('the warning', async () => (await healthWarnings(slow)).find((w) => w.includes('2 commits behind')), 10_000);
  } finally {
    delete process.env.FAKE_GIT_DELAY_MS;
    await slow.stop();
  }
});

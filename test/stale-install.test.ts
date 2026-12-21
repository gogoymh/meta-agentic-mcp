import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runDoctor } from '../src/cli/doctor.js';
import { checkInstalledSource } from '../src/updater/install-source.js';
import { createFakeBin, createFakeRepo, prependPath } from './helpers/fake-bin.js';
import { createFixtureMcp, Harness, SIMPLE_TOOLS, startHarness, textOf } from './helpers/fixtures.js';
import type { SelfUpdater } from '../src/daemon/daemon.js';
import type { UpdateOutcome } from '../src/updater/self-update.js';
import { createTempDir } from './helpers/test-utils.js';

const restorePath = prependPath(createFakeBin({ git: 'fake-git.js' }));
test.after(restorePath);

function writeSource(home: string, record: Record<string, unknown>): void {
  fs.writeFileSync(path.join(home, 'installed-source.json'), JSON.stringify({ installedAt: '2026-12-10T00:00:00Z', by: 'preconquer', ...record }));
}

/** These cases look at the warning; the automatic update is off unless a case turns it on. */
async function hub(home: string, options: { auto?: boolean; selfUpdater?: SelfUpdater } = {}): Promise<Harness> {
  const fx = createFixtureMcp({ tools: SIMPLE_TOOLS });
  return startHarness(
    { fx: fx.config },
    {
      daemon: { homeDir: home, housekeepingMs: 50, ...(options.selfUpdater ? { selfUpdater: options.selfUpdater } : {}) },
      tweak: (c) => (c.selfUpdate = { auto: options.auto ?? false }),
    },
  );
}

/** Waits for the comparison of the record as it is now: an event, not a guess of how slow git is under load. */
const settled = (h: Harness) => h.daemon.installSourceSettled();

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
    await settled(h);
    assert.ok((await healthWarnings(h)).includes(expected));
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
    await settled(h);
    const warning = (await healthWarnings(h)).find((w) => w.includes('behind'));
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
    await settled(h);
    assert.ok(!(await healthWarnings(h)).some((w) => w.includes('behind')));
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
    await settled(h);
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
    await settled(slow);
    assert.ok((await healthWarnings(slow)).some((w) => w.includes('2 commits behind')));
  } finally {
    delete process.env.FAKE_GIT_DELAY_MS;
    await slow.stop();
  }
});

/** Stand-ins for the npm steps: records what ran and writes the record as `self-update --from` does. */
function fakeUpdater(home: string, health: { ok: boolean; error?: string } = { ok: true }) {
  const ran: string[] = [];
  const updater: SelfUpdater = {
    update: async ({ from, branch }) => {
      ran.push(`update ${from} ${branch}`);
      const head = fs.readFileSync(path.join(from, '.fake-head'), 'utf8').trim();
      writeSource(home, { commit: head, branch, repo: from, by: 'meta-agentic-mcp' });
      return { ok: true, source: { commit: head, branch: branch ?? 'main', repo: from } } satisfies UpdateOutcome;
    },
    healthCheck: async () => {
      ran.push('health');
      return health;
    },
    rollback: async () => {
      ran.push('rollback');
      return { ok: true, source: { commit: 'old', repo: 'x' }, rollback: 'saved.tgz' };
    },
  };
  return { updater, ran };
}

const updateLog = (h: Harness) =>
  h.daemon.auditLogger
    .query({ limit: 1000 })
    .filter((e) => e.event === 'update' || e.event === 'rollback')
    .map((e) => `${e.status} ${e.message}`);

test('A: a hub behind its branch updates itself when no request runs, then the warning clears', async () => {
  const home = createTempDir('mam-home-');
  const repo = createFakeRepo({ 'package.json': '{"name":"meta-agentic-mcp"}' }, 'main', 1);
  writeSource(home, { commit: repo.commits[0], branch: 'main', repo: repo.dir });
  const head = repo.commit();
  fs.writeFileSync(path.join(repo.dir, '.fake-head'), head);
  const { updater, ran } = fakeUpdater(home);
  const h = await hub(home, { auto: true, selfUpdater: updater });
  try {
    await settled(h);
    assert.deepEqual(ran, [`update ${repo.dir} main`, 'health']);
    assert.ok(!(await healthWarnings(h)).some((w) => w.includes('behind')), 'current again');
    const lines = updateLog(h);
    assert.match(lines[0], /^pending Self-update started: 1 commit\(s\) behind main of .*, installing [0-9a-f]{7}$/);
    assert.match(lines[1], new RegExp(`^ok Self-update installed main at ${head.slice(0, 7)} from `));
    // One try per branch head
    await settled(h);
    assert.equal(ran.filter((r) => r.startsWith('update')).length, 1);
  } finally {
    await h.stop();
  }
});

test('A: a build that fails its health check is rolled back, and selfUpdate.auto=false never updates', async () => {
  const home = createTempDir('mam-home-');
  const repo = createFakeRepo({ 'package.json': '{"name":"meta-agentic-mcp"}' }, 'main', 1);
  writeSource(home, { commit: repo.commits[0], branch: 'main', repo: repo.dir });
  fs.writeFileSync(path.join(repo.dir, '.fake-head'), repo.commit());
  const bad = fakeUpdater(home, { ok: false, error: 'SyntaxError in main.js' });
  const h = await hub(home, { auto: true, selfUpdater: bad.updater });
  try {
    await settled(h);
    assert.deepEqual(bad.ran, [`update ${repo.dir} main`, 'health', 'rollback']);
    assert.ok(updateLog(h).some((l) => /^rolled_back Self-update to [0-9a-f]{7} did not pass its health check \(SyntaxError in main\.js\); reinstalled the previous build$/.test(l)));
  } finally {
    await h.stop();
  }

  const offHome = createTempDir('mam-home-');
  const offRepo = createFakeRepo({ 'package.json': '{"name":"meta-agentic-mcp"}' }, 'main', 1);
  writeSource(offHome, { commit: offRepo.commits[0], branch: 'main', repo: offRepo.dir });
  offRepo.commit();
  const off = fakeUpdater(offHome);
  const h2 = await hub(offHome, { auto: false, selfUpdater: off.updater });
  try {
    await settled(h2);
    assert.deepEqual(off.ran, []);
    assert.ok((await healthWarnings(h2)).some((w) => w.includes('1 commit behind')), 'the warning stays');
  } finally {
    await h2.stop();
  }
});

test('A: the update waits while a request runs', async () => {
  const home = createTempDir('mam-home-');
  const repo = createFakeRepo({ 'package.json': '{"name":"meta-agentic-mcp"}' }, 'main', 1);
  writeSource(home, { commit: repo.commits[0], branch: 'main', repo: repo.dir });
  const { updater, ran } = fakeUpdater(home);
  const h = await hub(home, { auto: true, selfUpdater: updater });
  try {
    await settled(h);
    assert.deepEqual(ran, [], 'current: nothing to do');
    const busy = h.call('agentic_call', { mcp: 'fx', tool: 'sleep', arguments: { ms: 600 } });
    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(path.join(repo.dir, '.fake-head'), repo.commit());
    writeSource(home, { commit: repo.commits[0], branch: 'main', repo: repo.dir, installedAt: 'again' });
    await new Promise((r) => setTimeout(r, 250));
    assert.deepEqual(ran, [], 'not while the call runs');
    await busy;
    await settled(h);
    assert.deepEqual(ran, [`update ${repo.dir} main`, 'health']);
  } finally {
    await h.stop();
  }
});

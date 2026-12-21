import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTempDir } from './helpers/test-utils.js';
import { listDir, PDF, PDF_SHA, sha256Of, startDownloadWorld, textOf, TOKEN } from './helpers/download-fixture.js';

const HUB_SECRET = 'hub-kept-secret-value-8c41f2';

test('saveFile refuses what it cannot do safely, and leaves no file behind', async (t) => {
  const w = await startDownloadWorld();
  t.after(() => w.stop());
  w.h.daemon.secretStore.set('SM_KEY', HUB_SECRET);
  const save = (dir: string, info: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) => {
    w.describe(info);
    return w.h.call('agentic_call', {
      mcp: 'sm',
      tool: 'get_pdf',
      saveFile: { from: 'pdfDownload', path: path.join(dir, 'cv.pdf') },
      cwd: dir,
      ...extra,
    });
  };
  const refused = async (name: string, info: Record<string, unknown> | undefined, reason: RegExp, extra?: Record<string, unknown>) => {
    const dir = createTempDir('mam-refuse-');
    const before = w.server.requests.length;
    const reply = await save(dir, info, extra);
    assert.equal(reply.isError, true, `${name}: ${textOf(reply)}`);
    assert.match(textOf(reply), reason, name);
    assert.deepEqual(listDir(dir), [], `${name}: no file and no .part left`);
    assert.ok(!JSON.stringify(reply).includes(TOKEN), `${name}: no credential in the reply`);
    return { reply, requests: w.server.requests.length - before };
  };

  const wrongHash = await refused('sha256 differs', { sha256: '0'.repeat(64) }, /file was not saved: the SHA-256 of the file \([0-9a-f]{64}\) is not the one the result names/);
  assert.equal(wrongHash.requests, 1);
  await refused('sizeBytes differs', { sizeBytes: PDF.length - 1 }, /not the \d+ the result names/);
  await refused('sizeBytes differs without content-length', { url: `${w.server.origin}/open.pdf`, sizeBytes: PDF.length + 1, headers: {} }, /got \d+ bytes, but the result names/);
  const denied = await refused('401', { url: `${w.server.origin}/deny` }, /answered 401/);
  const why = textOf(denied.reply).split('\n').find((l) => l.includes('file was not saved'))!;
  assert.doesNotMatch(why, /\/deny/, 'the reason names the origin, not the path');
  const plain = await refused('http address', { url: `http://127.0.0.1:${w.server.port}/cv.pdf` }, /only https addresses are downloaded/);
  assert.equal(plain.requests, 0, 'nothing was requested');
  await refused(
    'redirect to http',
    { url: `${w.server.origin}/to/${encodeURIComponent(`http://127.0.0.1:${w.server.port}/cv.pdf`)}` },
    /redirected to a http address; only https is followed/,
  );
  const expired = await refused('expired', { expiresAt: new Date(Date.now() - 1_000).toISOString() }, /the download expired at/);
  assert.equal(expired.requests, 0);
  await refused('missing from', undefined, /nothing to download at "nothing"\. Top level: projectId, jobId, status, pdfDownload/, {
    saveFile: { from: 'nothing', path: path.join(createTempDir('mam-x-'), 'cv.pdf') },
  });
  const bg = await refused('background', undefined, /cannot be combined with `background`/, { background: true });
  assert.equal(bg.requests, 0);

  // An existing file stays as it is unless overwrite is given.
  const dir = createTempDir('mam-exists-');
  const target = path.join(dir, 'cv.pdf');
  fs.writeFileSync(target, 'old');
  const kept = await save(dir, undefined);
  assert.equal(kept.isError, true);
  assert.match(textOf(kept), /already exists; pass "overwrite": true/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old');
  assert.deepEqual(listDir(dir), ['cv.pdf']);
  const replaced = await save(dir, undefined, { saveFile: { from: 'pdfDownload', path: target, overwrite: true } });
  assert.equal(replaced.isError, undefined, textOf(replaced));
  assert.equal(sha256Of(target), PDF_SHA);
  assert.deepEqual(listDir(dir), ['cv.pdf']);

  // Places that are not for downloads.
  const home = await save(dir, undefined, { saveFile: { from: 'pdfDownload', path: path.join(w.h.homeDir, 'cache', 'x.pdf') } });
  assert.equal(home.isError, true);
  assert.match(textOf(home), /hub home folder/);
  assert.ok(!fs.existsSync(path.join(w.h.homeDir, 'cache', 'x.pdf')));
  const linkDir = createTempDir('mam-link-');
  fs.symlinkSync(path.join(linkDir, 'elsewhere.txt'), path.join(linkDir, 'cv.pdf'));
  const link = await save(linkDir, undefined);
  assert.equal(link.isError, true);
  assert.match(textOf(link), /symbolic link/);
  assert.deepEqual(listDir(linkDir), ['cv.pdf']);
  assert.ok(!fs.existsSync(path.join(linkDir, 'elsewhere.txt')));
  const relative = await w.h.call('agentic_call', { mcp: 'sm', tool: 'get_pdf', saveFile: { from: 'pdfDownload', path: 'cv.pdf' } });
  assert.equal(relative.isError, true);
  assert.match(textOf(relative), /relative `saveFile.path` needs `cwd`/);

  // Only the headers of the result are sent, as they are: no stored secret, no ${secret:...} resolved.
  const sent = createTempDir('mam-headers-');
  const reply = await save(sent, {
    url: `${w.other.origin}/open.pdf`,
    headers: { Authorization: 'Bearer ${secret:SM_KEY}', 'X-Trace': 'abc' },
  });
  assert.equal(reply.isError, undefined, textOf(reply));
  const got = w.other.requests.at(-1)!.headers;
  assert.equal(got.authorization, 'Bearer ${secret:SM_KEY}');
  assert.equal(got['x-trace'], 'abc');
  for (const r of [...w.server.requests, ...w.other.requests]) {
    assert.ok(!JSON.stringify(r.headers).includes(HUB_SECRET), 'no hub secret is ever sent');
  }
});

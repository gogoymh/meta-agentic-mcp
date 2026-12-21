import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTempDir } from './helpers/test-utils.js';
import {
  cliCall,
  filesContaining,
  listDir,
  PDF,
  PDF_SHA,
  sha256Of,
  startDownloadWorld,
  textOf,
  TOKEN,
} from './helpers/download-fixture.js';

test('saveFile: the hub downloads with the credential it hides, and keeps it nowhere', async () => {
  const w = await startDownloadWorld();
  const dir = createTempDir('mam-save-');
  try {
    const target = path.join(dir, 'cv.pdf');
    const reply = await w.h.call('agentic_call', {
      mcp: 'sm',
      tool: 'get_pdf',
      saveFile: { from: 'pdfDownload', path: target },
      cwd: dir,
    });
    assert.equal(reply.isError, undefined, textOf(reply));
    assert.equal(sha256Of(target), PDF_SHA, 'the saved file is the original');
    assert.equal(fs.statSync(target).size, PDF.length);
    const saved = reply._meta?.savedFile as { path: string; sizeBytes: number; sha256: string; verified: string[] };
    assert.deepEqual([saved.path, saved.sizeBytes, saved.sha256, saved.verified], [target, PDF.length, PDF_SHA, ['sizeBytes', 'sha256']]);
    assert.match(textOf(reply), new RegExp(`Saved ${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(${PDF.length} bytes, sha256 ${PDF_SHA}\\)`));
    assert.match(textOf(reply), /"Authorization":"\[REDACTED\]"/, 'the reply stays masked');
    assert.ok(!JSON.stringify(reply).includes(TOKEN), 'no credential in the reply');
    assert.deepEqual(listDir(dir), ['cv.pdf'], 'no .part file left');
    assert.equal(w.server.requests.at(-1)?.headers.authorization, `Bearer ${TOKEN}`);

    // A folder: the result's fileName is used. A short limit keeps the full reply in the result store.
    const folder = createTempDir('mam-save-dir-');
    const cut = await w.h.call('agentic_call', {
      mcp: 'sm',
      tool: 'get_pdf',
      saveFile: { from: 'pdfDownload', path: folder },
      maxChars: 200,
      cwd: dir,
    });
    assert.equal(cut.isError, undefined, textOf(cut));
    assert.equal(sha256Of(path.join(folder, 'cv.pdf')), PDF_SHA);
    const kept = (cut._meta?.truncated as { result: string } | undefined)?.result;
    assert.ok(kept, 'the reply was cut and kept');
    const reread = await w.h.call('agentic_call', { result: kept, search: 'Authorization', cwd: dir });
    assert.ok(!JSON.stringify(reread).includes(TOKEN));

    // Same origin redirect: the credential goes along. Another origin: it does not.
    w.describe({ url: `${w.server.origin}/to/${encodeURIComponent('/cv.pdf')}` });
    const same = await w.h.call('agentic_call', {
      mcp: 'sm',
      tool: 'get_pdf',
      saveFile: { from: 'pdfDownload', path: path.join(dir, 'same.pdf') },
      cwd: dir,
    });
    assert.equal(same.isError, undefined, textOf(same));
    assert.equal(sha256Of(path.join(dir, 'same.pdf')), PDF_SHA);
    w.describe({ url: `${w.server.origin}/to/${encodeURIComponent(`${w.other.origin}/open.pdf`)}` });
    const moved = await w.h.call('agentic_call', {
      mcp: 'sm',
      tool: 'get_pdf',
      saveFile: { from: 'pdfDownload', path: path.join(dir, 'moved.pdf') },
      cwd: dir,
    });
    assert.equal(moved.isError, undefined, textOf(moved));
    assert.equal(sha256Of(path.join(dir, 'moved.pdf')), PDF_SHA);
    assert.equal(w.other.requests.length, 1);
    assert.equal(w.other.requests[0].headers.authorization, undefined, 'no credential for another origin');

    // The shell: a relative path from the CLI's folder, data on stdout, the outcome on stderr.
    w.describe();
    const cli = await cliCall(w.h, { mcp: 'sm', tool: 'get_pdf', saveFile: 'pdfDownload=cli.pdf', cwd: dir });
    assert.equal(cli.code, 0, cli.stderr);
    assert.equal(sha256Of(path.join(dir, 'cli.pdf')), PDF_SHA);
    assert.equal(JSON.parse(cli.stdout).pdfDownload.sizeBytes, PDF.length, 'stdout is still the JSON result');
    assert.match(cli.stderr, /Saved .*cli\.pdf/);
    assert.ok(!cli.stdout.includes(TOKEN) && !cli.stderr.includes(TOKEN));

    const audit = fs.readFileSync(path.join(w.h.homeDir, 'logs', 'audit.jsonl'), 'utf8');
    const downloads = audit.split('\n').filter((l) => l.includes('"event":"download"')).map((l) => JSON.parse(l));
    assert.ok(downloads.length >= 4 && downloads.every((d) => d.status === 'ok'));
    assert.deepEqual(Object.keys(downloads[0].details).sort(), ['bytes', 'origin', 'redirects', 'sha256']);
    assert.equal(downloads[0].details.origin, w.server.origin);

    // The daemon writes what it keeps in memory when it stops: look at everything it left.
    w.h.client.close();
    await w.h.daemon.stop();
    assert.deepEqual(filesContaining(w.h.homeDir, TOKEN), [], 'no credential in the audit log, memory, results or anywhere in the hub home');
  } finally {
    await w.server.close();
    await w.other.close();
    fs.rmSync(w.h.homeDir, { recursive: true, force: true });
  }
});

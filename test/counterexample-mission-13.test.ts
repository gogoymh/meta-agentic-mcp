import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { redactionNote } from '../src/router/redaction.js';
import { createTempDir } from './helpers/test-utils.js';
import { cliCall, listDir, PDF, PDF_SHA, sha256Of, startDownloadWorld, textOf } from './helpers/download-fixture.js';

test('MAM-32: an integrity value that is there but malformed stops the download before it starts', async (t) => {
  const w = await startDownloadWorld();
  t.after(() => w.stop());
  const save = async (info: Record<string, unknown>) => {
    const dir = createTempDir('mam-integrity-');
    w.describe(info);
    const before = w.server.requests.length;
    const reply = await w.h.call('agentic_call', { mcp: 'sm', tool: 'get_pdf', saveFile: { from: 'pdfDownload', path: path.join(dir, 'file.pdf') }, cwd: dir });
    return { reply, files: listDir(dir), requests: w.server.requests.length - before };
  };
  for (const info of [
    { sha256: PDF_SHA.slice(0, 40) },
    { sha256: '' },
    { sha256: 12 },
    { sizeBytes: -1 },
    { sizeBytes: 1.5 },
    { sizeBytes: String(PDF.length) },
  ]) {
    const { reply, files, requests } = await save(info);
    const field = Object.keys(info)[0];
    assert.equal(reply.isError, true, JSON.stringify(info));
    assert.match(textOf(reply), new RegExp(`file was not saved: pdfDownload\\.${field} is not a valid`));
    assert.deepEqual([files, requests], [[], 0], JSON.stringify(info));
  }
  // Nothing to check against is still allowed, as null as well.
  const none = await save({ sha256: null, sizeBytes: null });
  assert.equal(none.reply.isError, undefined, textOf(none.reply));
  assert.deepEqual(none.files, ['file.pdf']);
});

/** The first {...} after `"saveFile": ` in a notice. */
const jsonIn = (note: string) => JSON.parse(/"saveFile": (\{.*?\})(?= \(CLI| to step)/.exec(note)![1]) as { from: string; path: string };

test('MAM-32: the saveFile example of a notice is JSON for every path, and its CLI form can be pasted', async (t) => {
  for (const from of ['pdfDownload', 'items[0].pdf', '["pdf.download"]', `["it's \\"x\\" = $HOME"]`]) {
    const single = redactionNote({ paths: ['x'], from });
    assert.deepEqual(jsonIn(single), { from, path: '<file>' });
    const inBatch = redactionNote({ paths: [], steps: [{ id: 'pdf', paths: ['x'], from }] });
    assert.deepEqual(jsonIn(inBatch), { from, path: '<file>' });
    if (process.platform === 'win32') continue;
    const cli = /\(CLI: --save-file (.*)\)\.\]$/.exec(single)![1].replace('<file>', 'out.pdf');
    assert.equal(execFileSync('/bin/sh', ['-c', `printf %s ${cli}`], { encoding: 'utf8' }), `${from}=out.pdf`);
  }

  // The whole way: a key with a dot and "=", as the notice of the hub names it.
  const w = await startDownloadWorld();
  t.after(() => w.stop());
  const { pdfDownload } = w.describe();
  const definition = JSON.parse(fs.readFileSync(w.fx.config.args![1], 'utf8')) as { tools: Array<Record<string, unknown>> };
  w.fx.set({ ...definition, results: { get_pdf: JSON.stringify({ 'pdf.download=1': pdfDownload }) } });
  const dir = createTempDir('mam-dotted-');
  const notice = textOf(await w.h.call('agentic_call', { mcp: 'sm', tool: 'get_pdf', cwd: dir }));
  const { from } = jsonIn(notice);
  assert.equal(from, '["pdf.download=1"]');
  const saved = await cliCall(w.h, { mcp: 'sm', tool: 'get_pdf', cwd: dir, saveFile: `${from}=out.pdf` });
  assert.equal(saved.code, 0, saved.stderr);
  assert.equal(sha256Of(path.join(dir, 'out.pdf')), PDF_SHA);
});

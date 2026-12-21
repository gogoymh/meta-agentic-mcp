import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDir } from './helpers/test-utils.js';
import { cliCall, startDownloadWorld, textOf, TOKEN } from './helpers/download-fixture.js';

const NOTE =
  '[Hidden: pdfDownload.headers.Authorization, pdfDownload.curl were replaced with [REDACTED]. ' +
  'To save the file, call again with "saveFile": {"from": "pdfDownload", "path": "<file>"} (CLI: --save-file pdfDownload=<file>).]';

test('a reply with hidden values ends with where they were and how to save the file', async (t) => {
  const w = await startDownloadWorld();
  t.after(() => w.stop());
  const dir = createTempDir('mam-notice-');
  const lastText = (r: { content: Array<{ type: string; text?: string }> }) => r.content.filter((b) => b.type === 'text').at(-1)?.text;

  const reply = await w.h.call('agentic_call', { mcp: 'sm', tool: 'get_pdf', cwd: dir });
  assert.equal(reply.isError, undefined);
  assert.equal(lastText(reply), NOTE, 'agentic_call');
  assert.equal((reply._meta?.redacted as { note: string }).note, NOTE);
  assert.deepEqual((reply._meta?.redacted as { paths: string[] }).paths, ['pdfDownload.headers.Authorization', 'pdfDownload.curl']);
  assert.ok(!JSON.stringify(reply).includes(TOKEN));

  // Cut, then read back from the result store: the same line.
  const cut = await w.h.call('agentic_call', { mcp: 'sm', tool: 'get_pdf', maxChars: 200, cwd: dir });
  assert.equal(lastText(cut), NOTE, 'a cut reply');
  const id = (cut._meta?.truncated as { result: string }).result;
  for (const read of [{ offset: 0 }, { select: 'pdfDownload.fileName' }, { search: 'curl' }]) {
    const again = await w.h.call('agentic_call', { result: id, cwd: dir, ...read });
    assert.equal(again.isError, undefined, textOf(again));
    assert.equal(lastText(again), NOTE, `result read with ${JSON.stringify(read)}`);
  }
  const selected = await w.h.call('agentic_call', { mcp: 'sm', tool: 'get_pdf', select: ['pdfDownload.url'], cwd: dir });
  assert.equal(lastText(selected), NOTE, 'with select');

  // A batch names the step.
  const batch = await w.h.call('agentic_call', { calls: [{ id: 'pdf', mcp: 'sm', tool: 'get_pdf' }], cwd: dir });
  assert.equal(
    lastText(batch),
    '[Hidden: step pdf: pdfDownload.headers.Authorization, pdfDownload.curl were replaced with [REDACTED]. To save the file, add "saveFile": {"from": "pdfDownload", "path": "<file>"} to step pdf.]',
  );

  // The shell: the line goes to stderr, stdout stays the JSON a script reads.
  const cli = await cliCall(w.h, { mcp: 'sm', tool: 'get_pdf', cwd: dir });
  assert.equal(cli.code, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).pdfDownload.fileName, 'cv.pdf');
  assert.ok(cli.stderr.includes(NOTE), cli.stderr);
  const asJson = await cliCall(w.h, { mcp: 'sm', tool: 'get_pdf', cwd: dir, json: true });
  assert.equal(JSON.parse(asJson.stdout)._meta.redacted.note, NOTE);

  // Nothing hidden: no line.
  w.describe({ headers: {}, curl: 'curl -o cv.pdf https://example.org/cv.pdf' });
  const clean = await w.h.call('agentic_call', { mcp: 'sm', tool: 'get_pdf', cwd: dir });
  assert.doesNotMatch(textOf(clean), /Hidden/);
  assert.equal(clean._meta?.redacted, undefined);
  const cleanCli = await cliCall(w.h, { mcp: 'sm', tool: 'get_pdf', cwd: dir });
  assert.equal(cleanCli.stderr, '');
});

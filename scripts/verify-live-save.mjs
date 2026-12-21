#!/usr/bin/env node
/**
 * Live check of `saveFile` with the installed hub: compiles the Scholar Monster CV project, saves its
 * PDF through `--save-file`, and compares the file with the sizeBytes and sha256 that
 * get_compile_result gave. Exits 0 only when everything matches.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROJECT = process.env.SM_PROJECT_ID ?? 'd9becf11-577a-4f4d-803a-abfb1a6dff7f';
const MCP = 'scholar-monster';

function findCli() {
  const found = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['meta-agentic-mcp'], { encoding: 'utf8' });
  const first = found.status === 0 ? found.stdout.split('\n')[0].trim() : '';
  if (first) return first;
  if (fs.existsSync('/opt/homebrew/bin/meta-agentic-mcp')) return '/opt/homebrew/bin/meta-agentic-mcp';
  throw new Error('meta-agentic-mcp is not installed');
}

const cli = findCli();
const run = (args) => {
  const r = spawnSync(cli, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};
const fail = (message) => {
  console.error(`FAIL: ${message}`);
  process.exit(1);
};

/** structuredContent, or the first text block that is JSON. */
function dataOf(result) {
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  for (const block of result.content ?? []) {
    if (block.type !== 'text') continue;
    try {
      const v = JSON.parse(block.text);
      if (v && typeof v === 'object') return v;
    } catch {
      // not JSON
    }
  }
  return undefined;
}

function findKey(value, test) {
  if (!value || typeof value !== 'object') return undefined;
  for (const [k, v] of Object.entries(value)) {
    if (test(k, v)) return v;
    const deeper = findKey(v, test);
    if (deeper !== undefined) return deeper;
  }
  return undefined;
}

const status = run(['status']);
if (status.code !== 0) fail(`status failed: ${status.stderr}`);
let warnings;
try {
  warnings = JSON.parse(status.stdout).structuredContent?.warnings ?? [];
} catch {
  warnings = status.stdout.split('\n').filter((l) => l.startsWith('WARNING:'));
}
const stale = warnings.filter((w) => /commits? behind|no branch/i.test(w));
if (stale.length > 0) fail(`the installed hub is not current: ${stale.join(' | ')}`);

const compiled = run(['call', MCP, 'compile_project', '--args-json', JSON.stringify({ project_id: PROJECT }), '--json']);
if (compiled.code !== 0) fail(`compile_project failed: ${compiled.stdout}${compiled.stderr}`);
const jobId = findKey(dataOf(JSON.parse(compiled.stdout)), (k, v) => /^job_?id$/i.test(k) && typeof v === 'string');
if (!jobId) fail(`compile_project gave no job id: ${compiled.stdout.slice(0, 500)}`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mam-live-save-'));
try {
  const target = path.join(dir, 'cv.pdf');
  let result;
  for (let attempt = 0; attempt < 6; attempt++) {
    const args = JSON.stringify({ project_id: PROJECT, job_id: jobId, wait_seconds: 60 });
    const peek = run(['call', MCP, 'get_compile_result', '--args-json', args, '--json']);
    const data = peek.code === 0 ? dataOf(JSON.parse(peek.stdout)) : undefined;
    if (data?.pdfDownload) {
      const saved = run(['call', MCP, 'get_compile_result', '--args-json', args, '--save-file', `pdfDownload=${target}`, '--json']);
      result = { ...saved, parsed: JSON.parse(saved.stdout || '{}') };
      break;
    }
    if (data?.pdfDownloadError || /fail|error/i.test(String(data?.status ?? ''))) fail(`the compile did not give a PDF: ${peek.stdout.slice(0, 800)}`);
  }
  if (!result) fail('the compile did not finish in 6 minutes');
  const raw = JSON.stringify(result.parsed);
  if (/Bearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/-]{12,}/i.test(raw + result.stderr)) fail('a Bearer credential is in the reply');
  if (result.code !== 0) fail(`saving failed: ${raw.slice(0, 1500)}`);
  const info = dataOf(result.parsed)?.pdfDownload;
  if (!info) fail('the reply has no pdfDownload');
  const bytes = fs.readFileSync(target);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  if (bytes.subarray(0, 4).toString('latin1') !== '%PDF') fail('the saved file is not a PDF');
  if (bytes.length !== info.sizeBytes) fail(`size ${bytes.length} != sizeBytes ${info.sizeBytes}`);
  if (sha !== String(info.sha256).toLowerCase()) fail(`sha256 ${sha} != ${info.sha256}`);
  const saved = result.parsed._meta?.savedFile;
  if (!saved || saved.sha256 !== sha || saved.sizeBytes !== bytes.length) fail('the reply does not report the saved file');
  console.log(`OK: job ${jobId}, ${bytes.length} bytes, sha256 ${sha} match get_compile_result (hub ${execFileSync(cli, ['--version'], { encoding: 'utf8' }).trim()})`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

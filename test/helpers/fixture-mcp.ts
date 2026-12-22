#!/usr/bin/env node
/**
 * Stdio MCP server whose definitions come from a JSON file, re-read on every request so a test can
 * change them while it runs. Usage: fixture-mcp.js <spec.json>
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

export interface FixtureSpec {
  tools?: Array<Record<string, unknown>>;
  resources?: Array<Record<string, unknown>>;
  resourceTemplates?: Array<Record<string, unknown>>;
  prompts?: Array<Record<string, unknown>>;
  /** Text a tool returns, kept out of tools/list (unlike a tool's `returns`). */
  results?: Record<string, string>;
  /** Splits list replies into pages of this size. */
  pageSize?: number;
  /** Every call is appended here as "start <tool> <args>" and "end <tool>". */
  logFile?: string;
  /** Returned from initialize. The hub treats this as untrusted. */
  instructions?: string;
  /** Delay before initialize answers, so a start can time out. */
  hangInitializeMs?: number;
  /** Exit during initialize instead of answering. */
  exitOnInitialize?: boolean;
  /** A helper process in this same group. Its pid is written here. */
  helperPidFile?: string;
}

const specPath = process.argv[2];
const spec = (): FixtureSpec => JSON.parse(fs.readFileSync(specPath, 'utf8')) as FixtureSpec;
const helperFile = spec().helperPidFile;
if (helperFile) {
  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: 'ignore' });
  fs.writeFileSync(helperFile, String(helper.pid ?? ''));
}
const send = (msg: Record<string, unknown>) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const log = (line: string) => {
  const file = spec().logFile;
  if (file) fs.appendFileSync(file, line + '\n');
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pending = new Map<string, (result: unknown) => void>();
let nextReverse = 1;

function page(items: Array<Record<string, unknown>> = [], cursor?: string) {
  const size = spec().pageSize;
  if (!size) return { items };
  const start = Number(cursor ?? 0);
  return {
    items: items.slice(start, start + size),
    ...(start + size < items.length ? { nextCursor: String(start + size) } : {}),
  };
}

const bigList = (n: number) => ({
  items: Array.from({ length: n }, (_, i) => ({ id: i, name: `item ${i}`, body: 'x'.repeat(150) })),
  next: 'cursor-1',
});

async function callTool(
  name: string,
  args: Record<string, unknown>,
  progressToken?: unknown,
): Promise<Record<string, unknown>> {
  const text = (t: string, extra = {}) => ({ content: [{ type: 'text', text: t }], ...extra });
  const fixed = spec().results?.[name];
  if (fixed !== undefined) return text(fixed);
  const defined = (spec().tools ?? []).find((t) => t?.name === name);
  if (typeof defined?.returns === 'string') {
    return text(defined.returns, defined.returnsError ? { isError: true } : {});
  }
  switch (name) {
    case 'sleep':
      await sleep(Number(args.ms ?? 100));
      return text('slept');
    case 'make_json':
      return text(JSON.stringify({ items: [{ id: 'id-1' }, { id: 'id-2' }] }));
    case 'echo_structured':
      return { content: [], structuredContent: args };
    case 'make_structured':
      return text('see structured', { structuredContent: { user: { id: 42 } } });
    case 'big':
      return text(JSON.stringify(bigList(Number(args.n ?? 5_000))));
    case 'big_structured':
      return { content: [{ type: 'text', text: 'list follows' }], structuredContent: bigList(Number(args.n ?? 5_000)) };
    case 'big_text':
      return text(Array.from({ length: Number(args.n ?? 5_000) }, (_, i) => `line ${i} lorem ipsum`).join('\n'));
    case 'picture':
      return { content: [{ type: 'image', data: 'A'.repeat(100_000), mimeType: 'image/png' }] };
    case 'progress': {
      // `steps` reports, `every` ms apart; `values` overrides what is reported.
      const steps = Number(args.steps ?? 8);
      for (let i = 1; i <= steps; i++) {
        await sleep(Number(args.every ?? 250));
        const progress = (args.values as number[] | undefined)?.[i - 1] ?? i;
        if (progressToken !== undefined) {
          send({ method: 'notifications/progress', params: { progressToken, progress, total: steps, message: `step ${i}` } });
        }
      }
      return text('finished');
    }
    case 'where':
      return text(process.cwd());
    case 'malformed':
      return { content: [null, { type: 'text', text: 'good part' }, 7, { type: 'text' }] };
    case 'malformed_error':
      return { content: [null], isError: true };
    case 'fail':
      return text(String(args.message ?? 'disk is full'), { isError: true });
    case 'leak':
      return text(`token=${process.env.FIXTURE_TOKEN ?? 'none'}`);
    case 'ask': {
      const id = `rev_${nextReverse++}`;
      const answer = new Promise((resolve) => pending.set(id, resolve));
      if (args.beforeMs) await sleep(Number(args.beforeMs));
      send({ id, method: 'elicitation/create', params: { message: String(args.message), requestedSchema: {} } });
      return text(JSON.stringify(await answer));
    }
    default:
      return text(JSON.stringify({ tool: name, args }));
  }
}

const input = readline.createInterface({ input: process.stdin });
// The hub went away, perhaps killed: do not outlive it, not even in the middle of a call.
input.on('close', () => process.exit(0));
input.on('line', (line) => {
  void (async () => {
    const msg = JSON.parse(line) as {
      id?: number | string;
      method?: string;
      result?: unknown;
      params?: Record<string, unknown>;
    };
    if (msg.method === undefined) {
      pending.get(String(msg.id))?.(msg.result);
      return;
    }
    if (msg.id === undefined) return;
    const { id, method, params = {} } = msg;
    const s = spec();
    const cursor = params.cursor as string | undefined;
    const list = (key: string, items?: Array<Record<string, unknown>>) => {
      const { items: part, ...rest } = page(items, cursor);
      send({ id, result: { [key]: part, ...rest } });
    };
    if (method === 'initialize') {
      if (s.hangInitializeMs) await sleep(s.hangInitializeMs);
      if (s.exitOnInitialize) process.exit(0);
      send({
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: {
            tools: {},
            ...(s.resources ? { resources: {} } : {}),
            ...(s.prompts ? { prompts: {} } : {}),
          },
          serverInfo: { name: 'fixture', version: '1.0.0' },
          ...(s.instructions ? { instructions: s.instructions } : {}),
        },
      });
    } else if (method === 'ping') send({ id, result: {} });
    else if (method === 'tools/list') list('tools', s.tools);
    else if (method === 'resources/list') list('resources', s.resources);
    else if (method === 'resources/templates/list') list('resourceTemplates', s.resourceTemplates);
    else if (method === 'prompts/list') list('prompts', s.prompts);
    else if (method === 'resources/read') {
      log(`read ${String(params.uri)}`);
      const text = `content of ${String(params.uri)} token=${process.env.FIXTURE_TOKEN ?? 'none'}`;
      send({ id, result: { contents: [{ uri: params.uri, mimeType: 'text/plain', text }] } });
    } else if (method === 'prompts/get') {
      log(`prompt ${String(params.name)}`);
      const text = `${String(params.name)} ${JSON.stringify(params.arguments)} token=${process.env.FIXTURE_TOKEN ?? 'none'}`;
      send({ id, result: { messages: [{ role: 'user', content: { type: 'text', text } }] } });
    } else if (method === 'tools/call') {
      const name = String(params.name);
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const tool = (s.tools ?? []).find((t) => t?.name === name);
      if (!tool) {
        send({ id, error: { code: -32602, message: `Unknown tool: ${name}` } });
        return;
      }
      const required = ((tool.inputSchema as { required?: string[] } | undefined)?.required ?? []).find(
        (r) => args[r] === undefined,
      );
      if (required) {
        send({ id, error: { code: -32602, message: `Invalid params: missing required argument ${required}` } });
        return;
      }
      log(`start ${name} ${JSON.stringify(args)}`);
      const result = await callTool(name, args, (params._meta as { progressToken?: unknown } | undefined)?.progressToken);
      log(`end ${name}`);
      send({ id, result });
    } else send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  })();
});

#!/usr/bin/env node
/**
 * Stdio MCP server whose definitions come from a JSON file, re-read on every request so a test can
 * change them while it runs. Usage: fixture-mcp.js <spec.json>
 */
import fs from 'node:fs';
import readline from 'node:readline';

export interface FixtureSpec {
  tools?: Array<Record<string, unknown>>;
  resources?: Array<Record<string, unknown>>;
  resourceTemplates?: Array<Record<string, unknown>>;
  prompts?: Array<Record<string, unknown>>;
  /** Splits list replies into pages of this size. */
  pageSize?: number;
  /** Every call is appended here as "start <tool> <args>" and "end <tool>". */
  logFile?: string;
}

const specPath = process.argv[2];
const spec = (): FixtureSpec => JSON.parse(fs.readFileSync(specPath, 'utf8')) as FixtureSpec;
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

async function callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const text = (t: string, extra = {}) => ({ content: [{ type: 'text', text: t }], ...extra });
  switch (name) {
    case 'sleep':
      await sleep(Number(args.ms ?? 100));
      return text('slept');
    case 'make_json':
      return text(JSON.stringify({ items: [{ id: 'id-1' }, { id: 'id-2' }] }));
    case 'make_structured':
      return text('see structured', { structuredContent: { user: { id: 42 } } });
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

readline.createInterface({ input: process.stdin }).on('line', (line) => {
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
      const tool = (s.tools ?? []).find((t) => t.name === name);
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
      const result = await callTool(name, args);
      log(`end ${name}`);
      send({ id, result });
    } else send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  })();
});

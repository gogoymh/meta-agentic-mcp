import fs from 'node:fs';
import { McpToolCallResult, McpToolDefinition, RiskLevel, SubMcpConfig } from '../config/types.js';
import { McpFeature, McpRpcError, RequestOptions, SubMcpClient, ToolCallOptions } from './client-interface.js';

/** A spec larger than this is refused: it would cost more memory than every other sub-MCP together. */
export const MAX_OPENAPI_SPEC_BYTES = 2 * 1024 * 1024;
/** Operations past this many are left out, and the start says so. */
export const MAX_OPENAPI_OPERATIONS = 200;
/** A reply body is read up to this size; the hub's result budget cuts it further for the agent. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_REF_DEPTH = 12;
const METHODS = ['get', 'head', 'options', 'post', 'put', 'patch', 'delete'] as const;
type Method = (typeof METHODS)[number];

/** Where the spec comes from and how calls reach the API. Stored in config.json; secrets only as references. */
export interface OpenApiSource {
  /** A local file path, an http(s) URL, or the spec itself. */
  spec: string | Record<string, unknown>;
  /** Overrides servers[0].url of the spec. */
  baseUrl?: string;
  /** Query parameters sent with every call, e.g. {"api_key": "${secret:KEY}"}. */
  queryAuth?: Record<string, string>;
  /** Overrides the risk of every operation with this method, e.g. {"post": "read"} for a search API. */
  methodRisk?: Partial<Record<Method, RiskLevel>>;
}

/** The risk an HTTP method carries unless the user said otherwise. */
export function methodRisk(method: string, overrides?: OpenApiSource['methodRisk']): RiskLevel {
  const m = method.toLowerCase() as Method;
  if (overrides?.[m]) return overrides[m]!;
  if (m === 'get' || m === 'head' || m === 'options') return 'read';
  if (m === 'delete') return 'destructive';
  return 'write';
}

interface Operation {
  name: string;
  method: Method;
  path: string;
  params: Array<{ name: string; in: 'path' | 'query' | 'header'; key: string }>;
  bodyKey?: string;
  /** The media type the body is sent as, and the schema type of its JSON. */
  bodyType?: string;
  bodySchemaType?: unknown;
  tool: McpToolDefinition;
}

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Follows local `$ref`s ("#/components/..."), keeping cycles and very deep schemas finite. */
function resolveRefs(root: Record<string, unknown>, value: unknown, depth = 0, seen: string[] = []): unknown {
  if (Array.isArray(value)) return value.map((v) => resolveRefs(root, v, depth + 1, seen));
  if (!isObject(value)) return value;
  if (depth > MAX_REF_DEPTH) return {};
  if (typeof value.$ref === 'string') {
    const ref = value.$ref;
    if (!ref.startsWith('#/') || seen.includes(ref)) return {};
    let target: unknown = root;
    for (const part of ref.slice(2).split('/')) {
      target = isObject(target) ? target[part.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined;
    }
    return resolveRefs(root, target ?? {}, depth + 1, [...seen, ref]);
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRefs(root, v, depth + 1, seen)]));
}

function toolName(op: Record<string, unknown>, method: string, path: string): string {
  const raw = typeof op.operationId === 'string' && op.operationId.trim() ? op.operationId : `${method}_${path}`;
  const name = raw
    .replace(/[{}]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_')
    .slice(0, 64);
  return name || method;
}

/**
 * Turns an OpenAPI 3.x document into tools: one per operation, named by operationId or
 * method_path, with arguments from its parameters and JSON request body.
 */
export function operationsFromSpec(spec: unknown): { operations: Operation[]; skipped: number; title?: string; description?: string } {
  if (!isObject(spec) || typeof spec.openapi !== 'string' || !spec.openapi.startsWith('3.')) {
    throw new Error('not an OpenAPI 3.x document (the "openapi" field must start with 3.)');
  }
  const paths = isObject(spec.paths) ? spec.paths : {};
  const operations: Operation[] = [];
  const taken = new Set<string>();
  let skipped = 0;
  for (const [path, rawItem] of Object.entries(paths)) {
    const item = resolveRefs(spec, rawItem);
    if (!isObject(item)) continue;
    const shared = Array.isArray(item.parameters) ? item.parameters : [];
    for (const method of METHODS) {
      const op = item[method];
      if (!isObject(op)) continue;
      if (operations.length >= MAX_OPENAPI_OPERATIONS) {
        skipped += 1;
        continue;
      }
      let name = toolName(op, method, path);
      for (let n = 2; taken.has(name); n++) name = `${toolName(op, method, path).slice(0, 60)}_${n}`;
      taken.add(name);
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      const params: Operation['params'] = [];
      // Operation parameters override path-level ones with the same name and place.
      const all = [...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])].filter(isObject);
      const byKey = new Map(all.map((p) => [`${String(p.in)}:${String(p.name)}`, p]));
      for (const p of byKey.values()) {
        const where = p.in;
        if (typeof p.name !== 'string' || (where !== 'path' && where !== 'query' && where !== 'header')) continue;
        let key = p.name;
        if (Object.hasOwn(properties, key)) key = `${where}_${p.name}`;
        properties[key] = {
          ...(isObject(p.schema) ? p.schema : { type: 'string' }),
          ...(typeof p.description === 'string' ? { description: p.description.slice(0, 500) } : {}),
        };
        if (where === 'path' || p.required === true) required.push(key);
        params.push({ name: p.name, in: where, key });
      }
      let bodyKey: string | undefined;
      let bodyType: string | undefined;
      let bodySchemaType: unknown;
      if (isObject(op.requestBody)) {
        const content = isObject(op.requestBody.content) ? op.requestBody.content : {};
        const json = Object.entries(content).find(([type]) => /json/i.test(type)) ?? Object.entries(content)[0];
        bodyKey = Object.hasOwn(properties, 'body') ? 'requestBody' : 'body';
        properties[bodyKey] = {
          ...(json && isObject(json[1]) && isObject(json[1].schema) ? json[1].schema : {}),
          description: `Request body${json ? ` (${json[0]})` : ''}`,
        };
        bodyType = json?.[0];
        bodySchemaType = json && isObject(json[1]) && isObject(json[1].schema) ? json[1].schema.type : undefined;
        if (op.requestBody.required === true) required.push(bodyKey);
      }
      const summary = [op.summary, op.description].filter((t): t is string => typeof t === 'string' && Boolean(t.trim()));
      const risk = methodRisk(method);
      operations.push({
        name,
        method,
        path,
        params,
        bodyKey,
        bodyType,
        bodySchemaType,
        tool: {
          name,
          description: `${method.toUpperCase()} ${path}${summary.length > 0 ? `: ${summary.join(' — ')}` : ''}`.slice(0, 1_000),
          inputSchema: { type: 'object', properties, ...(required.length > 0 ? { required } : {}) },
          annotations: {
            title: `${method.toUpperCase()} ${path}`,
            readOnlyHint: risk === 'read',
            destructiveHint: risk === 'destructive',
          },
        },
      });
    }
  }
  const info = isObject(spec.info) ? spec.info : {};
  return {
    operations,
    skipped,
    title: typeof info.title === 'string' ? info.title : undefined,
    description: typeof info.description === 'string' ? info.description : undefined,
  };
}

/** Some models send an object body as its JSON text; where the spec wants no string, that text is the body. */
function isJsonTextOf(schemaType: unknown, text: string): boolean {
  if (schemaType !== 'object' && schemaType !== 'array') return false;
  try {
    const value: unknown = JSON.parse(text);
    return schemaType === 'array' ? Array.isArray(value) : isObject(value);
  } catch {
    return false;
  }
}

async function readLimited(res: Response, limit: number): Promise<{ text: string; cut: boolean }> {
  if (!res.body) return { text: '', cut: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      chunks.push(value.subarray(0, value.byteLength - (size - limit)));
      cut = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString('utf8'), cut };
}

/**
 * A REST API described by OpenAPI, served as a sub-MCP: every operation is a tool. Calls go
 * through the same pool as any other sub-MCP, so batches, macros, budgets, approvals and the
 * circuit breaker apply unchanged.
 */
export class OpenApiClient implements SubMcpClient {
  public readonly mcpName: string;
  public readonly transport = 'openapi' as const;
  private operations = new Map<string, Operation>();
  private baseUrl = '';
  private connected = false;
  private instructions = '';
  private skipped = 0;
  private readonly debugLogs: string[] = [];
  private readonly closeListeners: Array<() => void> = [];

  constructor(
    private readonly config: SubMcpConfig,
    /** Headers with secret references already resolved. */
    private readonly headers: Record<string, string>,
    /** Query parameters with secret references already resolved. */
    private readonly query: Record<string, string>,
  ) {
    this.mcpName = config.name;
  }

  public isConnected(): boolean {
    return this.connected;
  }

  private log(line: string): void {
    this.debugLogs.push(`[${new Date().toISOString()}] ${line}`);
    if (this.debugLogs.length > 100) this.debugLogs.shift();
  }

  private async loadSpec(timeoutMs: number): Promise<{ spec: unknown; from?: string }> {
    const source = this.config.openapi?.spec;
    if (isObject(source)) {
      if (JSON.stringify(source).length > MAX_OPENAPI_SPEC_BYTES) throw new Error(`OpenAPI spec is larger than ${MAX_OPENAPI_SPEC_BYTES} bytes`);
      return { spec: source };
    }
    if (typeof source !== 'string' || !source.trim()) throw new Error('openapi.spec is missing');
    let text: string;
    if (/^https?:\/\//i.test(source)) {
      const res = await fetch(source, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`OpenAPI spec ${source} returned HTTP ${res.status}`);
      const body = await readLimited(res, MAX_OPENAPI_SPEC_BYTES);
      if (body.cut) throw new Error(`OpenAPI spec ${source} is larger than ${MAX_OPENAPI_SPEC_BYTES} bytes`);
      text = body.text;
    } else if (source.trim().startsWith('{')) {
      text = source;
    } else {
      const stat = fs.statSync(source);
      if (stat.size > MAX_OPENAPI_SPEC_BYTES) throw new Error(`OpenAPI spec ${source} is larger than ${MAX_OPENAPI_SPEC_BYTES} bytes`);
      text = fs.readFileSync(source, 'utf8');
    }
    if (text.length > MAX_OPENAPI_SPEC_BYTES) throw new Error(`OpenAPI spec is larger than ${MAX_OPENAPI_SPEC_BYTES} bytes`);
    try {
      return { spec: JSON.parse(text), from: /^https?:\/\//i.test(source) ? source : undefined };
    } catch (err) {
      throw new Error(`OpenAPI spec is not JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public async connect(timeoutMs = 15_000): Promise<void> {
    const { spec, from } = await this.loadSpec(timeoutMs);
    const parsed = operationsFromSpec(spec);
    const servers = isObject(spec) && Array.isArray(spec.servers) ? spec.servers.filter(isObject) : [];
    const server = this.config.openapi?.baseUrl ?? (typeof servers[0]?.url === 'string' ? servers[0].url : undefined);
    if (!server) throw new Error('OpenAPI spec names no server: pass baseUrl');
    this.baseUrl = new URL(server, from ?? undefined).toString().replace(/\/+$/, '');
    this.operations = new Map(parsed.operations.map((op) => [op.name, op]));
    this.skipped = parsed.skipped;
    this.instructions = [parsed.title, parsed.description].filter(Boolean).join(': ').slice(0, 2_000);
    this.connected = true;
    this.log(`Loaded ${this.operations.size} operation(s) for ${this.baseUrl}${this.skipped ? `; left out ${this.skipped} past the limit of ${MAX_OPENAPI_OPERATIONS}` : ''}`);
  }

  /** Operations left out because the spec has more than the limit. */
  public getSkippedOperations(): number {
    return this.skipped;
  }

  /** The risk of each tool by its HTTP method, after the user's per-method overrides. */
  public riskLabels(): Record<string, RiskLevel> {
    return Object.fromEntries(
      [...this.operations.values()].map((op) => [op.name, methodRisk(op.method, this.config.openapi?.methodRisk)]),
    );
  }

  public async listTools(): Promise<McpToolDefinition[]> {
    if (!this.connected) await this.connect();
    return [...this.operations.values()].map((op) => op.tool);
  }

  public async callTool(toolName: string, args: Record<string, unknown>, options: ToolCallOptions = {}): Promise<McpToolCallResult> {
    if (!this.connected) await this.connect(options.timeoutMs);
    const op = this.operations.get(toolName);
    if (!op) throw new McpRpcError(-32602, `Unknown tool: ${toolName}`);
    const missing = (op.tool.inputSchema?.required as string[] | undefined)?.filter((key) => args[key] === undefined) ?? [];
    if (missing.length > 0) throw new McpRpcError(-32602, `Invalid params: missing required argument ${missing.join(', ')}`);
    let path = op.path;
    const url = new URL(this.baseUrl);
    const headers: Record<string, string> = { accept: 'application/json', ...this.headers };
    for (const p of op.params) {
      const value = args[p.key];
      if (value === undefined || value === null) continue;
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      if (p.in === 'path') path = path.split(`{${p.name}}`).join(encodeURIComponent(text));
      else if (p.in === 'header') headers[p.name] = text;
      else if (Array.isArray(value)) for (const v of value) url.searchParams.append(p.name, typeof v === 'string' ? v : JSON.stringify(v));
      else url.searchParams.append(p.name, text);
    }
    for (const [name, value] of Object.entries(this.query)) url.searchParams.set(name, value);
    url.pathname = `${url.pathname.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
    let body: string | undefined;
    if (op.bodyKey && args[op.bodyKey] !== undefined) {
      const value = args[op.bodyKey];
      const given = Object.keys(headers).find((name) => name.toLowerCase() === 'content-type');
      const declared = op.bodyType && !op.bodyType.includes('*') ? op.bodyType : 'application/json';
      const type = given ? headers[given] : typeof value === 'string' ? declared : 'application/json';
      const plain = typeof value === 'string' && (!/[/+]json\b/i.test(type) || isJsonTextOf(op.bodySchemaType, value));
      body = plain ? (value as string) : JSON.stringify(value);
      if (!given) headers['content-type'] = type;
    }
    const signals = [AbortSignal.timeout(options.timeoutMs ?? this.config.callTimeoutMs ?? 60_000)];
    if (options.signal) signals.push(options.signal);
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(url, { method: op.method.toUpperCase(), headers, body, signal: AbortSignal.any(signals) });
    } catch (err) {
      if (options.signal?.aborted) throw new Error('Request cancelled');
      const reason = err instanceof Error && err.name === 'TimeoutError' ? `timed out after ${Date.now() - started}ms` : err instanceof Error ? err.message : String(err);
      throw new Error(`${op.method.toUpperCase()} ${url.origin}${url.pathname} failed: ${reason}`);
    }
    const { text, cut } = await readLimited(res, MAX_RESPONSE_BYTES);
    this.log(`${op.method.toUpperCase()} ${url.pathname} -> ${res.status} in ${Date.now() - started}ms`);
    let structured: unknown;
    if (/json/i.test(res.headers.get('content-type') ?? '') && !cut) {
      try {
        structured = JSON.parse(text);
      } catch {
        // shown as text
      }
    }
    const shown = cut ? `${text}\n[cut at ${MAX_RESPONSE_BYTES} bytes]` : text;
    if (!res.ok) {
      return { isError: true, content: [{ type: 'text', text: `HTTP ${res.status} ${res.statusText}: ${shown}`.trim() }] };
    }
    return {
      content: [{ type: 'text', text: shown || `HTTP ${res.status}` }],
      ...(isObject(structured) ? { structuredContent: structured } : {}),
    };
  }

  public getFeatures(): McpFeature[] {
    return [];
  }

  public async listAll<T extends object>(): Promise<T[]> {
    return [];
  }

  public async request(method: string, _params: Record<string, unknown>, _options?: RequestOptions): Promise<unknown> {
    throw new McpRpcError(-32601, `Method not found: ${method}`);
  }

  public async ping(): Promise<boolean> {
    return this.connected;
  }

  public async close(): Promise<void> {
    if (!this.connected) return;
    this.connected = false;
    for (const listener of this.closeListeners) listener();
  }

  public getDebugLogs(): string[] {
    return [...this.debugLogs];
  }

  public getDroppedToolCount(): number {
    return 0;
  }

  public getInstructions(): string {
    return this.instructions;
  }

  public onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  public onToolsListChanged(): void {
    // A spec does not change while it is loaded.
  }
}

/** How a manage or CLI request names the auth of an API. Values are `${secret:NAME}` references. */
export interface OpenApiAuthInput {
  type: 'bearer' | 'header' | 'query';
  /** Header or query parameter name (header: default "Authorization"). */
  name?: string;
  /** The value, normally a `${secret:NAME}` reference. */
  value?: string;
  token?: string;
  /** A stored secret's name; the same as value "${secret:NAME}". */
  secret?: string;
}

/**
 * Turns `{ type: "openapi", spec, baseUrl?, auth?, methodRisk? }` into config fields. The auth value
 * becomes a header or query parameter, so the usual inline-secret check and secret resolution apply.
 */
export function openApiConfigFromInput(input: Record<string, unknown>): {
  openapi: OpenApiSource;
  headers?: Record<string, string>;
} {
  const spec = input.spec;
  if (!(typeof spec === 'string' && spec.trim()) && !isObject(spec)) {
    throw new Error('An OpenAPI sub-MCP needs `spec`: a file path, an http(s) URL or the JSON document.');
  }
  const openapi: OpenApiSource = { spec: spec as OpenApiSource['spec'] };
  if (typeof input.baseUrl === 'string' && input.baseUrl) openapi.baseUrl = input.baseUrl;
  if (isObject(input.methodRisk)) openapi.methodRisk = input.methodRisk as OpenApiSource['methodRisk'];
  const headers: Record<string, string> = isObject(input.headers) ? { ...(input.headers as Record<string, string>) } : {};
  const auth = isObject(input.auth) ? (input.auth as unknown as OpenApiAuthInput) : undefined;
  if (auth) {
    const value = auth.secret ? `\${secret:${auth.secret}}` : (auth.value ?? auth.token ?? '');
    if (!value) throw new Error('`auth` needs `secret` (a stored secret name) or `value` such as "${secret:NAME}".');
    if (auth.type === 'query') {
      if (!auth.name) throw new Error('`auth` of type "query" needs `name`, the query parameter.');
      openapi.queryAuth = { [auth.name]: value };
    } else if (auth.type === 'header') {
      headers[auth.name ?? 'Authorization'] = value;
    } else {
      headers.Authorization = /^(bearer|basic|token)\s/i.test(value) ? value : `Bearer ${value}`;
    }
  }
  return { openapi, ...(Object.keys(headers).length > 0 ? { headers } : {}) };
}

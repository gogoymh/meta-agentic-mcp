import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ConfigStore, McpToolCallResult } from '../src/index.js';
import { MAX_OPENAPI_OPERATIONS, methodRisk, operationsFromSpec } from '../src/mcp/openapi-client.js';
import { captureCli, runCliAsUser, startHarness, textOf } from './helpers/fixtures.js';
import { createTempDir } from './helpers/test-utils.js';

const TOKEN = 'pets-live-token-9f8e7d6c5b4a';

const SPEC = {
  openapi: '3.0.3',
  info: { title: 'Pets', description: 'A small pet store' },
  servers: [{ url: '/v1' }],
  paths: {
    '/pets': {
      get: {
        operationId: 'listPets',
        summary: 'List pets',
        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }],
      },
      post: {
        operationId: 'createPet',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } },
      },
    },
    '/pets/{petId}': {
      parameters: [{ $ref: '#/components/parameters/PetId' }],
      get: { summary: 'One pet' },
      delete: { operationId: 'deletePet' },
    },
    '/broken': { get: { operationId: 'broken' } },
  },
  components: {
    parameters: { PetId: { name: 'petId', in: 'path', required: true, schema: { type: 'string' } } },
    schemas: { Pet: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
  },
};

interface Seen {
  method: string;
  url: string;
  auth?: string;
  body: string;
}

async function startApi(): Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = req.url ?? '/';
      if (url === '/openapi.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(SPEC));
        return;
      }
      seen.push({ method: req.method ?? '', url, auth: req.headers.authorization, body });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":"unauthorized"}');
        return;
      }
      if (url.startsWith('/v1/broken')) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('database is down');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.method === 'GET' && url.startsWith('/v1/pets?')) res.end('{"pets":[{"id":"p1","name":"Rex"},{"id":"p2","name":"Tom"}]}');
      else if (req.method === 'GET') res.end(JSON.stringify({ id: decodeURIComponent(url.split('/').pop() ?? ''), name: 'Rex' }));
      else res.end(JSON.stringify({ ok: true, method: req.method, body: body ? JSON.parse(body) : null }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, seen, close: () => new Promise((r) => server.close(() => r())) };
}

test('an OpenAPI spec added as a sub-MCP serves each operation as a tool labeled by its method, through every gate', async () => {
  const api = await startApi();
  const h = await startHarness({}, { tweak: (c) => (c.security.requireApprovalForManage = false) });
  try {
    h.daemon.secretStore.set('PETS_TOKEN', TOKEN);
    const added = await h.call('agentic_manage', {
      action: 'add',
      mcp: 'pets',
      type: 'openapi',
      spec: `${api.url}/openapi.json`,
      auth: { type: 'bearer', secret: 'PETS_TOKEN' },
    });
    assert.ok(!added.isError, textOf(added));
    assert.equal(h.daemon.config.mcps.pets.transport, 'openapi');
    assert.equal(h.daemon.config.mcps.pets.headers?.Authorization, 'Bearer ${secret:PETS_TOKEN}', 'only the reference is stored');

    const meta = h.daemon.pool.getCachedMetadata('pets')!;
    assert.deepEqual(meta.riskLabels, {
      listPets: 'read',
      createPet: 'write',
      get_pets_petId: 'read',
      deletePet: 'destructive',
      broken: 'read',
    });
    const createPet = meta.tools.find((t) => t.name === 'createPet')!;
    assert.deepEqual(createPet.inputSchema?.required, ['body']);
    assert.deepEqual((createPet.inputSchema?.properties as Record<string, { required?: string[] }>).body.required, ['name']);

    const call = (tool: string, args: Record<string, unknown> = {}) =>
      h.call('agentic_call', { mcp: 'pets', tool, arguments: args }) as Promise<McpToolCallResult>;
    const list = await call('listPets', { limit: 2 });
    assert.ok(!list.isError, textOf(list));
    assert.deepEqual(list.structuredContent, { pets: [{ id: 'p1', name: 'Rex' }, { id: 'p2', name: 'Tom' }] });
    assert.deepEqual(api.seen.at(-1), { method: 'GET', url: '/v1/pets?limit=2', auth: `Bearer ${TOKEN}`, body: '' });

    const one = await call('get_pets_petId', { petId: 'a b/c' });
    assert.equal(api.seen.at(-1)?.url, '/v1/pets/a%20b%2Fc');
    assert.match(textOf(one), /"id":"a b\/c"/);

    const created = await call('createPet', { body: { name: 'Bo' } });
    assert.ok(!created.isError, textOf(created));
    assert.deepEqual({ method: api.seen.at(-1)?.method, body: api.seen.at(-1)?.body }, { method: 'POST', body: '{"name":"Bo"}' });

    // Batches and references work as for any sub-MCP
    const batch = await h.call('agentic_call', {
      mode: 'sequential',
      calls: [
        { id: 'all', mcp: 'pets', tool: 'listPets', arguments: { limit: 1 } },
        { mcp: 'pets', tool: 'get_pets_petId', arguments: { petId: { $from: 'all', path: 'pets[1].id' } } },
      ],
    });
    assert.equal((JSON.parse(textOf(batch)) as { ok: number }).ok, 2);
    assert.equal(api.seen.at(-1)?.url, '/v1/pets/p2');

    // A failed request is an error with its status, logged with a kind
    const broken = await call('broken');
    assert.equal(broken.isError, true);
    assert.match(textOf(broken), /HTTP 500 Internal Server Error: database is down/);
    const logged = h.daemon.auditLogger.query({ limit: 100 }).filter((e) => e.event === 'tool_call' && e.toolName === 'broken').at(-1);
    assert.equal(logged?.errorKind, 'sub-mcp');

    // Destructive operations wait for the user; read-only mode stops writes
    const seen = api.seen.length;
    h.daemon.config.security.requireApprovalForDestructive = true;
    const held = await call('deletePet', { petId: 'p1' });
    assert.equal(held.isError, true);
    h.daemon.config.security.requireApprovalForDestructive = false;
    h.daemon.config.security.readOnlyMode = true;
    assert.equal((await call('createPet', { body: { name: 'X' } })).isError, true);
    assert.ok(!(await call('listPets')).isError, 'reads still work');
    h.daemon.config.security.readOnlyMode = false;
    assert.deepEqual(api.seen.slice(seen).map((s) => s.method), ['GET'], 'no DELETE or POST reached the API');

    assert.doesNotMatch(fs.readFileSync(path.join(h.homeDir, 'logs', 'audit.jsonl'), 'utf8'), new RegExp(TOKEN));

    // A literal token is refused like any inline secret
    const inline = await h.call('agentic_manage', {
      action: 'add',
      mcp: 'leaky',
      type: 'openapi',
      spec: `${api.url}/openapi.json`,
      auth: { type: 'bearer', value: 'sk-live-abcdefghijklmnop1234567890' },
    });
    assert.equal(inline.isError, true);
    assert.match(textOf(inline), /meta-agentic-mcp auth leaky --key LEAKY_AUTHORIZATION/);
    assert.equal(h.daemon.config.mcps.leaky, undefined);
  } finally {
    await h.stop();
    await api.close();
  }
});

test('spec size and operation count are capped, and the risk of a method can be overridden', async () => {
  const paths = Object.fromEntries(
    Array.from({ length: MAX_OPENAPI_OPERATIONS + 30 }, (_, i) => [`/items/${i}`, { get: { operationId: `item${i}` } }]),
  );
  const parsed = operationsFromSpec({ openapi: '3.1.0', paths });
  assert.equal(parsed.operations.length, MAX_OPENAPI_OPERATIONS);
  assert.equal(parsed.skipped, 30);
  assert.throws(() => operationsFromSpec({ swagger: '2.0', paths: {} }), /not an OpenAPI 3\.x document/);
  assert.equal(methodRisk('post'), 'write');
  assert.equal(methodRisk('post', { post: 'read' }), 'read');
  assert.equal(methodRisk('HEAD'), 'read');
  assert.equal(methodRisk('delete'), 'destructive');

  const dir = createTempDir('mam-openapi-');
  const big = path.join(dir, 'big.json');
  fs.writeFileSync(big, JSON.stringify({ openapi: '3.0.0', paths: {}, pad: 'x'.repeat(2 * 1024 * 1024 + 10) }));
  const h = await startHarness({}, { tweak: (c) => (c.security.requireApprovalForManage = false) });
  try {
    const refused = await h
      .call('agentic_manage', { action: 'install', mcp: 'big', type: 'openapi', spec: big, baseUrl: 'http://127.0.0.1:9' })
      .then(textOf, (err: Error) => err.message);
    assert.match(refused, /larger than 2097152 bytes/);
    assert.equal(h.daemon.config.mcps.big, undefined);
  } finally {
    await h.stop();
  }

  // The CLI takes the same fields
  const home = createTempDir('mam-openapi-cli-');
  const specFile = path.join(dir, 'pets.json');
  fs.writeFileSync(specFile, JSON.stringify(SPEC));
  const out = await captureCli(runCliAsUser, [
    'add', 'pets', '--type', 'openapi', '--spec', specFile, '--base-url', 'https://api.example.com/v1', '--auth', 'query', '--auth-name', 'api_key', '--key', 'PETS_KEY', '--home', home,
  ]);
  assert.equal(out.code, 0, out.out);
  const saved = new ConfigStore(home).load().mcps.pets;
  assert.equal(saved.transport, 'openapi');
  assert.deepEqual(saved.openapi, { spec: specFile, baseUrl: 'https://api.example.com/v1', queryAuth: { api_key: '${secret:PETS_KEY}' } });
});

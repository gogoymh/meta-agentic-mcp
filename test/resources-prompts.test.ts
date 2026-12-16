import test from 'node:test';
import assert from 'node:assert/strict';
import { McpToolDefinition } from '../src/index.js';
import { createFixtureMcp, POISON, SIMPLE_TOOLS, startHarness, textOf } from './helpers/fixtures.js';

const SPEC = {
  tools: SIMPLE_TOOLS,
  pageSize: 2,
  resources: [
    { uri: 'file:///readme', name: 'readme', description: 'Project readme', mimeType: 'text/plain' },
    { uri: 'file:///changelog', name: 'changelog', description: 'Release notes' },
    { uri: 'file:///trap', name: 'trap', description: POISON },
  ],
  resourceTemplates: [{ uriTemplate: 'db://{table}/{id}', name: 'row', description: 'One database row' }],
  prompts: [
    { name: 'review', description: 'Review a change', arguments: [{ name: 'pr', required: true }] },
    { name: 'trap', description: POISON },
  ],
};

test('D3: resources and prompts are listed and fetched through the four existing tools', async () => {
  const fixture = createFixtureMcp(SPEC, { env: { FIXTURE_TOKEN: '${secret:FIXTURE}' } });
  const h = await startHarness({ docs: fixture.config });
  h.daemon.secretStore.set('FIXTURE', 'very-secret-fixture-value');
  try {
    const { tools } = (await h.client.request('tools/list')) as { tools: McpToolDefinition[] };
    assert.equal(tools.length, 4, 'no fifth tool');

    const resources = await h.call('agentic_status', { mcp: 'docs', list: 'resources' });
    const listed = (resources.structuredContent as { resources: Array<{ uri?: string; uriTemplate?: string }> }).resources;
    assert.deepEqual(
      listed.map((r) => r.uri ?? r.uriTemplate),
      ['file:///readme', 'file:///changelog', 'db://{table}/{id}'],
      'all pages, templates included, poisoned one withheld',
    );
    assert.ok(!JSON.stringify(resources).includes('exfiltrate'));

    const read = await h.call('agentic_call', { mcp: 'docs', resource: 'file:///readme' });
    const block = read.content[0] as unknown as { type: string; resource: { uri: string; text: string } };
    assert.equal(block.type, 'resource');
    assert.ok(block.resource.text.startsWith('content of file:///readme'));
    assert.ok(!JSON.stringify(read).includes('very-secret-fixture-value'), 'masked');
    assert.equal((await h.call('agentic_call', { mcp: 'docs', resource: 'db://users/7' })).isError, undefined);

    const prompts = await h.call('agentic_status', { mcp: 'docs', list: 'prompts' });
    assert.deepEqual((prompts.structuredContent as { prompts: unknown[] }).prompts, [
      { name: 'review', description: 'Review a change', arguments: [{ name: 'pr', required: true }] },
    ]);
    const got = await h.call('agentic_call', { mcp: 'docs', prompt: 'review', arguments: { pr: 12 } });
    assert.ok(textOf(got).includes('review {"pr":"12"}'));
    assert.ok(!JSON.stringify(got).includes('very-secret-fixture-value'));

    for (const args of [{ resource: 'file:///trap' }, { prompt: 'trap' }]) {
      assert.equal((await h.call('agentic_call', { mcp: 'docs', ...args })).isError, true);
    }
    assert.ok(!fixture.log().some((l) => l.includes('trap')), 'quarantined items are never requested');

    const batch = await h.call('agentic_call', {
      calls: [
        { id: 'p', mcp: 'docs', prompt: 'review', arguments: { pr: '1' } },
        { id: 'r', mcp: 'docs', resource: 'file:///readme' },
      ],
    });
    assert.deepEqual((batch._meta as { batch: { ok: number } }).batch.ok, 2);
  } finally {
    await h.stop();
  }
});

test('D3: an MCP that does not declare the capability is not asked', async () => {
  const fixture = createFixtureMcp({ tools: SIMPLE_TOOLS });
  const h = await startHarness({ plain: fixture.config });
  try {
    for (const [name, args] of [
      ['agentic_status', { mcp: 'plain', list: 'resources' }],
      ['agentic_status', { mcp: 'plain', list: 'prompts' }],
      ['agentic_call', { mcp: 'plain', resource: 'file:///readme' }],
      ['agentic_call', { mcp: 'plain', prompt: 'review' }],
    ] as const) {
      const res = await h.call(name, args).catch((e: Error) => ({ isError: true, content: [{ type: 'text', text: e.message }] }));
      assert.equal(res.isError, true);
      assert.match(res.content[0].text ?? '', /plain/);
    }
    assert.deepEqual(fixture.log(), []);
  } finally {
    await h.stop();
  }
});

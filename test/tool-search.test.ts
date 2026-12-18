/**
 * Ranking against a frozen catalog of invented tools. The queries were written before the ranker was tuned.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { McpToolDefinition } from '../src/index.js';
import { rankTools } from '../src/router/shortlist.js';
import { ToolCatalogEntry } from '../src/router/backends.js';
import { META_TOOLS } from '../src/daemon/meta-tools.js';
import { SEARCH_QUERIES, SEARCH_TOOLS } from './helpers/search-catalog.js';
import { createFixtureMcp, startHarness, textOf, tool } from './helpers/fixtures.js';

const catalog: ToolCatalogEntry[] = SEARCH_TOOLS.map((item) => ({
  mcpName: item.mcp,
  purpose: item.purpose,
  tool: {
    name: item.name,
    description: item.description,
    inputSchema: { type: 'object', properties: {} },
  } satisfies McpToolDefinition,
  risk: 'read',
}));

function top(query: string, n = 5): string[] {
  return rankTools(query, catalog)
    .filter((row) => row.score > 0)
    .slice(0, n)
    .map((row) => row.entry.tool.name);
}

test('H: the frozen catalog ranks the expected tool in the first five', () => {
  assert.ok(SEARCH_TOOLS.length >= 100);
  const english = SEARCH_QUERIES.filter((item) => item.lang === 'en');
  const korean = SEARCH_QUERIES.filter((item) => item.lang === 'ko');
  assert.ok(english.length >= 25);
  assert.ok(korean.length >= 25);
  const hits = (rows: typeof english) => rows.filter((row) => top(row.query).includes(row.expect));
  const enHits = hits(english);
  const koHits = hits(korean);
  assert.ok(enHits.length / english.length >= 0.9, `${enHits.length}/${english.length} English`);
  assert.ok(koHits.length / korean.length >= 0.8, `${koHits.length}/${korean.length} Korean`);
});

test('H: a query with no good match lists tool names, and English is named as the best search', async () => {
  const schema = META_TOOLS.find((item) => item.name === 'agentic_status')?.inputSchema as
    | { properties?: { query?: { description?: string } } }
    | undefined;
  assert.match(schema?.properties?.query?.description ?? '', /English words work best/);

  const fx = createFixtureMcp({
    tools: [tool('echo'), tool('sleep'), tool('read_ledger', { description: 'Read the ledger' })],
  });
  const h = await startHarness({ ledger: fx.config });
  try {
    await h.daemon.pool.ensureToolsKnown('ledger');
    const res = await h.call('agentic_status', { query: 'zzzzqqqq' });
    assert.equal(res.isError, undefined, textOf(res));
    assert.match(textOf(res), /ledger: .*echo/);
    assert.equal(textOf(res).includes('맞는 도구가 없습니다'), false);
  } finally {
    await h.stop();
  }
});

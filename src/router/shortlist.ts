import { boundedSchemaJson } from '../util/schema.js';
import type { ToolCatalogEntry } from './backends.js';

const MAX_DETAILED_TOOLS = 12;
const DETAIL_BUDGET_CHARS = 12_000;
const MAX_SCHEMA_CHARS = 2_500;
const MAX_DESCRIPTION_CHARS = 400;
const INDEX_BUDGET_CHARS = 8_000;

/** Korean stems (matched anywhere in the query) and the words tool authors use for them. */
const KOREAN_TERMS: Array<[string, string]> = [
  ['검색', 'search find query'], ['찾', 'search find'], ['조회', 'get list query read'],
  ['읽', 'read get'], ['목록', 'list'], ['보여', 'show get list view'], ['알려', 'get show'],
  ['확인', 'check get status'], ['삭제', 'delete remove'], ['지워', 'delete remove erase'],
  ['제거', 'remove delete'], ['생성', 'create new'], ['만들', 'create make new'], ['추가', 'add create insert'],
  ['수정', 'update edit modify'], ['변경', 'update change set'], ['바꿔', 'update change replace'],
  ['전송', 'send post'], ['보내', 'send post'], ['메시지', 'message chat'], ['메일', 'mail email'],
  ['파일', 'file'], ['폴더', 'folder directory'], ['이미지', 'image'], ['사진', 'image photo picture'],
  ['그림', 'image drawing draw'], ['그려', 'draw render create'], ['도형', 'shape'], ['저장', 'save write store'],
  ['실행', 'run execute'], ['이슈', 'issue ticket'], ['일정', 'calendar event schedule'],
  ['캘린더', 'calendar event'], ['문서', 'doc document'], ['노트', 'note'], ['페이지', 'page'],
  ['브라우저', 'browser'], ['클릭', 'click'], ['화면', 'screen screenshot'], ['스크린샷', 'screenshot'],
  ['상태', 'status state'], ['요약', 'summary summarize'], ['번역', 'translate'], ['날씨', 'weather'],
  ['커밋', 'commit'], ['브랜치', 'branch'], ['저장소', 'repo repository'], ['레포', 'repo repository'],
  ['코드', 'code'], ['사용자', 'user'], ['채널', 'channel'], ['댓글', 'comment'], ['데이터베이스', 'database db'],
  ['테이블', 'table'], ['쿼리', 'query sql'], ['로그', 'log'], ['고객', 'customer contact crm'],
  ['업로드', 'upload'], ['다운로드', 'download'], ['이동', 'move navigate'], ['복사', 'copy duplicate'],
  ['되돌', 'undo revert'], ['슬랙', 'slack'], ['깃허브', 'github'], ['노션', 'notion'], ['지도', 'map'],
  ['차트', 'chart graph'], ['그래프', 'graph chart'], ['관계', 'relation edge link'], ['노드', 'node'],
  ['온톨로지', 'ontology'], ['색상', 'color'], ['설정', 'config settings set'],
];

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'into', 'all', 'any', 'use', 'of', 'to', 'in', 'on', 'is', 'it', 'my', 'me', 'a', 'an']);

export function toolKey(entry: Pick<ToolCatalogEntry, 'mcpName' | 'tool'>): string {
  return `${entry.mcpName}.${entry.tool.name}`;
}

export function searchTokens(text: string): string[] {
  const words = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  return [...new Set(words)];
}

function queryTokens(text: string): string[] {
  const tokens = new Set(searchTokens(text));
  for (const [stem, words] of KOREAN_TERMS) {
    if (text.includes(stem)) for (const w of words.split(' ')) tokens.add(w);
  }
  return [...tokens];
}

/** 1 = same word, 0.6 = one starts with the other ("슬랙에서" / "슬랙", "issues" / "issue"). */
function wordMatch(query: string, words: string[]): number {
  let best = 0;
  const minStem = /[^\u0000-\u007f]/.test(query) ? 2 : 3;
  for (const w of words) {
    if (w === query) return 1;
    if (Math.min(w.length, query.length) >= minStem && (w.startsWith(query) || query.startsWith(w))) best = 0.6;
  }
  return best;
}

/** Orders tools by how well they fit the words of a request. Entries with score 0 do not match at all. */
export function rankTools(
  query: string,
  catalog: ToolCatalogEntry[],
): Array<{ entry: ToolCatalogEntry; score: number }> {
  const tokens = queryTokens(query);
  const docs = catalog.map((entry) => ({
    entry,
    name: searchTokens(entry.tool.name),
    mcp: searchTokens(`${entry.mcpName} ${entry.alias ?? ''} ${entry.purpose ?? ''}`),
    text: searchTokens(`${entry.tool.description ?? ''} ${Object.keys((entry.tool.inputSchema?.properties as object) ?? {}).join(' ')}`),
  }));
  const scores = docs.map(() => 0);
  for (const token of tokens) {
    const hits = docs.map(
      (d) => 6 * wordMatch(token, d.name) + 4 * wordMatch(token, d.mcp) + 2 * wordMatch(token, d.text),
    );
    const matching = hits.filter((h) => h > 0).length;
    if (matching === 0) continue;
    // A word that fits nearly every tool says little about which one is meant.
    const rarity = Math.log2(1 + docs.length / matching);
    hits.forEach((h, i) => (scores[i] += h * rarity));
  }
  return docs
    .map(({ entry }, i) => {
      const familiarity = (entry.pinned ? 2 : 0) + Math.min(2, Math.log10(1 + (entry.usageCount ?? 0)));
      return { entry, score: scores[i] > 0 ? scores[i] + familiarity : 0, familiarity };
    })
    .sort((a, b) => b.score - a.score || b.familiarity - a.familiarity);
}

export interface Shortlist {
  /** Tools described in full to the router model. */
  tools: ToolCatalogEntry[];
  /** Names of everything else, per MCP. Empty when the whole catalog fits. */
  index: Record<string, string[]>;
}

/**
 * Picks the few tools worth describing in full. The rest stay reachable by name, so a request in
 * any language can still find them: the model asks for their details with the `expand` action.
 */
export function buildShortlist(
  query: string,
  catalog: ToolCatalogEntry[],
  include: ReadonlySet<string> = new Set(),
): Shortlist {
  if (JSON.stringify(catalog.map(describeForRouter)).length <= DETAIL_BUDGET_CHARS) {
    return { tools: catalog, index: {} };
  }
  const ranked = rankTools(query, catalog).map((r) => r.entry);
  const ordered = [
    ...ranked.filter((e) => include.has(toolKey(e))),
    ...ranked.filter((e) => !include.has(toolKey(e))),
  ];
  const tools: ToolCatalogEntry[] = [];
  let used = 0;
  for (const entry of ordered) {
    if (tools.length >= MAX_DETAILED_TOOLS) break;
    const size = JSON.stringify(describeForRouter(entry)).length;
    if (tools.length > 0 && used + size > DETAIL_BUDGET_CHARS) continue;
    tools.push(entry);
    used += size;
  }
  const chosen = new Set(tools.map(toolKey));
  const index: Record<string, string[]> = {};
  let indexChars = 0;
  let omitted = 0;
  for (const entry of ranked) {
    if (chosen.has(toolKey(entry))) continue;
    indexChars += entry.tool.name.length + 3;
    if (indexChars > INDEX_BUDGET_CHARS) {
      omitted += 1;
      continue;
    }
    (index[entry.mcpName] ??= []).push(entry.tool.name);
  }
  if (omitted > 0) index['(not listed)'] = [`${omitted} more tools`];
  return { tools, index };
}

export function describeForRouter(entry: ToolCatalogEntry): Record<string, unknown> {
  const description = entry.tool.description ?? '';
  return {
    mcpName: entry.mcpName,
    alias: entry.alias,
    purpose: entry.purpose,
    toolName: entry.tool.name,
    risk: entry.risk,
    description:
      description.length > MAX_DESCRIPTION_CHARS ? `${description.slice(0, MAX_DESCRIPTION_CHARS)}…` : description,
    inputSchema: JSON.parse(boundedSchemaJson(entry.tool.inputSchema, MAX_SCHEMA_CHARS)) as unknown,
  };
}

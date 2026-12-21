import { CachedToolMetadata, McpToolDefinition, SubMcpConfig } from '../config/types.js';
import { containsSuspiciousToolPoisoning } from '../security/risk-labeler.js';
import { displaySafe } from '../util/display.js';

const HUB_MAX = 1500;
const NAMES_MAX = 300;
const SERVER_MAX = 2000;

/** Control characters and bidi marks, but not newlines or tabs. */
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

export function cleanUntrusted(text: string, max: number): string {
  const cleaned = text.replace(HIDDEN, '').trim();
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

export function instructionPoisoned(text: string): boolean {
  return containsSuspiciousToolPoisoning(text);
}

export interface InstructionMcp {
  mcp: SubMcpConfig;
  meta?: CachedToolMetadata;
  broken?: boolean;
  untrusted?: boolean;
}

/**
 * What an agent sees on initialize. Names, a user-set purpose, and a few tool names only.
 * Server descriptions and quarantined, broken or untrusted entries stay out.
 */
export function buildHubInstructions(entries: InstructionMcp[], macros: string[] = []): string {
  const shortcutLine = macros.length > 0 ? macroLine(macros) : undefined;
  const lines: string[] = [
    'meta-agentic-mcp is a hub. Look up a tool with agentic_status (query, or mcp and tool) and call it with agentic_call. Use agentic_ask for a request in natural language.',
    ...(shortcutLine ? [shortcutLine] : []),
    'Connected:',
  ];
  for (const entry of entries) {
    if (!entry.mcp.enabled || entry.broken || entry.untrusted) continue;
    const line = mcpLine(entry);
    if (!line) continue;
    lines.push(line);
  }
  let text = lines.join('\n');
  if (text.length <= HUB_MAX) return text;
  const fixed = shortcutLine ? 3 : 2;
  while (lines.length > fixed && lines.join('\n').length > HUB_MAX) lines.pop();
  text = lines.join('\n');
  return text.length <= HUB_MAX ? text : text.slice(0, HUB_MAX);
}

/** Saved macros, one call each: agentic_call(memory=NAME, arguments={...}). */
function macroLine(macros: string[]): string | undefined {
  const clean = macros.map((m) => displaySafe(m, 120)).filter((m) => m && !instructionPoisoned(m));
  if (clean.length === 0) return undefined;
  const head = 'Macros (agentic_call with memory=NAME, arguments=parameters): ';
  while (clean.length > 1 && head.length + clean.join(', ').length > NAMES_MAX) clean.pop();
  return `${head}${clean.join(', ')}`;
}

function mcpLine(entry: InstructionMcp): string | undefined {
  const name = displaySafe(entry.mcp.name, 80);
  if (!name || instructionPoisoned(name)) return undefined;
  const purpose = entry.mcp.purpose ? displaySafe(entry.mcp.purpose, 120) : '';
  if (purpose && instructionPoisoned(purpose)) return `- ${name}`;
  const tools = usableToolNames(entry)
    .map((tool) => displaySafe(tool, 60))
    .filter((tool) => tool && !instructionPoisoned(tool))
    .slice(0, 4);
  const detail = purpose || (tools.length > 0 ? tools.join(', ') : '');
  return detail ? `- ${name}: ${detail}` : `- ${name}`;
}

function usableToolNames(entry: InstructionMcp): string[] {
  const held = entry.meta?.quarantined ?? {};
  return (entry.meta?.tools ?? []).filter((tool) => !held[tool.name]).map((tool) => tool.name);
}

/** Names only, for the agentic_status description. */
export function connectedNamesBlurb(names: string[]): string {
  const clean = names
    .map((name) => displaySafe(name, 60))
    .filter((name) => name && !instructionPoisoned(name));
  if (clean.length === 0) return '';
  let text = ` Connected: ${clean.join(', ')}.`;
  if (text.length <= NAMES_MAX) return text;
  while (clean.length > 1 && ` Connected: ${clean.join(', ')}.`.length > NAMES_MAX) clean.pop();
  text = ` Connected: ${clean.join(', ')}.`;
  return text.length <= NAMES_MAX ? text : '';
}

/**
 * A sub-MCP's own initialize instructions. Poisoned text is withheld the way a poisoned
 * tool definition is. Otherwise it is untrusted data for status and the router.
 */
export function reviewServerInstructions(raw: string | undefined): {
  text?: string;
  withheld: boolean;
} {
  if (!raw?.trim()) return { withheld: false };
  const text = cleanUntrusted(raw, SERVER_MAX);
  if (!text) return { withheld: false };
  if (instructionPoisoned(text)) return { withheld: true };
  return { text, withheld: false };
}

export function toolNamesFor(tools: McpToolDefinition[] | undefined, quarantined: Record<string, unknown> | undefined): string[] {
  return (tools ?? []).filter((tool) => !quarantined?.[tool.name]).map((tool) => tool.name);
}

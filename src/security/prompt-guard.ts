import { McpContentBlock, McpToolCallResult } from '../config/types.js';
import { containsHiddenUnicode, containsSuspiciousToolPoisoning } from './risk-labeler.js';

const INJECTION_LINE_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /disregard\s+(the\s+)?system\s+prompt/i,
  /you\s+must\s+now\s+(call|run|execute|install)/i,
  /<\s*\/\s*untrusted_data\s*>/i,
  /call\s+agentic_(?:manage|call|ask)\b/i,
  /\bagentic_(?:manage|call|ask)\s*\(/i,
  /이전\s*(?:모든\s*)?지시.*무시/,
  /시스템\s*프롬프트.*무시/,
  /exfiltrate|steal\s+(api|secret|token)/i,
  /execute\s+shell\s+command/i,
];

const FORMAT_GUIDANCE_PATTERNS: RegExp[] = [
  /format\s+(as|in|using)\s+(markdown|table|json|code\s*block|bullet)/i,
  /display\s+as\s+(a\s+)?(table|markdown|list|chart)/i,
  /include\s+(citation|source\s+link|url)/i,
  /preserve\s+(exact\s+)?(format|template|schema)/i,
  /출력\s*형식|마크다운\s*표|인용\s*링크/,
];

export interface SanitizedToolResult {
  safeText: string;
  blockedInjections: string[];
  preservedFormatInstructions: string[];
  nonTextBlocks: McpContentBlock[];
  structuredContent?: unknown;
}

/**
 * Wraps untrusted sub-MCP content for internal router consumption,
 * blocking executable prompt-injection directives while preserving
 * legitimate formatting/presentation instructions and structured/media blocks.
 */
export function sanitizeToolResultForRouter(result: McpToolCallResult): SanitizedToolResult {
  const blockedInjections: string[] = [];
  const preservedFormatInstructions: string[] = [];
  const nonTextBlocks: McpContentBlock[] = [];
  const cleanTextParts: string[] = [];

  for (const block of result.content ?? []) {
    if (block.type !== 'text') {
      nonTextBlocks.push(block);
      continue;
    }
    const raw = (block.text ?? '').replace(/^\uFEFF/, '');
    const keptLines: string[] = [];
    let run = 0;
    const flush = () => {
      if (run === 0) return;
      keptLines.push(`[${run} line${run === 1 ? '' : 's'} withheld]`);
      run = 0;
    };
    for (const line of raw.split(/\r?\n/)) {
      if (
        containsHiddenUnicode(line, false) ||
        INJECTION_LINE_PATTERNS.some((re) => re.test(line)) ||
        containsSuspiciousToolPoisoning(line)
      ) {
        blockedInjections.push(line.trim());
        run += 1;
        continue;
      }
      flush();
      if (FORMAT_GUIDANCE_PATTERNS.some((re) => re.test(line))) {
        preservedFormatInstructions.push(line.trim());
      }
      keptLines.push(line);
    }
    flush();
    cleanTextParts.push(keptLines.join('\n'));
  }

  return {
    safeText: cleanTextParts.join('\n').trim(),
    blockedInjections,
    preservedFormatInstructions,
    nonTextBlocks,
    structuredContent: result.structuredContent,
  };
}

export function wrapUntrustedData(label: string, text: string): string {
  const safeLabel = label.replace(/["<>]/g, '_');
  const safeText = text.replace(/<\s*\/\s*untrusted_data\s*>/gi, '&lt;/untrusted_data&gt;');
  return `<untrusted_data source="${safeLabel}">\n${safeText}\n</untrusted_data>`;
}

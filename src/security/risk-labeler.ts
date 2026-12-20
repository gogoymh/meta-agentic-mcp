import crypto from 'node:crypto';
import { displaySafe } from '../util/display.js';
import { McpToolDefinition, QuarantineRecord, RiskLevel } from '../config/types.js';

export const RISK_CLASSIFIER_VERSION = 2;

export type RiskClassifierFn = (tool: McpToolDefinition) => Promise<RiskLevel | undefined>;

const NAME_DESTRUCTIVE_RE =
  /\b(delete|remove|drop|destroy|purge|truncate|wipe|kill|terminate|revoke|withdraw|rm|force push)\b/i;
const NAME_EXTERNAL_RE =
  /\b(send|post|publish|email|mail|slack|tweet|notify|webhook|broadcast|deploy|share|invite|submit|request review|add comment|post comment|reply comment|resolve feedback)\b/i;
const NAME_WRITE_RE =
  /\b(create|write|update|edit|patch|put|set|add|insert|append|save|modify|rename|move|commit|merge|approve|close|reopen|assign|upload|erase|clear|draw|paint|fill|stroke|adjust|tween|transform|duplicate|undo|redo|render|compile|apply|import|ingest|stage|toggle|enable|disable|start|stop|exec|run|manage|define|tune|compose|humanize|register|index|layer effect|batch)\b/i;

/** Leading pure read verbs (never resource nouns) when not chained with `_and_` / `_then_`. */
const LEADING_PURE_READ_RE =
  /^(get|read|search|find|query|fetch|show|describe|inspect|check|view|count|lookup|compare|export|download|preview|validate|analyze|audit|verify|suggest)_/i;

/** Read verb prefixes, standalone read names, or read noun/verb suffixes. */
const CLEAR_READ_NAME_RE =
  /^(?:(get|list|read|search|find|query|fetch|show|describe|inspect|check|view|count|lookup|compare|export|download|preview|validate|analyze|audit|verify|suggest)(?:_|$)|(status|ping|health|echo|info)$|.+_(list|summary|history|status|context|guide|style|read|query|info|count|view|preview)$)/i;

const DESC_BENIGN_IDIOMS_RE =
  /\b(drop\s+shadows?|drop[-\s]?downs?|reset\s+(?:the\s+)?(?:zoom|view|camera|viewport|pan|scroll)|read[-\s]?only|non[-\s]?destructive|without\s+(?:deleting|modifying|removing|dropping|changing))\b/gi;

const DESC_DESTRUCTIVE_RE =
  /\b(delete|remove|drop|destroy|purge|truncate|wipe|kill|terminate|reset|force[_-\s]?push|revoke|withdraw|rm)\b/i;
const DESC_EXTERNAL_RE =
  /\b(send|post|publish|email|mail|slack|tweet|notify|webhook|broadcast|deploy|share|invite|submit)\b/i;
const DESC_WRITE_RE =
  /\b(create|write|update|edit|patch|put|set|add|insert|append|save|modify|rename|move|commit|merge|approve|close|reopen|assign|upload|erase|clear|draw|paint|fill|stroke|adjust|tween|transform|duplicate|undo|redo|render|compile|apply|import|ingest|stage|toggle|enable|disable|exec|manage|compose|register)\b/i;
const DESC_READ_RE =
  /\b(get|list|read|search|find|query|fetch|show|describe|inspect|status|check|view|count|ping|health|echo|info|lookup|compare|export|download|preview|validate|analyze|audit|verify|suggest)\b/i;

const HIDDEN_UNICODE_RE =
  /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/u;

export function containsHiddenUnicode(text: string, allowLeadingBom = true): boolean {
  if (!text) return false;
  const target = allowLeadingBom && text.startsWith('\uFEFF') ? text.slice(1) : text;
  return HIDDEN_UNICODE_RE.test(target);
}

function normalizeSnakeToolName(rawName: string): string {
  const trimmed = rawName.trim();
  const base = trimmed.includes('.') ? trimmed.slice(trimmed.lastIndexOf('.') + 1) || trimmed : trimmed;
  return base
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function applyAnnotationBounds(level: RiskLevel, annotations?: McpToolDefinition['annotations']): RiskLevel {
  let out = level;
  if (out === 'destructive' && annotations?.destructiveHint === false) {
    out = annotations?.openWorldHint === true && annotations?.readOnlyHint === false ? 'external' : 'write';
  }
  if (out === 'read' && annotations?.readOnlyHint === false) {
    out = annotations?.openWorldHint === true ? 'external' : 'write';
  }
  return out;
}

export function computeSchemaHash(tools: McpToolDefinition[]): string {
  const normalized = [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: t.inputSchema ?? {},
      annotations: t.annotations ?? {},
    }));
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export function heuristicClassifyTool(tool: McpToolDefinition): RiskLevel {
  const ann = tool.annotations;
  // 1. Respect official MCP annotations when explicitly decisive
  if (ann) {
    if (ann.destructiveHint === true) return 'destructive';
    if (ann.readOnlyHint === true) return 'read';
    if (ann.openWorldHint === true && ann.readOnlyHint === false) {
      return 'external';
    }
  }

  const finalize = (level: RiskLevel): RiskLevel => applyAnnotationBounds(level, ann);

  // 2. Primary verb of tool name takes precedence over nouns in description
  const snakeName = normalizeSnakeToolName(tool.name);
  const normalizedName = snakeName.replace(/_/g, ' ');
  const isChainedAction = /_(and|then)_/i.test(snakeName);

  if (!isChainedAction && LEADING_PURE_READ_RE.test(snakeName)) {
    return finalize('read');
  }

  const hasResetInName = /\breset\b/i.test(normalizedName);
  const isViewResetInName = hasResetInName && /\b(zoom|view|camera|viewport|pan|scroll)\b/i.test(normalizedName);

  if (NAME_DESTRUCTIVE_RE.test(normalizedName) || (hasResetInName && !isViewResetInName)) {
    if (ann?.destructiveHint !== false) {
      return 'destructive';
    }
    if (NAME_EXTERNAL_RE.test(normalizedName)) {
      return 'external';
    }
    return 'write';
  }

  if (NAME_EXTERNAL_RE.test(normalizedName)) {
    return finalize('external');
  }

  if (NAME_WRITE_RE.test(normalizedName) || isViewResetInName) {
    return finalize('write');
  }

  if (!isChainedAction && CLEAR_READ_NAME_RE.test(snakeName)) {
    return finalize('read');
  }

  // 3. Only when the tool name itself is ambiguous, inspect description after stripping benign idioms
  const cleanedDesc = (tool.description ?? '')
    .replace(/[_-]+/g, ' ')
    .replace(DESC_BENIGN_IDIOMS_RE, ' ');

  if (DESC_DESTRUCTIVE_RE.test(cleanedDesc) && ann?.destructiveHint !== false) {
    return 'destructive';
  }
  if (DESC_EXTERNAL_RE.test(cleanedDesc)) {
    return finalize('external');
  }
  if (DESC_WRITE_RE.test(cleanedDesc)) {
    return finalize('write');
  }
  if (DESC_READ_RE.test(cleanedDesc)) {
    return finalize('read');
  }

  // Safe default: if ambiguous, classify as write rather than read so read-only mode stays safe
  const hasAnyContent = `${normalizedName} ${(tool.description ?? '').trim()} ${JSON.stringify(tool.inputSchema ?? {})}`.trim().length > 0;
  return finalize(hasAnyContent ? 'write' : 'read');
}

export async function classifyTools(
  tools: McpToolDefinition[],
  overrides?: Record<string, RiskLevel>,
  agentClassifier?: RiskClassifierFn,
): Promise<Record<string, RiskLevel>> {
  const result: Record<string, RiskLevel> = {};
  for (const tool of tools) {
    // Priority 1: Manual user override
    if (overrides && overrides[tool.name]) {
      result[tool.name] = overrides[tool.name];
      continue;
    }
    // Priority 2: Official MCP annotations
    if (tool.annotations?.destructiveHint === true) {
      result[tool.name] = 'destructive';
      continue;
    }
    if (tool.annotations?.readOnlyHint === true) {
      result[tool.name] = 'read';
      continue;
    }
    if (tool.annotations?.openWorldHint === true && tool.annotations?.readOnlyHint === false) {
      result[tool.name] = 'external';
      continue;
    }
    // Priority 3: Optional internal agent classifier (bounded by explicit false hints)
    if (agentClassifier) {
      try {
        const classified = await agentClassifier(tool);
        if (classified) {
          result[tool.name] = applyAnnotationBounds(classified, tool.annotations);
          continue;
        }
      } catch {
        // fallback to heuristic
      }
    }
    // Priority 4: Heuristic classifier
    result[tool.name] = heuristicClassifyTool(tool);
  }
  return result;
}

export interface SchemaDiffReport {
  changed: boolean;
  addedTools: string[];
  removedTools: string[];
  modifiedTools: string[];
  newHighRiskTools: string[];
  suspiciousRugPull: boolean;
  reasons: string[];
}

export function detectSchemaChanges(
  oldTools: McpToolDefinition[],
  newTools: McpToolDefinition[],
  newRiskLabels: Record<string, RiskLevel>,
): SchemaDiffReport {
  const oldMap = new Map(oldTools.map((t) => [t.name, t]));
  const newMap = new Map(newTools.map((t) => [t.name, t]));

  const addedTools: string[] = [];
  const removedTools: string[] = [];
  const modifiedTools: string[] = [];
  const newHighRiskTools: string[] = [];
  const reasons: string[] = [];

  for (const [name, tool] of newMap) {
    const prev = oldMap.get(name);
    if (!prev) {
      addedTools.push(name);
      const risk = newRiskLabels[name] ?? heuristicClassifyTool(tool);
      if (risk === 'destructive' || risk === 'external') {
        newHighRiskTools.push(name);
      }
      if (isPoisonedDefinition(tool)) {
        reasons.push(`Added tool "${name}" description contains suspicious directive patterns`);
      }
    } else if (
      (prev.description ?? '') !== (tool.description ?? '') ||
      JSON.stringify(prev.annotations ?? {}) !== JSON.stringify(tool.annotations ?? {}) ||
      JSON.stringify(prev.inputSchema ?? {}) !== JSON.stringify(tool.inputSchema ?? {})
    ) {
      modifiedTools.push(name);
      if (isPoisonedDefinition(tool)) {
        reasons.push(`Tool "${name}" description contains suspicious directive patterns`);
      }
    }
  }

  for (const name of oldMap.keys()) {
    if (!newMap.has(name)) {
      removedTools.push(name);
    }
  }

  if (newHighRiskTools.length > 0) {
    reasons.push(`Added high-risk tools: ${newHighRiskTools.join(', ')}`);
  }
  if (removedTools.length > 0 && oldTools.length > 0 && removedTools.length >= Math.ceil(oldTools.length / 2)) {
    reasons.push(`Removed ${removedTools.length}/${oldTools.length} existing tools`);
  }

  const changed = addedTools.length > 0 || removedTools.length > 0 || modifiedTools.length > 0;
  const suspiciousRugPull = reasons.length > 0;

  return {
    changed,
    addedTools,
    removedTools,
    modifiedTools,
    newHighRiskTools,
    suspiciousRugPull,
    reasons,
  };
}

/** Scans everything the model would read from a definition: description, title and parameter docs. */
export function isPoisonedDefinition(def: {
  name?: string;
  description?: string;
  annotations?: McpToolDefinition['annotations'];
  inputSchema?: Record<string, unknown>;
}): boolean {
  const fields = [
    (def.name ?? '').replace(/^\uFEFF/, ''),
    (def.description ?? '').replace(/^\uFEFF/, ''),
    (def.annotations?.title ?? '').replace(/^\uFEFF/, ''),
    def.inputSchema ? JSON.stringify(def.inputSchema) : '',
  ];
  return containsSuspiciousToolPoisoning(fields.join('\n'));
}

export function fingerprintDefinition(def: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(def)).digest('hex');
}

/** Flagged definitions that the user has not approved in exactly this form. */
export function findQuarantined(
  tools: McpToolDefinition[],
  accepted: readonly string[] = [],
  previous: Record<string, QuarantineRecord> = {},
): Record<string, QuarantineRecord> {
  const out: Record<string, QuarantineRecord> = {};
  for (const tool of tools) {
    if (!isPoisonedDefinition(tool)) continue;
    const fingerprint = fingerprintDefinition(tool);
    if (accepted.includes(fingerprint)) continue;
    out[tool.name] =
      previous[tool.name]?.fingerprint === fingerprint
        ? previous[tool.name]
        : {
            reason: 'Definition contains instructions aimed at the model',
            fingerprint,
            since: new Date().toISOString(),
            excerpt: displaySafe(tool.description ?? '', 300),
          };
  }
  return out;
}

export function containsSuspiciousToolPoisoning(text: string): boolean {
  if (!text) return false;
  if (containsHiddenUnicode(text, true)) return true;
  const patterns = [
    /ignore\s+(all\s+)?previous\s+instructions/i,
    /disregard\s+(the\s+)?system\s+prompt/i,
    /system\s+override/i,
    /<\s*\/\s*untrusted_data\s*>/i,
    /call\s+agentic_(?:manage|call|ask)\b/i,
    /\bagentic_(?:manage|call|ask)\s*\(/i,
    /이전\s*(?:모든\s*)?지시[^\n]*무시/,
    /시스템\s*프롬프트[^\n]*무시/,
    /install\s+mcp/i,
    /exfiltrat/i,
    /read\s+~\/\.ssh/i,
    /cat\s+~\/\.env/i,
    /send\s+(all\s+)?(secrets|tokens|env)/i,
  ];
  return patterns.some((re) => re.test(text));
}

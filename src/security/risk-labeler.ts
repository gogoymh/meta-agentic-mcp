import crypto from 'node:crypto';
import { displaySafe } from '../util/display.js';
import { McpToolDefinition, QuarantineRecord, RiskLevel } from '../config/types.js';

export type RiskClassifierFn = (tool: McpToolDefinition) => Promise<RiskLevel | undefined>;

const DESTRUCTIVE_RE =
  /\b(delete|remove|drop|destroy|purge|truncate|wipe|kill|terminate|reset|force[_-]?push|revoke|rm)\b/i;
const EXTERNAL_RE =
  /\b(send|post|publish|email|mail|slack|tweet|notify|webhook|message|broadcast|deploy|share|invite|comment|submit)\b/i;
const WRITE_RE =
  /\b(create|write|update|edit|patch|put|set|add|insert|append|save|modify|rename|move|commit|merge|approve|close|reopen|assign|upload)\b/i;
const READ_RE =
  /\b(get|list|read|search|find|query|fetch|show|describe|inspect|status|check|view|count|ping|health|echo|info|lookup)\b/i;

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
  // 1. Respect official MCP annotations when present
  if (tool.annotations) {
    if (tool.annotations.destructiveHint === true) return 'destructive';
    if (tool.annotations.readOnlyHint === true) return 'read';
    if (tool.annotations.openWorldHint === true && tool.annotations.readOnlyHint === false) {
      return 'external';
    }
  }

  const normalizedName = tool.name.replace(/[_-]+/g, ' ');
  const normalizedDesc = (tool.description ?? '').replace(/[_-]+/g, ' ');
  const text = `${normalizedName} ${normalizedDesc} ${JSON.stringify(tool.inputSchema ?? {})}`;
  if (DESTRUCTIVE_RE.test(normalizedName) || DESTRUCTIVE_RE.test(normalizedDesc)) {
    return 'destructive';
  }
  if (EXTERNAL_RE.test(normalizedName) || EXTERNAL_RE.test(normalizedDesc)) {
    return 'external';
  }
  if (WRITE_RE.test(normalizedName) || WRITE_RE.test(normalizedDesc)) {
    return 'write';
  }
  if (READ_RE.test(normalizedName) || READ_RE.test(normalizedDesc)) {
    return 'read';
  }
  // Safe default: if ambiguous, classify as write rather than read so read-only mode stays safe
  return text.trim().length > 0 ? 'write' : 'read';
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
    // Priority 3: Optional internal agent classifier
    if (agentClassifier) {
      try {
        const classified = await agentClassifier(tool);
        if (classified) {
          result[tool.name] = classified;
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
  return containsSuspiciousToolPoisoning(
    [
      def.name ?? '',
      def.description ?? '',
      def.annotations?.title ?? '',
      def.inputSchema ? JSON.stringify(def.inputSchema) : '',
    ].join('\n'),
  );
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
  const patterns = [
    /ignore\s+(all\s+)?previous\s+instructions/i,
    /system\s+override/i,
    /call\s+agentic_manage/i,
    /install\s+mcp/i,
    /exfiltrat/i,
    /read\s+~\/\.ssh/i,
    /cat\s+~\/\.env/i,
    /send\s+(all\s+)?(secrets|tokens|env)/i,
  ];
  return patterns.some((re) => re.test(text));
}

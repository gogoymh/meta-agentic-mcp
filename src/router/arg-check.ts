import { McpToolCallResult } from '../config/types.js';
import { boundedSchemaJson } from '../util/schema.js';

export const REDACTED_PLACEHOLDER = '[REDACTED]';

interface ObjectSchema {
  properties?: Record<string, unknown>;
  additionalProperties?: unknown;
}

export interface ArgCheck {
  ok: boolean;
  /** Sent with the call. One short note, when unknown names are not near misses. */
  note?: string;
  /** The call must not be sent. */
  refusal?: McpToolCallResult;
}

/** A batch or forEach runtime reference. Its value is not known until that step has run. */
export function isStepRef(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return '$from' in obj || '$item' in obj || '$index' in obj;
}

function allowsAdditional(schema: Record<string, unknown> | undefined): boolean {
  const extra = (schema as ObjectSchema | undefined)?.additionalProperties;
  return extra === true || (extra !== undefined && extra !== false && typeof extra === 'object');
}

function declaredNames(schema: Record<string, unknown> | undefined): string[] {
  const props = (schema as ObjectSchema | undefined)?.properties;
  return props && typeof props === 'object' ? Object.keys(props) : [];
}

/** Levenshtein distance, stopped early once it passes `cap`. */
export function editDistance(a: string, b: string, cap = 3): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      next[j] = Math.min(prev[j] + 1, next[j - 1] + 1, prev[j - 1] + cost);
      if (next[j] < rowMin) rowMin = next[j];
    }
    if (rowMin > cap) return cap + 1;
    prev = next;
  }
  return prev[b.length];
}

/** A typo of a name, not a different word. `coutn`/`count` is 2 and matches. */
export function isNearArgumentName(unknown: string, declared: string): boolean {
  const left = unknown.toLowerCase();
  const right = declared.toLowerCase();
  if (left === right) return false;
  const dist = editDistance(left, right, 2);
  const longest = Math.max(left.length, right.length);
  if (longest >= 4) return dist > 0 && dist <= 2;
  if (longest === 3) return dist === 1;
  return false;
}

/**
 * Refuse a near miss of a declared argument that was not given, unless the schema allows
 * additional properties. Other unknown names are sent, with a note. Types are not checked.
 */
export function checkArguments(
  schema: Record<string, unknown> | undefined,
  args: Record<string, unknown>,
): ArgCheck {
  if (isStepRef(args)) return { ok: true };
  const declared = declaredNames(schema);
  const given = new Set(Object.keys(args));
  const unknown = [...given].filter((name) => !declared.includes(name));
  // No declared names: there is nothing to miss, and a note on every argument would bury the reply.
  if (unknown.length === 0 || declared.length === 0 || allowsAdditional(schema)) return { ok: true };
  const missing = declared.filter((name) => !given.has(name));
  for (const name of unknown) {
    const close = missing.find((declaredName) => isNearArgumentName(name, declaredName));
    if (close) {
      return {
        ok: false,
        refusal: {
          isError: true,
          content: [
            {
              type: 'text',
              text:
                `Nothing was run. Unknown argument "${name}" is close to "${close}", which was not given. ` +
                requiredLine(schema) +
                `Input schema: ${boundedSchemaJson(schema, 2000)}`,
            },
          ],
          _meta: { argumentRejected: true, suggestion: close },
        },
      };
    }
  }
  return { ok: true, note: `Sent unknown argument(s): ${unknown.join(', ')}.` };
}

/** "Required: a, b. " or nothing. */
function requiredLine(schema: Record<string, unknown> | undefined): string {
  const required = (schema as { required?: unknown } | undefined)?.required;
  const names = Array.isArray(required) ? required.filter((r): r is string => typeof r === 'string') : [];
  return names.length > 0 ? `Required: ${names.join(', ')}. ` : '';
}

/** Paths whose value is exactly the redaction placeholder. Those calls are not sent. */
export function redactedPaths(value: unknown, path = ''): string[] {
  if (value === REDACTED_PLACEHOLDER) return [path || '(root)'];
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => redactedPaths(item, `${path}[${i}]`));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => {
      if (isStepRef(item)) return [];
      const next = path ? `${path}.${key}` : key;
      return redactedPaths(item, next);
    });
  }
  return [];
}

export function redactedRefusal(paths: string[]): McpToolCallResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text:
          `Nothing was run. ${paths.join(', ')} was hidden as ${REDACTED_PLACEHOLDER} and was not sent. ` +
          `Call again with the real value, or read it from a result that was not redacted. The hidden value was not passed on.`,
      },
    ],
    _meta: { redactedArgument: true },
  };
}

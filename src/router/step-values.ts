/**
 * What a remembered call returned, reduced to the values a later call may have taken from it. Kept
 * in memory only, and only as masking left them; a macro gets the path, never the value.
 */
import { McpToolCallResult } from '../config/types.js';
import { REDACTED_PLACEHOLDER } from './arg-check.js';
import { pathOf } from './redaction.js';
import { joinText, jsonOf } from './results.js';

const MAX_LEAVES = 100;
const MAX_VALUE_CHARS = 200;
/** Shorter values ("ok", 12, "3.5") are equal by chance too often. */
const MIN_VALUE_CHARS = 6;
const MAX_VISITED = 20_000;

export type Leaf = string | number;
/** JSON path -> value, the shortest paths first. The path "" is a reply that is plain text. */
export type StepValues = Map<string, Leaf>;

/** True for values that two calls do not share by accident. */
export function isLinkable(value: unknown): value is Leaf {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  const text = String(value);
  return text.length >= MIN_VALUE_CHARS && text.length <= MAX_VALUE_CHARS && !text.includes(REDACTED_PLACEHOLDER);
}

export function stepValues(masked: McpToolCallResult): StepValues {
  const values: StepValues = new Map();
  const root = jsonOf(masked);
  if (!root) {
    const text = joinText(masked);
    if (isLinkable(text)) values.set('', text);
    return values;
  }
  // Level by level, so that the limit keeps the shortest paths.
  const queue: Array<{ value: unknown; path: string }> = [{ value: root, path: '' }];
  for (let i = 0; i < queue.length && values.size < MAX_LEAVES; i++) {
    const { value, path } = queue[i];
    if (isLinkable(value)) values.set(path, value);
    if (!value || typeof value !== 'object') continue;
    const children = Array.isArray(value) ? value.map((v, k): [number, unknown] => [k, v]) : Object.entries(value);
    for (const [key, child] of children) {
      if (queue.length >= MAX_VISITED) break;
      queue.push({ value: child, path: pathOf(path, key) });
    }
  }
  return values;
}

/** Memory the values take: strings are two bytes a character at most. */
export function sizeOfValues(values: StepValues): number {
  let bytes = 0;
  for (const [path, value] of values) bytes += 2 * (path.length + String(value).length);
  return bytes;
}

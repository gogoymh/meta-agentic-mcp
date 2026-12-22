/** `until` of agentic_call: repeat a read tool until its result meets a condition. */
import { getPath } from '../util/json-path.js';
import type { StepRules } from './batch.js';

const DEFAULT_INTERVAL_MS = 2_000;
const MIN_INTERVAL_MS = 500;
const DEFAULT_TIMEOUT_MS = 2 * 60_000;
const MAX_TIMEOUT_MS = 10 * 60_000;
const RULES = ['equals', 'notEquals', 'in', 'exists'];
const KEYS = new Set(['path', ...RULES, 'intervalMs', 'timeoutMs']);

export interface UntilSpec {
  path?: string;
  rules: StepRules;
  intervalMs: number;
  timeoutMs: number;
}

/** Throws with a message the agent can act on. Durations out of range are moved to the nearest limit. */
export function parseUntil(raw: unknown): UntilSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('`until` must be an object such as {"path": "status", "equals": "done"}.');
  }
  const u = raw as Record<string, unknown>;
  const unknown = Object.keys(u).find((key) => !KEYS.has(key));
  if (unknown !== undefined) throw new Error(`\`until\` has unknown property "${unknown.slice(0, 80)}".`);
  if (!RULES.some((key) => Object.hasOwn(u, key))) throw new Error('`until` needs one of equals, notEquals, in or exists.');
  if (u.path !== undefined) {
    if (typeof u.path !== 'string') throw new Error('`until.path` must be a string.');
    getPath({}, u.path); // names the character it cannot read
  }
  if (u.exists !== undefined && typeof u.exists !== 'boolean') throw new Error('`until.exists` must be a boolean.');
  if (u.in !== undefined && !(Array.isArray(u.in) && u.in.length > 0)) throw new Error('`until.in` must be a list of values.');
  const duration = (key: 'intervalMs' | 'timeoutMs', fallback: number): number => {
    const value = u[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`\`until.${key}\` must be a positive number.`);
    return value;
  };
  return {
    ...(u.path ? { path: u.path as string } : {}),
    rules: Object.fromEntries(RULES.filter((key) => u[key] !== undefined).map((key) => [key, u[key]])),
    intervalMs: Math.max(MIN_INTERVAL_MS, duration('intervalMs', DEFAULT_INTERVAL_MS)),
    timeoutMs: Math.min(MAX_TIMEOUT_MS, duration('timeoutMs', DEFAULT_TIMEOUT_MS)),
  };
}

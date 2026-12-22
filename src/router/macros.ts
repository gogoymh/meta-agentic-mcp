import { isDeepStrictEqual } from 'node:util';
import { FeatureShortcutMemory, MacroDefinition } from '../config/types.js';
import type { AuditLogEntry } from '../config/types.js';
import { parseBatch } from './batch.js';

const PARAM_NAME = /^[\p{L}_][\p{L}\p{N}_-]{0,63}$/u;
/** `{name}` in a template; `{{` and `}}` stand for the braces themselves. */
const TEMPLATE_PART = /\{\{|\}\}|\{([^{}]*)\}/g;

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const only = (v: Record<string, unknown>, key: string): string | undefined =>
  Object.keys(v).length === 1 && typeof v[key] === 'string' ? (v[key] as string) : undefined;

/** Rewrites every value bottom-up; `replace` returns undefined to leave a value as it is. */
function rewrite(value: unknown, replace: (v: unknown) => { value: unknown } | undefined): unknown {
  if (isObject(value)) {
    // Preserve step-reference and loop-placeholder directives while allowing parameters in value slots.
    if (typeof value.$from === 'string' || typeof value.$from === 'number') {
      const out: Record<string, unknown> = { ...value };
      if (Object.hasOwn(out, 'default')) out.default = rewrite(out.default, replace);
      if (Object.hasOwn(out, 'equals')) out.equals = rewrite(out.equals, replace);
      if (Object.hasOwn(out, 'notEquals')) out.notEquals = rewrite(out.notEquals, replace);
      return out;
    }
    if (Object.hasOwn(value, '$item')) {
      const out: Record<string, unknown> = { ...value };
      if (Object.hasOwn(out, 'default')) out.default = rewrite(out.default, replace);
      return out;
    }
    if (Object.hasOwn(value, '$index')) {
      return value;
    }
  }
  const replaced = replace(value);
  if (replaced) return replaced.value;
  if (Array.isArray(value)) return value.map((v) => rewrite(v, replace));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v, replace)]));
}

function placeholders(calls: unknown): Set<string> {
  const names = new Set<string>();
  rewrite(calls, (v) => {
    if (!isObject(v)) return undefined;
    const param = only(v, '$param');
    const template = only(v, '$template');
    if (param !== undefined) names.add(param);
    for (const m of template?.matchAll(TEMPLATE_PART) ?? []) if (m[1] !== undefined) names.add(m[1]);
    return param !== undefined || template !== undefined ? { value: v } : undefined;
  });
  return names;
}

/** Turns the places where a past call used a value into parameters. */
function parameterize(calls: unknown, replace: Record<string, unknown>): unknown {
  const found = new Set<string>();
  // The longest value first, so that "take-12" is not cut up by a parameter for "take".
  const entries = Object.entries(replace).sort(([, a], [, b]) => String(b).length - String(a).length);
  const result = rewrite(calls, (v) => {
    // Already a parameter: its name is not a value to look for.
    if (isObject(v) && (only(v, '$param') !== undefined || only(v, '$template') !== undefined)) return { value: v };
    const same = entries.find(([, value]) => isDeepStrictEqual(value, v));
    if (same) {
      found.add(same[0]);
      return { value: { $param: same[0] } };
    }
    if (typeof v !== 'string') return undefined;
    let parts: Array<string | { name: string }> = [v];
    for (const [name, value] of entries) {
      if (typeof value !== 'string' || value === '') continue;
      parts = parts.flatMap((part) =>
        typeof part !== 'string'
          ? [part]
          : part.split(value).flatMap((text, i) => (i === 0 ? [text] : [{ name }, text])),
      );
    }
    if (parts.length === 1) return undefined;
    for (const part of parts) if (typeof part !== 'string') found.add(part.name);
    const template = parts
      .map((part) => (typeof part === 'string' ? part.replace(/[{}]/g, '$&$&') : `{${part.name}}`))
      .join('');
    return { value: { $template: template } };
  });
  const unused = Object.keys(replace).filter((name) => !found.has(name));
  if (unused.length > 0) throw new Error(`No step used the value given for: ${unused.join(', ')}.`);
  return result;
}

/**
 * Checks and builds a macro from `calls`, or from the batch this session ran last. Throws with the
 * reason when the steps, references or parameters do not fit together.
 */
export function buildMacro(args: Record<string, unknown>, lastBatch?: Record<string, unknown>): MacroDefinition {
  const fromLast = args.fromLast === true;
  if (fromLast && !lastBatch) throw new Error('This session has not run a batch (agentic_call with `calls`) yet.');
  const source = fromLast ? { ...lastBatch, ...pick(args, ['mode', 'concurrency', 'stopOnError']) } : args;
  if (!Array.isArray(source.calls)) throw new Error('`calls` must be an array of steps.');
  let calls: unknown = structuredClone(source.calls);
  if (args.replace !== undefined) {
    if (!isObject(args.replace)) throw new Error('`replace` must be an object such as {"name": "value used in the calls"}.');
    calls = (calls as unknown[]).map((c) =>
      isObject(c) ? { ...c, arguments: parameterizeArguments(c.arguments) } : c,
    );
    calls = parameterizeSteps(calls as unknown[], args.replace);
  }
  parseBatch({ ...source, calls }); // the same rules as for running it
  if (
    (calls as Array<Record<string, unknown>>).some(
      (c) => placeholders({ ...c, arguments: undefined, when: undefined }).size > 0,
    )
  ) {
    throw new Error('Parameters can only be used inside `arguments` or `when`.');
  }
  const used = placeholders(calls);
  const declared = args.parameters === undefined ? {} : args.parameters;
  if (!isObject(declared)) throw new Error('`parameters` must be an object such as {"name": {"description": "..."}}.');
  const bad = [...used, ...Object.keys(declared)].find((name) => !PARAM_NAME.test(name));
  if (bad !== undefined) throw new Error(`"${bad.slice(0, 80)}" is not a usable parameter name.`);
  const idle = Object.keys(declared).filter((name) => !used.has(name));
  if (idle.length > 0) throw new Error(`No step uses the parameter(s): ${idle.join(', ')}.`);
  return {
    calls: calls as MacroDefinition['calls'],
    ...(pick(source, ['mode', 'concurrency', 'stopOnError']) as Partial<MacroDefinition>),
    parameters: Object.fromEntries(
      [...used].map((name) => {
        const spec = declared[name];
        if (!isObject(spec)) return [name, typeof spec === 'string' ? { description: spec } : {}];
        return [name, pick(spec, ['description', 'default']) as MacroDefinition['parameters'][string]];
      }),
    ),
  };
}

/** Some models send `arguments` as JSON text; values inside it must be found too. */
function parameterizeArguments(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function parameterizeSteps(calls: unknown[], replace: Record<string, unknown>): unknown[] {
  const replaced = parameterize(
    calls.map((c) => (isObject(c) ? { arguments: c.arguments, when: c.when } : undefined)),
    replace,
  ) as Array<{ arguments?: unknown; when?: unknown } | undefined>;
  return calls.map((c, i) =>
    isObject(c)
      ? {
          ...c,
          ...(c.arguments === undefined ? {} : { arguments: replaced[i]?.arguments }),
          ...(c.when === undefined ? {} : { when: replaced[i]?.when }),
        }
      : c,
  );
}

function pick(source: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((k) => source[k] !== undefined).map((k) => [k, source[k]]));
}

/** "name, start = 0, take (required)" */
export function describeParameters(macro: MacroDefinition): string {
  const list = Object.entries(macro.parameters).map(([name, spec]) =>
    'default' in spec ? `${name} = ${JSON.stringify(spec.default)}` : `${name} (required)`,
  );
  return list.length > 0 ? list.join(', ') : 'none';
}

/** Fills in the parameters. Throws before anything runs when they do not match. */
export function expandMacro(name: string, macro: MacroDefinition, values: Record<string, unknown>): Record<string, unknown> {
  const missing = Object.entries(macro.parameters)
    .filter(([param, spec]) => values[param] === undefined && !('default' in spec))
    .map(([param]) => param);
  const unknown = Object.keys(values).filter((param) => !Object.hasOwn(macro.parameters, param));
  if (missing.length > 0 || unknown.length > 0) {
    throw new Error(
      [
        `Macro "${name}" was not started.`,
        missing.length > 0 ? `Missing: ${missing.join(', ')}.` : '',
        unknown.length > 0 ? `Unknown: ${unknown.join(', ')}.` : '',
        `Parameters: ${describeParameters(macro)}.`,
      ]
        .filter(Boolean)
        .join(' '),
    );
  }
  // Only a missing value takes the default: an explicit null is a value too.
  const valueOf = (param: string) => (values[param] !== undefined ? values[param] : macro.parameters[param]?.default);
  const calls = rewrite(macro.calls, (v) => {
    if (!isObject(v)) return undefined;
    const param = only(v, '$param');
    if (param !== undefined) return { value: structuredClone(valueOf(param)) };
    const template = only(v, '$template');
    if (template === undefined) return undefined;
    return {
      value: template.replace(TEMPLATE_PART, (part, name?: string) => {
        if (name === undefined) return part[0];
        const value = valueOf(name);
        return typeof value === 'string' ? value : JSON.stringify(value);
      }),
    };
  });
  return { ...macro, parameters: undefined, calls };
}

const MIN_REPEATS = 3;
const MAX_PATTERN = 20;
const MAX_CALLS_READ = 2_000;

/** Terminal calls further apart than this belong to different pieces of work. */
const CLI_GAP_MS = 10 * 60_000;

type CallRecord = Pick<AuditLogEntry, 'event' | 'sessionId' | 'cwd' | 'mcpName' | 'toolName' | 'durationMs' | 'details'> & {
  status?: AuditLogEntry['status'];
  timestamp?: string;
};

/**
 * Which calls belong together when looking for sequences: those of a session or, for the terminal
 * command, which opens a session per call, those made in one folder without a long pause. For
 * learning only; results and approvals keep their session. Ask in the order the calls were made.
 */
export function createCallGrouping(): (call: { sessionId?: string; cli: boolean; cwd?: string; startedAt: number; endedAt: number }) => string {
  const folders = new Map<string, { n: number; endedAt: number }>();
  return ({ sessionId, cli, cwd, startedAt, endedAt }) => {
    if (!cli) return sessionId ?? '';
    const key = `cli:${cwd ?? ''}`;
    const last = folders.get(key);
    const n = last === undefined ? 0 : startedAt - last.endedAt > CLI_GAP_MS ? last.n + 1 : last.n;
    folders.set(key, { n, endedAt: Math.max(endedAt, last?.endedAt ?? 0) });
    return `${key}#${n}`;
  };
}

/**
 * Finds the sequence of tools that was called one by one again and again. The same tool several
 * times in a row counts once, so runs with a different number of edits still match.
 */
export function findRepeatedSequence(
  entries: CallRecord[],
  shortcuts: FeatureShortcutMemory[] = [],
): { tools: string[]; times: number } | undefined {
  const perSession = new Map<string, string[]>();
  const groupOf = createCallGrouping();
  for (const e of entries.filter((x) => x.event === 'tool_call' && (x.status ?? 'ok') === 'ok' && x.mcpName && x.toolName && !x.details?.macro).slice(-MAX_CALLS_READ)) {
    const endedAt = Date.parse(e.timestamp ?? '') || 0;
    const group = groupOf({ sessionId: e.sessionId, cli: e.details?.cli === true, cwd: e.cwd, startedAt: endedAt - (e.durationMs ?? 0), endedAt });
    const list = perSession.get(group) ?? [];
    perSession.set(group, list);
    const tool = `${e.mcpName}.${e.toolName}`;
    if (list.at(-1) !== tool) list.push(tool);
  }
  // Twice in a row, so that a part that runs from the end of one round into the next is known too.
  const saved = shortcuts.flatMap((s) => (s.macro ? [`\n${signature(s.macro)}\n${signature(s.macro)}\n`] : []));
  let best: { tools: string[]; times: number; score: number } | undefined;
  for (let size = 2; size <= MAX_PATTERN; size++) {
    const counts = new Map<string, { tools: string[]; times: number }>();
    for (const list of perSession.values()) {
      const nextFree = new Map<string, number>();
      for (let i = 0; i + size <= list.length; i++) {
        const tools = list.slice(i, i + size);
        const key = tools.join('\n');
        if ((nextFree.get(key) ?? 0) > i) continue; // overlaps the previous hit
        nextFree.set(key, i + size);
        const entry = counts.get(key) ?? { tools, times: 0 };
        entry.times += 1;
        counts.set(key, entry);
      }
    }
    for (const [key, { tools, times }] of counts) {
      if (times < MIN_REPEATS || saved.some((s) => s.includes(`\n${key}\n`))) continue;
      const score = size * times;
      if (!best || score > best.score) best = { tools, times, score };
    }
  }
  return best && { tools: best.tools, times: best.times };
}

function signature(macro: MacroDefinition): string {
  const tools = macro.calls.map((c) => `${String(c.mcp)}.${String(c.tool)}`);
  return tools.filter((tool, i) => tool !== tools[i - 1]).join('\n');
}

import { isDeepStrictEqual } from 'node:util';
import { FeatureShortcutMemory, MacroDefinition } from '../config/types.js';
import { buildMacro, findRepeatedSequence } from './macros.js';
import { isLinkable, Leaf, sizeOfValues, StepValues } from './step-values.js';

export const AUTO_MACRO_PREFIX = 'auto:';
export const MAX_AUTO_MACROS = 20;
/** Direct calls kept in memory to learn from. Arguments never leave the process. */
const MAX_RECENT = 400;
/** All values of past results together. The oldest go first; their calls stay. */
const MAX_VALUE_BYTES = 2 * 1024 * 1024;
const PARAM_NAME = /^[\p{L}_][\p{L}\p{N}_-]{0,63}$/u;

export interface RecentCall {
  /** The session, or the group of terminal calls it belongs to. */
  sessionId: string;
  mcp: string;
  tool: string;
  arguments: Record<string, unknown>;
  until?: unknown;
  /** What later calls may have taken from its result. */
  values?: StepValues;
}

export const isAutoMacro = (s: Pick<FeatureShortcutMemory, 'name' | 'macro'>): boolean =>
  Boolean(s.macro) && s.name.startsWith(AUTO_MACRO_PREFIX);

/** The last successful direct calls, oldest first. */
export class RecentCalls {
  private readonly calls: RecentCall[] = [];
  private bytes = 0;

  public push(call: RecentCall): void {
    this.calls.push(call);
    if (call.values) this.bytes += sizeOfValues(call.values);
    while (this.calls.length > MAX_RECENT) this.dropValues(this.calls.shift()!);
    for (let i = 0; this.bytes > MAX_VALUE_BYTES && i < this.calls.length; i++) this.dropValues(this.calls[i]);
  }

  private dropValues(call: RecentCall): void {
    if (call.values) this.bytes -= sizeOfValues(call.values);
    delete call.values;
  }

  public valueBytes(): number {
    return this.bytes;
  }

  public list(): RecentCall[] {
    return this.calls;
  }
}

type Run = { tool: string; calls: RecentCall[] };

/** Each session's calls, the same tool several times in a row folded into one run. */
function runsPerSession(recent: RecentCall[]): Run[][] {
  const out = new Map<string, Run[]>();
  for (const call of recent) {
    const runs = out.get(call.sessionId) ?? [];
    out.set(call.sessionId, runs);
    const tool = `${call.mcp}.${call.tool}`;
    const last = runs.at(-1);
    if (last?.tool === tool) last.calls.push(call);
    else runs.push({ tool, calls: [call] });
  }
  return [...out.values()];
}

/** Every run of the sequence, with the tool that came right after it (none at the end of a session). */
function occurrencesWithNext(recent: RecentCall[], tools: string[]): Array<{ runs: Run[]; next?: string }> {
  const found: Array<{ runs: Run[]; next?: string }> = [];
  for (const runs of runsPerSession(recent)) {
    for (let i = 0; i + tools.length <= runs.length; i++) {
      if (tools.every((tool, j) => runs[i + j].tool === tool)) {
        found.push({ runs: runs.slice(i, i + tools.length), next: runs[i + tools.length]?.tool });
        i += tools.length - 1;
      }
    }
  }
  return found;
}

function occurrences(recent: RecentCall[], tools: string[]): Run[][] {
  return occurrencesWithNext(recent, tools).map((o) => o.runs);
}

function paramName(key: string, taken: Set<string>): string {
  let base = key.replace(/[^\p{L}\p{N}_-]/gu, '_');
  if (!PARAM_NAME.test(base)) base = `p_${base}`.slice(0, 60);
  if (!PARAM_NAME.test(base)) base = 'value';
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
  taken.add(name);
  return name;
}

const at = (value: unknown, keys: string[]): unknown =>
  keys.reduce<unknown>((v, key) => (v && typeof v === 'object' && Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined), value);

/** Number of keys; a quoted key such as `["a.b"]` is one. */
const depthOf = (path: string): number => path.replace(/\["(?:[^"\\]|\\.)*"\]/g, '[k').replace(/^\[/, '').split(/[.[]/).length;

/**
 * Finds the earlier step whose result held an argument in every remembered run, at the same path.
 * It must have held different values: one that never changes proves nothing.
 */
class StepLinks {
  /** Run and position in it of each step, in the order they run. */
  private readonly steps: Array<[number, number]>;

  constructor(private readonly found: Run[][]) {
    this.steps = found.at(-1)!.flatMap((run, r) => run.calls.map((_, k): [number, number] => [r, k]));
  }

  /** `value` with every changing part replaced by a reference, or undefined when a part has no source. */
  public resolve(r: number, k: number, keys: string[]): { value: unknown } | undefined {
    const own = at(this.found.at(-1)![r].calls[k].arguments, keys);
    const inRuns = this.found.flatMap((occ) => (occ[r].calls[k] ? [{ occ, value: at(occ[r].calls[k].arguments, keys) }] : []));
    if (inRuns.every((o) => isDeepStrictEqual(o.value, own))) return { value: own };
    if (own && typeof own === 'object') {
      const parts = Object.keys(own).map((key) => [key, this.resolve(r, k, [...keys, key])] as const);
      if (parts.some(([, part]) => part === undefined)) return undefined;
      // Other keys or another length: the parts alone do not tell the whole change.
      const shape = JSON.stringify(Object.keys(own));
      if (inRuns.some((o) => !o.value || typeof o.value !== 'object' || JSON.stringify(Object.keys(o.value)) !== shape)) return undefined;
      const values = parts.map(([key, part]) => [key, part!.value] as const);
      return { value: Array.isArray(own) ? values.map(([, v]) => v) : Object.fromEntries(values) };
    }
    if (!inRuns.every((o) => isLinkable(o.value))) return undefined;
    const target = this.steps.findIndex(([sr, sk]) => sr === r && sk === k);
    for (let source = target - 1; source >= 0; source--) {
      const [sr, sk] = this.steps[source];
      const paths = [...(this.found.at(-1)![sr].calls[sk].values ?? new Map<string, Leaf>()).keys()].filter((path) =>
        inRuns.every((o) => o.occ[sr].calls[sk]?.values?.get(path) === o.value),
      );
      if (paths.length === 0) continue;
      const [path] = paths.sort((a, b) => depthOf(a) - depthOf(b) || a.length - b.length);
      return { value: { $from: String(source + 1), ...(path ? { path } : {}) } };
    }
    return undefined;
  }
}

/**
 * The macro for a sequence that keeps coming back: the calls of its last run. An argument that was
 * different between the runs refers to the earlier step it came from, or else is a required parameter. Undefined when fewer
 * than two runs are still in memory, as there is then no telling what changes.
 */
export function buildAutoMacro(
  tools: string[],
  recent: RecentCall[],
): { baseName: string; macro: MacroDefinition } | undefined {
  const found = occurrences(recent, tools);
  if (found.length < 2) return undefined;
  const template = found.at(-1)!;
  const others = found.slice(0, -1);
  const links = new StepLinks(found);
  const candidates: Array<{ key: string; value: unknown }> = [];
  // Replaced where they stand: `true` is also the value of many arguments that did not change.
  const placed: Array<{ r: number; k: number; key: string; value: unknown }> = [];
  const booleans: Array<{ r: number; k: number; key: string; history: string }> = [];
  template.forEach((run, r) =>
    run.calls.forEach((call, k) => {
      for (const [key, value] of Object.entries(call.arguments)) {
        const varies = others.some((occ) => {
          const peer = occ[r].calls[k] ?? occ[r].calls.at(-1)!;
          return !isDeepStrictEqual(peer.arguments[key], value);
        });
        if (!varies || value === undefined || value === null || value === '') continue;
        if (typeof value === 'boolean') {
          const history = JSON.stringify(found.map((occ) => (occ[r].calls[k] ?? occ[r].calls.at(-1)!).arguments[key] ?? null));
          booleans.push({ r, k, key, history });
          continue;
        }
        const link = links.resolve(r, k, [key]);
        if (link && !isDeepStrictEqual(link.value, value)) {
          placed.push({ r, k, key, value: link.value });
          continue;
        }
        if (!candidates.some((c) => isDeepStrictEqual(c.value, value))) candidates.push({ key, value });
      }
    }),
  );
  // "demo/track-1" changes because "demo" does: one parameter is enough.
  const kept = candidates.filter(
    (c) =>
      typeof c.value !== 'string' ||
      !candidates.some((o) => o !== c && typeof o.value === 'string' && (c.value as string).includes(o.value)),
  );
  const taken = new Set<string>();
  const replace = Object.fromEntries(kept.map((c) => [paramName(c.key, taken), c.value]));
  // The same switch passed to several steps, changed together in every run, is one parameter.
  const switches = new Map<string, string>();
  for (const { r, k, key, history } of booleans) {
    const id = `${key}\n${history}`;
    if (!switches.has(id)) switches.set(id, paramName(key, taken));
    placed.push({ r, k, key, value: { $param: switches.get(id)! } });
  }
  const calls = template.flatMap((run, r) =>
    run.calls.map((call, k) => ({
      mcp: call.mcp,
      tool: call.tool,
      arguments: {
        ...structuredClone(call.arguments),
        ...Object.fromEntries(placed.filter((p) => p.r === r && p.k === k).map((p) => [p.key, p.value])),
      },
      ...(call.until === undefined ? {} : { until: structuredClone(call.until) }),
    })),
  );
  const last = calls.at(-1)!;
  try {
    const macro = buildMacro({ calls, mode: 'sequential', ...(kept.length > 0 ? { replace } : {}) });
    return { baseName: `${AUTO_MACRO_PREFIX}${last.mcp}-${last.tool}`, macro };
  } catch {
    return undefined;
  }
}

/** Tool sequence of a macro, folded like the detector folds calls: one tool per line. */
export function macroSignature(macro: MacroDefinition): string {
  const tools = macro.calls.map((c) => `${String(c.mcp)}.${String(c.tool)}`);
  return tools.filter((tool, i) => tool !== tools[i - 1]).join('\n');
}

/**
 * The repeated sequence that the call just made completed, when it is not saved yet.
 * Uses the same detector as the status suggestion, on the calls kept in memory.
 */
export function completedSequence(
  recent: RecentCall[],
  shortcuts: FeatureShortcutMemory[],
  justCalled: string,
): { tools: string[]; times: number } | undefined {
  const found = findRepeatedSequence(
    recent.map((c) => ({ event: 'tool_call' as const, sessionId: c.sessionId, mcpName: c.mcp, toolName: c.tool })),
    shortcuts,
  );
  if (!found || found.tools.at(-1) !== justCalled) return undefined;
  // Every earlier run went on with the same tool: this one is only part of the sequence so far.
  const earlier = occurrencesWithNext(recent, found.tools).slice(0, -1);
  const next = earlier[0]?.next;
  if (next !== undefined && next !== found.tools[0] && earlier.every((o) => o.next === next)) return undefined;
  return found;
}

/** A free name: the base, or the base with a number when another macro already has it. */
export function freeAutoName(baseName: string, taken: (name: string) => FeatureShortcutMemory | undefined): string {
  let name = baseName;
  for (let n = 2; taken(name); n++) name = `${baseName}-${n}`;
  return name;
}

/** The auto macro to drop so that a new one fits: the one used least recently. */
export function autoMacroToEvict(shortcuts: FeatureShortcutMemory[]): string | undefined {
  const autos = shortcuts.filter(isAutoMacro);
  if (autos.length < MAX_AUTO_MACROS) return undefined;
  return autos.sort((a, b) => (a.lastUsedAt ?? a.createdAt).localeCompare(b.lastUsedAt ?? b.createdAt))[0]?.name;
}

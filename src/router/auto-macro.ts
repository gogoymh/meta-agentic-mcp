import { isDeepStrictEqual } from 'node:util';
import { FeatureShortcutMemory, MacroDefinition } from '../config/types.js';
import { buildMacro, findRepeatedSequence } from './macros.js';

export const AUTO_MACRO_PREFIX = 'auto:';
export const MAX_AUTO_MACROS = 20;
/** Direct calls kept in memory to learn from. Arguments never leave the process. */
const MAX_RECENT = 400;
const PARAM_NAME = /^[\p{L}_][\p{L}\p{N}_-]{0,63}$/u;

export interface RecentCall {
  sessionId: string;
  mcp: string;
  tool: string;
  arguments: Record<string, unknown>;
}

export const isAutoMacro = (s: Pick<FeatureShortcutMemory, 'name' | 'macro'>): boolean =>
  Boolean(s.macro) && s.name.startsWith(AUTO_MACRO_PREFIX);

/** The last successful direct calls, oldest first. */
export class RecentCalls {
  private readonly calls: RecentCall[] = [];

  public push(call: RecentCall): void {
    this.calls.push(call);
    if (this.calls.length > MAX_RECENT) this.calls.splice(0, this.calls.length - MAX_RECENT);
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

/**
 * The macro for a sequence that keeps coming back: the calls of its last run, with every argument
 * that was different between the runs turned into a required parameter. Undefined when fewer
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
  const candidates: Array<{ key: string; value: unknown }> = [];
  template.forEach((run, r) =>
    run.calls.forEach((call, k) => {
      for (const [key, value] of Object.entries(call.arguments)) {
        const varies = others.some((occ) => {
          const peer = occ[r].calls[k] ?? occ[r].calls.at(-1)!;
          return !isDeepStrictEqual(peer.arguments[key], value);
        });
        if (!varies || value === undefined || value === null || value === '' || typeof value === 'boolean') continue;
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
  const calls = template.flatMap((run) =>
    run.calls.map((call) => ({ mcp: call.mcp, tool: call.tool, arguments: structuredClone(call.arguments) })),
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

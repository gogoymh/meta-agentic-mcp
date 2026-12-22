import type { Redaction } from './redaction.js';
import { isDeepStrictEqual } from 'node:util';
import { McpContentBlock, McpToolCallResult } from '../config/types.js';
import type { ProgressUpdate } from '../mcp/client-interface.js';
import { getPath } from '../util/json-path.js';
import { parseUntil } from './until.js';
import { beginning, joinText, parseMaxChars, parseSelect, readHint, selectReply, tryParse } from './results.js';

export const MAX_BATCH_STEPS = 50;
export const MAX_FOREACH_ITEMS = 20;
const DEFAULT_CONCURRENCY = 8;
const MAX_CONCURRENCY = 16;
const REF_KEY = '$from';
const ITEM_KEY = '$item';
const INDEX_KEY = '$index';

/** What a value of a result is compared with, in `when` and `until`. All given rules must hold. */
export interface StepRules {
  exists?: boolean;
  nonEmpty?: boolean;
  equals?: unknown;
  notEquals?: unknown;
  /** Only `until` takes it. */
  in?: unknown[];
}

export interface BatchCondition extends StepRules {
  $from: string;
  path?: string;
}

export interface BatchForEach {
  $from: string;
  path?: string;
  limit?: number;
}

export interface BatchStep {
  id: string;
  mcp?: string;
  tool?: string;
  memory?: string;
  resource?: string;
  prompt?: string;
  arguments: Record<string, unknown>;
  when?: BatchCondition;
  forEach?: BatchForEach;
  /** Show only these JSON paths of the result. Later steps still see all of it. */
  select?: string[];
  maxChars?: number;
  /** Passed to the call: download the file its result describes. */
  saveFile?: unknown;
  /** Passed to the call: repeat it until its result meets this condition. */
  until?: unknown;
}

export interface BatchPlan {
  steps: BatchStep[];
  mode: 'parallel' | 'sequential';
  concurrency: number;
  stopOnError: boolean;
}

interface StepReport {
  id: string;
  target: string;
  status: 'ok' | 'error' | 'skipped';
  durationMs: number;
  text?: string;
  structuredContent?: unknown;
  error?: string;
  reason?: string;
  truncatedItems?: number;
  preview?: unknown;
  truncated?: { result: string; totalChars: number };
}

/** How results are shortened for the reply. */
export interface BatchBudget {
  /** For all steps together; 0 = no limit. */
  maxChars: number;
  /** The user chose to see everything from this step's MCP. */
  isRaw: (step: BatchStep) => boolean;
  save: (result: McpToolCallResult) => string;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function parseCondition(raw: unknown, stepId: string, seen: Set<string>): BatchCondition {
  if (!isPlainObject(raw)) {
    throw new Error(`Step "${stepId}" \`when\` must be an object.`);
  }
  const allowed = new Set([REF_KEY, 'path', 'exists', 'nonEmpty', 'equals', 'notEquals']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new Error(`Step "${stepId}" \`when\` has unknown property "${key}".`);
    }
  }
  if (raw[REF_KEY] === undefined || (typeof raw[REF_KEY] !== 'string' && typeof raw[REF_KEY] !== 'number')) {
    throw new Error(`Step "${stepId}" \`when.$from\` must name an earlier step.`);
  }
  const from = String(raw[REF_KEY]);
  if (!seen.has(from)) {
    throw new Error(`Step "${stepId}" when refers to "${from}", which is not an earlier step.`);
  }
  if (raw.path !== undefined && typeof raw.path !== 'string') {
    throw new Error(`Step "${stepId}" \`when.path\` must be a string.`);
  }
  if (raw.exists !== undefined && typeof raw.exists !== 'boolean') {
    throw new Error(`Step "${stepId}" \`when.exists\` must be a boolean.`);
  }
  if (raw.nonEmpty !== undefined && typeof raw.nonEmpty !== 'boolean') {
    throw new Error(`Step "${stepId}" \`when.nonEmpty\` must be a boolean.`);
  }
  return {
    $from: from,
    ...(raw.path !== undefined ? { path: raw.path } : {}),
    ...(raw.exists !== undefined ? { exists: raw.exists } : {}),
    ...(raw.nonEmpty !== undefined ? { nonEmpty: raw.nonEmpty } : {}),
    ...(Object.hasOwn(raw, 'equals') ? { equals: raw.equals } : {}),
    ...(Object.hasOwn(raw, 'notEquals') ? { notEquals: raw.notEquals } : {}),
  };
}

function parseForEach(raw: unknown, stepId: string, seen: Set<string>): BatchForEach {
  if (!isPlainObject(raw)) {
    throw new Error(`Step "${stepId}" \`forEach\` must be an object.`);
  }
  const allowed = new Set([REF_KEY, 'path', 'limit']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new Error(`Step "${stepId}" \`forEach\` has unknown property "${key}".`);
    }
  }
  if (raw[REF_KEY] === undefined || (typeof raw[REF_KEY] !== 'string' && typeof raw[REF_KEY] !== 'number')) {
    throw new Error(`Step "${stepId}" \`forEach.$from\` must name an earlier step.`);
  }
  const from = String(raw[REF_KEY]);
  if (!seen.has(from)) {
    throw new Error(`Step "${stepId}" forEach refers to "${from}", which is not an earlier step.`);
  }
  if (raw.path !== undefined && typeof raw.path !== 'string') {
    throw new Error(`Step "${stepId}" \`forEach.path\` must be a string.`);
  }
  let limit: number | undefined;
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== 'number' || !Number.isFinite(raw.limit) || raw.limit < 1) {
      throw new Error(`Step "${stepId}" \`forEach.limit\` must be a positive number.`);
    }
    limit = Math.floor(raw.limit);
  }
  return {
    $from: from,
    ...(raw.path !== undefined ? { path: raw.path } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function validateValuePlaceholders(value: unknown, stepId: string, allowLoopVars: boolean): void {
  if (Array.isArray(value)) {
    for (const item of value) validateValuePlaceholders(item, stepId, allowLoopVars);
    return;
  }
  if (!isPlainObject(value)) return;
  if (Object.hasOwn(value, REF_KEY) && isRefShaped(value)) {
    if (!asRef(value)) {
      throw new Error(`Step "${stepId}" has an invalid \`$from\` reference (only "$from", "path", and "default" are allowed).`);
    }
    return;
  }
  if (Object.hasOwn(value, ITEM_KEY)) {
    if (!allowLoopVars) {
      throw new Error(`Step "${stepId}" uses \`$item\` without \`forEach\`.`);
    }
    if (!asItemRef(value)) {
      throw new Error(`Step "${stepId}" has an invalid \`$item\` placeholder.`);
    }
    return;
  }
  if (Object.hasOwn(value, INDEX_KEY)) {
    if (!allowLoopVars) {
      throw new Error(`Step "${stepId}" uses \`$index\` without \`forEach\`.`);
    }
    if (!asIndexRef(value)) {
      throw new Error(`Step "${stepId}" has an invalid \`$index\` placeholder (use {"$index": true}).`);
    }
    return;
  }
  for (const child of Object.values(value)) {
    validateValuePlaceholders(child, stepId, allowLoopVars);
  }
}

/** Validates the whole batch before anything runs. Throws with a message the agent can act on. */
export function parseBatch(args: Record<string, unknown>): BatchPlan {
  const calls = args.calls as unknown[];
  if (args.mcp !== undefined || args.tool !== undefined || args.memory !== undefined) {
    throw new Error('Pass either `calls` or a single `mcp` + `tool`, not both.');
  }
  if (args.until !== undefined) throw new Error('`until` belongs to a single step of `calls`.');
  if (calls.length === 0) throw new Error('`calls` is empty.');
  if (calls.length > MAX_BATCH_STEPS) {
    throw new Error(`\`calls\` has ${calls.length} steps; the limit is ${MAX_BATCH_STEPS}.`);
  }
  if (args.mode !== undefined && args.mode !== 'parallel' && args.mode !== 'sequential') {
    throw new Error('`mode` must be "parallel" or "sequential".');
  }
  const seen = new Set<string>();
  const steps = calls.map((raw, i): BatchStep => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`calls[${i}] is not an object.`);
    const c = raw as Record<string, unknown>;
    const str = (key: string) => (typeof c[key] === 'string' ? (c[key] as string) : undefined);
    const id = c.id === undefined ? String(i + 1) : String(c.id);
    if (seen.has(id)) throw new Error(`Duplicate step id "${id}".`);
    const when = c.when !== undefined ? parseCondition(c.when, id, seen) : undefined;
    const forEach = c.forEach !== undefined ? parseForEach(c.forEach, id, seen) : undefined;
    if (c.saveFile !== undefined && forEach) throw new Error(`Step "${id}" has both \`forEach\` and \`saveFile\`; save one file per step.`);
    if (c.until !== undefined) {
      try {
        parseUntil(c.until);
      } catch (err) {
        throw new Error(`Step "${id}": ${(err as Error).message}`);
      }
    }
    const parsedArgs = parseArguments(c.arguments);
    validateValuePlaceholders(parsedArgs, id, forEach !== undefined);
    const step: BatchStep = {
      id,
      mcp: str('mcp'),
      tool: str('tool'),
      memory: str('memory'),
      resource: str('resource'),
      prompt: str('prompt'),
      arguments: parsedArgs,
      ...(when ? { when } : {}),
      ...(forEach ? { forEach } : {}),
      ...(c.select === undefined ? {} : { select: parseSelect(c.select) }),
      ...(c.maxChars === undefined ? {} : { maxChars: parseMaxChars(c.maxChars) }),
      ...(c.saveFile === undefined ? {} : { saveFile: c.saveFile }),
      ...(c.until === undefined ? {} : { until: c.until }),
    };
    for (const ref of collectRefs(step.arguments)) {
      if (!seen.has(ref)) {
        throw new Error(`Step "${id}" refers to "${ref}", which is not an earlier step.`);
      }
    }
    seen.add(id);
    return step;
  });
  const mode = args.mode === 'sequential' ? 'sequential' : 'parallel';
  const wanted = typeof args.concurrency === 'number' ? Math.floor(args.concurrency) : DEFAULT_CONCURRENCY;
  return {
    steps,
    mode,
    concurrency: mode === 'sequential' ? 1 : Math.min(MAX_CONCURRENCY, Math.max(1, wanted)),
    stopOnError: args.stopOnError !== false,
  };
}

/** Accepts an object, or the JSON text of one, which some models send. */
export function parseArguments(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return parseArguments(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stepDependencies(step: BatchStep): string[] {
  const deps = new Set<string>(collectRefs(step.arguments));
  if (step.when) deps.add(step.when.$from);
  if (step.forEach) deps.add(step.forEach.$from);
  return [...deps];
}

/** What `when`, `until` and `forEach` look at: the value at `path`, or the whole result. */
export function extractStepValue(result: McpToolCallResult, path?: string): unknown {
  const text = joinText(result);
  if (!path) {
    if (result.structuredContent !== undefined) return result.structuredContent;
    const parsed = tryParse(text);
    return parsed !== undefined ? parsed : text;
  }
  for (const root of [result.structuredContent, tryParse(text), result]) {
    const found = getPath(root, path);
    if (found !== undefined) return found;
  }
  return undefined;
}

function isNonEmptyValue(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'number') return val !== 0 && !Number.isNaN(val);
  if (typeof val === 'boolean') return val === true;
  if (typeof val === 'object') return Object.keys(val as object).length > 0;
  return Boolean(val);
}

export function evaluateBatchCondition(cond: StepRules, val: unknown): boolean {
  let hasRule = false;
  if (cond.exists !== undefined) {
    hasRule = true;
    const exists = val !== undefined && val !== null;
    if (exists !== cond.exists) return false;
  }
  if (cond.nonEmpty !== undefined) {
    hasRule = true;
    if (isNonEmptyValue(val) !== cond.nonEmpty) return false;
  }
  if (Object.hasOwn(cond, 'equals')) {
    hasRule = true;
    if (!isDeepStrictEqual(val, cond.equals)) return false;
  }
  if (Object.hasOwn(cond, 'notEquals')) {
    hasRule = true;
    if (isDeepStrictEqual(val, cond.notEquals)) return false;
  }
  if (cond.in !== undefined) {
    hasRule = true;
    if (!cond.in.some((item) => isDeepStrictEqual(val, item))) return false;
  }
  return hasRule ? true : Boolean(val);
}

/**
 * Runs the steps through `run`, the same function a single call uses. A step waits for the steps
 * it refers to, so parallel mode stays correct without the agent ordering anything.
 */
export async function runBatch(
  plan: BatchPlan,
  run: (step: BatchStep, onProgress: (update: ProgressUpdate) => void) => Promise<McpToolCallResult>,
  options: {
    signal?: AbortSignal;
    /** `done` counts finished steps and fractions of running ones, and never goes back. */
    onStep?: (done: number, total: number, label: string) => void;
    budget?: BatchBudget;
    /** Lines about the calls, read once they are done. They go into the JSON, which has to stay readable as such. */
    notes?: string[];
  } = {},
): Promise<McpToolCallResult> {
  const started = Date.now();
  const results = new Map<string, McpToolCallResult>();
  const reports = new Map<string, StepReport>();
  const media: McpContentBlock[] = [];
  const pending = [...plan.steps];
  const running = new Map<string, number>();
  let reported = 0;
  let stopped = false;
  let active = 0;
  const extraSlotHooks = new Set<() => boolean>();

  const tell = (label: string) => {
    let done = reports.size;
    for (const fraction of running.values()) done += fraction;
    if (done <= reported) return;
    reported = done;
    options.onStep?.(Math.round(done * 1_000) / 1_000, plan.steps.length, label);
  };

  let pump = () => {};

  const runForEachStep = async (
    step: BatchStep,
    report: (r: Omit<StepReport, 'id' | 'target' | 'durationMs'>) => void,
  ): Promise<void> => {
    const spec = step.forEach!;
    const sourceResult = results.get(spec.$from)!;
    const rawExtracted = extractStepValue(sourceResult, spec.path);

    if (!Array.isArray(rawExtracted)) {
      report({
        status: 'error',
        error: `Step "${spec.$from}"${spec.path ? ` at "${spec.path}"` : ''} did not return an array for forEach.`,
      });
      if (plan.mode === 'sequential' && plan.stopOnError) stopped = true;
      return;
    }

    if (rawExtracted.length === 0) {
      const emptyPayload = { items: [] as unknown[], ok: 0, failed: 0 };
      const emptyResult: McpToolCallResult = {
        content: [{ type: 'text', text: JSON.stringify(emptyPayload) }],
        structuredContent: [],
      };
      results.set(step.id, emptyResult);
      report({ status: 'ok', structuredContent: [] });
      return;
    }

    const cap = Math.min(spec.limit ?? MAX_FOREACH_ITEMS, MAX_FOREACH_ITEMS);
    const slice = rawExtracted.slice(0, cap);
    const truncatedItems = rawExtracted.length > cap ? rawExtracted.length - cap : undefined;

    const itemOutcomes: Array<{ value: unknown; isError: boolean; errorText?: string } | undefined> = new Array(
      slice.length,
    );
    let nextIndex = 0;
    let finishedItems = 0;
    let fanoutStopped = false;

    await new Promise<void>((resolveAll, rejectAll) => {
      let workers = 0;
      let aborted = false;

      const executeWorker = async (ownsStepSlot: boolean): Promise<void> => {
        try {
          while (!aborted && !fanoutStopped && nextIndex < slice.length) {
            if (options.signal?.aborted) {
              aborted = true;
              rejectAll(new Error('Request cancelled'));
              return;
            }
            const idx = nextIndex++;
            const item = slice[idx];
            try {
              const resolved = resolveRefs(step.arguments, results, { item, index: idx });
              if (!isPlainObject(resolved)) {
                throw new Error(`forEach item[${idx}] arguments did not resolve to an object.`);
              }
              const subStep: BatchStep = {
                ...step,
                when: undefined,
                forEach: undefined,
                arguments: resolved,
              };
              const res = await run(subStep, ({ message }) => {
                const base = finishedItems / slice.length;
                running.set(step.id, Math.min(0.99, Math.max(running.get(step.id) ?? 0, base)));
                tell(`${describeTarget(step)} [${idx + 1}/${slice.length}]${message ? `: ${message}` : ''}`);
              });
              for (const block of res.content) {
                if (block.type !== 'text') media.push(block);
              }
              const itemText = joinText(res);
              const itemVal =
                res.structuredContent !== undefined ? res.structuredContent : (tryParse(itemText) ?? itemText);
              itemOutcomes[idx] = {
                value: itemVal,
                isError: Boolean(res.isError),
                errorText: res.isError ? itemText || `forEach item[${idx}] failed` : undefined,
              };
              if (res.isError && plan.mode === 'sequential' && plan.stopOnError) {
                fanoutStopped = true;
              }
            } catch (err) {
              if (options.signal?.aborted) {
                aborted = true;
                rejectAll(err);
                return;
              }
              const msg = err instanceof Error ? err.message : String(err);
              itemOutcomes[idx] = {
                value: { error: msg },
                isError: true,
                errorText: msg,
              };
              if (plan.mode === 'sequential' && plan.stopOnError) {
                fanoutStopped = true;
              }
            }
            finishedItems += 1;
            running.set(step.id, Math.min(0.99, finishedItems / slice.length));
            tell(`${describeTarget(step)} (${finishedItems}/${slice.length})`);
          }
        } finally {
          if (!ownsStepSlot) {
            active -= 1;
          }
          workers -= 1;
          if (workers === 0 && !aborted) {
            extraSlotHooks.delete(trySpawnExtraWorker);
            resolveAll();
          } else if (!ownsStepSlot && !aborted) {
            pump();
          }
        }
      };

      const trySpawnExtraWorker = (): boolean => {
        if (aborted || fanoutStopped || nextIndex >= slice.length || active >= plan.concurrency) {
          return false;
        }
        active += 1;
        workers += 1;
        void executeWorker(false);
        return true;
      };

      extraSlotHooks.add(trySpawnExtraWorker);
      // Worker 0 always runs using the step's own slot so progress is guaranteed without deadlock.
      workers += 1;
      void executeWorker(true);
      while (trySpawnExtraWorker()) {
        // fill available concurrency slots
      }
    });

    const executed = itemOutcomes.filter((o): o is NonNullable<typeof o> => o !== undefined);
    const mappedItems = executed.map((o) => o.value);
    const okCount = executed.filter((o) => !o.isError).length;
    const failedCount = executed.filter((o) => o.isError).length;
    const firstError = executed.find((o) => o.isError)?.errorText;

    const aggPayload = {
      items: mappedItems,
      ok: okCount,
      failed: failedCount,
      ...(truncatedItems !== undefined ? { truncatedItems } : {}),
    };
    const aggResult: McpToolCallResult = {
      ...(failedCount > 0 && okCount === 0 ? { isError: true } : {}),
      content: [{ type: 'text', text: JSON.stringify(aggPayload) }],
      structuredContent: mappedItems,
    };
    results.set(step.id, aggResult);

    const { budget } = options;
    const selected =
      step.select && budget ? selectReply(aggResult, step.select, () => budget.save(aggResult)) : aggResult;
    // With `select`, the report shows the selection only; later steps still see every field.
    const shownText = step.select && budget ? joinText(selected) : JSON.stringify(aggPayload);

    if (failedCount > 0) {
      report({
        status: 'error',
        error: firstError ?? `${failedCount} item(s) failed in forEach.`,
        text: shownText,
        structuredContent: selected.structuredContent,
        ...(truncatedItems !== undefined ? { truncatedItems } : {}),
      });
      if (plan.mode === 'sequential' && plan.stopOnError) stopped = true;
      return;
    }

    report({
      status: 'ok',
      text: shownText,
      structuredContent: selected.structuredContent,
      ...(truncatedItems !== undefined ? { truncatedItems } : {}),
    });
  };

  const runStep = async (step: BatchStep): Promise<void> => {
    const t0 = Date.now();
    const report = (r: Omit<StepReport, 'id' | 'target' | 'durationMs'>) => {
      running.delete(step.id);
      reports.set(step.id, { id: step.id, target: describeTarget(step), ...r, durationMs: Date.now() - t0 });
      tell(`${describeTarget(step)} ${r.status}`);
    };
    const onProgress = ({ progress, total, message }: ProgressUpdate) => {
      const fraction = total ? Math.min(0.99, Math.max(0, progress / total)) : 0;
      running.set(step.id, Math.max(running.get(step.id) ?? 0, fraction));
      tell(`${describeTarget(step)}${message ? `: ${message}` : ''}`);
    };

    if (stopped) {
      report({ status: 'skipped', error: 'An earlier step failed.' });
      return;
    }

    if (step.when) {
      const condDepReport = reports.get(step.when.$from);
      if (condDepReport?.status !== 'ok') {
        report({
          status: 'skipped',
          ...(condDepReport?.status === 'skipped'
            ? { reason: `Step "${step.when.$from}" was skipped.` }
            : { error: `Step "${step.when.$from}" did not succeed.` }),
        });
        return;
      }
      const condVal = extractStepValue(results.get(step.when.$from)!, step.when.path);
      if (!evaluateBatchCondition(step.when, condVal)) {
        report({ status: 'skipped', reason: 'Condition not met.' });
        return;
      }
    }

    const failedRef = stepDependencies(step).find((ref) => reports.get(ref)?.status !== 'ok');
    if (failedRef !== undefined) {
      const depStatus = reports.get(failedRef)?.status;
      report({
        status: 'skipped',
        ...(depStatus === 'skipped'
          ? { reason: `Step "${failedRef}" was skipped.` }
          : { error: `Step "${failedRef}" did not succeed.` }),
      });
      return;
    }

    if (step.forEach) {
      await runForEachStep(step, report);
      return;
    }

    try {
      const full = await run(
        { ...step, arguments: resolveRefs(step.arguments, results) as Record<string, unknown> },
        onProgress,
      );
      results.set(step.id, full);
      const { budget } = options;
      const result = step.select && budget ? selectReply(full, step.select, () => budget.save(full)) : full;
      const text = joinText(result);
      for (const block of result.content) if (block.type !== 'text') media.push(block);
      const structured = result.structuredContent;
      report({
        status: result.isError ? 'error' : 'ok',
        // Servers repeat structuredContent as JSON text; sending it once is enough.
        text: structured !== undefined && sameJson(text, structured) ? undefined : text,
        structuredContent: structured,
      });
      if (result.isError && plan.mode === 'sequential' && plan.stopOnError) stopped = true;
    } catch (err) {
      if (options.signal?.aborted) throw err;
      report({ status: 'error', error: err instanceof Error ? err.message : String(err) });
      if (plan.mode === 'sequential' && plan.stopOnError) stopped = true;
    }
  };

  await new Promise<void>((resolve, reject) => {
    let failed = false;
    pump = () => {
      if (failed) return;
      if (options.signal?.aborted) {
        failed = true;
        reject(new Error('Request cancelled'));
        return;
      }
      // First give slots to runnable steps; any leftover slots can accelerate active forEach loops.
      while (active < plan.concurrency) {
        const next = pending.findIndex((s) => stepDependencies(s).every((ref) => reports.has(ref)));
        if (next === -1) break;
        const [step] = pending.splice(next, 1);
        active += 1;
        runStep(step).then(
          () => {
            active -= 1;
            pump();
          },
          (err) => {
            failed = true;
            reject(err);
          },
        );
      }
      if (active < plan.concurrency && extraSlotHooks.size > 0) {
        for (const trySpawn of extraSlotHooks) {
          while (active < plan.concurrency && trySpawn()) {
            // spawned extra forEach worker
          }
        }
      }
      if (active === 0 && pending.length === 0) resolve();
    };
    pump();
  });

  const steps = plan.steps.map((s) => reports.get(s.id)!);
  const count = (status: StepReport['status']) => steps.filter((s) => s.status === status).length;
  const summary = {
    mode: plan.mode,
    durationMs: Date.now() - started,
    ok: count('ok'),
    failed: count('error'),
    skipped: count('skipped'),
  };
  const shown = options.budget ? fitSteps(plan.steps, steps, results, options.budget) : steps;
  const note =
    shown === steps
      ? {}
      : { note: `Steps with "truncated" show only the beginning. Read the rest: ${readHint('<truncated.result>')}.` };
  const hidden = plan.steps.flatMap((s) => {
    const r = results.get(s.id)?._meta?.redacted as Redaction | undefined;
    const saved = results.get(s.id)?._meta?.savedFile !== undefined;
    return r ? [{ id: s.id, paths: r.paths, ...(r.count ? { count: r.count } : {}), ...(r.from && !saved ? { from: r.from } : {}) }] : [];
  });
  return {
    // Partial success is not an error: repeating the whole batch would repeat its side effects.
    ...(summary.ok === 0 ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify({ ...summary, ...note, ...(options.notes?.length ? { notes: options.notes } : {}), steps: shown }) }, ...media],
    _meta: { batch: summary, ...(hidden.length > 0 ? { redacted: { paths: [], steps: hidden } satisfies Redaction } : {}) },
  };
}

function describeTarget(step: BatchStep): string {
  if (step.memory) return `memory:${step.memory}`;
  const what = step.resource ? `resource:${step.resource}` : step.prompt ? `prompt:${step.prompt}` : step.tool;
  return `${step.mcp ?? '?'}.${what ?? '?'}`;
}

/** Room for the summary, the note and the separators around the steps. */
const BATCH_FRAME_CHARS = 500;
const MIN_STEP_CHARS = 250;

/**
 * Shares the budget between the steps: short ones stay whole, and what they leave over goes to the
 * long ones. Returns `reports` itself when nothing has to be cut.
 */
function fitSteps(
  plan: BatchStep[],
  reports: StepReport[],
  results: Map<string, McpToolCallResult>,
  budget: BatchBudget,
): StepReport[] {
  const sizes = reports.map((r) => JSON.stringify(r).length + 1);
  const allowed = reports.map((_, i) => plan[i].maxChars || Infinity);
  if (budget.maxChars > 0) {
    const counted = reports.map((_, i) => i).filter((i) => plan[i].maxChars !== 0 && !budget.isRaw(plan[i]));
    let room = budget.maxChars - BATCH_FRAME_CHARS;
    if (counted.reduce((n, i) => n + Math.min(sizes[i], allowed[i]), 0) > room) {
      counted
        .sort((a, b) => Math.min(sizes[a], allowed[a]) - Math.min(sizes[b], allowed[b]))
        .forEach((i, done) => {
          const share = Math.max(MIN_STEP_CHARS, Math.floor(room / (counted.length - done)));
          allowed[i] = Math.min(allowed[i], share);
          room -= Math.min(sizes[i], allowed[i]);
        });
    }
  }
  if (sizes.every((size, i) => size <= allowed[i])) return reports;
  return reports.map((report, i) => {
    const full = results.get(report.id);
    if (sizes[i] <= allowed[i] || !full) return report;
    const { text: _text, structuredContent: _structured, ...rest } = report;
    const cut = { ...rest, truncated: { result: budget.save(full), totalChars: sizes[i] } };
    const target = allowed[i] - JSON.stringify(cut).length - 15;
    // Text grows when it is escaped, so shrink until the step fits.
    for (let room = target; room > 20; room = Math.floor(room * 0.75)) {
      const withPreview = { ...cut, preview: beginning(full, room) };
      if (JSON.stringify(withPreview).length <= allowed[i]) return withPreview;
    }
    return cut;
  });
}

function sameJson(text: string, value: unknown): boolean {
  const parsed = tryParse(text);
  return parsed !== undefined && JSON.stringify(parsed) === JSON.stringify(value);
}

/**
 * An object whose keys are a subset of {$from, path, default} is a reference. One that also has
 * `path` or `default` is a reference with a mistake. Any other object that happens to hold `$from`
 * is literal JSON and is passed on as it is.
 */
function isRefShaped(value: object): boolean {
  const keys = Object.keys(value);
  if (keys.every((k) => k === REF_KEY || k === 'path' || k === 'default')) return true;
  // `path` or `default` beside `$from` shows a reference was meant: a typo in it is an error, not data.
  return keys.includes('path') || keys.includes('default');
}

/** A reference is an object with `$from`, optional `path`, and optional `default`. */
function asRef(value: object): { from: string; path?: string; hasDefault: boolean; defaultValue?: unknown } | undefined {
  const obj = value as Record<string, unknown>;
  if (!Object.hasOwn(obj, REF_KEY)) return undefined;
  if (typeof obj[REF_KEY] !== 'string' && typeof obj[REF_KEY] !== 'number') return undefined;
  if (Object.keys(obj).some((k) => k !== REF_KEY && k !== 'path' && k !== 'default')) return undefined;
  if (obj.path !== undefined && typeof obj.path !== 'string') return undefined;
  const hasDefault = Object.hasOwn(obj, 'default');
  return {
    from: String(obj[REF_KEY]),
    path: typeof obj.path === 'string' ? obj.path : undefined,
    hasDefault,
    defaultValue: hasDefault ? obj.default : undefined,
  };
}

function asItemRef(value: object): { path: string; hasDefault: boolean; defaultValue?: unknown } | undefined {
  const obj = value as Record<string, unknown>;
  if (!Object.hasOwn(obj, ITEM_KEY)) return undefined;
  if (Object.keys(obj).some((k) => k !== ITEM_KEY && k !== 'default')) return undefined;
  if (typeof obj[ITEM_KEY] !== 'string' && obj[ITEM_KEY] !== true) return undefined;
  const rawPath = obj[ITEM_KEY] === true || obj[ITEM_KEY] === '.' ? '' : (obj[ITEM_KEY] as string);
  const hasDefault = Object.hasOwn(obj, 'default');
  return {
    path: rawPath,
    hasDefault,
    defaultValue: hasDefault ? obj.default : undefined,
  };
}

function asIndexRef(value: object): boolean {
  const obj = value as Record<string, unknown>;
  if (!Object.hasOwn(obj, INDEX_KEY)) return false;
  if (Object.keys(obj).length !== 1) return false;
  return obj[INDEX_KEY] === true || obj[INDEX_KEY] === '';
}

function collectRefs(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(collectRefs);
  const ref = asRef(value);
  return ref ? [ref.from] : Object.values(value).flatMap(collectRefs);
}

function resolveRefs(
  value: unknown,
  results: Map<string, McpToolCallResult>,
  loopCtx?: { item: unknown; index: number },
): unknown {
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, results, loopCtx));
  if (!value || typeof value !== 'object') return value;

  if (loopCtx) {
    const itemRef = asItemRef(value);
    if (itemRef) {
      if (itemRef.path === '') {
        if ((loopCtx.item === undefined || loopCtx.item === null) && itemRef.hasDefault) {
          return structuredClone(itemRef.defaultValue);
        }
        return structuredClone(loopCtx.item);
      }
      const found = getPath(loopCtx.item, itemRef.path);
      if (found !== undefined && found !== null) return structuredClone(found);
      if (itemRef.hasDefault) return structuredClone(itemRef.defaultValue);
      if (found === null) return null;
      throw new Error(`forEach item[${loopCtx.index}] has no value at "${itemRef.path}".`);
    }
    if (asIndexRef(value)) {
      return loopCtx.index;
    }
  }

  const ref = asRef(value);
  if (!ref) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRefs(v, results, loopCtx)]));
  }
  const result = results.get(ref.from)!;
  const text = joinText(result);
  if (!ref.path) return text;
  for (const root of [result.structuredContent, tryParse(text), result]) {
    const found = getPath(root, ref.path);
    if (found !== undefined) {
      if (found === null && ref.hasDefault) return structuredClone(ref.defaultValue);
      return found;
    }
  }
  if (ref.hasDefault) return structuredClone(ref.defaultValue);
  throw new Error(`Step "${ref.from}" has no value at "${ref.path}".`);
}

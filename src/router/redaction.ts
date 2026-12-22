/**
 * Which values of a reply masking replaced, as JSON paths (never the values), and the one line that
 * tells the agent so and how to save the file the hidden credential was for.
 */
import { McpToolCallResult } from '../config/types.js';
import { getPath } from '../util/json-path.js';
import { shellQuote } from '../util/display.js';

export interface Redaction {
  /** JSON paths of replaced values. */
  paths: string[];
  /** Replacements in text that is not JSON. */
  count?: number;
  /** Nearest object around a hidden value that has a url: what `saveFile.from` should name. */
  from?: string;
  /** For a batch: the same per step. */
  steps?: Array<{ id: string } & Omit<Redaction, 'steps' | 'note'>>;
  /** The line added to the reply. */
  note?: string;
}

const MAX_SHOWN = 6;

export function pathOf(parent: string, key: string | number): string {
  if (typeof key === 'number') return `${parent}[${key}]`;
  if (/^[A-Za-z_$][\w$-]*$/.test(key)) return parent ? `${parent}.${key}` : key;
  return `${parent}[${JSON.stringify(key)}]`;
}

/** Paths of the string leaves of `value` that `changed` says masking alters; `keyHidden` covers keys hidden whole. */
export function changedLeaves(
  value: unknown,
  changed: (text: string) => boolean,
  keyHidden: (key: string, value: unknown) => boolean = () => false,
): string[] {
  const out: string[] = [];
  const walk = (v: unknown, at: string) => {
    if (out.length >= 200) return;
    if (typeof v === 'string') {
      if (changed(v)) out.push(at || '$');
      return;
    }
    if (Array.isArray(v)) v.forEach((item, i) => walk(item, pathOf(at, i)));
    else if (v && typeof v === 'object') {
      for (const [k, child] of Object.entries(v)) {
        if (keyHidden(k, child)) out.push(pathOf(at, k));
        else walk(child, pathOf(at, k));
      }
    }
  };
  walk(value, '');
  return out;
}

/** The closest object around one of `paths` that has a string `url`. */
export function downloadAround(root: unknown, paths: string[]): string | undefined {
  for (const p of paths) {
    let at = p === '$' ? undefined : parentOf(p);
    while (at !== undefined) {
      let node: unknown;
      try {
        node = at ? getPath(root, at) : root;
      } catch {
        node = undefined;
      }
      if (node && typeof node === 'object' && !Array.isArray(node) && typeof (node as { url?: unknown }).url === 'string') {
        return at || '$';
      }
      at = at === '' ? undefined : parentOf(at);
    }
  }
  return undefined;
}

/** `a.b[0].c` -> `a.b[0]`; a single key -> "" (the root). */
function parentOf(p: string): string {
  const m = p.match(/^(.*?)(\.[^.[\]]+|\[(?:[^\]"]|"(?:[^"\\]|\\.)*")*\])$/);
  return m ? m[1] : '';
}

function list(paths: string[]): string {
  const shown = paths.slice(0, MAX_SHOWN).join(', ');
  return paths.length > MAX_SHOWN ? `${shown} and ${paths.length - MAX_SHOWN} more` : shown;
}

function what(r: Omit<Redaction, 'steps' | 'note'>): string {
  const parts: string[] = [];
  if (r.paths.length > 0) parts.push(list(r.paths));
  if (r.count) parts.push(`${r.count} value${r.count === 1 ? '' : 's'} in the text`);
  return parts.join(', ');
}

/** The `saveFile` argument as text that can be pasted: a path such as `["pdf.download"]` holds quotes itself. */
const saveFileExample = (from: string): string =>
  `"saveFile": {"from": ${JSON.stringify(from)}, "path": "<file>"}`;

/** The same for the shell; a plain name needs no quotes. */
const saveFileFlag = (from: string): string =>
  `--save-file ${/^[\w.-]+$/.test(from) ? `${from}=<file>` : shellQuote(`${from}=<file>`)}`;

/** The notice line; `saved` leaves out how to save, which is done. */
export function redactionNote(r: Redaction, saved = false): string {
  if (r.steps && r.steps.length > 0) {
    const where = r.steps.map((s) => `step ${s.id}: ${what(s)}`).join('; ');
    const first = r.steps.find((s) => s.from);
    const how = first && !saved
      ? ` To save the file, add ${saveFileExample(first.from!)} to step ${first.id}.`
      : '';
    return `[Hidden: ${where} were replaced with [REDACTED].${how}]`;
  }
  const many = r.paths.length + (r.count ?? 0) > 1;
  const how = r.from && !saved
    ? ` To save the file, call again with ${saveFileExample(r.from)} (CLI: ${saveFileFlag(r.from)}).`
    : '';
  return `[Hidden: ${what(r)} ${many ? 'were' : 'was'} replaced with [REDACTED].${how}]`;
}

/** `reply` with the notice as its last text block, when `source` (the full result) had values hidden. */
export function withRedactionNotice(reply: McpToolCallResult, source: McpToolCallResult = reply): McpToolCallResult {
  const r = source._meta?.redacted as Redaction | undefined;
  if (!r || (r.paths.length === 0 && !r.count && !r.steps?.length)) return reply;
  const note = redactionNote(r, source._meta?.savedFile !== undefined || source._meta?.saveError !== undefined);
  const last = reply.content.at(-1);
  if (last?.type === 'text' && last.text === note) return reply;
  return {
    ...reply,
    content: [...reply.content, { type: 'text', text: note }],
    _meta: { ...(reply._meta ?? {}), redacted: { ...r, note } },
  };
}

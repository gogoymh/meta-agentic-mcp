/** One step of a path: a key or index, `[*]` for every element, or `[from:to]` for a slice. */
type Segment = { key: string } | { all: true } | { from?: number; to?: number };

const TOKEN = /\[\*\]|\[(-?\d*):(-?\d*)\]|\[(-?\d+)\]|\["((?:[^"\\]|\\.)*)"\]|\['([^']*)'\]|([^.[\]]+)|\./g;

function parsePath(text: string): Segment[] {
  const segments: Segment[] = [];
  const path = text.trim().replace(/^\$\.?/, '');
  let end = 0;
  for (const m of path.matchAll(TOKEN)) {
    if (m.index !== end) break;
    end = m.index + m[0].length;
    if (m[0] === '.') continue;
    if (m[0] === '[*]' || m[6] === '*') segments.push({ all: true });
    else if (m[1] !== undefined) {
      segments.push({ from: m[1] ? Number(m[1]) : undefined, to: m[2] ? Number(m[2]) : undefined });
    } else if (m[3] !== undefined) segments.push({ key: m[3] });
    else if (m[4] !== undefined) segments.push({ key: JSON.parse(`"${m[4]}"`) as string });
    else segments.push({ key: m[5] ?? m[6] });
  }
  if (end !== path.length) throw new Error(`Cannot read the path "${text}" at character ${end + 1}.`);
  return segments;
}

/**
 * Reads `items[0].id`, `items[*].id`, `items[0:10]`, `items[-1]` or `["odd.key"]`.
 * Undefined when nothing is there; a wildcard or slice gives an array of what was found.
 */
export function getPath(root: unknown, path: string): unknown {
  return walk(root, parsePath(path));
}

function walk(value: unknown, segments: Segment[]): unknown {
  if (segments.length === 0) return value;
  if (!value || typeof value !== 'object') return undefined;
  const [head, ...rest] = segments;
  if ('key' in head) {
    const key = Array.isArray(value) && /^-\d+$/.test(head.key) ? String(value.length + Number(head.key)) : head.key;
    return Object.hasOwn(value, key) ? walk((value as Record<string, unknown>)[key], rest) : undefined;
  }
  const list = Array.isArray(value) ? value : Object.values(value);
  const picked = 'all' in head ? list : list.slice(head.from, head.to);
  return picked.map((item) => walk(item, rest)).filter((item) => item !== undefined);
}

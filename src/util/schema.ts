interface PropertySchema {
  type?: string | string[];
  enum?: unknown[];
  default?: unknown;
}

interface ObjectSchema {
  properties?: Record<string, PropertySchema>;
  required?: string[];
  additionalProperties?: unknown;
}

/** One line such as `id*: string, limit: number` (`*` = required). */
export function argSignature(schema: Record<string, unknown> | undefined, maxChars = 160): string {
  const s = (schema ?? {}) as ObjectSchema;
  const required = new Set(Array.isArray(s.required) ? s.required : []);
  const props = Object.entries(s.properties ?? {}).sort(
    ([a], [b]) => Number(required.has(b)) - Number(required.has(a)),
  );
  const text = props
    .map(([name, p]) => {
      const type = Array.isArray(p?.enum)
        ? p.enum.map((v) => JSON.stringify(v)).join('|')
        : Array.isArray(p?.type)
          ? p.type.join('|')
          : (p?.type ?? 'any');
      return `${name}${required.has(name) ? '*' : ''}: ${type}`;
    })
    .join(', ');
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/** The schema as JSON within a size bound: whole, else without descriptions, else as a signature. */
export function boundedSchemaJson(schema: Record<string, unknown> | undefined, maxChars: number): string {
  const full = JSON.stringify(schema ?? {});
  if (full.length <= maxChars) return full;
  const bare = JSON.stringify(stripDocs(schema));
  if (bare.length <= maxChars) return bare;
  return JSON.stringify({ truncated: true, arguments: argSignature(schema, Math.max(80, maxChars - 60)) });
}

function stripDocs(value: unknown, insideProperties = false): unknown {
  if (Array.isArray(value)) return value.map((v) => stripDocs(v));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      // Inside `properties` the keys are argument names, so one called "title" must stay.
      .filter(([k]) => insideProperties || !['description', 'title', 'examples', '$schema'].includes(k))
      .map(([k, v]) => [k, stripDocs(v, !insideProperties && k === 'properties')]),
  );
}

/** Top-level differences between arguments and schema. Only used to explain failures, never to block. */
export function schemaMismatches(
  schema: Record<string, unknown> | undefined,
  args: Record<string, unknown>,
): string[] {
  const s = (schema ?? {}) as ObjectSchema;
  const props = s.properties ?? {};
  const out: string[] = [];
  for (const name of Array.isArray(s.required) ? s.required : []) {
    if (args[name] === undefined) out.push(`missing "${name}"`);
  }
  for (const [name, value] of Object.entries(args)) {
    if (!Object.hasOwn(props, name)) {
      if (s.additionalProperties === false) out.push(`unknown "${name}"`);
      continue;
    }
    const types = ([] as string[]).concat(props[name]?.type ?? []);
    if (types.length > 0 && !types.some((t) => matchesType(t, value))) {
      out.push(`"${name}" should be ${types.join('|')}`);
    }
  }
  return out;
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'string':
    case 'boolean':
    case 'number':
      return typeof value === type;
    case 'integer':
      return Number.isInteger(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    case 'null':
      return value === null;
    default:
      return true;
  }
}

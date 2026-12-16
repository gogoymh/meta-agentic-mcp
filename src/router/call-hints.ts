import { CachedToolMetadata } from '../config/types.js';
import { closestNames } from '../util/similar.js';
import { boundedSchemaJson, schemaMismatches } from '../util/schema.js';

const MAX_SCHEMA_CHARS = 4_000;

const ARGUMENT_ERROR =
  /-32602|invalid[\s_-]*(params?|parameters?|arguments?|input|type)\b|(missing|required|unexpected|unrecognized|unknown)\s+(required\s+|keyword\s+)?(params?|parameters?|arguments?|fields?|propert(y|ies)|keys?)\b|\b(parameter|argument|property|field)s?\b.{0,60}\b(required|missing|invalid|must)\b|additional propert|(input|schema|argument)s? validation|validation errors?\b/i;
/** Words that also occur in unrelated failures; they only count when the arguments really do not fit. */
const MAYBE_ARGUMENT_ERROR = /required|missing|invalid|must be|expected|undefined|null|cannot read propert/i;
const UNKNOWN_TOOL = /-32601|-32602|unknown|not found|no such|does not exist|not exist|unsupported/i;

/**
 * Text that helps an agent repair a failed call in one step: the tool's input schema after an
 * argument error, or the closest names after an unknown tool. Undefined for any other failure.
 */
export function describeCallFailure(
  mcpName: string,
  toolName: string,
  args: Record<string, unknown>,
  errorText: string,
  meta: CachedToolMetadata | undefined,
): string | undefined {
  if (!meta) return undefined;
  const usable = meta.tools.filter((t) => !meta.quarantined?.[t.name]);
  const tool = usable.find((t) => t.name === toolName);
  if (!tool) {
    if (!UNKNOWN_TOOL.test(errorText)) return undefined;
    const close = closestNames(toolName, usable.map((t) => t.name));
    return close.length > 0
      ? `"${mcpName}" has no tool "${toolName}". Closest names: ${close.join(', ')}.`
      : `"${mcpName}" has no tool "${toolName}". Search with agentic_status(query="...").`;
  }
  const mismatches = schemaMismatches(tool.inputSchema, args);
  const isArgumentError =
    ARGUMENT_ERROR.test(errorText) || (mismatches.length > 0 && MAYBE_ARGUMENT_ERROR.test(errorText));
  if (!isArgumentError) return undefined;
  return (
    `Input schema of ${mcpName}.${toolName}${mismatches.length > 0 ? ` (${mismatches.join(', ')})` : ''}:\n` +
    boundedSchemaJson(tool.inputSchema, MAX_SCHEMA_CHARS)
  );
}

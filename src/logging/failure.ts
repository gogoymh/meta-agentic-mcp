/** Why a tool call failed, in the few kinds an agent or a person can act on. */
export type FailureKind = 'argument' | 'unknown-tool' | 'timeout' | 'sub-mcp' | 'blocked';

export const FAILURE_MESSAGE_CHARS = 300;

const TIMEOUT = /\btimed out\b|\btimeout\b|ETIMEDOUT/i;
const UNKNOWN_TOOL = /\bunknown tool\b|\btool\b[^.\n]{0,80}\b(not found|does not exist|no such)\b|\bno such tool\b|-32601/i;
const ARGUMENT =
  /-32602|invalid[\s_-]*(params?|parameters?|arguments?|input|type)\b|(missing|required|unexpected|unrecognized|unknown)\s+(required\s+|keyword\s+)?(params?|parameters?|arguments?|fields?|propert(y|ies)|keys?)\b|\b(parameter|argument|property|field)s?\b.{0,60}\b(required|missing|invalid|must)\b|additional propert|(input|schema|argument)s? validation|validation errors?\b/i;

/** Sorts a failure by its text. Anything that is not clearly the caller's or the clock's is the sub-MCP's. */
export function classifyFailure(text: string): FailureKind {
  if (TIMEOUT.test(text)) return 'timeout';
  if (UNKNOWN_TOOL.test(text)) return 'unknown-tool';
  if (ARGUMENT.test(text)) return 'argument';
  return 'sub-mcp';
}

/** One short line for the audit log. Never empty: a failure without a reason cannot be traced. */
export function failureMessage(text: string, fallback: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const shown = flat || fallback;
  return shown.length > FAILURE_MESSAGE_CHARS ? `${shown.slice(0, FAILURE_MESSAGE_CHARS - 1)}…` : shown;
}

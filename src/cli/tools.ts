import path from 'node:path';
import { McpToolCallResult } from '../config/types.js';
import { isDaemonReachable, sendSingleDaemonRpc } from '../daemon/ipc-client.js';
import { startDaemonOnce, startProblemSuffix } from '../daemon/launcher.js';

const START_TIMEOUT_MS = 20_000;

export interface HubAddress {
  homeDir: string;
  socketPath: string;
  lockPath: string;
  entryScript: string;
  /** How long to wait for a daemon that is starting. */
  startTimeoutMs?: number;
}

export async function ensureDaemon(hub: HubAddress): Promise<void> {
  const deadline = Date.now() + (hub.startTimeoutMs ?? START_TIMEOUT_MS);
  while (!(await isDaemonReachable(hub.socketPath))) {
    if (Date.now() >= deadline) {
      throw new Error(`The daemon does not start.${startProblemSuffix(hub.homeDir)} Diagnose with: meta-agentic-mcp doctor`);
    }
    startDaemonOnce(hub.entryScript, hub.homeDir, hub.lockPath);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The same request an AI client sends, so read-only mode, approvals, trust and masking apply. */
async function callMetaTool(
  hub: HubAddress,
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolCallResult> {
  return (await sendSingleDaemonRpc(hub.socketPath, 'tools/call', { name, arguments: args, _meta: { client: 'cli' } }, 0)) as McpToolCallResult;
}

const textOf = (result: McpToolCallResult) =>
  result.content.flatMap((b) => (b.type === 'text' && b.text ? [b.text] : [])).join('\n');

/** `tools`, `tools <words>`, `tools <mcp>` or `tools <mcp> <tool>`. */
export async function runToolsCommand(hub: HubAddress, words: string[], cwd: string, json: boolean): Promise<number> {
  await ensureDaemon(hub);
  let args: Record<string, unknown> = { detail: 'tools' };
  if (words.length > 0) {
    const all = await callMetaTool(hub, 'agentic_status', { cwd, includeMemory: false });
    const { mcps = [] } = (all.structuredContent ?? {}) as { mcps?: Array<{ name: string }> };
    if (!mcps.some((m) => m.name === words[0])) args = { query: words.join(' ') };
    else if (words.length === 1) args = { mcp: words[0], detail: 'tools' };
    else if (words.length === 2) args = { mcp: words[0], tool: words[1] };
    else args = { mcp: words[0], query: words.slice(1).join(' ') };
  }
  const result = await callMetaTool(hub, 'agentic_status', { ...args, cwd, includeMemory: false });
  if (result.isError) {
    console.error(textOf(result));
    return 1;
  }
  if (json) console.log(JSON.stringify(result.structuredContent, null, 2));
  else console.log(args.tool ? JSON.stringify(JSON.parse(textOf(result)), null, 2) : textOf(result));
  const { matches } = (result.structuredContent ?? {}) as { matches?: unknown[] };
  return matches?.length === 0 ? 1 : 0;
}

export interface CallCommand {
  mcp?: string;
  tool?: string;
  memory?: string;
  argsJson?: string;
  select: string[];
  maxChars?: string;
  /** `<from>=<file>`: the hub downloads the file at `from` in the result to `file`. */
  saveFile?: string;
  overwrite?: boolean;
  /** Batch steps as a JSON array, or `-` for stdin. */
  callsJson?: string;
  mode?: string;
  concurrency?: string;
  /** The `until` object of a single call. */
  untilJson?: string;
  json: boolean;
  cwd: string;
}

export async function runCallCommand(
  hub: HubAddress,
  cmd: CallCommand,
  readStdin: () => Promise<string>,
): Promise<number> {
  const batch = cmd.callsJson !== undefined;
  if (batch ? cmd.memory || cmd.mcp : cmd.memory ? cmd.mcp : !cmd.mcp || !cmd.tool) {
    console.error(
      'Usage: meta-agentic-mcp call <mcp> <tool> [--args-json \'{"k":"v"}\' | --args-json -] [--json] [--select <path>] [--max-chars <n>]\n' +
        '         [--save-file <from>=<file> [--overwrite]] [--until-json \'{"path":"status","equals":"done"}\']\n' +
        '       meta-agentic-mcp call --memory <name> [--args-json ...]\n' +
        '       meta-agentic-mcp call --calls-json \'[{"mcp":"m","tool":"t","arguments":{}}]\' | - [--mode parallel|sequential] [--concurrency <n>]',
    );
    return 1;
  }
  const misplaced = batch
    ? [
        ['--args-json', cmd.argsJson !== undefined],
        ['--select', cmd.select.length > 0],
        ['--save-file', cmd.saveFile !== undefined],
        ['--until-json', cmd.untilJson !== undefined],
      ]
    : [
        ['--mode', cmd.mode !== undefined],
        ['--concurrency', cmd.concurrency !== undefined],
      ];
  const wrong = misplaced.find(([, given]) => given)?.[0];
  if (wrong) {
    console.error(batch ? `${wrong} goes into a step of --calls-json.` : `${wrong} goes with --calls-json.`);
    return 1;
  }
  const concurrency = cmd.concurrency === undefined ? undefined : Number(cmd.concurrency);
  if (concurrency !== undefined && !(Number.isInteger(concurrency) && concurrency > 0)) {
    console.error('--concurrency must be a whole number from 1 to 16.');
    return 1;
  }
  let calls: unknown;
  let until: unknown;
  try {
    if (batch) {
      calls = JSON.parse(cmd.callsJson === '-' ? await readStdin() : cmd.callsJson!);
      if (!Array.isArray(calls)) throw new Error('it must be an array of steps.');
    }
  } catch (err) {
    console.error(`--calls-json is not usable: ${(err as Error).message}`);
    return 1;
  }
  try {
    if (cmd.untilJson !== undefined) until = JSON.parse(cmd.untilJson);
  } catch (err) {
    console.error(`--until-json is not valid JSON: ${(err as Error).message}`);
    return 1;
  }
  let saveFile: { from: string; path: string; overwrite: boolean } | undefined;
  if (cmd.saveFile !== undefined) {
    // The first "=" outside of a quoted key: `["a=b"]=file` names the key "a=b".
    const at = /^(?:\["(?:[^"\\]|\\.)*"\]|\['[^']*'\]|[^=])*?(?==)/.exec(cmd.saveFile)?.[0].length ?? -1;
    if (at <= 0 || at === cmd.saveFile.length - 1) {
      console.error('--save-file needs <from>=<file>, e.g. --save-file pdfDownload=./cv.pdf');
      return 1;
    }
    saveFile = { from: cmd.saveFile.slice(0, at), path: path.resolve(cmd.cwd, cmd.saveFile.slice(at + 1)), overwrite: cmd.overwrite === true };
  } else if (cmd.overwrite) {
    console.error('--overwrite goes with --save-file.');
    return 1;
  }
  let args: unknown = {};
  if (cmd.argsJson !== undefined) {
    const text = cmd.argsJson === '-' ? await readStdin() : cmd.argsJson;
    try {
      args = text.trim() ? JSON.parse(text) : {};
    } catch (err) {
      console.error(`The arguments are not valid JSON: ${(err as Error).message}`);
      return 1;
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      console.error('The arguments must be a JSON object.');
      return 1;
    }
  }
  const maxChars = cmd.maxChars === undefined ? 0 : Number(cmd.maxChars);
  if (!Number.isFinite(maxChars) || maxChars < 0) {
    console.error('--max-chars must be a number; 0 prints everything.');
    return 1;
  }
  await ensureDaemon(hub);
  let result: McpToolCallResult;
  // Lines the hub added about the call, also those of a reply that only named a job.
  const hubNotes = new Set<string>();
  const collect = (reply: McpToolCallResult): McpToolCallResult => {
    const added = reply._meta?.hubNotes;
    if (!Array.isArray(added)) return reply;
    for (const note of added) hubNotes.add(String(note));
    const { hubNotes: _added, ...meta } = reply._meta!;
    return { ...reply, content: reply.content.filter((b) => !(b.type === 'text' && added.includes(b.text))), _meta: meta };
  };
  try {
    const target = batch
      ? { calls, ...(cmd.mode === undefined ? {} : { mode: cmd.mode }), ...(concurrency === undefined ? {} : { concurrency }) }
      : { ...(cmd.memory ? { memory: cmd.memory } : { mcp: cmd.mcp, tool: cmd.tool }), arguments: args, ...(until === undefined ? {} : { until }) };
    result = collect(await callMetaTool(hub, 'agentic_call', {
      ...target,
      ...(cmd.select.length > 0 ? { select: cmd.select } : {}),
      ...(saveFile ? { saveFile } : {}),
      maxChars,
      cwd: cmd.cwd,
    }));
    const started = Date.now();
    while (result._meta?.jobState === 'running' && typeof result._meta.jobId === 'string' && Date.now() - started < 35 * 60 * 1000) {
      result = collect(await callMetaTool(hub, 'agentic_call', { job: result._meta.jobId, waitMs: 10_000, cwd: cmd.cwd }));
    }
  } catch (err) {
    const message = (err as Error).message;
    console.error(
      /closed the connection/.test(message)
        ? `${message}. The outcome is unknown: the call may have run. Check before you repeat it.`
        : message,
    );
    return 1;
  }
  const ran = result._meta?.batch as { ok: number; failed: number; skipped: number } | undefined;
  const incomplete = ran !== undefined && ran.failed + ran.skipped > 0;
  // Notes about the reply go to stderr, so stdout stays the tool's data.
  const notes = new Set(
    [result._meta?.savedFile, result._meta?.redacted]
      .map((m) => (m && typeof m === 'object' ? (m as { note?: unknown }).note : undefined))
      .filter((n): n is string => typeof n === 'string'),
  );
  const data = cmd.json ? result : { ...result, content: result.content.filter((b) => !(b.type === 'text' && b.text && notes.has(b.text))) };
  const text = textOf(data);
  if (cmd.json) console.log(JSON.stringify(result));
  else if (!result.isError || ran) {
    if (text) console.log(text);
    else if (result.structuredContent !== undefined) console.log(JSON.stringify(result.structuredContent));
    const other = result.content.filter((b) => b.type !== 'text').length;
    if (other > 0) console.error(`${other} block(s) that are not text were left out. Use --json to get them.`);
  }
  if (result.isError && !ran) console.error(text || 'The call failed.');
  if (!cmd.json) for (const note of notes) console.error(note);
  for (const note of hubNotes) console.error(note);
  if (incomplete) console.error(`${ran.ok} step(s) succeeded, ${ran.failed} failed, ${ran.skipped} skipped.`);
  return result.isError || incomplete ? 1 : 0;
}

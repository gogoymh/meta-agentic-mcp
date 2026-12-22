import { McpToolDefinition } from '../config/types.js';

export const META_TOOLS: McpToolDefinition[] = [
  {
    name: 'agentic_ask',
    description:
      'Delegate a natural-language task to the internal routing agent, which discovers and orchestrates the appropriate sub-MCP tools (local stdio and remote HTTP), refines noisy results, preserves media/structured outputs, and returns the answer.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Natural language request to fulfill using connected sub-MCPs.',
        },
        context: {
          type: 'string',
          description: 'Optional extra context from the current conversation to avoid information loss.',
        },
        returnRaw: {
          type: 'boolean',
          description: 'When true, return raw unmodified sub-MCP output without summarization.',
        },
        cwd: {
          type: 'string',
          description: 'Current project working directory for project-scoped MCP resolution.',
        },
      },
      required: ['query'],
    },
    annotations: {
      title: 'Agentic Ask (Intelligent Routing)',
      openWorldHint: true,
    },
  },
  {
    name: 'agentic_call',
    description:
      'Directly invoke a known sub-MCP tool or a saved feature memory shortcut (pass-through) without invoking the internal routing LLM. Fastest path when the exact MCP+tool or a saved `memory` shortcut name is known. Unsure about the arguments? Read the schema first with agentic_status(mcp, tool). Two or more calls: send them together in `calls` (one round trip, parallel by default) instead of one by one. Also reads a resource (`mcp` + `resource`) or gets a prompt (`mcp` + `prompt`). Long replies are cut and carry a result id: read the rest with `result` instead of repeating the call, or ask for less up front with `select`. Credentials in replies are masked as [REDACTED] and the reply ends with a line naming where. When a result describes a download (url + headers, e.g. pdfDownload), pass `saveFile` {from, path} and the hub downloads it with the unmasked values: https only, only the result\'s headers (dropped when a redirect changes origin), checked against sizeBytes/sha256, no overwrite unless `overwrite`: true. The reply gives the path, size and SHA-256, never the credential.',
    inputSchema: {
      type: 'object',
      properties: {
        mcp: { type: 'string', description: 'Registered sub-MCP name (required unless `memory` is set).' },
        tool: { type: 'string', description: 'Exact tool name exposed by that sub-MCP (required unless `memory` is set).' },
        memory: {
          type: 'string',
          description: 'Saved shortcut or macro to run. For a macro, `arguments` are its parameters.',
        },
        arguments: {
          type: 'object',
          description: 'Arguments object to pass directly to the sub-MCP tool (merged over shortcut defaults when `memory` is used).',
        },
        saveFile: {
          type: 'object',
          description:
            'Download the file this call\'s result describes and write it locally. `from`: JSON path of the download in the result (an object with url, optional headers, sizeBytes, sha256, expiresAt, fileName), e.g. "pdfDownload". `path`: file, or existing folder (uses fileName); relative to `cwd`. `overwrite`: replace an existing file (default false). Not with `background`.',
          properties: {
            from: { type: 'string' },
            path: { type: 'string' },
            overwrite: { type: 'boolean' },
          },
          required: ['from', 'path'],
        },
        until: {
          type: 'object',
          description:
            'Repeat a read tool until its result matches: {path, equals | notEquals | in | exists, intervalMs (default 2000), timeoutMs (default 120000, max 600000)}.',
        },
        resource: { type: 'string', description: 'Resource URI to read from `mcp` instead of calling a tool.' },
        prompt: { type: 'string', description: 'Prompt name to get from `mcp` instead of calling a tool.' },
        calls: {
          type: 'array',
          maxItems: 50,
          description:
            'Batch: up to 50 steps in one request. Any argument value may be {"$from": "<earlier step id>", "path": "items[0].id", "default": "fallback"} to use that step\'s result (or `default` when null/undefined; without `path` it is the whole text). Optional `when` skips a step when a condition on an earlier step is false (without triggering stopOnError). Optional `forEach` fans out over an array from an earlier step (capped at 20 items) substituting {"$item": "sub.path"} ("" for the whole item) and {"$index": true} in `arguments`.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Step name for references (default: its position, "1", "2", ...).' },
              mcp: { type: 'string' },
              tool: { type: 'string' },
              memory: { type: 'string' },
              resource: { type: 'string' },
              prompt: { type: 'string' },
              arguments: { type: 'object' },
              when: {
                type: 'object',
                description: 'Run only when the referenced earlier step meets this condition.',
                properties: {
                  $from: { type: 'string' },
                  path: { type: 'string' },
                  exists: { type: 'boolean' },
                  nonEmpty: { type: 'boolean' },
                  equals: {},
                  notEquals: {},
                },
                required: ['$from'],
              },
              forEach: {
                type: 'object',
                description: 'Fan out over an array from an earlier step (max 20 items).',
                properties: {
                  $from: { type: 'string' },
                  path: { type: 'string' },
                  limit: { type: 'number' },
                },
                required: ['$from'],
              },
              select: { type: 'array', items: { type: 'string' } },
              maxChars: { type: 'number' },
              until: { type: 'object', description: 'As `until` of a single call.' },
              saveFile: {
                type: 'object',
                description: 'As `saveFile` of a single call: download the file this step\'s result describes. Not with `forEach`.',
                properties: { from: { type: 'string' }, path: { type: 'string' }, overwrite: { type: 'boolean' } },
                required: ['from', 'path'],
              },
            },
          },
        },
        mode: {
          type: 'string',
          enum: ['parallel', 'sequential'],
          description: 'Batch order (default parallel). Use sequential when steps change shared state.',
        },
        concurrency: { type: 'number', description: 'Parallel steps at a time, 1-16 (default 8).' },
        stopOnError: { type: 'boolean', description: 'Sequential batch: skip the rest after a failure (default true).' },
        select: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Return only these JSON paths of the reply, e.g. "items[*].id", "items[0:20]", "total". Later batch steps still see the full result.',
        },
        maxChars: { type: 'number', description: 'Limit for the text of this reply (default 40000, 0 = no limit).' },
        result: {
          type: 'string',
          description: 'Id of a cut result. Reads a part of it without calling the tool again: with `select`, `search` or `offset`.',
        },
        search: { type: 'string', description: 'With `result`: words to find; returns the matching parts and their paths.' },
        offset: { type: 'number', description: 'With `result`: character position to read from.' },
        cwd: {
          type: 'string',
          description: 'Current project working directory for project-scoped MCP resolution.',
        },
        background: {
          type: 'boolean',
          description: 'Return a job id at once and keep the call running. Poll with agentic_call(job). Also for a batch or a macro.',
        },
        job: { type: 'string', description: 'Job id from a background call. Returns its state, or the result once it has finished.' },
        waitMs: { type: 'number', description: 'With job: wait up to this many milliseconds for the job to finish.' },
        cancel: { type: 'boolean', description: 'With job: cancel that job.' },
      },
    },
    annotations: {
      title: 'Agentic Direct Tool Call (Pass-through & Memory Shortcut)',
    },
  },
  {
    name: 'agentic_manage',
    description:
      'Manage sub-MCP servers inside meta-agentic-mcp: install/attach new local or remote MCPs, remove MCPs, toggle autoUpdate, pin/unpin versions, toggle read-only safety mode, set preserveRawOutput or tool risk overrides, trigger updates, or search the official MCP Registry (action="discover" with `query`, then action="install" with `registry`). IMPORTANT: External agents MUST use this tool for all MCP installation/configuration requests instead of editing client MCP config files directly. Sensitive changes are approved by the user, never by you: the user answers a prompt in the client or runs the `meta-agentic-mcp approve <id>` command from the reply. Secrets (API keys/tokens) must never be passed in chat—use `meta-agentic-mcp auth <mcp>` instead.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'install',
            'add',
            'remove',
            'set_auto_update',
            'pin',
            'unpin',
            'update',
            'set_read_only',
            'set_preserve_raw',
            'set_risk_override',
            'approve',
            'reject',
            'reload',
            'remember',
            'forget',
            'pin_mcp',
            'discover',
          ],
          description: 'Management operation to perform (including saving/forgetting feature memory shortcuts and pinning frequent MCPs).',
        },
        mcp: { type: 'string', description: 'Target sub-MCP name.' },
        query: { type: 'string', description: 'Search words for action="discover". Only these words are sent to the registry.' },
        limit: { type: 'number', description: 'Maximum number of discover results (default 10).' },
        registry: {
          type: 'string',
          description: 'Registry name from discover, e.g. "io.github.acme/files". Install resolves it to a pinned package or URL.',
        },
        approvalId: { type: 'string', description: 'Pending approval ID for approve/reject actions.' },
        memoryName: { type: 'string', description: 'Feature memory shortcut name for remember/forget actions.' },
        arguments: { type: 'object', description: 'Default arguments to store with a feature memory shortcut.' },
        calls: {
          type: 'array',
          items: { type: 'object' },
          description:
            'For remember: save these agentic_call batch steps as a macro (with `mode`, `stopOnError`). Inside step arguments {"$param": "name"} stands for a parameter and {"$template": "take-{name}.wav"} for text with parameters. Run it with agentic_call(memory, arguments).',
        },
        fromLast: { type: 'boolean', description: 'For remember: use the batch this session ran last instead of `calls`.' },
        replace: {
          type: 'object',
          description: 'For remember: turn values used in the steps into parameters, e.g. {"project": "demo"}.',
        },
        parameters: {
          type: 'object',
          description: 'For remember: {"name": {"description": "...", "default": ...}}. Without a default it is required.',
        },
        mode: { type: 'string', enum: ['parallel', 'sequential'] },
        stopOnError: { type: 'boolean' },
        triggers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Natural-language trigger phrases that invoke this saved feature memory on fast-path.',
        },
        description: { type: 'string', description: 'Short description for a saved feature memory shortcut.' },
        pinned: { type: 'boolean', description: 'Whether to pin a frequently used MCP for routing priority.' },
        clearRoutes: { type: 'boolean', description: 'When true with action="forget", clears learned route cache.' },
        transport: { type: 'string', enum: ['stdio', 'http', 'openapi'] },
        type: {
          type: 'string',
          enum: ['openapi'],
          description: 'For install/add: "openapi" serves each operation of an OpenAPI 3.x JSON spec as a tool (GET=read, POST/PUT/PATCH=write, DELETE=destructive).',
        },
        spec: { description: 'For type "openapi": a spec file path, an http(s) URL, or the JSON document.' },
        baseUrl: { type: 'string', description: 'For type "openapi": the API base URL when the spec names none or another one.' },
        auth: {
          type: 'object',
          description:
            'For type "openapi": {"type": "bearer" | "header" | "query", "name"?, "secret": "STORED_SECRET_NAME"}. Store the value first with `meta-agentic-mcp auth <name> --key STORED_SECRET_NAME`.',
        },
        command: { type: 'string' },
        args: { type: 'array', items: { type: 'string' } },
        url: { type: 'string' },
        env: { type: 'object' },
        headers: { type: 'object' },
        alias: { type: 'string' },
        purpose: { type: 'string' },
        sessionMode: { type: 'string', enum: ['shared', 'per-session'] },
        enabled: { type: 'boolean' },
        autoUpdate: { type: 'boolean' },
        version: { type: 'string' },
        readOnly: { type: 'boolean' },
        preserveRawOutput: { type: 'boolean' },
        tool: { type: 'string' },
        riskLevel: { type: 'string', enum: ['read', 'write', 'destructive', 'external'] },
      },
      required: ['action'],
    },
    annotations: {
      title: 'Agentic MCP Management',
      destructiveHint: false,
    },
  },
  {
    name: 'agentic_status',
    description:
      'See what is connected and how to call it. Without parameters: every sub-MCP by `name` with its state and tool names grouped by risk. To find a tool, pass `query` (words, any language; searches all sub-MCPs). To get the exact arguments of one tool before calling it, pass `mcp` and `tool`: the full `inputSchema` is returned. `mcp` alone lists its tools with arguments. Idle sub-MCPs are not started: their last known tools are returned (`toolsSource: "cache"`); one that cannot start has `state: "broken"` and a `problem`. Secrets and past arguments are never included.',
    inputSchema: {
      type: 'object',
      properties: {
        mcp: { type: 'string', description: 'Sub-MCP to look at.' },
        tool: { type: 'string', description: 'Tool whose full definition and inputSchema to return.' },
        query: {
          type: 'string',
          description: 'Words to search for in tool names, arguments and descriptions. English words work best.',
        },
        detail: {
          type: 'string',
          enum: ['names', 'tools', 'full'],
          description: 'names (default), tools (arguments and one-line descriptions) or full (everything; can be very large).',
        },
        list: {
          type: 'string',
          enum: ['resources', 'prompts'],
          description: 'With `mcp`: list its resources or prompts (starts it if needed). Use them with agentic_call.',
        },
        includeLogs: { type: 'boolean', description: 'Include recent audit/update/rollback log entries (default false).' },
        includeMemory: { type: 'boolean', description: 'true: more usage memory and shortcuts. false: none. Default: a short summary.' },
        logLimit: { type: 'number', description: 'Maximum number of log entries to return (default 20).' },
        cwd: { type: 'string', description: 'Optional project working directory to include project-scoped MCPs.' },
      },
    },
    annotations: {
      title: 'Agentic MCP Status, Memory & Logs',
      readOnlyHint: true,
    },
  },
];

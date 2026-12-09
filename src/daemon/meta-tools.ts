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
      'Directly invoke a known sub-MCP tool or a saved feature memory shortcut (pass-through) without invoking the internal routing LLM. Fastest path when the exact MCP+tool or a saved `memory` shortcut name is known.',
    inputSchema: {
      type: 'object',
      properties: {
        mcp: { type: 'string', description: 'Registered sub-MCP name (required unless `memory` is set).' },
        tool: { type: 'string', description: 'Exact tool name exposed by that sub-MCP (required unless `memory` is set).' },
        memory: {
          type: 'string',
          description: 'Saved feature memory shortcut name to execute directly with its stored default arguments.',
        },
        arguments: {
          type: 'object',
          description: 'Arguments object to pass directly to the sub-MCP tool (merged over shortcut defaults when `memory` is used).',
        },
        cwd: {
          type: 'string',
          description: 'Current project working directory for project-scoped MCP resolution.',
        },
      },
    },
    annotations: {
      title: 'Agentic Direct Tool Call (Pass-through & Memory Shortcut)',
    },
  },
  {
    name: 'agentic_manage',
    description:
      'Manage sub-MCP servers inside meta-agentic-mcp: install/attach new local or remote MCPs, remove MCPs, toggle autoUpdate, pin/unpin versions, toggle read-only safety mode, set preserveRawOutput or tool risk overrides, trigger updates, or approve/reject pending changes. IMPORTANT: External agents MUST use this tool for all MCP installation/configuration requests instead of editing client MCP config files directly. Sensitive changes require explicit user approval, and secrets (API keys/tokens) must never be passed in chat—use `meta-agentic-mcp auth <mcp>` instead.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'install',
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
          ],
          description: 'Management operation to perform (including saving/forgetting feature memory shortcuts and pinning frequent MCPs).',
        },
        mcp: { type: 'string', description: 'Target sub-MCP name.' },
        approvalId: { type: 'string', description: 'Pending approval ID for approve/reject actions.' },
        memoryName: { type: 'string', description: 'Feature memory shortcut name for remember/forget actions.' },
        arguments: { type: 'object', description: 'Default arguments to store with a feature memory shortcut.' },
        triggers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Natural-language trigger phrases that invoke this saved feature memory on fast-path.',
        },
        description: { type: 'string', description: 'Short description for a saved feature memory shortcut.' },
        pinned: { type: 'boolean', description: 'Whether to pin a frequently used MCP for routing priority.' },
        clearRoutes: { type: 'boolean', description: 'When true with action="forget", clears learned route cache.' },
        transport: { type: 'string', enum: ['stdio', 'http'] },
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
      'List every connected sub-MCP by `name` (its config key) with its tools, and inspect versions, runtime states (idle/running/error), tool risk labels, frequently used MCPs/tools & saved feature memory shortcuts, pending approvals, and recent routing/update/rollback audit logs. Use this to answer "which MCPs are connected and what can they do?". Idle sub-MCPs are not started: their last known tools are returned with `toolsSource: "cache"` (`"live"` when running, `"none"` when never listed). Secrets such as headers and env values are never included.',
    inputSchema: {
      type: 'object',
      properties: {
        mcp: { type: 'string', description: 'Optional filter for a specific sub-MCP.' },
        includeLogs: { type: 'boolean', description: 'Include recent audit/update/rollback log entries.' },
        includeMemory: { type: 'boolean', description: 'Include frequent MCP/tool usage memory and saved feature shortcuts (default true).' },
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

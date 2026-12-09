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
      'Directly invoke a known sub-MCP tool (pass-through) without invoking the internal routing LLM. Fastest path when the exact MCP name and tool name are already known.',
    inputSchema: {
      type: 'object',
      properties: {
        mcp: { type: 'string', description: 'Registered sub-MCP name.' },
        tool: { type: 'string', description: 'Exact tool name exposed by that sub-MCP.' },
        arguments: {
          type: 'object',
          description: 'Arguments object to pass directly to the sub-MCP tool.',
        },
        cwd: {
          type: 'string',
          description: 'Current project working directory for project-scoped MCP resolution.',
        },
      },
      required: ['mcp', 'tool'],
    },
    annotations: {
      title: 'Agentic Direct Tool Call (Pass-through)',
    },
  },
  {
    name: 'agentic_manage',
    description:
      'Manage sub-MCP servers inside agentic-mcp: install/attach new local or remote MCPs, remove MCPs, toggle autoUpdate, pin/unpin versions, toggle read-only safety mode, set preserveRawOutput or tool risk overrides, trigger updates, or approve/reject pending changes. IMPORTANT: External agents MUST use this tool for all MCP installation/configuration requests instead of editing client MCP config files directly. Sensitive changes require explicit user approval, and secrets (API keys/tokens) must never be passed in chat—use `agentic-mcp auth <mcp>` instead.',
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
          ],
          description: 'Management operation to perform.',
        },
        mcp: { type: 'string', description: 'Target sub-MCP name.' },
        approvalId: { type: 'string', description: 'Pending approval ID for approve/reject actions.' },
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
      'Inspect connected sub-MCP servers, their versions, runtime states (idle/running/error), tool risk labels, pending approvals, and recent routing/update/rollback audit logs.',
    inputSchema: {
      type: 'object',
      properties: {
        mcp: { type: 'string', description: 'Optional filter for a specific sub-MCP.' },
        includeLogs: { type: 'boolean', description: 'Include recent audit/update/rollback log entries.' },
        logLimit: { type: 'number', description: 'Maximum number of log entries to return (default 20).' },
        cwd: { type: 'string', description: 'Optional project working directory to include project-scoped MCPs.' },
      },
    },
    annotations: {
      title: 'Agentic MCP Status & Logs',
      readOnlyHint: true,
    },
  },
];

export type TransportType = 'stdio' | 'http' | 'openapi';
export type SessionMode = 'shared' | 'per-session';
export type RiskLevel = 'read' | 'write' | 'destructive' | 'external';
export type RouterBackendType =
  | 'anthropic'
  | 'openai'
  | 'xai'
  | 'openrouter'
  | 'gemini'
  | 'ollama'
  | 'openai-compatible'
  | 'cli-claude'
  | 'cli-codex'
  | 'cli-custom'
  | 'heuristic';

export interface PackageSpec {
  manager: 'npm' | 'pypi' | 'custom';
  name: string;
  version?: string;
}

export interface OAuthConfig {
  clientId?: string;
  clientSecretSecret?: string;
  scopes?: string[];
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  registrationEndpoint?: string;
  issuer?: string;
  resource?: string;
  callbackPort?: number;
  clientName?: string;
  dynamicRegistration?: boolean;
}

export interface SubMcpConfig {
  name: string;
  alias?: string;
  purpose?: string;
  transport: TransportType;
  // stdio fields
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  // http fields
  url?: string;
  headers?: Record<string, string>;
  authType?: 'none' | 'bearer' | 'oauth';
  oauth?: OAuthConfig;
  /** transport "openapi": a REST API whose operations are served as tools. */
  openapi?: import('../mcp/openapi-client.js').OpenApiSource;
  // lifecycle & update policy
  enabled: boolean;
  autoUpdate: boolean;
  updateIntervalHours?: number;
  pinnedVersion?: string | null;
  currentVersion?: string;
  stabilityGraceHours?: number;
  packageSpec?: PackageSpec;
  sessionMode: SessionMode;
  idleTimeoutMs?: number;
  callTimeoutMs?: number;
  /** Upper limit for one call that keeps reporting progress. */
  maxCallDurationMs?: number;
  preserveRawOutput?: boolean;
  toolRiskOverrides?: Record<string, RiskLevel>;
  /** Start even when the git worktree it runs from has another branch than at its first start. */
  allowMovingSource?: boolean;
  // metadata
  source?: string;
  scope?: 'global' | 'project';
  projectRoot?: string;
}

export interface RouterBackendConfig {
  type: RouterBackendType;
  model?: string;
  apiKeySecret?: string;
  baseUrl?: string;
  cliCommand?: string;
  cliArgs?: string[];
  timeoutMs?: number;
}

export interface RouterConfig {
  primary: RouterBackendConfig;
  fallbacks: RouterBackendConfig[];
  maxSteps: number;
  maxRetries: number;
  maxTokens: number;
  timeoutMs: number;
  summaryCharThreshold: number;
  /** How long a backend that failed is skipped before it is tried again. */
  backendCooldownMs: number;
}

export interface SecurityConfig {
  readOnlyMode: boolean;
  requireApprovalForManage: boolean;
  requireApprovalForMajorUpdate: boolean;
  requireApprovalForDestructive: boolean;
  /** 'user': only the person approves (elicitation or CLI). 'chat': the agent may relay it. Never settable from chat. */
  approvalChannel: 'user' | 'chat';
  /**
   * For CI only: `approve` and `trust` also work without an interactive terminal.
   * Only a hand edit of config.json sets it; chat, the CLI and `import` never do.
   */
  allowNonInteractiveApproval: boolean;
  approvalTtlMinutes: number;
  maskSecretsInLogs: boolean;
  logRetentionDays: number;
  maxLogSizeBytes: number;
}

export interface MemoryConfig {
  enabled: boolean;
  fastPathEnabled: boolean;
  fastPathMinHits: number;
  similarityThreshold: number;
  maxLearnedRoutes: number;
  maxToolStats: number;
}

export interface HttpBridgeConfig {
  enabled: boolean;
  host: string;
  port: number;
  tokenPath?: string;
}

/** Replacing the running daemon with a newly installed build. */
export interface HandoffConfig {
  enabled: boolean;
  checkIntervalMs: number;
  /** The installed files must stay unchanged this long, so a running `npm install` is never acted on. */
  settleMs: number;
  /** Sub-MCPs must have been unused this long, because the handoff stops them. */
  idleMs: number;
}

export interface DaemonConfig {
  homeDir: string;
  socketPath: string;
  pidPath: string;
  lockPath: string;
  logDir: string;
  cacheDir: string;
  backupDir: string;
  updateCheckIntervalHours: number;
  defaultIdleTimeoutMs: number;
  defaultCallTimeoutMs: number;
  /** Progress reports restart a call's timeout, but never past this limit. */
  maxCallDurationMs: number;
  /** How long a stopping daemon waits for running calls. */
  drainTimeoutMs: number;
  /** Background jobs inside agentic_call that may run at once. */
  maxBackgroundJobs: number;
  handoff: HandoffConfig;
  capturedPath?: string;
  httpBridge: HttpBridgeConfig;
}

export interface DiscoveryConfig {
  /** Base URL of the MCP Registry searched by agentic_manage(action="discover"). */
  registryUrl: string;
}

export interface ResultsConfig {
  /** Text plus structuredContent of one reply; 0 = no limit. */
  maxChars: number;
  /** How long and how much of the full results is kept for reading in parts. */
  keepHours: number;
  maxStoreMb: number;
}

export interface AgenticConfig {
  version: number;
  daemon: DaemonConfig;
  router: RouterConfig;
  security: SecurityConfig;
  memory: MemoryConfig;
  discovery: DiscoveryConfig;
  results: ResultsConfig;
  /** Updating the hub itself from the repository recorded in installed-source.json. */
  selfUpdate?: SelfUpdateConfig;
  mcps: Record<string, SubMcpConfig>;
}

export interface SelfUpdateConfig {
  /** When the hub is behind its branch, run `self-update --from` by itself while no request runs. */
  auto: boolean;
}

export interface ProjectMcpFile {
  mcps?: Record<string, Partial<SubMcpConfig>>;
  mcpServers?: Record<string, Record<string, unknown>>;
  security?: Partial<SecurityConfig>;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface QuarantineRecord {
  reason: string;
  /** Hash of the exact definition that was blocked; approval only covers this one. */
  fingerprint: string;
  since: string;
  /** Start of the flagged text. Shown to the user when deciding, never to an agent. */
  excerpt?: string;
}

export interface SchemaChangeSummary {
  at: string;
  added: string[];
  removed: string[];
  modified: string[];
  newHighRisk: string[];
}

export interface CachedToolMetadata {
  mcpName: string;
  version?: string;
  schemaHash: string;
  updatedAt: string;
  tools: McpToolDefinition[];
  riskLabels: Record<string, RiskLevel>;
  riskClassifierVersion?: number;
  scope?: 'global' | 'project';
  projectRoot?: string;
  /** Server features from initialize: 'resources', 'prompts'. */
  features?: string[];
  /** initialize `instructions` from the server, kept only when they are not poisoned. */
  serverInstructions?: string;
  /** The server's instructions looked like an instruction to the model and were withheld. */
  serverInstructionsWithheld?: boolean;
  /** Tools withheld because their definition carries instructions aimed at the model. */
  quarantined?: Record<string, QuarantineRecord>;
  /** Fingerprints of flagged definitions the user approved. */
  acceptedFingerprints?: string[];
  lastChange?: SchemaChangeSummary;
  /** Entries of the last tools/list reply that were no usable tool definitions. */
  droppedTools?: number;
}

export interface McpContentBlock {
  type: 'text' | 'image' | 'audio' | 'resource' | string;
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface McpToolCallResult {
  content: McpContentBlock[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface ProgressEvent {
  progressToken?: string | number;
  progress: number;
  total?: number;
  message: string;
}

export interface ReverseRequestHandler {
  /** Session that owns the call; a shared sub-MCP must never ask another session. */
  ownerId?: string;
  listRoots?: () => Promise<Array<{ uri: string; name?: string }>>;
  elicit?: (params: {
    message: string;
    requestedSchema?: Record<string, unknown>;
  }) => Promise<{ action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }>;
}

export interface PendingApproval {
  id: string;
  kind: 'install' | 'remove' | 'policy' | 'major_update' | 'rug_pull' | 'destructive';
  mcpName: string;
  summary: string;
  details: Record<string, unknown>;
  /** The exact command, URL or call being approved. */
  target?: string;
  fingerprint?: string;
  createdAt: string;
  expiresAt: string;
  status: 'pending' | 'approved' | 'rejected' | 'used';
}

export interface McpUsageMemory {
  mcpName: string;
  count: number;
  pinned: boolean;
  lastUsedAt: string;
  avgDurationMs: number;
}

export interface ToolUsageMemory {
  key: string; // `${mcpName}.${toolName}`
  mcpName: string;
  toolName: string;
  count: number;
  lastUsedAt: string;
  avgDurationMs: number;
  lastArgs?: Record<string, unknown>;
}

export interface RouteMemoryEntry {
  key: string; // normalized query, plus context when the ask had one
  tokens: string[];
  mcpName: string;
  toolName: string;
  defaultArgs?: Record<string, unknown>;
  hits: number;
  lastBackend?: string;
  cwd?: string;
  lastUsedAt: string;
  /** Present only for routes recorded with the facts a fast path needs. Older entries omit them. */
  risk?: RiskLevel;
  singleStep?: boolean;
  finished?: boolean;
  schemaHash?: string;
  /** A stored argument was masked. Such a route is never replayed. */
  masked?: boolean;
}

/** A saved list of batch steps. Arguments may hold `$param` and `$template` placeholders. */
export interface MacroDefinition {
  calls: Array<Record<string, unknown>>;
  mode?: 'parallel' | 'sequential';
  concurrency?: number;
  stopOnError?: boolean;
  parameters: Record<string, { description?: string; default?: unknown }>;
}

export interface FeatureShortcutMemory {
  name: string;
  mcpName: string;
  toolName: string;
  arguments: Record<string, unknown>;
  triggers: string[];
  /** Set for macros; mcpName and toolName are then empty. */
  macro?: MacroDefinition;
  description?: string;
  cwd?: string;
  hits: number;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
}

export interface MemoryStoreData {
  version: number;
  fastPathHits: number;
  mcps: Record<string, McpUsageMemory>;
  tools: Record<string, ToolUsageMemory>;
  routes: Record<string, RouteMemoryEntry>;
  shortcuts: Record<string, FeatureShortcutMemory>;
}

export interface AuditLogEntry {
  timestamp: string;
  event:
    | 'routing'
    | 'tool_call'
    | 'update'
    | 'rollback'
    | 'healthcheck'
    | 'approval'
    | 'manage'
    | 'security'
    | 'daemon'
    | 'download';
  sessionId?: string;
  cwd?: string;
  mcpName?: string;
  toolName?: string;
  riskLevel?: RiskLevel;
  status: 'ok' | 'error' | 'blocked' | 'pending' | 'rolled_back' | 'cancelled';
  durationMs?: number;
  retries?: number;
  tokensUsed?: number;
  message?: string;
  /** Set on failed tool calls: argument, unknown-tool, timeout, sub-mcp or blocked. */
  errorKind?: import('../logging/failure.js').FailureKind;
  details?: Record<string, unknown>;
}

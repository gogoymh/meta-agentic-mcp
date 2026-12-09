import {
  McpToolCallResult,
  McpToolDefinition,
  ReverseRequestHandler,
} from '../config/types.js';

export interface ToolCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  reverseHandler?: ReverseRequestHandler;
}

export interface SubMcpClient {
  readonly mcpName: string;
  readonly transport: 'stdio' | 'http';
  readonly pid?: number;
  isConnected(): boolean;
  connect(timeoutMs?: number): Promise<void>;
  listTools(timeoutMs?: number): Promise<McpToolDefinition[]>;
  callTool(
    toolName: string,
    args: Record<string, unknown>,
    options?: ToolCallOptions,
  ): Promise<McpToolCallResult>;
  ping(timeoutMs?: number): Promise<boolean>;
  close(): Promise<void>;
  getDebugLogs(): string[];
  onClose(listener: () => void): void;
}

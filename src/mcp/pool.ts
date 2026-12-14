import {
  AgenticConfig,
  CachedToolMetadata,
  McpToolCallResult,
  McpToolDefinition,
  ReverseRequestHandler,
  RiskLevel,
  SubMcpConfig,
} from '../config/types.js';
import { SecretStore } from '../config/secrets.js';
import { ConfigStore } from '../config/store.js';
import { AuditLogger } from '../logging/audit.js';
import { classifyTools, computeSchemaHash, RiskClassifierFn } from '../security/risk-labeler.js';
import { SubMcpClient } from './client-interface.js';
import { StdioMcpClient } from './stdio-client.js';
import { HttpMcpClient } from './http-client.js';

export interface PoolInstance {
  key: string;
  mcpName: string;
  config: SubMcpConfig;
  client: SubMcpClient;
  sessionId?: string;
  cwd?: string;
  inFlight: number;
  lastUsedAt: number;
  startedAt: number;
  state: 'running' | 'swapping' | 'closed' | 'error';
  lastError?: string;
  idleWaiters: Array<() => void>;
}

export interface PoolStatusSnapshot {
  key: string;
  mcpName: string;
  transport: 'stdio' | 'http';
  sessionMode: 'shared' | 'per-session';
  sessionId?: string;
  state: PoolInstance['state'];
  inFlight: number;
  pid?: number;
  version?: string;
  lastUsedAt: number;
  lastError?: string;
}

export class SubMcpPool {
  private readonly instances: Map<string, PoolInstance> = new Map();
  private readonly pendingConnects: Map<string, Promise<PoolInstance>> = new Map();
  private readonly configStore: ConfigStore;
  private readonly secretStore: SecretStore;
  private readonly auditLogger: AuditLogger;
  private config: AgenticConfig;
  private toolCache: Record<string, CachedToolMetadata>;
  private idleTimer: NodeJS.Timeout | null = null;
  private agentRiskClassifier?: RiskClassifierFn;
  private onToolsChanged?: (mcpName: string) => void;

  constructor(
    config: AgenticConfig,
    configStore: ConfigStore,
    secretStore: SecretStore,
    auditLogger: AuditLogger,
  ) {
    this.config = config;
    this.configStore = configStore;
    this.secretStore = secretStore;
    this.auditLogger = auditLogger;
    this.toolCache = configStore.loadToolCache();
  }

  public setAgentRiskClassifier(fn: RiskClassifierFn): void {
    this.agentRiskClassifier = fn;
  }

  public setOnToolsChanged(fn: (mcpName: string) => void): void {
    this.onToolsChanged = fn;
  }

  public updateConfig(config: AgenticConfig): void {
    this.config = config;
  }

  public startIdleReaper(intervalMs = 5_000): void {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      void this.reapIdleInstances();
    }, intervalMs);
    this.idleTimer.unref();
  }

  public stopIdleReaper(): void {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  public getEffectiveMcps(cwd?: string): Record<string, SubMcpConfig> {
    return this.configStore.resolveEffectiveMcps(this.config, cwd);
  }

  public getCachedMetadata(mcpName: string): CachedToolMetadata | undefined {
    return this.toolCache[mcpName];
  }

  public getAllCachedMetadata(): Record<string, CachedToolMetadata> {
    return { ...this.toolCache };
  }

  public getInstanceKey(mcp: SubMcpConfig, sessionId?: string, cwd?: string): string {
    const scopePart = mcp.scope === 'project' && mcp.projectRoot ? `proj:${mcp.projectRoot}` : 'global';
    if (mcp.sessionMode === 'per-session') {
      return `${scopePart}:${mcp.name}:session:${sessionId ?? 'default'}`;
    }
    if (mcp.scope === 'project' && cwd) {
      return `${scopePart}:${mcp.name}`;
    }
    return `${scopePart}:${mcp.name}:shared`;
  }

  public isRunning(mcpName: string, sessionId?: string, cwd?: string): boolean {
    const mcps = this.getEffectiveMcps(cwd);
    const mcp = mcps[mcpName];
    if (!mcp) return false;
    const key = this.getInstanceKey(mcp, sessionId, cwd);
    const inst = this.instances.get(key);
    return Boolean(inst && inst.client.isConnected());
  }

  public getInFlightCount(mcpName: string): number {
    let total = 0;
    for (const inst of this.instances.values()) {
      if (inst.mcpName === mcpName) {
        total += inst.inFlight;
      }
    }
    return total;
  }

  public hasActivePerSessionInstance(mcpName: string): boolean {
    for (const inst of this.instances.values()) {
      if (inst.mcpName === mcpName && inst.config.sessionMode === 'per-session' && inst.client.isConnected()) {
        return true;
      }
    }
    return false;
  }

  public getStatusSnapshots(): PoolStatusSnapshot[] {
    return [...this.instances.values()].map((inst) => ({
      key: inst.key,
      mcpName: inst.mcpName,
      transport: inst.config.transport,
      sessionMode: inst.config.sessionMode,
      sessionId: inst.sessionId,
      state: inst.state,
      inFlight: inst.inFlight,
      pid: inst.client.pid,
      version: inst.config.currentVersion,
      lastUsedAt: inst.lastUsedAt,
      lastError: inst.lastError,
    }));
  }

  public createClient(mcp: SubMcpConfig, effectiveCwd?: string): SubMcpClient {
    if (mcp.transport === 'http') {
      const headers = this.secretStore.resolveHeaders(mcp.headers);
      return new HttpMcpClient(mcp, headers, { secretStore: this.secretStore });
    }
    const env = this.secretStore.buildIsolatedEnv(mcp, this.config.daemon.capturedPath);
    return new StdioMcpClient(mcp, env, effectiveCwd ?? mcp.projectRoot);
  }

  /**
   * Lazy-start: connects the sub-MCP only when actually requested.
   */
  public async getOrStartInstance(
    mcpName: string,
    opts?: { sessionId?: string; cwd?: string },
  ): Promise<PoolInstance> {
    const mcps = this.getEffectiveMcps(opts?.cwd);
    const mcp = mcps[mcpName];
    if (!mcp) {
      throw new Error(`Unknown sub-MCP: "${mcpName}"`);
    }
    if (!mcp.enabled) {
      throw new Error(`Sub-MCP "${mcpName}" is disabled`);
    }

    const key = this.getInstanceKey(mcp, opts?.sessionId, opts?.cwd);
    const existing = this.instances.get(key);
    if (existing && existing.client.isConnected() && existing.state === 'running') {
      existing.lastUsedAt = Date.now();
      return existing;
    }

    const inflightConnect = this.pendingConnects.get(key);
    if (inflightConnect) {
      return inflightConnect;
    }

    const connectPromise = (async (): Promise<PoolInstance> => {
      const client = this.createClient(mcp, opts?.cwd);
      await client.connect(mcp.callTimeoutMs ?? this.config.daemon.defaultCallTimeoutMs);
      const now = Date.now();
      const inst: PoolInstance = {
        key,
        mcpName,
        config: mcp,
        client,
        sessionId: mcp.sessionMode === 'per-session' ? opts?.sessionId : undefined,
        cwd: opts?.cwd ?? mcp.projectRoot,
        inFlight: 0,
        lastUsedAt: now,
        startedAt: now,
        state: 'running',
        idleWaiters: [],
      };

      client.onClose(() => {
        if (this.instances.get(key) === inst) {
          inst.state = 'closed';
        }
      });

      this.instances.set(key, inst);
      await this.refreshMetadataFromClient(mcp, client);
      return inst;
    })();

    this.pendingConnects.set(key, connectPromise);
    try {
      return await connectPromise;
    } finally {
      this.pendingConnects.delete(key);
    }
  }

  public async refreshMetadataFromClient(
    mcp: SubMcpConfig,
    client: SubMcpClient,
  ): Promise<CachedToolMetadata> {
    const tools = await client.listTools(mcp.callTimeoutMs ?? 15_000);
    const schemaHash = computeSchemaHash(tools);
    const existing = this.toolCache[mcp.name];
    let riskLabels: Record<string, RiskLevel>;

    if (existing && existing.schemaHash === schemaHash && !mcp.toolRiskOverrides) {
      riskLabels = existing.riskLabels;
    } else {
      riskLabels = await classifyTools(tools, mcp.toolRiskOverrides, this.agentRiskClassifier);
    }

    const metadata: CachedToolMetadata = {
      mcpName: mcp.name,
      version: mcp.currentVersion,
      schemaHash,
      updatedAt: new Date().toISOString(),
      tools,
      riskLabels,
    };

    const changed = !existing || existing.schemaHash !== schemaHash;
    this.toolCache[mcp.name] = metadata;
    this.configStore.saveToolCache(this.toolCache);

    if (changed && this.onToolsChanged) {
      this.onToolsChanged(mcp.name);
    }
    return metadata;
  }

  public async ensureToolsKnown(
    mcpName: string,
    opts?: { sessionId?: string; cwd?: string; forceRefresh?: boolean },
  ): Promise<CachedToolMetadata> {
    const mcps = this.getEffectiveMcps(opts?.cwd);
    const mcp = mcps[mcpName];
    if (!mcp) {
      throw new Error(`Unknown sub-MCP: "${mcpName}"`);
    }
    if (!opts?.forceRefresh && this.toolCache[mcpName]) {
      // Apply any fresh user overrides immediately
      if (mcp.toolRiskOverrides) {
        this.toolCache[mcpName].riskLabels = {
          ...this.toolCache[mcpName].riskLabels,
          ...mcp.toolRiskOverrides,
        };
      }
      return this.toolCache[mcpName];
    }
    const inst = await this.getOrStartInstance(mcpName, opts);
    return this.refreshMetadataFromClient(mcp, inst.client);
  }

  public async callTool(
    mcpName: string,
    toolName: string,
    args: Record<string, unknown>,
    opts?: {
      sessionId?: string;
      cwd?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      reverseHandler?: ReverseRequestHandler;
    },
  ): Promise<McpToolCallResult> {
    const start = Date.now();
    const inst = await this.getOrStartInstance(mcpName, {
      sessionId: opts?.sessionId,
      cwd: opts?.cwd,
    });

    inst.inFlight += 1;
    inst.lastUsedAt = Date.now();
    try {
      const result = await inst.client.callTool(toolName, args, {
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs ?? inst.config.callTimeoutMs ?? this.config.daemon.defaultCallTimeoutMs,
        reverseHandler: opts?.reverseHandler,
      });
      inst.lastUsedAt = Date.now();
      const riskLevel = this.toolCache[mcpName]?.riskLabels[toolName];
      this.auditLogger.log({
        event: 'tool_call',
        sessionId: opts?.sessionId,
        cwd: opts?.cwd,
        mcpName,
        toolName,
        riskLevel,
        status: result.isError ? 'error' : 'ok',
        durationMs: Date.now() - start,
      });
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      inst.lastError = message;
      const isCancelled = /cancelled/i.test(message);
      this.auditLogger.log({
        event: 'tool_call',
        sessionId: opts?.sessionId,
        cwd: opts?.cwd,
        mcpName,
        toolName,
        status: isCancelled ? 'cancelled' : 'error',
        durationMs: Date.now() - start,
        message,
      });
      throw err;
    } finally {
      inst.inFlight = Math.max(0, inst.inFlight - 1);
      if (inst.inFlight === 0 && inst.idleWaiters.length > 0) {
        const waiters = inst.idleWaiters.splice(0);
        for (const w of waiters) w();
      }
    }
  }

  /**
   * Waits until all in-flight calls on an MCP reach 0 before hot-swapping.
   */
  public async waitForIdle(mcpName: string, maxWaitMs = 15_000): Promise<boolean> {
    if (this.getInFlightCount(mcpName) === 0) return true;
    return new Promise<boolean>((resolve) => {
      const deadline = setTimeout(() => resolve(false), maxWaitMs);
      deadline.unref();

      const check = () => {
        if (this.getInFlightCount(mcpName) === 0) {
          clearTimeout(deadline);
          resolve(true);
        }
      };

      for (const inst of this.instances.values()) {
        if (inst.mcpName === mcpName && inst.inFlight > 0) {
          inst.idleWaiters.push(check);
        }
      }
      check();
    });
  }

  /**
   * Graceful hot-swap: stages a new client, validates healthcheck & tools/list,
   * swaps atomically when idle, and retires old client cleanly.
   */
  public async hotSwap(
    mcpName: string,
    newConfig: SubMcpConfig,
    options?: { maxWaitIdleMs?: number },
  ): Promise<{ tools: McpToolDefinition[]; metadata: CachedToolMetadata }> {
    const idle = await this.waitForIdle(mcpName, options?.maxWaitIdleMs ?? 15_000);
    if (!idle) {
      throw new Error(`Sub-MCP "${mcpName}" remained busy; deferring hot-swap to next cycle`);
    }

    // 1. Stage candidate client and healthcheck
    const stagedClient = this.createClient(newConfig);
    try {
      await stagedClient.connect(newConfig.callTimeoutMs ?? 15_000);
      const tools = await stagedClient.listTools(newConfig.callTimeoutMs ?? 15_000);
      const schemaHash = computeSchemaHash(tools);
      const riskLabels = await classifyTools(tools, newConfig.toolRiskOverrides, this.agentRiskClassifier);

      const metadata: CachedToolMetadata = {
        mcpName,
        version: newConfig.currentVersion,
        schemaHash,
        updatedAt: new Date().toISOString(),
        tools,
        riskLabels,
      };

      // 2. Swap active shared instance atomically
      const key = this.getInstanceKey(newConfig);
      const oldInst = this.instances.get(key);
      const now = Date.now();
      const nextInst: PoolInstance = {
        key,
        mcpName,
        config: newConfig,
        client: stagedClient,
        inFlight: 0,
        lastUsedAt: now,
        startedAt: now,
        state: 'running',
        idleWaiters: [],
      };
      stagedClient.onClose(() => {
        if (this.instances.get(key) === nextInst) {
          nextInst.state = 'closed';
        }
      });

      this.instances.set(key, nextInst);
      this.toolCache[mcpName] = metadata;
      this.configStore.saveToolCache(this.toolCache);

      // 3. Retire old instance cleanly
      if (oldInst) {
        oldInst.state = 'closed';
        await oldInst.client.close();
      }

      if (this.onToolsChanged) {
        this.onToolsChanged(mcpName);
      }
      return { tools, metadata };
    } catch (err) {
      await stagedClient.close();
      throw err;
    }
  }

  public async reapIdleInstances(now = Date.now()): Promise<string[]> {
    const reaped: string[] = [];
    for (const [key, inst] of this.instances.entries()) {
      if (inst.inFlight > 0) continue;
      // Preserve active stateful per-session instances while their session is alive
      if (inst.config.sessionMode === 'per-session') continue;
      const timeout = inst.config.idleTimeoutMs ?? this.config.daemon.defaultIdleTimeoutMs;
      if (timeout > 0 && now - inst.lastUsedAt >= timeout) {
        inst.state = 'closed';
        await inst.client.close();
        this.instances.delete(key);
        reaped.push(key);
      }
    }
    return reaped;
  }

  /**
   * Clean up per-session stateful sub-MCP instances when an external session disconnects.
   */
  public async releaseSession(sessionId: string): Promise<string[]> {
    const released: string[] = [];
    for (const [key, inst] of this.instances.entries()) {
      if (inst.sessionId === sessionId) {
        inst.state = 'closed';
        await inst.client.close();
        this.instances.delete(key);
        released.push(key);
      }
    }
    return released;
  }

  public async stopMcp(mcpName: string): Promise<void> {
    for (const [key, inst] of this.instances.entries()) {
      if (inst.mcpName === mcpName) {
        inst.state = 'closed';
        await inst.client.close();
        this.instances.delete(key);
      }
    }
  }

  public async closeAll(): Promise<void> {
    this.stopIdleReaper();
    const all = [...this.instances.values()];
    this.instances.clear();
    await Promise.all(all.map((inst) => inst.client.close()));
  }
}

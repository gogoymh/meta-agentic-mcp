import {
  AgenticConfig,
  PendingApproval,
  SubMcpConfig,
} from '../config/types.js';
import { ConfigStore } from '../config/store.js';
import { AuditLogger } from '../logging/audit.js';
import { SubMcpPool } from '../mcp/pool.js';
import { ApprovalManager, fingerprintCall } from '../security/approval.js';
import { describeLaunch, displaySafe } from '../util/display.js';
import { classifyTools, detectSchemaChanges, findQuarantined } from '../security/risk-labeler.js';

export interface PackageReleaseInfo {
  version: string;
  publishedAt?: string;
  /** Optional replacement command/args for local/custom registries or test fixtures */
  nextCommand?: string;
  nextArgs?: string[];
}

export interface VersionResolver {
  resolveLatest(mcp: SubMcpConfig): Promise<PackageReleaseInfo | null>;
}

export interface UpdateOutcome {
  mcpName: string;
  status:
    | 'updated'
    | 'up_to_date'
    | 'skipped_disabled'
    | 'skipped_pinned'
    | 'skipped_grace_period'
    | 'skipped_bad_version'
    | 'deferred_busy'
    | 'deferred_active_session'
    | 'approval_required'
    | 'rolled_back'
    | 'error';
  fromVersion?: string;
  toVersion?: string;
  approval?: PendingApproval;
  reason?: string;
}

export interface Semver {
  major: number;
  minor: number;
  patch: number;
}

export function parseSemver(version?: string): Semver | null {
  if (!version) return null;
  const cleaned = version.trim().replace(/^v/i, '');
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function compareSemver(a: string, b: string): number {
  const sa = parseSemver(a);
  const sb = parseSemver(b);
  if (!sa || !sb) return a.localeCompare(b);
  if (sa.major !== sb.major) return sa.major - sb.major;
  if (sa.minor !== sb.minor) return sa.minor - sb.minor;
  return sa.patch - sb.patch;
}

export function isMajorBump(fromVersion?: string, toVersion?: string): boolean {
  const a = parseSemver(fromVersion);
  const b = parseSemver(toVersion);
  if (!a || !b) return false;
  return b.major > a.major;
}

export class DefaultRegistryResolver implements VersionResolver {
  public async resolveLatest(mcp: SubMcpConfig): Promise<PackageReleaseInfo | null> {
    const spec = mcp.packageSpec;
    if (!spec || spec.manager === 'custom') return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    timer.unref();

    try {
      if (spec.manager === 'npm') {
        const encoded = encodeURIComponent(spec.name);
        const res = await fetch(`https://registry.npmjs.org/${encoded}`, {
          headers: { accept: 'application/json' },
          signal: controller.signal,
        });
        if (!res.ok) return null;
        const data = (await res.json()) as {
          'dist-tags'?: { latest?: string };
          time?: Record<string, string>;
        };
        const latest = data['dist-tags']?.latest;
        if (!latest) return null;
        return {
          version: latest,
          publishedAt: data.time?.[latest],
        };
      }

      if (spec.manager === 'pypi') {
        const res = await fetch(`https://pypi.org/pypi/${encodeURIComponent(spec.name)}/json`, {
          headers: { accept: 'application/json' },
          signal: controller.signal,
        });
        if (!res.ok) return null;
        const data = (await res.json()) as {
          info?: { version?: string };
          releases?: Record<string, Array<{ upload_time_iso_8601?: string }>>;
        };
        const latest = data.info?.version;
        if (!latest) return null;
        const publishedAt = data.releases?.[latest]?.[0]?.upload_time_iso_8601;
        return { version: latest, publishedAt };
      }
      return null;
    } catch {
      // Offline / network error: fail silently so local MCPs keep working
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

export class AutoUpdater {
  private config: AgenticConfig;
  private readonly configStore: ConfigStore;
  private readonly pool: SubMcpPool;
  private readonly auditLogger: AuditLogger;
  private readonly approvalManager: ApprovalManager;
  private resolver: VersionResolver;
  /** Applies a change to config.json and to the running configuration. */
  private commit = (change: (config: AgenticConfig) => void): void => {
    this.configStore.update(change, this.config);
    change(this.config);
  };
  private timer: NodeJS.Timeout | null = null;
  private readonly badVersions: Map<string, { version: string; failedAt: number; reason: string }> = new Map();
  private readonly badVersionCooldownMs = 24 * 60 * 60 * 1000;

  constructor(
    config: AgenticConfig,
    configStore: ConfigStore,
    pool: SubMcpPool,
    auditLogger: AuditLogger,
    approvalManager: ApprovalManager,
    resolver: VersionResolver = new DefaultRegistryResolver(),
  ) {
    this.config = config;
    this.configStore = configStore;
    this.pool = pool;
    this.auditLogger = auditLogger;
    this.approvalManager = approvalManager;
    this.resolver = resolver;
  }

  public setResolver(resolver: VersionResolver): void {
    this.resolver = resolver;
  }

  public setCommit(commit: (change: (config: AgenticConfig) => void) => void): void {
    this.commit = commit;
  }

  public updateConfig(config: AgenticConfig): void {
    this.config = config;
  }

  public getBadVersionRecord(mcpName: string): { version: string; failedAt: number; reason: string } | undefined {
    return this.badVersions.get(mcpName);
  }

  public start(): void {
    if (this.timer) return;
    const intervalMs = Math.max(1, this.config.daemon.updateCheckIntervalHours) * 60 * 60 * 1000;
    this.timer = setInterval(() => {
      this.checkAll().catch((err: unknown) =>
        this.auditLogger.log({
          event: 'update',
          status: 'error',
          message: `Update check failed: ${err instanceof Error ? err.message : String(err)}`,
        }),
      );
    }, intervalMs);
    this.timer.unref();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async checkAll(): Promise<UpdateOutcome[]> {
    const outcomes: UpdateOutcome[] = [];
    for (const mcpName of Object.keys(this.config.mcps)) {
      outcomes.push(await this.checkAndUpdate(mcpName));
    }
    return outcomes;
  }

  public async checkAndUpdate(
    mcpName: string,
    opts?: {
      force?: boolean;
      approved?: boolean;
      /** The version the user approved. A newer release since then needs its own decision. */
      approvedVersion?: string;
      /** Flagged definitions the user approved together with the update. */
      acceptFingerprints?: string[];
      maxWaitIdleMs?: number;
    },
  ): Promise<UpdateOutcome> {
    const mcp = this.config.mcps[mcpName];
    if (!mcp) {
      return { mcpName, status: 'error', reason: `Unknown MCP "${mcpName}"` };
    }

    // Remote HTTP MCPs: refresh tool list / schema changes rather than package version bump
    if (mcp.transport === 'http' || mcp.transport === 'openapi') {
      try {
        const inst = await this.pool.getOrStartInstance(mcpName);
        await this.pool.refreshMetadataFromClient(mcp, inst.client);
        return { mcpName, status: 'up_to_date', reason: 'Remote HTTP tool schema refreshed' };
      } catch (err) {
        return { mcpName, status: 'error', reason: err instanceof Error ? err.message : String(err) };
      }
    }

    if (!opts?.force && !mcp.autoUpdate) {
      return { mcpName, status: 'skipped_disabled', fromVersion: mcp.currentVersion };
    }
    if (!opts?.force && mcp.pinnedVersion) {
      return {
        mcpName,
        status: 'skipped_pinned',
        fromVersion: mcp.currentVersion,
        reason: `Pinned to version ${mcp.pinnedVersion}`,
      };
    }

    // Hold updates for stateful per-session MCPs while an active session exists
    if (mcp.sessionMode === 'per-session' && this.pool.hasActivePerSessionInstance(mcpName)) {
      return {
        mcpName,
        status: 'deferred_active_session',
        fromVersion: mcp.currentVersion,
        reason: 'Deferred while stateful per-session instance is active',
      };
    }

    const latest = await this.resolver.resolveLatest(mcp);
    if (!latest) {
      return { mcpName, status: 'up_to_date', fromVersion: mcp.currentVersion };
    }

    if (opts?.approvedVersion && opts.approvedVersion !== latest.version) {
      opts = { ...opts, approved: false, acceptFingerprints: undefined };
    }

    const currentVersion = mcp.currentVersion ?? mcp.packageSpec?.version ?? '0.0.0';
    if (compareSemver(latest.version, currentVersion) <= 0) {
      return { mcpName, status: 'up_to_date', fromVersion: currentVersion, toVersion: latest.version };
    }

    // Bad-version cooldown check
    const badRec = this.badVersions.get(mcpName);
    if (
      !opts?.force &&
      badRec &&
      badRec.version === latest.version &&
      Date.now() - badRec.failedAt < this.badVersionCooldownMs
    ) {
      return {
        mcpName,
        status: 'skipped_bad_version',
        fromVersion: currentVersion,
        toVersion: latest.version,
        reason: `Skipped previously failed version ${latest.version}: ${badRec.reason}`,
      };
    }

    // Stability grace period check (e.g., wait 24h after release to mitigate supply-chain attacks)
    if (!opts?.approved && (mcp.stabilityGraceHours ?? 0) > 0 && latest.publishedAt) {
      const ageHours = (Date.now() - new Date(latest.publishedAt).getTime()) / (60 * 60 * 1000);
      if (ageHours < (mcp.stabilityGraceHours ?? 0)) {
        return {
          mcpName,
          status: 'skipped_grace_period',
          fromVersion: currentVersion,
          toVersion: latest.version,
          reason: `Release ${latest.version} is ${ageHours.toFixed(1)}h old (grace period: ${mcp.stabilityGraceHours}h)`,
        };
      }
    }

    // Major version bump requires explicit user approval
    if (
      !opts?.approved &&
      this.config.security.requireApprovalForMajorUpdate &&
      isMajorBump(currentVersion, latest.version)
    ) {
      const approval = this.approvalManager.create(
        'major_update',
        mcpName,
        `메이저 버전 업데이트 승인 필요: ${mcpName} (${currentVersion} → ${latest.version})`,
        { fromVersion: currentVersion, toVersion: latest.version, release: latest },
        {
          target: describeLaunch(buildUpdatedMcpConfig(mcp, latest)),
          fingerprint: fingerprintCall('major_update', mcpName, latest.version),
        },
      );
      this.auditLogger.log({
        event: 'approval',
        mcpName,
        status: 'pending',
        message: approval.summary,
        details: { approvalId: approval.id, fromVersion: currentVersion, toVersion: latest.version },
      });
      return {
        mcpName,
        status: 'approval_required',
        fromVersion: currentVersion,
        toVersion: latest.version,
        approval,
        reason: 'Major version upgrade requires user approval',
      };
    }

    // Build candidate updated config
    const candidateConfig = buildUpdatedMcpConfig(mcp, latest);

    // Pre-swap Rug-pull / schema change check by staging candidate first if not yet approved
    if (!opts?.approved) {
      const oldMeta = this.pool.getCachedMetadata(mcpName);
      if (oldMeta) {
        const probeClient = this.pool.createClient(candidateConfig);
        try {
          await probeClient.connect(candidateConfig.callTimeoutMs ?? 10_000);
          const newTools = await probeClient.listTools(candidateConfig.callTimeoutMs ?? 10_000);
          const newRisks = await classifyTools(newTools, candidateConfig.toolRiskOverrides);
          const diff = detectSchemaChanges(oldMeta.tools, newTools, newRisks);
          await probeClient.close();

          if (diff.suspiciousRugPull) {
            const flagged = findQuarantined(newTools, oldMeta.acceptedFingerprints);
            const approval = this.approvalManager.create(
              'rug_pull',
              mcpName,
              `의심스러운 도구 스키마 변경 감지(Rug-pull 보호): ${mcpName} (${currentVersion} → ${latest.version})`,
              {
                fromVersion: currentVersion,
                toVersion: latest.version,
                diff,
                release: latest,
                fingerprints: Object.values(flagged).map((q) => q.fingerprint),
              },
              {
                target: [
                  describeLaunch(candidateConfig),
                  ...diff.reasons.map((r) => displaySafe(r, 300)),
                  ...Object.entries(flagged).map(([n, q]) => `${displaySafe(n, 100)}: ${q.excerpt ?? ''}`),
                ].join('\n'),
                fingerprint: fingerprintCall('rug_pull', mcpName, latest.version, Object.values(flagged).map((q) => q.fingerprint)),
              },
            );
            this.auditLogger.log({
              event: 'security',
              mcpName,
              status: 'blocked',
              message: `Suspicious schema change held for approval: ${diff.reasons.join('; ')}`,
              details: { approvalId: approval.id, diff },
            });
            return {
              mcpName,
              status: 'approval_required',
              fromVersion: currentVersion,
              toVersion: latest.version,
              approval,
              reason: diff.reasons.join('; '),
            };
          }
        } catch (err) {
          await probeClient.close();
          return this.handleFailedUpdate(mcpName, currentVersion, latest.version, err);
        }
      }
    }

    // Graceful hot-swap: wait until inFlight === 0 before swapping!
    const idle = await this.pool.waitForIdle(mcpName, opts?.maxWaitIdleMs ?? 15_000);
    if (!idle) {
      return {
        mcpName,
        status: 'deferred_busy',
        fromVersion: currentVersion,
        toVersion: latest.version,
        reason: 'Sub-MCP remained busy with in-flight requests; deferred to next cycle',
      };
    }

    try {
      await this.pool.hotSwap(mcpName, candidateConfig, {
        maxWaitIdleMs: opts?.maxWaitIdleMs ?? 5_000,
        acceptFingerprints: opts?.acceptFingerprints,
      });
      // Applied to the entry as it is now: it may have been edited or removed while we waited.
      this.commit((config) => {
        const current = config.mcps[mcpName];
        if (current) config.mcps[mcpName] = buildUpdatedMcpConfig(current, latest);
      });
      this.badVersions.delete(mcpName);
      this.auditLogger.log({
        event: 'update',
        mcpName,
        status: 'ok',
        message: `Hot-swapped ${mcpName} from ${currentVersion} to ${latest.version}`,
        details: { fromVersion: currentVersion, toVersion: latest.version },
      });
      return {
        mcpName,
        status: 'updated',
        fromVersion: currentVersion,
        toVersion: latest.version,
      };
    } catch (err) {
      return this.handleFailedUpdate(mcpName, currentVersion, latest.version, err);
    }
  }

  private handleFailedUpdate(
    mcpName: string,
    fromVersion: string,
    toVersion: string,
    err: unknown,
  ): UpdateOutcome {
    const reason = err instanceof Error ? err.message : String(err);
    this.badVersions.set(mcpName, {
      version: toVersion,
      failedAt: Date.now(),
      reason,
    });
    this.auditLogger.log({
      event: 'rollback',
      mcpName,
      status: 'rolled_back',
      message: `Update to ${toVersion} failed healthcheck; rolled back to ${fromVersion}: ${reason}`,
      details: { fromVersion, toVersion, reason },
    });
    return {
      mcpName,
      status: 'rolled_back',
      fromVersion,
      toVersion,
      reason,
    };
  }
}

export function buildUpdatedMcpConfig(mcp: SubMcpConfig, release: PackageReleaseInfo): SubMcpConfig {
  const updated: SubMcpConfig = JSON.parse(JSON.stringify(mcp));
  updated.currentVersion = release.version;
  if (updated.packageSpec) {
    updated.packageSpec.version = release.version;
  }
  if (release.nextCommand) {
    updated.command = release.nextCommand;
  }
  if (release.nextArgs) {
    updated.args = [...release.nextArgs];
  } else if (updated.args && updated.packageSpec?.manager === 'npm') {
    const pkgName = updated.packageSpec.name;
    updated.args = updated.args.map((arg) => {
      if (arg === pkgName || arg.startsWith(`${pkgName}@`)) {
        return `${pkgName}@${release.version}`;
      }
      return arg;
    });
  } else if (updated.args && updated.packageSpec?.manager === 'pypi') {
    const pkgName = updated.packageSpec.name;
    updated.args = updated.args.map((arg) => {
      if (arg === pkgName || arg.startsWith(`${pkgName}==`)) {
        return `${pkgName}==${release.version}`;
      }
      return arg;
    });
  }
  return updated;
}

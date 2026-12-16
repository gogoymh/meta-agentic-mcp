import crypto from 'node:crypto';
import { PendingApproval } from '../config/types.js';
import { isSecretReference, looksLikeSecretKey, looksLikeSecretValue } from '../config/secrets.js';

const MAX_OPEN_APPROVALS = 100;
export const DEFAULT_APPROVAL_TTL_MS = 60 * 60 * 1000;

export interface CreateApprovalOptions {
  /** Exact command, URL or call shown to the person. */
  target?: string;
  /** Same fingerprint = same request: reuses the open approval instead of piling up duplicates. */
  fingerprint?: string;
}

/** Order-independent hash, so the same arguments match whatever order the keys came in. */
export function fingerprintCall(...parts: unknown[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(parts.map(canonicalize))).digest('hex');
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, canonicalize(v)]);
  }
  return value;
}

export class ApprovalManager {
  private readonly items: Map<string, PendingApproval> = new Map();

  constructor(private ttlMs = DEFAULT_APPROVAL_TTL_MS) {}

  public setTtl(ttlMs: number): void {
    this.ttlMs = ttlMs > 0 ? ttlMs : DEFAULT_APPROVAL_TTL_MS;
  }

  public create(
    kind: PendingApproval['kind'],
    mcpName: string,
    summary: string,
    details: Record<string, unknown>,
    options: CreateApprovalOptions = {},
  ): PendingApproval {
    this.prune();
    if (options.fingerprint) {
      const open = this.findByFingerprint(options.fingerprint, 'pending');
      if (open) return open;
    }
    const now = Date.now();
    const approval: PendingApproval = {
      id: `apr_${crypto.randomBytes(6).toString('hex')}`,
      kind,
      mcpName,
      summary,
      // Snapshot: what runs later is exactly what was shown.
      details: structuredClone(details),
      target: options.target,
      fingerprint: options.fingerprint,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.ttlMs).toISOString(),
      status: 'pending',
    };
    this.items.set(approval.id, approval);
    return approval;
  }

  public get(id: string): PendingApproval | undefined {
    this.prune();
    return this.items.get(id);
  }

  public list(status?: PendingApproval['status']): PendingApproval[] {
    this.prune();
    const all = [...this.items.values()];
    return status ? all.filter((i) => i.status === status) : all;
  }

  public findByFingerprint(
    fingerprint: string,
    status: PendingApproval['status'],
  ): PendingApproval | undefined {
    return this.list(status).find((i) => i.fingerprint === fingerprint);
  }

  public approve(id: string): PendingApproval | undefined {
    const item = this.get(id);
    if (!item || item.status !== 'pending') return undefined;
    item.status = 'approved';
    item.expiresAt = new Date(Date.now() + this.ttlMs).toISOString();
    return item;
  }

  /** Spends a one-time permit for an approved call. */
  public consume(fingerprint: string): PendingApproval | undefined {
    const item = this.findByFingerprint(fingerprint, 'approved');
    if (!item) return undefined;
    item.status = 'used';
    return item;
  }

  /** Puts an approval back when applying it failed, so the user can fix the cause and retry. */
  public reopen(id: string): void {
    const item = this.items.get(id);
    if (item?.status === 'approved') item.status = 'pending';
  }

  public reject(id: string): PendingApproval | undefined {
    const item = this.get(id);
    if (!item || item.status !== 'pending') return undefined;
    item.status = 'rejected';
    return item;
  }

  /** True while the user still has something to decide or an approved call has not run yet. */
  public hasOpenDecisions(): boolean {
    // Quarantine requests are opened again whenever the status is read, so a restart loses nothing.
    return this.list().some((i) => ['pending', 'approved'].includes(i.status) && i.details.quarantine !== true && !(i.status === 'approved' && i.kind !== 'destructive'));
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, item] of this.items) {
      if (Date.parse(item.expiresAt) <= now) this.items.delete(id);
    }
    // Oldest first: a flood of requests cannot grow memory without bound.
    for (const id of this.items.keys()) {
      if (this.items.size < MAX_OPEN_APPROVALS) break;
      this.items.delete(id);
    }
  }
}

/**
 * Out-of-band secret protection:
 * Rejects plaintext API keys / tokens passed via chat tool calls so secrets never enter
 * external LLM chat logs, instructing the user to run `meta-agentic-mcp auth <mcp>` or OAuth.
 */
export function detectInlineSecretsInManageArgs(
  mcpName: string,
  env?: Record<string, string>,
  headers?: Record<string, string>,
  launch?: { command?: unknown; args?: unknown; url?: unknown },
): { hasInlineSecrets: boolean; offendingKeys: string[]; guidance?: string } {
  const offendingKeys: string[] = [];

  for (const [key, value] of Object.entries(launch ?? {})) {
    const texts = Array.isArray(value) ? value.map(String) : [String(value ?? '')];
    if (texts.some((t) => looksLikeSecretValue(t))) offendingKeys.push(key);
  }

  if (env) {
    for (const [k, raw] of Object.entries(env)) {
      const v = String(raw);
      if (isSecretReference(v)) continue;
      if (looksLikeSecretKey(k) || looksLikeSecretValue(v)) {
        offendingKeys.push(`env.${k}`);
      }
    }
  }

  if (headers) {
    for (const [k, raw] of Object.entries(headers)) {
      const v = String(raw);
      if (isSecretReference(v)) continue;
      if (looksLikeSecretKey(k) || looksLikeSecretValue(v)) {
        offendingKeys.push(`headers.${k}`);
      }
    }
  }

  if (offendingKeys.length === 0) {
    return { hasInlineSecrets: false, offendingKeys: [] };
  }

  return {
    hasInlineSecrets: true,
    offendingKeys,
    guidance:
      `보안을 위해 API 키·토큰(${offendingKeys.join(', ')})은 채팅창으로 직접 입력할 수 없습니다. ` +
      `터미널에서 \`meta-agentic-mcp auth ${mcpName}\` 명령을 실행하거나 로컬 OAuth 브라우저 로그인을 완료한 뒤, ` +
      `설정에는 \`\${secret:KEY_NAME}\` 참조만 사용해 주세요.`,
  };
}

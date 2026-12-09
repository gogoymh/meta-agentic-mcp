import crypto from 'node:crypto';
import { PendingApproval } from '../config/types.js';
import { looksLikeSecretKey, looksLikeSecretValue } from '../config/secrets.js';

export class ApprovalManager {
  private readonly items: Map<string, PendingApproval> = new Map();

  public create(
    kind: PendingApproval['kind'],
    mcpName: string,
    summary: string,
    details: Record<string, unknown>,
  ): PendingApproval {
    const id = `apr_${crypto.randomBytes(6).toString('hex')}`;
    const approval: PendingApproval = {
      id,
      kind,
      mcpName,
      summary,
      details,
      createdAt: new Date().toISOString(),
      status: 'pending',
    };
    this.items.set(id, approval);
    return approval;
  }

  public get(id: string): PendingApproval | undefined {
    return this.items.get(id);
  }

  public list(status?: PendingApproval['status']): PendingApproval[] {
    const all = [...this.items.values()];
    return status ? all.filter((i) => i.status === status) : all;
  }

  public approve(id: string): PendingApproval | undefined {
    const item = this.items.get(id);
    if (!item || item.status !== 'pending') return undefined;
    item.status = 'approved';
    return item;
  }

  public reject(id: string): PendingApproval | undefined {
    const item = this.items.get(id);
    if (!item || item.status !== 'pending') return undefined;
    item.status = 'rejected';
    return item;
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
): { hasInlineSecrets: boolean; offendingKeys: string[]; guidance?: string } {
  const offendingKeys: string[] = [];

  if (env) {
    for (const [k, v] of Object.entries(env)) {
      if (v.startsWith('${secret:')) continue;
      if (looksLikeSecretKey(k) || looksLikeSecretValue(v)) {
        offendingKeys.push(`env.${k}`);
      }
    }
  }

  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (v.startsWith('${secret:')) continue;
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

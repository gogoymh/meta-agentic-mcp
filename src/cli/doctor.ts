import fs from 'node:fs';
import { ConfigStore } from '../config/store.js';
import { SecretStore } from '../config/secrets.js';
import { OAuthClient } from '../mcp/oauth.js';
import { isProcessAlive } from '../daemon/daemon.js';
import { isWindowsNamedPipe } from '../daemon/ipc.js';

export type HealthLight = 'green' | 'yellow' | 'red';

export interface DoctorCheck {
  component: string;
  status: HealthLight;
  message: string;
  fixCommand?: string;
}

export interface DoctorReport {
  overall: HealthLight;
  checks: DoctorCheck[];
}

export function runDoctor(homeDir?: string): DoctorReport {
  const store = new ConfigStore(homeDir);
  const config = store.load();
  const secrets = new SecretStore({ homeDir: store.homeDir, useKeychain: false });
  const checks: DoctorCheck[] = [];

  // 1. Node.js version check (>= 20)
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 20) {
    checks.push({
      component: 'node-runtime',
      status: 'green',
      message: `Node.js ${process.versions.node} (>= 20.0.0)`,
    });
  } else {
    checks.push({
      component: 'node-runtime',
      status: 'red',
      message: `Node.js ${process.versions.node} is below required >= 20.0.0`,
      fixCommand: 'nvm install 20 && nvm use 20',
    });
  }

  // 2. Proxy environment visibility
  if (process.env.HTTP_PROXY || process.env.HTTPS_PROXY) {
    checks.push({
      component: 'network-proxy',
      status: 'green',
      message: `Corporate proxy detected and respected (${process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY})`,
    });
  }

  // 3. Daemon & IPC permissions (0600 on POSIX, Named Pipe on Windows)
  const pidExists = fs.existsSync(config.daemon.pidPath);
  const pid = pidExists ? Number(fs.readFileSync(config.daemon.pidPath, 'utf8').trim()) : 0;
  const daemonAlive = pid > 0 && isProcessAlive(pid);
  const isPipe = isWindowsNamedPipe(config.daemon.socketPath);
  const sockExists = isPipe ? daemonAlive : fs.existsSync(config.daemon.socketPath);

  if (daemonAlive && sockExists) {
    if (isPipe) {
      checks.push({
        component: 'daemon',
        status: 'green',
        message: `Shared daemon running (pid=${pid}, pipe=${config.daemon.socketPath})`,
      });
    } else {
      const mode = fs.statSync(config.daemon.socketPath).mode & 0o777;
      if (mode === 0o600) {
        checks.push({
          component: 'daemon',
          status: 'green',
          message: `Shared daemon running (pid=${pid}, socket mode=0600)`,
        });
      } else {
        checks.push({
          component: 'daemon',
          status: 'yellow',
          message: `Daemon running (pid=${pid}) but socket mode is 0${mode.toString(8)} (expected 0600)`,
          fixCommand: `chmod 600 ${config.daemon.socketPath}`,
        });
      }
    }
  } else {
    checks.push({
      component: 'daemon',
      status: 'yellow',
      message: 'Shared daemon is not currently running (will auto-start on client connect)',
      fixCommand: 'meta-agentic-mcp daemon start',
    });
  }

  // 4. Internal Router Backend check
  const primary = config.router.primary;
  if (
    primary.type === 'anthropic' ||
    primary.type === 'openai' ||
    primary.type === 'xai' ||
    primary.type === 'openrouter' ||
    primary.type === 'gemini'
  ) {
    const keyName =
      primary.apiKeySecret ??
      (primary.type === 'anthropic'
        ? 'ANTHROPIC_API_KEY'
        : primary.type === 'xai'
          ? 'XAI_API_KEY'
          : primary.type === 'openrouter'
            ? 'OPENROUTER_API_KEY'
            : primary.type === 'gemini'
              ? 'GEMINI_API_KEY'
              : 'OPENAI_API_KEY');
    const hasKey = Boolean(secrets.get(keyName) || process.env[keyName]);
    checks.push(
      hasKey
        ? {
            component: 'internal-router',
            status: 'green',
            message: `Primary router ${primary.type} (${primary.model ?? 'default'}) credentials present`,
          }
        : {
            component: 'internal-router',
            status: 'red',
            message: `Primary router ${primary.type} missing secret ${keyName}`,
            fixCommand: `meta-agentic-mcp auth router`,
          },
    );
  } else if (primary.type === 'ollama') {
    const baseUrl = primary.baseUrl ?? 'http://127.0.0.1:11434';
    const model = primary.model ?? 'llama3.2';
    if (primary.apiKeySecret && !(secrets.get(primary.apiKeySecret) || process.env[primary.apiKeySecret])) {
      checks.push({
        component: 'internal-router',
        status: 'red',
        message: `Primary router ollama missing secret ${primary.apiKeySecret}`,
        fixCommand: 'meta-agentic-mcp auth router',
      });
    } else {
      checks.push({
        component: 'internal-router',
        status: 'green',
        message: `Primary router ollama (${model}) configured at ${baseUrl} (no API key required)`,
      });
    }
  } else if (primary.type === 'openai-compatible') {
    if (!primary.baseUrl) {
      checks.push({
        component: 'internal-router',
        status: 'red',
        message: 'Primary router openai-compatible is missing required baseUrl',
        fixCommand: `Edit ${store.configPath} to set router.primary.baseUrl`,
      });
    } else if (
      primary.apiKeySecret &&
      !(secrets.get(primary.apiKeySecret) || process.env[primary.apiKeySecret])
    ) {
      checks.push({
        component: 'internal-router',
        status: 'red',
        message: `Primary router openai-compatible missing secret ${primary.apiKeySecret}`,
        fixCommand: 'meta-agentic-mcp auth router',
      });
    } else {
      const authNote = primary.apiKeySecret ? 'with credentials' : 'no API key required';
      checks.push({
        component: 'internal-router',
        status: 'green',
        message: `Primary router openai-compatible (${primary.model ?? 'local-model'}) configured at ${primary.baseUrl} (${authNote})`,
      });
    }
  } else {
    checks.push({
      component: 'internal-router',
      status: 'green',
      message: `Primary router configured: ${primary.type}`,
    });
  }

  // 5. Sub-MCP checks (including missing secret references)
  const mcpEntries = Object.values(config.mcps);
  if (mcpEntries.length === 0) {
    checks.push({
      component: 'sub-mcps',
      status: 'yellow',
      message: 'No sub-MCPs registered yet',
      fixCommand: 'npx meta-agentic-mcp init',
    });
  } else {
    for (const mcp of mcpEntries) {
      const missingSecrets = findMissingSecretRefs(mcp.env, mcp.headers, secrets);
      if (!mcp.enabled) {
        checks.push({
          component: `mcp:${mcp.name}`,
          status: 'yellow',
          message: `Disabled (${mcp.transport})`,
        });
      } else if (missingSecrets.length > 0) {
        checks.push({
          component: `mcp:${mcp.name}`,
          status: 'red',
          message: `Missing required secrets: ${missingSecrets.join(', ')}`,
          fixCommand: `meta-agentic-mcp auth ${mcp.name}`,
        });
      } else if (mcp.transport === 'http' && (mcp.authType === 'oauth' || Boolean(mcp.oauth))) {
        const oauthClient = new OAuthClient(mcp, secrets);
        const oauthState = oauthClient.loadState();
        if (!oauthState || (!oauthState.accessToken && !oauthState.refreshToken)) {
          checks.push({
            component: `mcp:${mcp.name}`,
            status: 'red',
            message: 'OAuth 2.1 credentials not configured',
            fixCommand: `meta-agentic-mcp auth ${mcp.name} --oauth`,
          });
        } else if (oauthClient.isTokenExpired(oauthState) && !oauthState.refreshToken) {
          checks.push({
            component: `mcp:${mcp.name}`,
            status: 'red',
            message: 'OAuth 2.1 access token expired and no refresh token is stored',
            fixCommand: `meta-agentic-mcp auth ${mcp.name} --oauth`,
          });
        } else if (oauthClient.isTokenExpired(oauthState)) {
          checks.push({
            component: `mcp:${mcp.name}`,
            status: 'yellow',
            message: 'OAuth 2.1 access token expired (will auto-refresh on next request)',
          });
        } else {
          checks.push({
            component: `mcp:${mcp.name}`,
            status: 'green',
            message: `Configured (${mcp.transport}, oauth=authenticated, mode=${mcp.sessionMode})`,
          });
        }
      } else {
        checks.push({
          component: `mcp:${mcp.name}`,
          status: 'green',
          message: `Configured (${mcp.transport}, autoUpdate=${mcp.autoUpdate}, mode=${mcp.sessionMode})`,
        });
      }
    }
  }

  const overall: HealthLight = checks.some((c) => c.status === 'red')
    ? 'red'
    : checks.some((c) => c.status === 'yellow')
      ? 'yellow'
      : 'green';

  return { overall, checks };
}

function findMissingSecretRefs(
  env: Record<string, string> | undefined,
  headers: Record<string, string> | undefined,
  secrets: SecretStore,
): string[] {
  const missing: string[] = [];
  const checkMap = (m?: Record<string, string>) => {
    if (!m) return;
    for (const val of Object.values(m)) {
      const matches = val.matchAll(/\$\{secret:([A-Za-z0-9_.-]+)\}/g);
      for (const match of matches) {
        const key = match[1];
        if (!secrets.get(key)) {
          missing.push(key);
        }
      }
    }
  };
  checkMap(env);
  checkMap(headers);
  return missing;
}

export function formatDoctorReport(report: DoctorReport): string {
  const icon = (s: HealthLight) => (s === 'green' ? '🟢 [OK]' : s === 'yellow' ? '🟡 [WARN]' : '🔴 [ERR]');
  const lines = [`meta-agentic-mcp doctor — overall: ${icon(report.overall)}`];
  for (const c of report.checks) {
    lines.push(`  ${icon(c.status)} ${c.component}: ${c.message}`);
    if (c.fixCommand) {
      lines.push(`      ↳ 해결 명령: ${c.fixCommand}`);
    }
  }
  return lines.join('\n');
}

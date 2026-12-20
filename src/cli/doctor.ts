import fs from 'node:fs';
import { ConfigStore } from '../config/store.js';
import { SecretStore } from '../config/secrets.js';
import { OAuthClient } from '../mcp/oauth.js';
import { isProcessAlive } from '../util/file-lock.js';
import { isWindowsNamedPipe } from '../daemon/ipc.js';
import type { HubHealth } from '../daemon/ipc-client.js';
import { describeBuild, installedBuild } from '../util/build-info.js';
import { displaySafe } from '../util/display.js';
import { checkLaunch, describeWorktree } from '../mcp/launch-check.js';
import {
  HIGH_ERROR_RATE_MIN_CALLS,
  HIGH_ERROR_RATE_THRESHOLD,
  HIGH_LATENCY_WARN_MS,
} from '../daemon/status.js';
import type { SourceState } from '../updater/install-source.js';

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

/**
 * `cwd`: also reports an untrusted project file found from there.
 * `live`: what the daemon answered, null when it did not answer, undefined when nobody asked it.
 */
export interface DoctorExtras {
  /** The comparison of the installed build with its update source (async, so done by the caller). */
  installSource?: SourceState;
}

export function runDoctor(homeDir?: string, cwd?: string, live?: HubHealth | null, extras: DoctorExtras = {}): DoctorReport {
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

  const problem = store.getProblem();
  if (problem) {
    checks.push({
      component: 'config',
      status: 'red',
      message:
        `${store.configPath} cannot be read: ${problem.error}. ` +
        (problem.source === 'last-good'
          ? `The last good copy (${problem.lastGoodAt}) is used instead.`
          : 'There is no good copy, so the strictest defaults without any sub-MCP are used.') +
        (problem.brokenCopy ? ` The unreadable file is kept as ${problem.brokenCopy}.` : ''),
      fixCommand: 'Correct config.json by hand, or run: meta-agentic-mcp config restore',
    });
  }
  const logProblem = unwritable(config.daemon.logDir);
  if (logProblem) {
    checks.push({
      component: 'audit-log',
      status: 'yellow',
      message: `The audit log cannot be written, calls still work: ${logProblem}`,
      fixCommand: `Make ${config.daemon.logDir} a directory you can write to`,
    });
  }

  // 2. Proxy environment visibility
  if (process.env.HTTP_PROXY || process.env.HTTPS_PROXY) {
    checks.push({
      component: 'network-proxy',
      status: 'green',
      message: `Corporate proxy detected and respected (${(process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY)?.replace(/\/\/[^/@]*@/, '//***@')})`,
    });
  }

  // 3. Daemon & IPC permissions (0600 on POSIX, Named Pipe on Windows)
  const pidExists = fs.existsSync(config.daemon.pidPath);
  const pid = live?.pid ?? (pidExists ? Number(fs.readFileSync(config.daemon.pidPath, 'utf8').trim()) : 0);
  // The pid file alone proves little: after a reboot the number may belong to any program.
  const daemonAlive = live !== null && pid > 0 && isProcessAlive(pid);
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

  const installed = installedBuild();
  if (live && installed) {
    const differs = live.build !== installed.build;
    const runningName = `${live.version ?? 'unknown version'} (${live.build ?? 'older than build tracking'})`;
    checks.push({
      component: 'build',
      status: differs ? 'yellow' : 'green',
      message: differs
        ? `The daemon runs ${runningName}, installed is ${describeBuild(installed)}`
        : `Running the installed build ${describeBuild(installed)}`,
      ...(differs ? { fixCommand: 'meta-agentic-mcp self-update' } : {}),
    });
  }
  const source = extras.installSource;
  if (source?.warning) {
    checks.push({ component: 'install-source', status: 'yellow', message: source.warning, fixCommand: source.fixCommand });
  }
  for (const warning of live?.warnings ?? []) {
    if (checks.some((c) => c.message === warning)) continue; // the daemon saw the same
    if (/^(?:Update source |This hub (?:is \d+ commits? behind|runs ))/.test(warning) && source) continue; // checked just now
    const setModel = warning.match(/Set another with (meta-agentic-mcp config set \S+) <model>/);
    checks.push({
      component: 'daemon',
      status: 'yellow',
      message: displaySafe(warning, 600),
      ...(setModel ? { fixCommand: `${setModel[1]} <model>` } : {}),
    });
  }

  // 4. Internal Router Backend check
  const primary = config.router.primary;
  if (primary.baseUrl && !isHttpUrl(primary.baseUrl)) {
    checks.push(invalidBaseUrl('internal-router', `Primary router ${primary.type}`, primary.baseUrl, store.configPath));
  } else if (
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

  for (const [i, fallback] of config.router.fallbacks.entries()) {
    if (fallback.baseUrl && !isHttpUrl(fallback.baseUrl)) {
      checks.push(
        invalidBaseUrl(`router-fallback:${i + 1}`, `Fallback router ${fallback.type}`, fallback.baseUrl, store.configPath),
      );
    }
  }
  if (store.hasLegacyDestructiveFlag()) {
    checks.push({
      component: 'security',
      status: 'yellow',
      message:
        'requireApprovalForDestructive=true in config.json was written by an older version that never enforced it, and is treated as false',
      fixCommand: 'Restart the daemon once to migrate the file, then set it to true if you want the approval',
    });
  }
  const untrusted = store.getUntrustedProject(cwd);
  if (cwd && untrusted) {
    checks.push({
      component: 'project-trust',
      status: 'yellow',
      message: `${displaySafe(untrusted.file)} is not trusted, its sub-MCPs are inactive: ${untrusted.mcps.map((n) => displaySafe(n, 64)).join(', ')}`,
      fixCommand: untrusted.command,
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
        const launch = checkLaunch(mcp, secrets.buildIsolatedEnv(mcp, config.daemon.capturedPath).PATH);
        const metric = live?.mcpMetrics?.find((m) => m.mcpName === mcp.name);
        const slowOrErrorProne =
          metric !== undefined &&
          metric.calls > 0 &&
          (metric.avgDurationMs >= HIGH_LATENCY_WARN_MS ||
            (metric.calls >= HIGH_ERROR_RATE_MIN_CALLS &&
              metric.errors / metric.calls >= HIGH_ERROR_RATE_THRESHOLD));
        checks.push(
          launch.problem
            ? {
                component: `mcp:${mcp.name}`,
                status: 'red',
                message: `Cannot start: ${launch.problem}`,
                fixCommand: `Fix the path in ${store.configPath}, or remove it: meta-agentic-mcp remove ${mcp.name}`,
              }
            : launch.worktree
              ? {
                  component: `mcp:${mcp.name}`,
                  status: 'yellow',
                  message: describeWorktree(mcp, launch.worktree),
                  fixCommand: `Point ${mcp.name} at a folder that stays, in ${store.configPath}`,
                }
              : metric?.circuitState === 'open'
                ? {
                    component: `mcp:${mcp.name}`,
                    status: 'red',
                    message: `Circuit breaker open (${metric.consecutiveTransportFailures} consecutive transport failures, avg ${metric.avgDurationMs}ms): ${displaySafe(metric.lastError ?? 'transport failure', 240)} (open until ${metric.circuitOpenUntil})`,
                  }
                : (live?.startFailures ?? []).some((f) => f.mcpName === mcp.name)
                  ? {
                      component: `mcp:${mcp.name}`,
                      status: 'yellow',
                      message: (() => {
                        const failure = live?.startFailures?.find((f) => f.mcpName === mcp.name);
                        return failure
                          ? `Failing: ${failure.reason} Next try ${new Date(failure.nextTryAt).toISOString()}.`
                          : 'Failing to start';
                      })(),
                    }
                  : slowOrErrorProne && metric
                    ? {
                        component: `mcp:${mcp.name}`,
                        status: 'yellow',
                        message: `Degraded (${metric.calls} calls, ${metric.errors} errors, avg ${metric.avgDurationMs}ms, max ${metric.maxDurationMs}ms)${metric.lastError ? `: ${displaySafe(metric.lastError, 180)}` : ''}`,
                      }
                    : {
                        component: `mcp:${mcp.name}`,
                        status: 'green',
                        message: `Configured (${mcp.transport}, autoUpdate=${mcp.autoUpdate}, mode=${mcp.sessionMode})`,
                      },
        );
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

/** Why nothing can be written into the directory, or undefined when it can. */
function unwritable(dir: string): string | undefined {
  try {
    if (!fs.statSync(dir).isDirectory()) return `${dir} is not a directory`;
    fs.accessSync(dir, fs.constants.W_OK);
    return undefined;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : (err as Error).message;
  }
}

/** `localhost:11434` parses as a URL with the scheme "localhost:", so the scheme is checked too. */
function isHttpUrl(value: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function invalidBaseUrl(component: string, label: string, baseUrl: string, configPath: string): DoctorCheck {
  return {
    component,
    status: 'red',
    message: `${label} has an invalid baseUrl "${displaySafe(baseUrl, 200)}" (expected http://... or https://...)`,
    fixCommand: `Edit ${configPath} to correct the router baseUrl`,
  };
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

#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ConfigStore, getDefaultHomeDir, normalizeSubMcpConfig } from '../config/store.js';
import { SecretStore } from '../config/secrets.js';
import { DaemonConfig, OAuthConfig, SubMcpConfig } from '../config/types.js';
import { AuditLogger } from '../logging/audit.js';
import { MemoryStore } from '../memory/memory-store.js';
import { OAuthClient } from '../mcp/oauth.js';
import { StdioBridge } from '../daemon/bridge.js';
import { readLockRecord } from '../daemon/instance-lock.js';
import { getDaemonHealth, sendSingleDaemonRpc } from '../daemon/ipc-client.js';
import { spawnDaemon, startProblemSuffix } from '../daemon/launcher.js';
import { checkBuild, checkInstalledBuild, DaemonRunner, waitForDaemon } from '../daemon/runner.js';
import { canProbeIpcPath } from '../daemon/ipc.js';
import { ClientMigrator } from '../migration/migrator.js';
import { collectSecretRefs, describeLaunch, displaySafe, shellQuote } from '../util/display.js';
import { describeBuild, packageVersion, readBuildInfo, runningBuild } from '../util/build-info.js';
import { checkInstalledSource } from '../updater/install-source.js';
import { rollbackInstall, updateFromSource } from '../updater/self-update.js';
import { openApiConfigFromInput } from '../mcp/openapi-client.js';
import { isProcessAlive } from '../util/file-lock.js';
import { formatDoctorReport, runDoctor } from './doctor.js';
import { HubAddress, runCallCommand, runToolsCommand } from './tools.js';

const CLI_ENTRY_PATH = fileURLToPath(import.meta.url);
/** An approved install downloads and starts the MCP before it answers. */
const APPROVE_TIMEOUT_MS = 5 * 60 * 1000;

export interface RunCliOptions {
  onOAuthUrl?: (url: string) => void | Promise<void>;
  /** Replaces the question on the terminal, for tests. */
  confirm?: (question: string) => Promise<boolean>;
}

export const USAGE = `Usage: meta-agentic-mcp [command] [options]

With no command it serves MCP over stdio (what AI clients run).

Setup
  init [--dry-run]                 Move the MCPs of your AI clients into the hub
  add <name> --command <cmd> [--args "a,b"] | --url <url> [--auth oauth]
  add <name> --type openapi --spec <file|url> [--base-url <url>] [--auth bearer|header|query --key <SECRET> [--auth-name <n>]]
  remove <name>                    Remove a sub-MCP
  pin <name> <version>             Keep a sub-MCP at one version
  auth <mcp> [--oauth | --key <NAME> --value <VALUE>]
  trust [<path>] [--revoke | --list]

Use
  status                           What the hub serves now
  tools [<mcp>] [--json]           List tools
  call <mcp> <tool> [--args-json '{...}'] [--select <path>]
       [--save-file <from>=<file> [--overwrite]]
                                   Hub downloads the file the result describes
  call <mcp> <tool> --until-json '{"path":"status","equals":"done"}'
                                   Repeat a read tool until its result matches
  call --calls-json '[{"mcp":"m","tool":"t","arguments":{}}]' | -
       [--mode parallel|sequential] [--concurrency <n>]
                                   Many calls in one batch, - reads them from stdin
  call --memory <name> [--args-json '{...}']
                                   Run a saved macro or shortcut
  approvals | approve <id> | reject <id>
  memory list|save|forget|pin|unpin|clear
  logs [--mcp <name>] [--limit <n>]

Maintenance
  doctor [--json]                  Health check with fix commands
  daemon start|stop|status|check
  self-update                      Restart the daemon on the installed build
  self-update --from <repo-dir> [--branch <name>]
                                   Build, test and install a local checkout, then restart
  self-update --rollback           Reinstall the build saved by the last self-update
  config restore                   Bring back the last good config.json
  config set <router.primary.model | router.fallbacks.<n>.model> <model|default>
  export [<file>] | import <file>  Portable config without secrets
  uninstall [--restore]

Options
  --home <dir>                     Hub folder (default ~/.meta-agentic-mcp)
  --cwd <dir>                      Project folder for project MCPs and trust
  -h, --help                       Show this help
  -v, --version                    Show the version`;

/** `--help`, `-h`, `help`, `--version`, `-v` and `version` answer without touching the hub. */
export function infoRequest(argv: string[]): 'help' | 'version' | undefined {
  const flags = parseFlags([...argv]);
  const first = flags.positional[0];
  if (flags.help || first === 'help') return 'help';
  if (flags.version || first === 'version') return 'version';
  return undefined;
}

export async function runCli(argv: string[], options?: RunCliOptions): Promise<number> {
  const info = infoRequest(argv);
  if (info === 'help') {
    console.log(USAGE);
    return 0;
  }
  if (info === 'version') {
    console.log(`meta-agentic-mcp ${packageVersion()} (build ${runningBuild().build})`);
    return 0;
  }
  const args = [...argv];
  const flags = parseFlags(args);
  const homeDir = path.resolve(flags.home ?? getDefaultHomeDir());
  const cmd = flags.positional[0] ?? 'serve';

  const configStore = new ConfigStore(homeDir);
  const secretStore = new SecretStore({ homeDir, useKeychain: false });

  const notifyDaemonReload = async () => {
    const { socketPath } = configStore.load().daemon;
    if (!canProbeIpcPath(socketPath)) return;
    try {
      await sendSingleDaemonRpc(socketPath, 'daemon/manage', { action: 'reload' });
    } catch {
      // daemon not running
    }
  };

  const hub = (): HubAddress => {
    const { socketPath, lockPath } = configStore.load().daemon;
    return { homeDir, socketPath, lockPath, entryScript: CLI_ENTRY_PATH };
  };

  /**
   * A decision only the user may make. Coding agents have shells without a terminal, so there the
   * command is refused, also with --yes. Returns false after saying why.
   */
  const confirm = async (question: string, command: string): Promise<boolean> => {
    if (options?.confirm) return options.confirm(question);
    if (process.stdin.isTTY && process.stdout.isTTY) return flags.yes || askOnTerminal(question);
    if (configStore.load().security.allowNonInteractiveApproval) return true;
    console.error(
      `Refused: this decision belongs to the user and needs an interactive terminal (--yes does not replace it).\n` +
        `The user has to run this in a terminal of their own: ${command}`,
    );
    return false;
  };

  switch (cmd) {
    case 'serve': {
      const bridge = new StdioBridge({ homeDir, daemonEntryScript: CLI_ENTRY_PATH });
      await bridge.start();
      await new Promise<void>((resolve) => {
        process.stdin.on('end', resolve);
        process.on('SIGINT', () => {
          bridge.close();
          resolve();
        });
        process.on('SIGTERM', () => {
          bridge.close();
          resolve();
        });
      });
      return 0;
    }

    case 'daemon': {
      const sub = flags.positional[1] ?? 'status';
      if (sub === 'check') {
        const result = await checkBuild(homeDir);
        console.log(JSON.stringify(result));
        return result.ok ? 0 : 1;
      }
      const cfg = configStore.load();
      if (sub === 'run') {
        await new DaemonRunner(homeDir, CLI_ENTRY_PATH).run();
        return 0;
      }
      if (sub === 'start') {
        const running = await getDaemonHealth(cfg.daemon.socketPath);
        if (running) {
          console.log(`meta-agentic-mcp daemon is already running (pid=${running.pid})`);
          return 0;
        }
        const child = spawnDaemon(CLI_ENTRY_PATH, homeDir);
        if (child.pid === undefined) {
          console.error(`The daemon does not start.${startProblemSuffix(homeDir)}`);
          return 1;
        }
        console.log(`Started meta-agentic-mcp daemon (pid=${child.pid})`);
        return 0;
      }
      if (sub === 'stop') {
        const outcome = await stopDaemon(cfg.daemon);
        if (outcome === 'still-running') {
          console.error('The daemon is still finishing running calls. Check again with: meta-agentic-mcp daemon status');
          return 1;
        }
        console.log(outcome === 'stopped' ? 'Daemon stopped cleanly.' : 'Daemon is not running.');
        return 0;
      }
      if (sub === 'status') {
        if (canProbeIpcPath(cfg.daemon.socketPath)) {
          try {
            const health = await sendSingleDaemonRpc(cfg.daemon.socketPath, 'daemon/health');
            console.log(JSON.stringify(health, null, 2));
            return 0;
          } catch {
            // fall through
          }
        }
        console.log('Daemon is not running.');
        return 1;
      }
      return 1;
    }

    case 'init': {
      const nodeMajor = Number(process.versions.node.split('.')[0]);
      if (nodeMajor < 20) {
        console.error(`Node.js >= 20 is required (current: ${process.versions.node}).`);
        return 1;
      }
      const migrator = new ClientMigrator(configStore, secretStore, {
        userHome: flags.userHome,
        projectCwd: flags.cwd ?? process.cwd(),
      });
      const result = migrator.migrate({ dryRun: flags.dryRun });
      if (!flags.dryRun) await notifyDaemonReload();
      console.log(JSON.stringify(result, null, 2));
      return 0;
    }

    case 'status': {
      const cfg = configStore.load();
      if (canProbeIpcPath(cfg.daemon.socketPath)) {
        try {
          const res = await sendSingleDaemonRpc(cfg.daemon.socketPath, 'tools/call', {
            name: 'agentic_status',
            arguments: { cwd: path.resolve(flags.cwd ?? process.cwd()) },
          });
          console.log(JSON.stringify(res, null, 2));
          return 0;
        } catch {
          // offline fallback
        }
      }
      console.log(
        JSON.stringify(
          {
            daemonRunning: false,
            readOnlyMode: cfg.security.readOnlyMode,
            mcps: Object.values(cfg.mcps).map((m) => ({
              name: m.name,
              transport: m.transport,
              autoUpdate: m.autoUpdate,
              pinnedVersion: m.pinnedVersion ?? null,
              enabled: m.enabled,
            })),
          },
          null,
          2,
        ),
      );
      return 0;
    }

    case 'add': {
      const name = flags.positional[1];
      if (!name) {
        console.error(
          'Usage: meta-agentic-mcp add <name> --command <cmd> [--args "a,b"] | --url <url> [--auth none|bearer|oauth] [--scopes "a,b"] [--client-id <id>]',
        );
        return 1;
      }
      if (flags.type === 'openapi' || flags.spec) {
        let source;
        try {
          source = openApiConfigFromInput({
            // The daemon runs in the hub home, so a file is named by its full path.
            spec: flags.spec && !/^https?:\/\/|^\s*\{/i.test(flags.spec) ? path.resolve(flags.spec) : flags.spec,
            baseUrl: flags.baseUrl,
            ...(flags.key ? { auth: { type: flags.auth ?? 'bearer', name: flags.authName, secret: flags.key } } : {}),
          });
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          return 1;
        }
        const mcp = normalizeSubMcpConfig(name, { transport: 'openapi', ...source, alias: flags.alias, purpose: flags.purpose });
        configStore.update((config) => {
          config.mcps[name] = mcp;
        });
        await notifyDaemonReload();
        console.log(`Added OpenAPI MCP "${name}" (${describeLaunch(mcp).split('\n')[0]})`);
        return 0;
      }
      const authType: SubMcpConfig['authType'] =
        flags.auth === 'oauth' || flags.oauth
          ? 'oauth'
          : flags.auth === 'bearer'
            ? 'bearer'
            : flags.auth === 'none'
              ? 'none'
              : undefined;
      const scopes = flags.scopes
        ? flags.scopes
            .split(/[,\s]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const oauthConfig: OAuthConfig | undefined =
        authType === 'oauth' || flags.clientId || scopes || flags.callbackPort || flags.issuer || flags.resource
          ? {
              ...(flags.clientId ? { clientId: flags.clientId } : {}),
              ...(scopes && scopes.length > 0 ? { scopes } : {}),
              ...(flags.callbackPort ? { callbackPort: Number(flags.callbackPort) } : {}),
              ...(flags.issuer ? { issuer: flags.issuer } : {}),
              ...(flags.resource ? { resource: flags.resource } : {}),
            }
          : undefined;
      const mcp = normalizeSubMcpConfig(name, {
        command: flags.command && /^\.{1,2}[\\/]/.test(flags.command) ? path.resolve(flags.command) : flags.command,
        args: flags.args ? flags.args.split(',') : undefined,
        url: flags.url,
        alias: flags.alias,
        purpose: flags.purpose,
        authType,
        oauth: oauthConfig,
      });
      configStore.update((config) => {
        config.mcps[name] = mcp;
      });
      await notifyDaemonReload();
      console.log(`Added MCP "${name}"`);
      return 0;
    }

    case 'remove': {
      const name = flags.positional[1];
      if (!name) {
        console.error('Usage: meta-agentic-mcp remove <name>');
        return 1;
      }
      const { socketPath } = configStore.load().daemon;
      let removedByDaemon = false;
      if (await getDaemonHealth(socketPath)) {
        // The daemon also stops the process and forgets what it knew about it.
        const res = (await sendSingleDaemonRpc(socketPath, 'daemon/manage', { action: 'remove', mcp: name })) as {
          isError?: boolean;
        };
        removedByDaemon = !res.isError;
      }
      if (!removedByDaemon) {
        configStore.update((config) => {
          delete config.mcps[name];
        });
      }
      console.log(`Removed MCP "${name}"`);
      return 0;
    }

    case 'pin': {
      const name = flags.positional[1];
      const version = flags.positional[2];
      if (!name || !version) {
        console.error('Usage: meta-agentic-mcp pin <name> <version>');
        return 1;
      }
      if (!configStore.load().mcps[name]) {
        console.error(`Unknown MCP: ${name}`);
        return 1;
      }
      configStore.update((config) => {
        if (config.mcps[name]) config.mcps[name].pinnedVersion = version;
      });
      await notifyDaemonReload();
      console.log(`Pinned "${name}" to ${version}`);
      return 0;
    }

    case 'auth': {
      const mcpName = flags.positional[1];
      if (!mcpName) {
        console.error(
          'Usage: meta-agentic-mcp auth <mcp> [--oauth [--scopes "a,b"] [--client-id <id>] [--callback-port <port>] [--no-open]] | [--key <SECRET_NAME> --value <SECRET_VALUE>]',
        );
        return 1;
      }

      const cfg = configStore.load();
      const effectiveMcps = configStore.resolveEffectiveMcps(cfg, flags.cwd ?? process.cwd());
      const targetMcp = effectiveMcps[mcpName];
      const useOAuth =
        flags.oauth || (!flags.key && !flags.value && targetMcp?.authType === 'oauth');

      if (useOAuth) {
        if (!targetMcp) {
          const untrusted = configStore.getUntrustedProject(flags.cwd ?? process.cwd());
          if (untrusted?.mcps.includes(mcpName)) {
            console.error(
              `MCP "${mcpName}" comes from a project file you have not trusted. Review it with: ${untrusted.command}`,
            );
            return 1;
          }
          console.error(`Unknown MCP "${mcpName}". Add it first with \`meta-agentic-mcp add ${mcpName} --url <url> --oauth\`.`);
          return 1;
        }
        if (targetMcp.transport !== 'http' || !targetMcp.url) {
          console.error(`MCP "${mcpName}" is not a remote HTTP MCP (missing url).`);
          return 1;
        }

        const scopes = flags.scopes
          ? flags.scopes
              .split(/[,\s]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const callbackPort = flags.callbackPort ? Number(flags.callbackPort) : undefined;
        const timeoutMs = flags.timeout ? Number(flags.timeout) : undefined;

        const oauthClient = new OAuthClient(targetMcp, secretStore);
        const state = await oauthClient.login({
          scopes,
          clientId: flags.clientId,
          callbackPort,
          timeoutMs,
          openBrowser: !flags.noOpen,
          onAuthorizationUrl: async (url) => {
            console.log(`Open this URL in your browser to authenticate "${mcpName}":\n  ${url}`);
            if (options?.onOAuthUrl) {
              await options.onOAuthUrl(url);
            }
          },
        });

        if (cfg.mcps[mcpName] && cfg.mcps[mcpName].authType !== 'oauth') {
          configStore.update((config) => {
            if (config.mcps[mcpName]) config.mcps[mcpName].authType = 'oauth';
          });
        }
        await notifyDaemonReload();

        const expiryNote = state.expiresAt ? `, expires ${new Date(state.expiresAt).toISOString()}` : '';
        const refreshNote = state.refreshToken ? ', refresh token stored' : '';
        console.log(
          `Authenticated "${mcpName}" via OAuth 2.1 (clientId=${state.clientId ?? 'unknown'}${refreshNote}${expiryNote}).`,
        );
        return 0;
      }

      let key = flags.key;
      let value = flags.value;
      if (!key || !value) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const ask = (q: string) => new Promise<string>((resolve) => rl.question(q, resolve));
        key = key || (await ask(`Secret key name for "${mcpName}" (e.g. ${mcpName.toUpperCase()}_TOKEN): `)).trim();
        value = value || (await ask(`Secret value for ${key}: `)).trim();
        rl.close();
      }
      const res = secretStore.set(key, value);
      console.log(`Stored secret "${key}" securely in ${res.storedIn} store (out-of-band).`);
      return 0;
    }

    case 'trust': {
      if (flags.list) {
        console.log(JSON.stringify(configStore.trustStore.list(), null, 2));
        return 0;
      }
      const target = path.resolve(flags.positional[1] ?? flags.cwd ?? process.cwd());
      const isDir = fs.existsSync(target) && fs.statSync(target).isDirectory();
      const project = configStore.loadProjectConfig(isDir ? target : path.dirname(target));
      if (flags.revoke) {
        // A file that is gone or broken must still be revocable by its path.
        const file = isDir ? project?.filePath : target;
        if (!file || !configStore.trustStore.revoke(file)) {
          console.error(`Not trusted: ${displaySafe(file ?? target)}`);
          return 1;
        }
        await notifyDaemonReload();
        console.log(`Revoked trust for ${displaySafe(file)}`);
        return 0;
      }
      if (!project || (!isDir && path.basename(project.filePath) !== path.basename(target))) {
        console.error(`No usable project config at ${displaySafe(target)}`);
        return 1;
      }
      console.log(`Project file: ${displaySafe(project.filePath)}\nTrusting it allows these sub-MCPs to run:`);
      const secretNames = new Set<string>();
      for (const [name, mcp] of Object.entries(project.mcps)) {
        console.log(`\n${displaySafe(name)}\n  ${describeLaunch(mcp).split('\n').join('\n  ')}`);
        for (const secret of collectSecretRefs(mcp)) secretNames.add(secret);
      }
      console.log(
        `\nSecrets they would receive: ${secretNames.size > 0 ? [...secretNames].join(', ') : 'none'}\nAny later edit of the file revokes this trust.`,
      );
      if (flags.dryRun) return 0;
      if (!(await confirm('Trust this file?', `meta-agentic-mcp trust ${shellQuote(project.filePath)}`))) {
        console.log('Not trusted.');
        return 1;
      }
      // The hash of what was printed, not of whatever the file holds by now.
      configStore.trustStore.trust(project.filePath, project.sha256);
      await notifyDaemonReload();
      console.log(`Trusted ${displaySafe(project.filePath)}`);
      return 0;
    }

    case 'approvals':
    case 'approve':
    case 'reject': {
      const { socketPath } = configStore.load().daemon;
      let approvals: Array<{ id: string; kind: string; summary: string; target: string; expiresAt: string }>;
      try {
        if (!canProbeIpcPath(socketPath)) throw new Error('no socket');
        ({ approvals } = (await sendSingleDaemonRpc(socketPath, 'daemon/approvals')) as {
          approvals: typeof approvals;
        });
      } catch {
        console.error('The daemon is not running, so nothing is waiting for approval.');
        return 1;
      }
      const show = (a: (typeof approvals)[number]) =>
        console.log(`${a.id}  [${a.kind}]  ${a.summary}\n  ${a.target.split('\n').join('\n  ')}\n  expires ${a.expiresAt}`);

      if (cmd === 'approvals') {
        if (flags.json) console.log(JSON.stringify(approvals, null, 2));
        else if (approvals.length === 0) console.log('Nothing is waiting for approval.');
        else approvals.forEach(show);
        return 0;
      }
      const id = flags.positional[1];
      const item = approvals.find((a) => a.id === id);
      if (!item) {
        console.error(
          id
            ? `No pending approval "${displaySafe(id)}". It may have expired. List them: meta-agentic-mcp approvals`
            : `Usage: meta-agentic-mcp ${cmd} <id>`,
        );
        return 1;
      }
      show(item);
      if (cmd === 'approve' && !(await confirm('Approve?', `meta-agentic-mcp approve ${item.id}`))) {
        console.log('Still pending.');
        return 1;
      }
      const res = (await sendSingleDaemonRpc(
        socketPath,
        'daemon/manage',
        { action: cmd, approvalId: id },
        APPROVE_TIMEOUT_MS,
      )) as { isError?: boolean; content: Array<{ text?: string }> };
      console.log(res.content.map((c) => c.text ?? '').join('\n'));
      return res.isError ? 1 : 0;
    }

    case 'tools':
      return runToolsCommand(hub(), flags.positional.slice(1), path.resolve(flags.cwd ?? process.cwd()), flags.json);

    case 'call':
      return runCallCommand(
        hub(),
        {
          mcp: flags.positional[1],
          tool: flags.positional[2],
          memory: flags.memory,
          argsJson: flags.argsJson,
          select: flags.select,
          maxChars: flags.maxChars,
          saveFile: flags.saveFile,
          overwrite: flags.overwrite,
          callsJson: flags.callsJson,
          mode: flags.mode,
          concurrency: flags.concurrency,
          untilJson: flags.untilJson,
          json: flags.json,
          cwd: path.resolve(flags.cwd ?? process.cwd()),
        },
        readStdin,
      );

    case 'config': {
      if (flags.positional[1] === 'set') return setConfigValue(configStore, flags.positional[2], flags.positional[3], notifyDaemonReload);
      if (flags.positional[1] !== 'restore') {
        console.error(
          'Usage: meta-agentic-mcp config restore\n       meta-agentic-mcp config set <router.primary.model | router.fallbacks.<n>.model> <model|default>',
        );
        return 1;
      }
      const problem = configStore.restore();
      await notifyDaemonReload();
      console.log(
        (problem.source === 'last-good'
          ? `Restored config.json from the last good copy (${problem.lastGoodAt}).`
          : 'There was no good copy, so config.json now holds the strictest defaults. Run `meta-agentic-mcp init` or `add` to register sub-MCPs.') +
          (problem.brokenCopy ? `\nThe unreadable file is kept as ${problem.brokenCopy}` : ''),
      );
      return 0;
    }

    case 'doctor': {
      const live = (await getDaemonHealth(configStore.load().daemon.socketPath)) ?? null;
      const report = runDoctor(homeDir, flags.cwd ?? process.cwd(), live, {
        installSource: await checkInstalledSource(homeDir, { extraPath: configStore.load().daemon.capturedPath }),
      });
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatDoctorReport(report));
      }
      return report.overall === 'red' ? 1 : 0;
    }

    case 'logs': {
      const cfg = configStore.load();
      const logger = new AuditLogger({
        logDir: cfg.daemon.logDir,
        secretStore,
      });
      const entries = logger.query({
        mcpName: flags.mcp,
        limit: flags.limit ? Number(flags.limit) : 30,
      });
      console.log(JSON.stringify(entries, null, 2));
      return 0;
    }

    case 'memory': {
      const sub = flags.positional[1] ?? 'list';
      const cfg = configStore.load();
      const memoryStore = new MemoryStore({
        cacheDir: cfg.daemon.cacheDir,
        secretStore,
        config: cfg.memory,
      });

      if (sub === 'list') {
        const limit = flags.limit ? Number(flags.limit) : 10;
        const summary = memoryStore.getSummary(limit);
        console.log(JSON.stringify(summary, null, 2));
        return 0;
      }

      if (sub === 'save') {
        const name = flags.positional[2];
        const mcpName = flags.mcp;
        const toolName = flags.tool;
        if (!name || !mcpName || !toolName) {
          console.error(
            'Usage: meta-agentic-mcp memory save <name> --mcp <mcp> --tool <tool> [--args-json \'{"k":"v"}\'] [--triggers "a,b"] [--description "..."]',
          );
          return 1;
        }
        let parsedArgs: Record<string, unknown> = {};
        if (flags.argsJson) {
          try {
            parsedArgs = JSON.parse(flags.argsJson) as Record<string, unknown>;
          } catch {
            console.error('Invalid JSON passed to --args-json');
            return 1;
          }
        }
        const triggers = flags.triggers
          ? flags.triggers
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
        const shortcut = memoryStore.saveShortcut({
          name,
          mcpName,
          toolName,
          arguments: parsedArgs,
          triggers,
          description: flags.description,
        });
        await notifyDaemonReload();
        console.log(JSON.stringify({ saved: true, shortcut }, null, 2));
        return 0;
      }

      if (sub === 'forget') {
        const name = flags.positional[2];
        if (!name) {
          console.error('Usage: meta-agentic-mcp memory forget <name>');
          return 1;
        }
        const removed = memoryStore.removeShortcut(name);
        await notifyDaemonReload();
        console.log(JSON.stringify({ removed, name }, null, 2));
        return removed ? 0 : 1;
      }

      if (sub === 'pin' || sub === 'unpin') {
        const mcpName = flags.positional[2];
        if (!mcpName) {
          console.error(`Usage: meta-agentic-mcp memory ${sub} <mcp>`);
          return 1;
        }
        const usage = memoryStore.pinMcp(mcpName, sub === 'pin');
        await notifyDaemonReload();
        console.log(JSON.stringify({ mcp: mcpName, pinned: usage.pinned, usage }, null, 2));
        return 0;
      }

      if (sub === 'clear') {
        memoryStore.clear({ includeShortcuts: flags.all });
        await notifyDaemonReload();
        console.log(JSON.stringify({ cleared: true, includeShortcuts: flags.all }, null, 2));
        return 0;
      }

      console.error(`Unknown memory subcommand: ${sub}`);
      return 1;
    }

    case 'export': {
      const outPath = flags.positional[1];
      const cfg = configStore.load();
      const portable = configStore.exportPortable(cfg);
      const json = JSON.stringify(portable, null, 2) + '\n';
      if (outPath) {
        fs.writeFileSync(outPath, json, 'utf8');
        console.log(`Exported portable config (without secrets) to ${outPath}`);
      } else {
        console.log(json);
      }
      return 0;
    }

    case 'import': {
      const inPath = flags.positional[1];
      if (!inPath || !fs.existsSync(inPath)) {
        console.error('Usage: meta-agentic-mcp import <file>');
        return 1;
      }
      const payload = JSON.parse(fs.readFileSync(inPath, 'utf8')) as Record<string, unknown>;
      configStore.importPortable(payload);
      await notifyDaemonReload();
      console.log(`Imported portable config from ${inPath}`);
      return 0;
    }

    case 'self-update': {
      if (flags.from || flags.rollback) {
        const say = (line: string) => console.log(`→ ${line}`);
        const outcome = flags.rollback
          ? await rollbackInstall(homeDir, say)
          : await updateFromSource({ homeDir, from: flags.from!, branch: flags.branch, say });
        if (!outcome.ok) {
          console.error(
            `Self-update stopped at step "${outcome.step}". The installed hub was not changed.` +
              (outcome.output ? `\n${outcome.output}` : ''),
          );
          return 1;
        }
        console.log(
          flags.rollback
            ? `Reinstalled the saved build ${outcome.rollback}.`
            : `Installed ${outcome.source.branch} at ${outcome.source.commit.slice(0, 7)} from ${outcome.source.repo}.`,
        );
        if (!(await getDaemonHealth(configStore.load().daemon.socketPath))) {
          console.log('No daemon was running; the next session starts the new build.');
          return 0;
        }
      }
      return restartDaemon(configStore.load().daemon, homeDir);
    }

    case 'uninstall': {
      await stopDaemon(configStore.load().daemon);
      if (flags.restore) {
        const migrator = new ClientMigrator(configStore, secretStore, {
          userHome: flags.userHome,
          projectCwd: flags.cwd ?? process.cwd(),
        });
        const res = migrator.restoreAllBackups();
        console.log(JSON.stringify({ uninstalled: true, ...res }, null, 2));
      } else {
        console.log('Daemon stopped. Pass --restore to restore original AI client configs.');
      }
      return 0;
    }

    default:
      console.error(`Unknown command: ${cmd}\n\n${USAGE}`);
      return 1;
  }
}

/** The restart of `self-update`: proves the installed build, lets running calls finish, starts it. */
async function restartDaemon(daemon: DaemonConfig, homeDir: string): Promise<number> {
  // The running daemon is worth more than a build that does not work.
  const check = await checkInstalledBuild(CLI_ENTRY_PATH, homeDir);
  if (!check.ok) {
    console.error(`The installed build does not start, so the daemon was left alone: ${check.error}`);
    return 1;
  }
  const oldPid = (await getDaemonHealth(daemon.socketPath))?.pid ?? 0;
  if ((await stopDaemon(daemon)) === 'still-running') {
    console.error('The daemon is still finishing running calls. Try again when they are done.');
    return 1;
  }
  spawnDaemon(CLI_ENTRY_PATH, homeDir);
  const started = await waitForDaemon(daemon.socketPath, oldPid);
  if (!started) {
    console.error(`The new daemon does not answer.${startProblemSuffix(homeDir)} Diagnose with: meta-agentic-mcp doctor`);
    return 1;
  }
  const build = readBuildInfo();
  console.log(
    `Self-updated daemon restarted (pid=${started.pid}${build ? `, build ${describeBuild(build)}` : ''}). Running calls were finished first; open sessions reconnect by themselves.`,
  );
  return 0;
}

/** `config set`: only the router models, the one setting a message tells the user to change. */
async function setConfigValue(
  store: ConfigStore,
  key: string | undefined,
  value: string | undefined,
  notify: () => Promise<void>,
): Promise<number> {
  const match = key?.match(/^router\.(?:primary|fallbacks\.(\d+))\.model$/);
  if (!match || !value) {
    console.error('Usage: meta-agentic-mcp config set <router.primary.model | router.fallbacks.<n>.model> <model|default>');
    return 1;
  }
  const index = match[1] === undefined ? undefined : Number(match[1]);
  if (index !== undefined && !store.load().router.fallbacks[index]) {
    console.error(`There is no router fallback ${index}.`);
    return 1;
  }
  store.update((config) => {
    const backend = index === undefined ? config.router.primary : config.router.fallbacks[index];
    if (value === 'default') delete backend.model;
    else backend.model = value;
  });
  await notify();
  console.log(value === 'default' ? `${key} now uses the backend's own default.` : `Set ${key} to ${value}.`);
  return 0;
}

/** Lets the daemon finish its running calls and waits until it has gone. */
async function stopDaemon(cfg: DaemonConfig): Promise<'stopped' | 'not-running' | 'still-running'> {
  const running = await getDaemonHealth(cfg.socketPath);
  let pid = running?.pid ?? 0;
  if (running) {
    await sendSingleDaemonRpc(cfg.socketPath, 'daemon/shutdown').catch(() => {}); // it may be closing already
  } else {
    pid = readLockRecord(cfg.lockPath)?.pid ?? 0;
    if (!pid || !isOurDaemon(pid)) return 'not-running';
    process.kill(pid, 'SIGTERM');
  }
  const deadline = Date.now() + cfg.drainTimeoutMs + 10_000;
  while (readLockRecord(cfg.lockPath)?.pid === pid && isProcessAlive(pid)) {
    if (Date.now() >= deadline) return 'still-running';
    await new Promise((r) => setTimeout(r, 50));
  }
  return 'stopped';
}

/** A pid from a file may belong to another program by now; only signal a process that is a daemon. */
function isOurDaemon(pid: number): boolean {
  if (pid === process.pid || !isProcessAlive(pid) || process.platform === 'win32') return false;
  try {
    const command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    return /\bdaemon run\b/.test(command) && command.includes('main.js');
  } catch {
    return false;
  }
}

async function askOnTerminal(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => rl.question(`${question} [y/N] `, resolve));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function readStdin(): Promise<string> {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk as string;
  return text;
}

interface ParsedFlags {
  yes: boolean;
  revoke: boolean;
  list: boolean;
  positional: string[];
  home?: string;
  type?: string;
  spec?: string;
  baseUrl?: string;
  authName?: string;
  userHome?: string;
  cwd?: string;
  dryRun: boolean;
  restore: boolean;
  json: boolean;
  command?: string;
  args?: string;
  url?: string;
  alias?: string;
  purpose?: string;
  key?: string;
  value?: string;
  mcp?: string;
  tool?: string;
  argsJson?: string;
  triggers?: string;
  description?: string;
  all: boolean;
  limit?: string;
  oauth: boolean;
  noOpen: boolean;
  auth?: string;
  scopes?: string;
  clientId?: string;
  callbackPort?: string;
  issuer?: string;
  resource?: string;
  timeout?: string;
  memory?: string;
  select: string[];
  maxChars?: string;
  saveFile?: string;
  callsJson?: string;
  untilJson?: string;
  mode?: string;
  concurrency?: string;
  overwrite: boolean;
  from?: string;
  branch?: string;
  rollback: boolean;
  help: boolean;
  version: boolean;
}

function parseFlags(argv: string[]): ParsedFlags {
  const out: ParsedFlags = {
    positional: [],
    yes: false,
    revoke: false,
    list: false,
    dryRun: false,
    restore: false,
    json: false,
    all: false,
    oauth: false,
    noOpen: false,
    select: [],
    overwrite: false,
    rollback: false,
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--version' || a === '-v') out.version = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--yes' || a === '-y') out.yes = true;
    else if (a === '--revoke') out.revoke = true;
    else if (a === '--list') out.list = true;
    else if (a === '--restore') out.restore = true;
    else if (a === '--json') out.json = true;
    else if (a === '--all') out.all = true;
    else if (a === '--oauth') out.oauth = true;
    else if (a === '--no-open') out.noOpen = true;
    else if (a === '--home') out.home = argv[++i];
    else if (a === '--user-home') out.userHome = argv[++i];
    else if (a === '--cwd') out.cwd = argv[++i];
    else if (a === '--command') out.command = argv[++i];
    else if (a === '--args') out.args = argv[++i];
    else if (a === '--args-json') out.argsJson = argv[++i];
    else if (a === '--triggers') out.triggers = argv[++i];
    else if (a === '--description') out.description = argv[++i];
    else if (a === '--url') out.url = argv[++i];
    else if (a === '--type') out.type = argv[++i];
    else if (a === '--spec') out.spec = argv[++i];
    else if (a === '--base-url') out.baseUrl = argv[++i];
    else if (a === '--auth-name') out.authName = argv[++i];
    else if (a === '--alias') out.alias = argv[++i];
    else if (a === '--purpose') out.purpose = argv[++i];
    else if (a === '--key') out.key = argv[++i];
    else if (a === '--value') out.value = argv[++i];
    else if (a === '--mcp') out.mcp = argv[++i];
    else if (a === '--tool') out.tool = argv[++i];
    else if (a === '--limit') out.limit = argv[++i];
    else if (a === '--auth') out.auth = argv[++i];
    else if (a === '--scopes') out.scopes = argv[++i];
    else if (a === '--client-id') out.clientId = argv[++i];
    else if (a === '--callback-port') out.callbackPort = argv[++i];
    else if (a === '--issuer') out.issuer = argv[++i];
    else if (a === '--resource') out.resource = argv[++i];
    else if (a === '--memory') out.memory = argv[++i];
    else if (a === '--select') out.select.push(argv[++i]);
    else if (a === '--max-chars') out.maxChars = argv[++i];
    else if (a === '--save-file') out.saveFile = argv[++i];
    else if (a === '--calls-json') out.callsJson = argv[++i];
    else if (a === '--until-json') out.untilJson = argv[++i];
    else if (a === '--mode') out.mode = argv[++i];
    else if (a === '--concurrency') out.concurrency = argv[++i];
    else if (a === '--overwrite') out.overwrite = true;
    else if (a === '--timeout') out.timeout = argv[++i];
    else if (a === '--from') out.from = argv[++i];
    else if (a === '--branch') out.branch = argv[++i];
    else if (a === '--rollback') out.rollback = true;
    else if (!a.startsWith('-') || a === '-') out.positional.push(a);
  }
  return out;
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(CLI_ENTRY_PATH);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
      // These keep sockets and stdin open; everything else ends by itself once its output is written.
      const argv = process.argv.slice(2);
      if (!infoRequest(argv) && ['serve', 'daemon', undefined].includes(parseFlags(argv).positional[0])) process.exit();
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}

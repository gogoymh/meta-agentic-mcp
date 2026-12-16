#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ConfigStore, getDefaultHomeDir, normalizeSubMcpConfig } from '../config/store.js';
import { SecretStore } from '../config/secrets.js';
import { OAuthConfig, SubMcpConfig } from '../config/types.js';
import { AuditLogger } from '../logging/audit.js';
import { MemoryStore } from '../memory/memory-store.js';
import { OAuthClient } from '../mcp/oauth.js';
import { AgenticDaemon, isProcessAlive } from '../daemon/daemon.js';
import { sendSingleDaemonRpc, StdioBridge } from '../daemon/bridge.js';
import { canProbeIpcPath } from '../daemon/ipc.js';
import { ClientMigrator } from '../migration/migrator.js';
import { collectSecretRefs, describeLaunch, displaySafe } from '../util/display.js';
import { formatDoctorReport, runDoctor } from './doctor.js';

const CLI_ENTRY_PATH = fileURLToPath(import.meta.url);
/** An approved install downloads and starts the MCP before it answers. */
const APPROVE_TIMEOUT_MS = 5 * 60 * 1000;

export interface RunCliOptions {
  onOAuthUrl?: (url: string) => void | Promise<void>;
}

export async function runCli(argv: string[], options?: RunCliOptions): Promise<number> {
  const args = [...argv];
  const flags = parseFlags(args);
  const homeDir = flags.home ?? getDefaultHomeDir();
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
      const cfg = configStore.load();
      if (sub === 'run') {
        const daemon = new AgenticDaemon({ homeDir });
        await daemon.start();
        await new Promise<void>((resolve) => {
          const shutdown = async () => {
            await daemon.stop();
            resolve();
          };
          process.once('SIGINT', () => void shutdown());
          process.once('SIGTERM', () => void shutdown());
        });
        return 0;
      }
      if (sub === 'start') {
        const child = spawn(process.execPath, [CLI_ENTRY_PATH, 'daemon', 'run', '--home', homeDir], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: { ...process.env, META_AGENTIC_MCP_HOME: homeDir },
        });
        child.unref();
        console.log(`Started meta-agentic-mcp daemon (pid=${child.pid})`);
        return 0;
      }
      if (sub === 'stop') {
        if (canProbeIpcPath(cfg.daemon.socketPath)) {
          try {
            await sendSingleDaemonRpc(cfg.daemon.socketPath, 'daemon/shutdown');
            console.log('Daemon stopped cleanly.');
            return 0;
          } catch {
            // fallback to pid kill
          }
        }
        if (fs.existsSync(cfg.daemon.pidPath)) {
          const pid = Number(fs.readFileSync(cfg.daemon.pidPath, 'utf8').trim());
          if (pid && isProcessAlive(pid)) {
            process.kill(pid, 'SIGTERM');
            console.log(`Stopped daemon pid=${pid}`);
            return 0;
          }
        }
        console.log('Daemon is not running.');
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
      const cfg = configStore.load();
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
        command: flags.command,
        args: flags.args ? flags.args.split(',') : undefined,
        url: flags.url,
        alias: flags.alias,
        purpose: flags.purpose,
        authType,
        oauth: oauthConfig,
      });
      cfg.mcps[name] = mcp;
      configStore.save(cfg);
      if (canProbeIpcPath(cfg.daemon.socketPath)) {
        try {
          await sendSingleDaemonRpc(cfg.daemon.socketPath, 'daemon/manage', { action: 'reload' });
        } catch {
          // daemon not running
        }
      }
      console.log(`Added MCP "${name}"`);
      return 0;
    }

    case 'remove': {
      const name = flags.positional[1];
      if (!name) {
        console.error('Usage: meta-agentic-mcp remove <name>');
        return 1;
      }
      const cfg = configStore.load();
      delete cfg.mcps[name];
      configStore.save(cfg);
      if (canProbeIpcPath(cfg.daemon.socketPath)) {
        try {
          await sendSingleDaemonRpc(cfg.daemon.socketPath, 'daemon/manage', {
            action: 'remove',
            mcp: name,
          });
        } catch {
          // ignore
        }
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
      const cfg = configStore.load();
      if (!cfg.mcps[name]) {
        console.error(`Unknown MCP: ${name}`);
        return 1;
      }
      cfg.mcps[name].pinnedVersion = version;
      configStore.save(cfg);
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
          cfg.mcps[mcpName].authType = 'oauth';
          configStore.save(cfg);
        }

        if (fs.existsSync(cfg.daemon.socketPath)) {
          try {
            await sendSingleDaemonRpc(cfg.daemon.socketPath, 'daemon/manage', { action: 'reload' });
          } catch {
            // daemon not running
          }
        }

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
      if (!(await confirm('Trust this file?', flags.yes))) {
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
      if (cmd === 'approve' && !(await confirm('Approve?', flags.yes))) {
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

    case 'doctor': {
      const report = runDoctor(homeDir, flags.cwd ?? process.cwd());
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
      console.log(`Imported portable config from ${inPath}`);
      return 0;
    }

    case 'self-update': {
      const cfg = configStore.load();
      const oldPid = fs.existsSync(cfg.daemon.pidPath)
        ? Number(fs.readFileSync(cfg.daemon.pidPath, 'utf8').trim())
        : 0;
      if (canProbeIpcPath(cfg.daemon.socketPath)) {
        try {
          await sendSingleDaemonRpc(cfg.daemon.socketPath, 'daemon/shutdown');
        } catch {
          // ignore
        }
      }
      if (oldPid && oldPid !== process.pid) {
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline && isProcessAlive(oldPid)) {
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      const child = spawn(process.execPath, [CLI_ENTRY_PATH, 'daemon', 'run', '--home', homeDir], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, META_AGENTIC_MCP_HOME: homeDir },
      });
      child.unref();
      console.log(`Self-updated daemon restarted (pid=${child.pid}); active bridges will reconnect transparently.`);
      return 0;
    }

    case 'uninstall': {
      const cfg = configStore.load();
      if (canProbeIpcPath(cfg.daemon.socketPath)) {
        try {
          await sendSingleDaemonRpc(cfg.daemon.socketPath, 'daemon/shutdown');
        } catch {
          // ignore
        }
      }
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
      console.error(`Unknown command: ${cmd}`);
      return 1;
  }
}

/** Asks on a terminal. Without one the command itself is the decision, so scripts and CI keep working. */
async function confirm(question: string, yes: boolean): Promise<boolean> {
  if (yes || !process.stdin.isTTY || !process.stdout.isTTY) return true;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => rl.question(`${question} [y/N] `, resolve));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

interface ParsedFlags {
  yes: boolean;
  revoke: boolean;
  list: boolean;
  positional: string[];
  home?: string;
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
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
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
    else if (a === '--timeout') out.timeout = argv[++i];
    else if (!a.startsWith('--')) out.positional.push(a);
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
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}

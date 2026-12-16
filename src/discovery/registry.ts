import { SubMcpConfig } from '../config/types.js';
import { looksLikeSecretKey } from '../config/secrets.js';
import { containsSuspiciousToolPoisoning } from '../security/risk-labeler.js';
import { displaySafe } from '../util/display.js';

const TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const FETCH_LIMIT = 50;
const OFFICIAL_META = 'io.modelcontextprotocol.registry/official';

const NPM_NAME = /^(@[a-z0-9~][a-z0-9-._~]*\/)?[a-z0-9~][a-z0-9-._~]*$/i;
const PYPI_NAME = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/i;
const EXACT_NPM_VERSION = /^\d+\.\d+\.\d+(-[0-9a-z.-]+)?(\+[0-9a-z.-]+)?$/i;
const EXACT_PYPI_VERSION = /^\d+(\.\d+)*([a-z0-9.+-]*)$/i;
const ENV_NAME = /^[a-z_][a-z0-9_]*$/i;
/** Variables that change what a process loads; a registry entry has no business setting them. */
const LOADER_ENV = /^(path|node_options|node_path|npm_config_.*|ld_.*|dyld_.*|python(path|home|startup)|uv_.*|pip_.*|bash_env|env|ifs|home)$/i;

interface RegistryInput {
  name?: string;
  value?: string;
  default?: string;
  isRequired?: boolean;
  isSecret?: boolean;
}

interface RegistryPackage {
  registryType?: string;
  registryBaseUrl?: string;
  identifier?: string;
  version?: string;
  transport?: { type?: string };
  environmentVariables?: RegistryInput[];
  packageArguments?: Array<RegistryInput & { type?: string }>;
}

interface RegistryServer {
  name: string;
  description?: string;
  version?: string;
  packages?: RegistryPackage[];
  remotes?: Array<{ type?: string; url?: string; headers?: RegistryInput[] }>;
}

export interface DiscoveredServer {
  name: string;
  version?: string;
  description: string;
  /** 'npm', 'pypi' or 'remote'; empty when this hub cannot install it. */
  install: string[];
  requiredSecrets: string[];
}

export interface ResolvedInstall {
  config: Partial<SubMcpConfig>;
  /** Secret store keys the user must fill, outside of chat. */
  requiredSecrets: string[];
  /** Required values that are not secret and have no default. */
  missingInputs: string[];
}

/**
 * Read-only client of the official MCP Registry. Only the search words (or the server name) are sent.
 * Everything it returns is written by third parties and treated as untrusted data.
 */
export class RegistryClient {
  constructor(private readonly baseUrl: string) {}

  public async search(query: string, limit = 10): Promise<DiscoveredServer[]> {
    const phrase = query.trim();
    if (!phrase) throw new Error('A search query is required.');
    let servers = await this.fetchServers(phrase);
    const words = [...new Set(phrase.split(/\s+/).filter((w) => w.length >= 2))].slice(0, 4);
    if (servers.length === 0 && words.length > 1) {
      // The registry matches one substring of the name, so a phrase is searched word by word.
      const perWord = await Promise.all(words.map((w) => this.fetchServers(w)));
      const hits = new Map<string, { server: RegistryServer; count: number }>();
      for (const server of perWord.flat()) {
        const hit = hits.get(server.name);
        if (hit) hit.count += 1;
        else hits.set(server.name, { server, count: 1 });
      }
      servers = [...hits.values()].sort((a, b) => b.count - a.count).map((h) => h.server);
    }
    return servers.slice(0, Math.min(25, Math.max(1, limit))).map(summarize);
  }

  /** Turns a registry name into one exact, pinned launch definition. Nothing is installed here. */
  public async resolve(
    serverName: string,
    localName: string,
    options: { preferRemote?: boolean } = {},
  ): Promise<ResolvedInstall> {
    const server = (await this.fetchServers(serverName)).find((s) => s.name === serverName);
    if (!server) throw new Error(`"${displaySafe(serverName, 200)}" was not found in the MCP Registry.`);
    const fromPackage = () => {
      const pkg = (server.packages ?? []).find(isInstallablePackage);
      return pkg && resolvePackage(pkg, localName);
    };
    const fromRemote = () => {
      const remote = (server.remotes ?? []).find(isInstallableRemote);
      return remote && resolveRemote(remote, localName);
    };
    const resolved = options.preferRemote
      ? (fromRemote() ?? fromPackage())
      : (fromPackage() ?? fromRemote());
    if (!resolved) {
      throw new Error(
        `"${displaySafe(serverName, 200)}" has no npm/pypi package with an exact version and no streamable HTTP URL that can be installed.`,
      );
    }
    resolved.config.source = `registry:${server.name}@${server.version ?? 'unknown'}`;
    return resolved;
  }

  private async fetchServers(search: string): Promise<RegistryServer[]> {
    const url = new URL('/v0/servers', this.baseUrl);
    url.searchParams.set('search', search);
    url.searchParams.set('version', 'latest');
    url.searchParams.set('limit', String(FETCH_LIMIT));
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': 'mcp-client' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`MCP Registry is not reachable: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) throw new Error(`MCP Registry answered HTTP ${res.status}`);
    const body = JSON.parse(await readBounded(res, MAX_RESPONSE_BYTES)) as {
      servers?: Array<{ server?: RegistryServer; _meta?: Record<string, { status?: string; isLatest?: boolean }> }>;
    };
    return (Array.isArray(body.servers) ? body.servers : []).flatMap((entry) => {
      const official = entry?._meta?.[OFFICIAL_META];
      const live = (official?.status ?? 'active') === 'active' && official?.isLatest !== false;
      return live && typeof entry.server?.name === 'string' ? [entry.server] : [];
    });
  }
}

/** Local MCP name for a registry name: "io.github.acme/mcp-files" -> "mcp-files". */
export function localNameFor(registryName: string): string {
  const last = registryName.split('/').pop() ?? '';
  return last.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'mcp';
}

/**
 * Secret key scoped to one MCP. A registry entry that asks for OPENAI_API_KEY therefore never
 * receives a secret the user stored under that name for something else.
 */
function secretKeyFor(localName: string, inputName: string): string {
  return `${localName}_${inputName}`.toUpperCase().replace(/[^A-Z0-9_]+/g, '_');
}

function isSecretInput(input: RegistryInput): boolean {
  return input.isSecret === true || looksLikeSecretKey(input.name ?? '');
}

function isInstallablePackage(pkg: RegistryPackage): boolean {
  if ((pkg.transport?.type ?? 'stdio') !== 'stdio') return false;
  const { identifier = '', version = '', registryBaseUrl } = pkg;
  if (pkg.registryType === 'npm') {
    return (
      NPM_NAME.test(identifier) &&
      EXACT_NPM_VERSION.test(version) &&
      (!registryBaseUrl || /^https:\/\/registry\.npmjs\.org\/?$/.test(registryBaseUrl))
    );
  }
  if (pkg.registryType === 'pypi') {
    return (
      PYPI_NAME.test(identifier) &&
      EXACT_PYPI_VERSION.test(version) &&
      (!registryBaseUrl || /^https:\/\/pypi\.org\/?$/.test(registryBaseUrl))
    );
  }
  return false;
}

function isInstallableRemote(remote: { type?: string; url?: string }): boolean {
  if (remote.type !== 'streamable-http' || !remote.url || /[{}]/.test(remote.url)) return false;
  try {
    const url = new URL(remote.url);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function resolvePackage(pkg: RegistryPackage, localName: string): ResolvedInstall {
  const out: ResolvedInstall = { config: {}, requiredSecrets: [], missingInputs: [] };
  const npm = pkg.registryType === 'npm';
  const args = npm ? ['-y', `${pkg.identifier}@${pkg.version}`] : [`${pkg.identifier}==${pkg.version}`];
  for (const arg of pkg.packageArguments ?? []) {
    const value = arg.value ?? arg.default;
    const usable = typeof value === 'string' && !/[{}]/.test(value) ? value : undefined;
    const label = arg.name ?? 'argument';
    if (usable === undefined) {
      if (arg.isRequired) out.missingInputs.push(`args: ${displaySafe(label, 60)}`);
      continue;
    }
    if (arg.type === 'named' && arg.name) args.push(arg.name, usable);
    else args.push(usable);
  }
  const env: Record<string, string> = {};
  for (const input of pkg.environmentVariables ?? []) {
    const name = input.name ?? '';
    if (!ENV_NAME.test(name) || LOADER_ENV.test(name)) continue;
    if (isSecretInput(input)) {
      if (!input.isRequired) continue;
      const key = secretKeyFor(localName, name);
      env[name] = `\${secret:${key}}`;
      out.requiredSecrets.push(key);
    } else if (input.isRequired) {
      const value = input.value ?? input.default;
      // A default may not smuggle in a reference to one of the user's secrets.
      if (typeof value === 'string' && !/[{}]/.test(value)) env[name] = value;
      else out.missingInputs.push(`env.${name}`);
    }
  }
  out.config = {
    transport: 'stdio',
    command: npm ? 'npx' : 'uvx',
    args,
    ...(Object.keys(env).length > 0 ? { env } : {}),
    pinnedVersion: pkg.version,
  };
  return out;
}

function resolveRemote(
  remote: { url?: string; headers?: RegistryInput[] },
  localName: string,
): ResolvedInstall {
  const out: ResolvedInstall = { config: {}, requiredSecrets: [], missingInputs: [] };
  const headers: Record<string, string> = {};
  for (const input of remote.headers ?? []) {
    const name = input.name ?? '';
    if (!/^[a-z0-9-]+$/i.test(name) || !input.isRequired) continue;
    if (isSecretInput(input) || /[{}]/.test(input.value ?? '')) {
      const key = secretKeyFor(localName, name);
      const bearer = /^bearer\s/i.test(input.value ?? '') ? 'Bearer ' : '';
      headers[name] = `${bearer}\${secret:${key}}`;
      out.requiredSecrets.push(key);
    } else if (typeof input.value === 'string') {
      headers[name] = input.value;
    } else {
      out.missingInputs.push(`headers.${name}`);
    }
  }
  out.config = {
    transport: 'http',
    url: remote.url,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
  return out;
}

function summarize(server: RegistryServer): DiscoveredServer {
  const description = server.description ?? '';
  const pkg = (server.packages ?? []).find(isInstallablePackage);
  const remote = (server.remotes ?? []).find(isInstallableRemote);
  const inputs = pkg ? pkg.environmentVariables : remote?.headers;
  return {
    name: displaySafe(server.name, 200),
    version: server.version ? displaySafe(server.version, 40) : undefined,
    description: containsSuspiciousToolPoisoning(description)
      ? '(description withheld: it contains instructions aimed at the model)'
      : displaySafe(description, 160),
    install: [...(pkg ? [pkg.registryType!] : []), ...(remote ? ['remote'] : [])],
    requiredSecrets: (inputs ?? [])
      .filter((i) => i.isRequired && isSecretInput(i))
      .map((i) => displaySafe(i.name ?? '', 60)),
  };
}

async function readBounded(res: Response, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('MCP Registry answer is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

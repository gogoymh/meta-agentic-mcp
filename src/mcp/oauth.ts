import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { SubMcpConfig } from '../config/types.js';
import { SecretStore } from '../config/secrets.js';

export interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
  bearer_methods_supported?: string[];
}

export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  response_types_supported?: string[];
  grant_types_supported?: string[];
  code_challenge_methods_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
}

export interface OAuthClientRegistration {
  client_id: string;
  client_secret?: string;
  client_id_issued_at?: number;
  client_secret_expires_at?: number;
  redirect_uris?: string[];
  token_endpoint_auth_method?: string;
}

export interface OAuthTokenResponse {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

export interface StoredOAuthState {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt?: number;
  scope?: string;
  clientId?: string;
  clientSecret?: string;
  issuer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  registrationEndpoint?: string;
  resource?: string;
}

export interface OAuthDiscoveryResult {
  protectedResource: ProtectedResourceMetadata | null;
  authorizationServer: AuthorizationServerMetadata;
  resource: string;
}

export interface OAuthLoginOptions {
  scopes?: string[];
  clientId?: string;
  callbackPort?: number;
  timeoutMs?: number;
  openBrowser?: boolean;
  resourceMetadataUrl?: string;
  onAuthorizationUrl?: (url: string) => void | Promise<void>;
}

export interface WwwAuthenticateChallenge {
  scheme?: string;
  resourceMetadata?: string;
  scope?: string;
  error?: string;
  errorDescription?: string;
}

export class OAuthReauthError extends Error {
  public readonly mcpName: string;
  public readonly reauthCommand: string;

  constructor(mcpName: string, reason: string) {
    const reauthCommand = `meta-agentic-mcp auth ${mcpName} --oauth`;
    super(`OAuth authentication required for "${mcpName}": ${reason}. Run \`${reauthCommand}\` to authenticate.`);
    this.name = 'OAuthReauthError';
    this.mcpName = mcpName;
    this.reauthCommand = reauthCommand;
  }
}

export function oauthKeyPrefix(mcpName: string): string {
  const normalized = mcpName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `OAUTH_${normalized || 'MCP'}`;
}

export function generateCodeVerifier(byteLength = 32): string {
  return crypto.randomBytes(byteLength).toString('base64url');
}

export function computeCodeChallenge(codeVerifier: string): string {
  return crypto.createHash('sha256').update(codeVerifier).digest('base64url');
}

export function generateState(byteLength = 24): string {
  return crypto.randomBytes(byteLength).toString('base64url');
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function parseWwwAuthenticate(header: string | null): WwwAuthenticateChallenge {
  if (!header) return {};
  const trimmed = header.trim();
  const spaceIdx = trimmed.indexOf(' ');
  const scheme = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
  const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1);
  const params: Record<string, string> = {};
  const paramRegex = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^,\s]+))/g;
  let match: RegExpExecArray | null;
  while ((match = paramRegex.exec(rest)) !== null) {
    params[match[1].toLowerCase()] = match[2] ?? match[3] ?? '';
  }
  return {
    scheme,
    resourceMetadata: params['resource_metadata'],
    scope: params['scope'],
    error: params['error'],
    errorDescription: params['error_description'],
  };
}

interface StoredOAuthMetadataBlob {
  tokenType?: string;
  expiresAt?: number;
  scope?: string;
  clientId?: string;
  issuer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  registrationEndpoint?: string;
  resource?: string;
}

export class OAuthClient {
  private readonly mcp: SubMcpConfig;
  private readonly secretStore: SecretStore;
  private readonly prefix: string;
  private inFlightRefresh: Promise<StoredOAuthState> | null = null;

  constructor(mcp: SubMcpConfig, secretStore: SecretStore) {
    this.mcp = mcp;
    this.secretStore = secretStore;
    this.prefix = oauthKeyPrefix(mcp.name);
  }

  public getSecretKeys(): {
    accessToken: string;
    refreshToken: string;
    clientSecret: string;
    metadata: string;
  } {
    return {
      accessToken: `${this.prefix}_ACCESS_TOKEN`,
      refreshToken: `${this.prefix}_REFRESH_TOKEN`,
      clientSecret: `${this.prefix}_CLIENT_SECRET`,
      metadata: `${this.prefix}_META`,
    };
  }

  public loadState(): StoredOAuthState | null {
    const keys = this.getSecretKeys();
    const accessToken = this.secretStore.get(keys.accessToken) ?? '';
    const refreshToken = this.secretStore.get(keys.refreshToken);
    const clientSecret = this.secretStore.get(keys.clientSecret);
    const metaRaw = this.secretStore.get(keys.metadata);

    if (!accessToken && !refreshToken && !metaRaw) {
      return null;
    }

    let meta: StoredOAuthMetadataBlob = {};
    if (metaRaw) {
      try {
        const decoded = metaRaw.trim().startsWith('{')
          ? metaRaw
          : Buffer.from(metaRaw, 'base64url').toString('utf8');
        meta = JSON.parse(decoded) as StoredOAuthMetadataBlob;
      } catch {
        meta = {};
      }
    }

    return {
      accessToken,
      refreshToken: refreshToken || undefined,
      tokenType: meta.tokenType ?? 'Bearer',
      expiresAt: meta.expiresAt,
      scope: meta.scope,
      clientId: meta.clientId,
      clientSecret: clientSecret || undefined,
      issuer: meta.issuer,
      authorizationEndpoint: meta.authorizationEndpoint,
      tokenEndpoint: meta.tokenEndpoint,
      registrationEndpoint: meta.registrationEndpoint,
      resource: meta.resource,
    };
  }

  public saveState(state: StoredOAuthState): void {
    const keys = this.getSecretKeys();
    if (state.accessToken) {
      this.secretStore.set(keys.accessToken, state.accessToken);
    } else {
      this.secretStore.delete(keys.accessToken);
    }

    if (state.refreshToken) {
      this.secretStore.set(keys.refreshToken, state.refreshToken);
    } else {
      this.secretStore.delete(keys.refreshToken);
    }

    if (state.clientSecret) {
      this.secretStore.set(keys.clientSecret, state.clientSecret);
    } else {
      this.secretStore.delete(keys.clientSecret);
    }

    const meta: StoredOAuthMetadataBlob = {
      tokenType: state.tokenType || 'Bearer',
      expiresAt: state.expiresAt,
      scope: state.scope,
      clientId: state.clientId,
      issuer: state.issuer,
      authorizationEndpoint: state.authorizationEndpoint,
      tokenEndpoint: state.tokenEndpoint,
      registrationEndpoint: state.registrationEndpoint,
      resource: state.resource,
    };
    this.secretStore.set(keys.metadata, Buffer.from(JSON.stringify(meta), 'utf8').toString('base64url'));
  }

  public clearState(): void {
    const keys = this.getSecretKeys();
    this.secretStore.delete(keys.accessToken);
    this.secretStore.delete(keys.refreshToken);
    this.secretStore.delete(keys.clientSecret);
    this.secretStore.delete(keys.metadata);
  }

  public hasStoredToken(): boolean {
    const state = this.loadState();
    return Boolean(state && (state.accessToken || state.refreshToken));
  }

  public isTokenExpired(state: StoredOAuthState | null = this.loadState(), leewayMs = 30_000): boolean {
    if (!state || !state.accessToken) return true;
    if (state.expiresAt === undefined) return false;
    return Date.now() + leewayMs >= state.expiresAt;
  }

  public async discoverProtectedResourceMetadata(
    mcpUrl: string,
    explicitUrl?: string,
    timeoutMs = 10_000,
  ): Promise<ProtectedResourceMetadata | null> {
    const parsed = new URL(mcpUrl);
    const trimmedPath = parsed.pathname.replace(/\/+$/, '');
    const candidates: string[] = [];
    if (explicitUrl) {
      candidates.push(explicitUrl);
    }
    if (trimmedPath && trimmedPath !== '/') {
      candidates.push(`${parsed.origin}/.well-known/oauth-protected-resource${trimmedPath}`);
    }
    candidates.push(`${parsed.origin}/.well-known/oauth-protected-resource`);

    for (const candidate of [...new Set(candidates)]) {
      const json = await fetchJsonIfOk<ProtectedResourceMetadata>(candidate, timeoutMs);
      if (json && typeof json === 'object') {
        return json;
      }
    }
    return null;
  }

  public async discoverAuthorizationServerMetadata(
    authServerUrl: string,
    timeoutMs = 10_000,
  ): Promise<AuthorizationServerMetadata> {
    const parsed = new URL(authServerUrl);
    const trimmedPath = parsed.pathname.replace(/\/+$/, '');
    const candidates: string[] = [];
    if (trimmedPath && trimmedPath !== '/') {
      candidates.push(`${parsed.origin}/.well-known/oauth-authorization-server${trimmedPath}`);
      candidates.push(`${parsed.origin}/.well-known/openid-configuration${trimmedPath}`);
      candidates.push(`${parsed.origin}${trimmedPath}/.well-known/openid-configuration`);
    }
    candidates.push(`${parsed.origin}/.well-known/oauth-authorization-server`);
    candidates.push(`${parsed.origin}/.well-known/openid-configuration`);

    for (const candidate of [...new Set(candidates)]) {
      const json = await fetchJsonIfOk<AuthorizationServerMetadata>(candidate, timeoutMs);
      if (json && typeof json.authorization_endpoint === 'string' && typeof json.token_endpoint === 'string') {
        if (
          Array.isArray(json.code_challenge_methods_supported) &&
          json.code_challenge_methods_supported.length > 0 &&
          !json.code_challenge_methods_supported.includes('S256')
        ) {
          throw new Error(
            `Authorization server "${json.issuer ?? authServerUrl}" does not support required PKCE S256 method`,
          );
        }
        return {
          ...json,
          issuer: json.issuer ?? authServerUrl,
        };
      }
    }

    throw new Error(`Failed to discover OAuth 2.1 Authorization Server Metadata from "${authServerUrl}"`);
  }

  public async discover(resourceMetadataUrl?: string, timeoutMs = 10_000): Promise<OAuthDiscoveryResult> {
    if (!this.mcp.url) {
      throw new Error(`HTTP sub-MCP "${this.mcp.name}" has no url configured`);
    }

    const oauthCfg = this.mcp.oauth;
    if (oauthCfg?.authorizationEndpoint && oauthCfg?.tokenEndpoint) {
      return {
        protectedResource: null,
        authorizationServer: {
          issuer: oauthCfg.issuer ?? new URL(oauthCfg.authorizationEndpoint).origin,
          authorization_endpoint: oauthCfg.authorizationEndpoint,
          token_endpoint: oauthCfg.tokenEndpoint,
          registration_endpoint: oauthCfg.registrationEndpoint,
          code_challenge_methods_supported: ['S256'],
        },
        resource: oauthCfg.resource ?? this.mcp.url,
      };
    }

    const protectedResource = await this.discoverProtectedResourceMetadata(
      this.mcp.url,
      resourceMetadataUrl,
      timeoutMs,
    );
    const authServerUrl =
      oauthCfg?.issuer ?? protectedResource?.authorization_servers?.[0] ?? new URL(this.mcp.url).origin;
    const authorizationServer = await this.discoverAuthorizationServerMetadata(authServerUrl, timeoutMs);

    return {
      protectedResource,
      authorizationServer,
      resource: oauthCfg?.resource ?? protectedResource?.resource ?? this.mcp.url,
    };
  }

  public async registerDynamicClient(
    registrationEndpoint: string,
    redirectUri: string,
    opts?: { clientName?: string; scopes?: string[]; timeoutMs?: number },
  ): Promise<OAuthClientRegistration> {
    const body: Record<string, unknown> = {
      client_name: opts?.clientName ?? this.mcp.oauth?.clientName ?? 'meta-agentic-mcp',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
    if (opts?.scopes && opts.scopes.length > 0) {
      body.scope = opts.scopes.join(' ');
    }

    const response = await fetchWithTimeout(
      registrationEndpoint,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
      },
      opts?.timeoutMs ?? 10_000,
    );

    if (!response.ok) {
      throw new Error(`Dynamic Client Registration failed with HTTP ${response.status}`);
    }

    const registration = (await response.json()) as Partial<OAuthClientRegistration>;
    if (!registration.client_id || typeof registration.client_id !== 'string') {
      throw new Error('Dynamic Client Registration response missing client_id');
    }

    return registration as OAuthClientRegistration;
  }

  public async exchangeCodeForTokens(params: {
    tokenEndpoint: string;
    code: string;
    redirectUri: string;
    clientId: string;
    clientSecret?: string;
    codeVerifier: string;
    resource?: string;
    timeoutMs?: number;
  }): Promise<OAuthTokenResponse> {
    const form = new URLSearchParams();
    form.set('grant_type', 'authorization_code');
    form.set('code', params.code);
    form.set('redirect_uri', params.redirectUri);
    form.set('client_id', params.clientId);
    form.set('code_verifier', params.codeVerifier);
    if (params.clientSecret) {
      form.set('client_secret', params.clientSecret);
    }
    if (params.resource) {
      form.set('resource', params.resource);
    }

    const response = await fetchWithTimeout(
      params.tokenEndpoint,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
      },
      params.timeoutMs ?? 15_000,
    );

    if (!response.ok) {
      let errCode = `HTTP ${response.status}`;
      try {
        const errBody = (await response.json()) as { error?: string; error_description?: string };
        if (errBody.error) {
          errCode = errBody.error_description ? `${errBody.error}: ${errBody.error_description}` : errBody.error;
        }
      } catch {
        // ignore non-json error body
      }
      throw new Error(`OAuth token exchange failed (${errCode})`);
    }

    const payload = (await response.json()) as Partial<OAuthTokenResponse>;
    if (!payload.access_token || typeof payload.access_token !== 'string') {
      throw new Error('OAuth token endpoint response missing access_token');
    }

    return payload as OAuthTokenResponse;
  }

  public async login(options?: OAuthLoginOptions): Promise<StoredOAuthState> {
    const timeoutMs = options?.timeoutMs ?? 180_000;
    const discovery = await this.discover(options?.resourceMetadataUrl, Math.min(timeoutMs, 15_000));
    const { authorizationServer, protectedResource, resource } = discovery;

    const scopes =
      options?.scopes ??
      this.mcp.oauth?.scopes ??
      (protectedResource?.scopes_supported?.length ? protectedResource.scopes_supported : undefined);

    const state = generateState();
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = computeCodeChallenge(codeVerifier);

    const callbackPort = options?.callbackPort ?? this.mcp.oauth?.callbackPort ?? 0;
    const callbackServer = await startLocalCallbackServer({
      expectedState: state,
      port: callbackPort,
      timeoutMs,
    });

    try {
      const redirectUri = callbackServer.redirectUri;
      let clientId = options?.clientId ?? this.mcp.oauth?.clientId;
      let clientSecret = this.mcp.oauth?.clientSecretSecret
        ? this.secretStore.get(this.mcp.oauth.clientSecretSecret)
        : undefined;

      if (!clientId) {
        const allowDcr = this.mcp.oauth?.dynamicRegistration !== false;
        if (allowDcr && authorizationServer.registration_endpoint) {
          const reg = await this.registerDynamicClient(authorizationServer.registration_endpoint, redirectUri, {
            clientName: this.mcp.oauth?.clientName,
            scopes,
            timeoutMs: Math.min(timeoutMs, 15_000),
          });
          clientId = reg.client_id;
          clientSecret = reg.client_secret;
        } else {
          throw new Error(
            `No static clientId configured for "${this.mcp.name}" and authorization server does not expose a registration_endpoint`,
          );
        }
      }

      const authUrl = new URL(authorizationServer.authorization_endpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', state);
      if (scopes && scopes.length > 0) {
        authUrl.searchParams.set('scope', scopes.join(' '));
      }
      if (resource) {
        authUrl.searchParams.set('resource', resource);
      }

      const authUrlStr = authUrl.toString();
      const codePromise = callbackServer.waitForCode();
      // Prevent transient unhandled rejection if callback settles while onAuthorizationUrl is still running.
      codePromise.catch(() => {});

      if (options?.onAuthorizationUrl) {
        await options.onAuthorizationUrl(authUrlStr);
      }
      if (options?.openBrowser !== false) {
        openUrlInBrowser(authUrlStr);
      }

      const { code } = await codePromise;
      const tokenResp = await this.exchangeCodeForTokens({
        tokenEndpoint: authorizationServer.token_endpoint,
        code,
        redirectUri,
        clientId,
        clientSecret,
        codeVerifier,
        resource,
        timeoutMs: Math.min(timeoutMs, 15_000),
      });

      const stored: StoredOAuthState = {
        accessToken: tokenResp.access_token,
        refreshToken: tokenResp.refresh_token,
        tokenType: tokenResp.token_type ?? 'Bearer',
        expiresAt:
          typeof tokenResp.expires_in === 'number' && Number.isFinite(tokenResp.expires_in)
            ? Date.now() + tokenResp.expires_in * 1000
            : undefined,
        scope: tokenResp.scope ?? scopes?.join(' '),
        clientId,
        clientSecret,
        issuer: authorizationServer.issuer,
        authorizationEndpoint: authorizationServer.authorization_endpoint,
        tokenEndpoint: authorizationServer.token_endpoint,
        registrationEndpoint: authorizationServer.registration_endpoint,
        resource,
      };

      this.saveState(stored);
      return stored;
    } finally {
      await callbackServer.close();
    }
  }

  public async refreshAccessToken(opts?: {
    resourceMetadataUrl?: string;
    timeoutMs?: number;
  }): Promise<StoredOAuthState> {
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const promise = this.performRefresh(opts).finally(() => {
      if (this.inFlightRefresh === promise) {
        this.inFlightRefresh = null;
      }
    });
    this.inFlightRefresh = promise;
    return promise;
  }

  private async performRefresh(opts?: {
    resourceMetadataUrl?: string;
    timeoutMs?: number;
  }): Promise<StoredOAuthState> {
    const current = this.loadState();
    if (!current || !current.refreshToken) {
      throw new OAuthReauthError(this.mcp.name, 'No refresh token stored');
    }

    let tokenEndpoint = current.tokenEndpoint ?? this.mcp.oauth?.tokenEndpoint;
    let issuer = current.issuer ?? this.mcp.oauth?.issuer;
    let resource = current.resource ?? this.mcp.oauth?.resource ?? this.mcp.url;

    if (!tokenEndpoint) {
      try {
        const discovered = await this.discover(opts?.resourceMetadataUrl, opts?.timeoutMs ?? 10_000);
        tokenEndpoint = discovered.authorizationServer.token_endpoint;
        issuer = discovered.authorizationServer.issuer;
        resource = discovered.resource;
      } catch (err) {
        throw new OAuthReauthError(
          this.mcp.name,
          `Unable to resolve token endpoint for refresh (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    }

    const clientId = current.clientId ?? this.mcp.oauth?.clientId;
    const clientSecret =
      current.clientSecret ??
      (this.mcp.oauth?.clientSecretSecret ? this.secretStore.get(this.mcp.oauth.clientSecretSecret) : undefined);

    const form = new URLSearchParams();
    form.set('grant_type', 'refresh_token');
    form.set('refresh_token', current.refreshToken);
    if (clientId) {
      form.set('client_id', clientId);
    }
    if (clientSecret) {
      form.set('client_secret', clientSecret);
    }
    if (resource) {
      form.set('resource', resource);
    }

    let response: Response;
    try {
      response = await fetchWithTimeout(
        tokenEndpoint,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: form.toString(),
        },
        opts?.timeoutMs ?? 15_000,
      );
    } catch (err) {
      throw new OAuthReauthError(
        this.mcp.name,
        `Token refresh request failed (${err instanceof Error ? err.message : String(err)})`,
      );
    }

    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const errBody = (await response.json()) as { error?: string; error_description?: string };
        if (errBody.error) {
          detail = errBody.error_description ? `${errBody.error}: ${errBody.error_description}` : errBody.error;
        }
      } catch {
        // ignore non-json error body
      }
      throw new OAuthReauthError(this.mcp.name, `Token refresh rejected (${detail})`);
    }

    const payload = (await response.json()) as Partial<OAuthTokenResponse>;
    if (!payload.access_token || typeof payload.access_token !== 'string') {
      throw new OAuthReauthError(this.mcp.name, 'Token refresh response missing access_token');
    }

    const updated: StoredOAuthState = {
      ...current,
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token ?? current.refreshToken,
      tokenType: payload.token_type ?? current.tokenType ?? 'Bearer',
      expiresAt:
        typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in)
          ? Date.now() + payload.expires_in * 1000
          : undefined,
      scope: payload.scope ?? current.scope,
      clientId,
      clientSecret,
      issuer,
      tokenEndpoint,
      resource,
    };

    this.saveState(updated);
    return updated;
  }

  public async getValidAccessToken(opts?: {
    forceRefresh?: boolean;
    resourceMetadataUrl?: string;
    timeoutMs?: number;
  }): Promise<string> {
    const state = this.loadState();
    if (!state || (!state.accessToken && !state.refreshToken)) {
      throw new OAuthReauthError(this.mcp.name, 'No OAuth credentials stored');
    }

    if (opts?.forceRefresh || !state.accessToken || this.isTokenExpired(state)) {
      if (state.refreshToken) {
        const refreshed = await this.refreshAccessToken({
          resourceMetadataUrl: opts?.resourceMetadataUrl,
          timeoutMs: opts?.timeoutMs,
        });
        return refreshed.accessToken;
      }
      throw new OAuthReauthError(this.mcp.name, 'Access token expired and no refresh token is available');
    }

    return state.accessToken;
  }
}

interface LocalCallbackServerHandle {
  redirectUri: string;
  port: number;
  waitForCode: () => Promise<{ code: string; state: string }>;
  close: () => Promise<void>;
}

async function startLocalCallbackServer(opts: {
  expectedState: string;
  port: number;
  timeoutMs: number;
}): Promise<LocalCallbackServerHandle> {
  let settled = false;
  let resolveCode!: (result: { code: string; state: string }) => void;
  let rejectCode!: (err: Error) => void;

  const codePromise = new Promise<{ code: string; state: string }>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectCode(new Error(`OAuth login timed out after ${opts.timeoutMs}ms waiting for localhost callback`));
    }
  }, opts.timeoutMs);
  timer.unref();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/oauth/callback') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const errorParam = url.searchParams.get('error');
    const errorDescription = url.searchParams.get('error_description');
    if (errorParam) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Authentication Failed</h1><p>You may close this window.</p></body></html>');
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectCode(
          new Error(
            errorDescription
              ? `OAuth authorization error (${errorParam}): ${errorDescription}`
              : `OAuth authorization error (${errorParam})`,
          ),
        );
      }
      return;
    }

    const receivedState = url.searchParams.get('state') ?? '';
    if (!receivedState || !timingSafeEqualStrings(receivedState, opts.expectedState)) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>State Verification Failed</h1><p>Invalid OAuth state parameter.</p></body></html>');
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectCode(new Error('OAuth state verification failed (possible CSRF mismatch)'));
      }
      return;
    }

    const code = url.searchParams.get('code');
    if (!code) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Missing Authorization Code</h1></body></html>');
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectCode(new Error('OAuth callback missing authorization code'));
      }
      return;
    }

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><body><h1>Authentication Complete</h1><p>You may close this window and return to your terminal.</p></body></html>');
    if (!settled) {
      settled = true;
      clearTimeout(timer);
      resolveCode({ code, state: receivedState });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : opts.port;

  return {
    redirectUri: `http://127.0.0.1:${actualPort}/oauth/callback`,
    port: actualPort,
    waitForCode: () => codePromise,
    close: async () => {
      clearTimeout(timer);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
  timer.unref();
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJsonIfOk<T>(url: string, timeoutMs: number): Promise<T | null> {
  try {
    const res = await fetchWithTimeout(url, { method: 'GET', headers: { accept: 'application/json' } }, timeoutMs);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function openUrlInBrowser(url: string): void {
  try {
    const platform = process.platform;
    const cmd = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {
      // ignore if browser launcher is unavailable
    });
    child.unref();
  } catch {
    // ignore
  }
}

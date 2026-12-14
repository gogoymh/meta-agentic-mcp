import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createTempDir } from './helpers/test-utils.js';
import { ConfigStore, normalizeSubMcpConfig } from '../src/config/store.js';
import { SecretStore } from '../src/config/secrets.js';
import { AuditLogger } from '../src/logging/audit.js';
import {
  OAuthClient,
  OAuthReauthError,
  computeCodeChallenge,
  generateCodeVerifier,
  parseWwwAuthenticate,
} from '../src/mcp/oauth.js';
import { HttpMcpClient } from '../src/mcp/http-client.js';
import { SubMcpPool } from '../src/mcp/pool.js';
import { runCli } from '../src/cli/main.js';
import { runDoctor } from '../src/cli/doctor.js';
import { JsonRpcRequest } from '../src/config/types.js';

interface MockOAuthMcpServer {
  mcpUrl: string;
  authIssuer: string;
  stats: {
    protectedResourceHits: number;
    authServerMetadataHits: number;
    dcrRegistrations: number;
    authorizeHits: number;
    codeExchanges: number;
    refreshCalls: number;
    mcpCalls: number;
    unauthorizedResponses: number;
  };
  setValidAccessToken: (token: string) => void;
  setValidRefreshToken: (token: string | null) => void;
  setSseMode: (enabled: boolean) => void;
  getCurrentTokens: () => { accessToken: string; refreshToken: string | null; clientSecret: string };
  close: () => Promise<void>;
}

async function startMockOAuthMcpServers(): Promise<MockOAuthMcpServer> {
  const stats = {
    protectedResourceHits: 0,
    authServerMetadataHits: 0,
    dcrRegistrations: 0,
    authorizeHits: 0,
    codeExchanges: 0,
    refreshCalls: 0,
    mcpCalls: 0,
    unauthorizedResponses: 0,
  };

  let currentAccessToken = 'oauth_access_tok_initial_1234567890abcdef';
  let currentRefreshToken: string | null = 'oauth_refresh_tok_initial_abcdef1234567890';
  const issuedClientSecret = 'oauth_client_sec_dcr_9876543210fedcba';
  let sseMode = false;

  const registeredClients = new Map<string, { redirectUris: string[]; clientSecret?: string }>();
  const authCodes = new Map<
    string,
    { clientId: string; redirectUri: string; codeChallenge: string; scope?: string; resource?: string }
  >();

  let authPort = 0;
  let mcpPort = 0;

  // 1. Mock OAuth 2.1 Authorization Server (RFC 8414 + RFC 7591 + PKCE S256 + refresh_token)
  const authServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${authPort}`);

    if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
      stats.authServerMetadataHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer: `http://127.0.0.1:${authPort}`,
          authorization_endpoint: `http://127.0.0.1:${authPort}/authorize`,
          token_endpoint: `http://127.0.0.1:${authPort}/token`,
          registration_endpoint: `http://127.0.0.1:${authPort}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          scopes_supported: ['mcp:read', 'mcp:write'],
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/register') {
      stats.dcrRegistrations += 1;
      const body = await readBody(req);
      const parsed = JSON.parse(body) as { redirect_uris?: string[]; client_name?: string };
      const clientId = `dcr-client-${stats.dcrRegistrations}`;
      registeredClients.set(clientId, {
        redirectUris: parsed.redirect_uris ?? [],
        clientSecret: issuedClientSecret,
      });
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          client_id: clientId,
          client_secret: issuedClientSecret,
          redirect_uris: parsed.redirect_uris ?? [],
          token_endpoint_auth_method: 'client_secret_post',
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/authorize') {
      stats.authorizeHits += 1;
      const clientId = url.searchParams.get('client_id') ?? '';
      const redirectUri = url.searchParams.get('redirect_uri') ?? '';
      const codeChallenge = url.searchParams.get('code_challenge') ?? '';
      const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? '';
      const state = url.searchParams.get('state') ?? '';
      const scope = url.searchParams.get('scope') ?? undefined;
      const resource = url.searchParams.get('resource') ?? undefined;

      if (!clientId || !redirectUri || codeChallengeMethod !== 'S256' || !codeChallenge || !state) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_request' }));
        return;
      }

      const code = `auth_code_${crypto.randomBytes(8).toString('hex')}`;
      authCodes.set(code, { clientId, redirectUri, codeChallenge, scope, resource });

      const cb = new URL(redirectUri);
      cb.searchParams.set('code', code);
      cb.searchParams.set('state', state);
      res.writeHead(302, { location: cb.toString() });
      res.end();
      return;
    }

    if (req.method === 'POST' && url.pathname === '/token') {
      const body = await readBody(req);
      const form = new URLSearchParams(body);
      const grantType = form.get('grant_type');

      if (grantType === 'authorization_code') {
        stats.codeExchanges += 1;
        const code = form.get('code') ?? '';
        const verifier = form.get('code_verifier') ?? '';
        const clientId = form.get('client_id') ?? '';
        const redirectUri = form.get('redirect_uri') ?? '';

        const record = authCodes.get(code);
        authCodes.delete(code);
        if (!record || record.clientId !== clientId || record.redirectUri !== redirectUri) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid authorization code' }));
          return;
        }
        const computed = computeCodeChallenge(verifier);
        if (computed !== record.codeChallenge) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'PKCE verification failed' }));
          return;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: currentAccessToken,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: currentRefreshToken ?? undefined,
            scope: record.scope ?? 'mcp:read',
          }),
        );
        return;
      }

      if (grantType === 'refresh_token') {
        stats.refreshCalls += 1;
        const refreshTok = form.get('refresh_token') ?? '';
        if (!currentRefreshToken || refreshTok !== currentRefreshToken) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'invalid_grant',
              error_description: 'Refresh token revoked or expired',
            }),
          );
          return;
        }

        currentAccessToken = `oauth_access_tok_refreshed_${stats.refreshCalls}_${crypto.randomBytes(6).toString('hex')}`;
        currentRefreshToken = `oauth_refresh_tok_rotated_${stats.refreshCalls}_${crypto.randomBytes(6).toString('hex')}`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: currentAccessToken,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: currentRefreshToken,
            scope: 'mcp:read',
          }),
        );
        return;
      }

      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  // 2. Protected Remote MCP HTTP / SSE Server (RFC 9728 Protected Resource Metadata + Bearer auth)
  const mcpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${mcpPort}`);

    if (
      req.method === 'GET' &&
      (url.pathname === '/.well-known/oauth-protected-resource' ||
        url.pathname === '/.well-known/oauth-protected-resource/mcp')
    ) {
      stats.protectedResourceHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          resource: `http://127.0.0.1:${mcpPort}/mcp`,
          authorization_servers: [`http://127.0.0.1:${authPort}`],
          scopes_supported: ['mcp:read', 'mcp:write'],
          bearer_methods_supported: ['header'],
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/mcp') {
      const authHeader = req.headers.authorization;
      if (authHeader !== `Bearer ${currentAccessToken}`) {
        stats.unauthorizedResponses += 1;
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': `Bearer resource_metadata="http://127.0.0.1:${mcpPort}/.well-known/oauth-protected-resource", error="invalid_token"`,
        });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      const body = await readBody(req);
      const rpc = JSON.parse(body) as JsonRpcRequest;
      const id = rpc.id ?? null;

      let result: unknown = {};
      if (rpc.method === 'initialize') {
        result = {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-oauth-mcp', version: '1.0.0' },
        };
      } else if (rpc.method === 'ping') {
        result = {};
      } else if (rpc.method === 'tools/list') {
        result = {
          tools: [
            {
              name: 'secure_ping',
              description: 'Protected remote tool requiring OAuth 2.1 Bearer token',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        };
      } else if (rpc.method === 'tools/call') {
        stats.mcpCalls += 1;
        result = {
          content: [{ type: 'text', text: `oauth_protected_ok:calls=${stats.mcpCalls}` }],
        };
      }

      const jsonRpcPayload = JSON.stringify({ jsonrpc: '2.0', id, result });
      if (sseMode) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`event: message\ndata: ${jsonRpcPayload}\n\n`);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(jsonRpcPayload);
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', resolve));
  const authAddr = authServer.address();
  authPort = typeof authAddr === 'object' && authAddr ? authAddr.port : 0;

  await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
  const mcpAddr = mcpServer.address();
  mcpPort = typeof mcpAddr === 'object' && mcpAddr ? mcpAddr.port : 0;

  return {
    mcpUrl: `http://127.0.0.1:${mcpPort}/mcp`,
    authIssuer: `http://127.0.0.1:${authPort}`,
    stats,
    setValidAccessToken: (tok: string) => {
      currentAccessToken = tok;
    },
    setValidRefreshToken: (tok: string | null) => {
      currentRefreshToken = tok;
    },
    setSseMode: (enabled: boolean) => {
      sseMode = enabled;
    },
    getCurrentTokens: () => ({
      accessToken: currentAccessToken,
      refreshToken: currentRefreshToken,
      clientSecret: issuedClientSecret,
    }),
    close: async () => {
      await Promise.all([
        new Promise<void>((resolve) => authServer.close(() => resolve())),
        new Promise<void>((resolve) => mcpServer.close(() => resolve())),
      ]);
    },
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

test('OAuth 2.1 discovery, Dynamic Client Registration (RFC 7591), PKCE (S256) + state verification, and SecretStore storage', async () => {
  const homeDir = createTempDir('meta-agentic-oauth-dcr-');
  const servers = await startMockOAuthMcpServers();

  try {
    // Verify PKCE helper & WWW-Authenticate parser
    const verifier = generateCodeVerifier();
    assert.ok(verifier.length >= 43);
    const challenge = computeCodeChallenge(verifier);
    assert.equal(challenge, crypto.createHash('sha256').update(verifier).digest('base64url'));

    const parsedChallenge = parseWwwAuthenticate(
      `Bearer resource_metadata="https://example.com/.well-known/oauth-protected-resource", error="invalid_token"`,
    );
    assert.equal(parsedChallenge.scheme, 'Bearer');
    assert.equal(parsedChallenge.resourceMetadata, 'https://example.com/.well-known/oauth-protected-resource');
    assert.equal(parsedChallenge.error, 'invalid_token');

    const secretStore = new SecretStore({ homeDir, useKeychain: false });
    const mcpCfg = normalizeSubMcpConfig('remote-oauth', {
      transport: 'http',
      url: servers.mcpUrl,
      authType: 'oauth',
    });
    const oauthClient = new OAuthClient(mcpCfg, secretStore);

    // 1. Verify state mismatch rejection on localhost callback
    await assert.rejects(
      async () => {
        await oauthClient.login({
          openBrowser: false,
          timeoutMs: 5_000,
          onAuthorizationUrl: async (authUrl) => {
            const parsed = new URL(authUrl);
            assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
            const redirectUri = parsed.searchParams.get('redirect_uri')!;
            assert.ok(redirectUri.startsWith('http://127.0.0.1:'));
            const tamperedCallback = new URL(redirectUri);
            tamperedCallback.searchParams.set('code', 'fake-code');
            tamperedCallback.searchParams.set('state', 'tampered-state-value');
            const res = await fetch(tamperedCallback.toString());
            assert.equal(res.status, 400);
          },
        });
      },
      /state verification failed/i,
    );

    // 2. Full end-to-end discovery + DCR + PKCE S256 login flow
    const stored = await oauthClient.login({
      openBrowser: false,
      timeoutMs: 10_000,
      onAuthorizationUrl: async (authUrl) => {
        // Simulate browser following authorization URL -> redirect to 127.0.0.1 callback
        const res = await fetch(authUrl, { redirect: 'follow' });
        assert.equal(res.status, 200);
      },
    });

    assert.ok(servers.stats.protectedResourceHits >= 1);
    assert.ok(servers.stats.authServerMetadataHits >= 1);
    assert.ok(servers.stats.dcrRegistrations >= 1);
    assert.equal(servers.stats.codeExchanges, 1);

    const expectedTokens = servers.getCurrentTokens();
    assert.equal(stored.accessToken, expectedTokens.accessToken);
    assert.equal(stored.refreshToken, expectedTokens.refreshToken);
    assert.ok(stored.clientId?.startsWith('dcr-client-'));
    assert.ok(typeof stored.expiresAt === 'number' && stored.expiresAt > Date.now());

    // Verify persisted in SecretStore across fresh instances
    const reloadedSecretStore = new SecretStore({ homeDir, useKeychain: false });
    const reloadedClient = new OAuthClient(mcpCfg, reloadedSecretStore);
    const reloadedState = reloadedClient.loadState();
    assert.equal(reloadedState?.accessToken, expectedTokens.accessToken);
    assert.equal(reloadedState?.refreshToken, expectedTokens.refreshToken);
    assert.equal(reloadedState?.clientId, stored.clientId);
  } finally {
    await servers.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('HttpMcpClient and SubMcpPool attach Bearer tokens, transparently refresh on 401 and expiry, and surface re-auth command on refresh failure', async () => {
  const homeDir = createTempDir('meta-agentic-oauth-refresh-');
  const servers = await startMockOAuthMcpServers();

  try {
    const configStore = new ConfigStore(homeDir);
    const secretStore = new SecretStore({ homeDir, useKeychain: false });
    const cfg = configStore.load();
    const mcpCfg = normalizeSubMcpConfig('remote-crm', {
      transport: 'http',
      url: servers.mcpUrl,
      authType: 'oauth',
    });
    cfg.mcps['remote-crm'] = mcpCfg;
    configStore.save(cfg);

    const oauthClient = new OAuthClient(mcpCfg, secretStore);
    await oauthClient.login({
      openBrowser: false,
      timeoutMs: 10_000,
      onAuthorizationUrl: async (authUrl) => {
        const res = await fetch(authUrl, { redirect: 'follow' });
        assert.equal(res.status, 200);
      },
    });

    const auditLogger = new AuditLogger({ logDir: cfg.daemon.logDir, secretStore });
    const pool = new SubMcpPool(cfg, configStore, secretStore, auditLogger);

    // 1. Normal authenticated call via SubMcpPool -> HttpMcpClient
    const res1 = await pool.callTool('remote-crm', 'secure_ping', {});
    assert.equal(res1.content[0]?.text, 'oauth_protected_ok:calls=1');

    // 2. Simulate server-side token invalidation -> 401 Unauthorized -> transparent refresh_token grant -> retry succeeds
    servers.setValidAccessToken('server_rotated_secret_token_forcing_401');
    const res2 = await pool.callTool('remote-crm', 'secure_ping', {});
    assert.equal(res2.content[0]?.text, 'oauth_protected_ok:calls=2');
    assert.ok(servers.stats.unauthorizedResponses >= 1);
    assert.equal(servers.stats.refreshCalls, 1);

    // 3. Simulate locally expired token + SSE response mode -> proactive refresh before calling remote MCP
    const currentState = oauthClient.loadState()!;
    oauthClient.saveState({ ...currentState, expiresAt: Date.now() - 10_000 });
    servers.setSseMode(true);
    const res3 = await pool.callTool('remote-crm', 'secure_ping', {});
    assert.equal(res3.content[0]?.text, 'oauth_protected_ok:calls=3');
    assert.equal(servers.stats.refreshCalls, 2);

    // 4. Simulate refresh failure (revoked refresh token) -> surfaces actionable `meta-agentic-mcp auth remote-crm --oauth`
    servers.setValidAccessToken('invalidated_access_token_xyz');
    servers.setValidRefreshToken(null);
    await assert.rejects(
      async () => {
        await pool.callTool('remote-crm', 'secure_ping', {});
      },
      (err: unknown) => {
        assert.ok(err instanceof OAuthReauthError);
        assert.ok(err.message.includes('meta-agentic-mcp auth remote-crm --oauth'));
        return true;
      },
    );

    await pool.closeAll();
  } finally {
    await servers.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('OAuth secret masking protects access token, refresh token, and client secret in audit logs and errors', async () => {
  const homeDir = createTempDir('meta-agentic-oauth-mask-');
  const servers = await startMockOAuthMcpServers();

  try {
    const configStore = new ConfigStore(homeDir);
    const secretStore = new SecretStore({ homeDir, useKeychain: false });
    const cfg = configStore.load();
    const mcpCfg = normalizeSubMcpConfig('secret-remote', {
      transport: 'http',
      url: servers.mcpUrl,
      authType: 'oauth',
    });

    const oauthClient = new OAuthClient(mcpCfg, secretStore);
    const state = await oauthClient.login({
      openBrowser: false,
      timeoutMs: 10_000,
      onAuthorizationUrl: async (authUrl) => {
        await fetch(authUrl, { redirect: 'follow' });
      },
    });

    const tokens = servers.getCurrentTokens();
    assert.equal(state.accessToken, tokens.accessToken);
    assert.equal(state.refreshToken, tokens.refreshToken);
    assert.equal(state.clientSecret, tokens.clientSecret);

    // Write sensitive strings into AuditLogger and verify masking
    const auditLogger = new AuditLogger({ logDir: cfg.daemon.logDir, secretStore });
    auditLogger.log({
      event: 'tool_call',
      mcpName: 'secret-remote',
      toolName: 'secure_ping',
      status: 'error',
      message: `Failed with access=${tokens.accessToken} refresh=${tokens.refreshToken} client_secret=${tokens.clientSecret}`,
      details: {
        authorization: `Bearer ${tokens.accessToken}`,
        refresh_token: tokens.refreshToken,
        client_secret: tokens.clientSecret,
      },
    });

    const entries = auditLogger.query({ mcpName: 'secret-remote' });
    assert.equal(entries.length, 1);
    const serialized = JSON.stringify(entries[0]);
    assert.ok(!serialized.includes(tokens.accessToken), 'access token must be masked in audit log');
    assert.ok(!serialized.includes(tokens.refreshToken!), 'refresh token must be masked in audit log');
    assert.ok(!serialized.includes(tokens.clientSecret), 'client secret must be masked in audit log');
    assert.ok(serialized.includes('[REDACTED]'));

    // Also verify HttpMcpClient error when refresh fails never leaks tokens
    const httpClient = new HttpMcpClient(mcpCfg, {}, { secretStore });
    servers.setValidAccessToken('different_token_to_trigger_401');
    servers.setValidRefreshToken(null);
    await assert.rejects(
      async () => {
        await httpClient.connect(5_000);
      },
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.ok(msg.includes('meta-agentic-mcp auth secret-remote --oauth'));
        assert.ok(!msg.includes(tokens.accessToken));
        assert.ok(!msg.includes(tokens.refreshToken!));
        assert.ok(!msg.includes(tokens.clientSecret));
        return true;
      },
    );
  } finally {
    await servers.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('CLI add --oauth, auth <mcp> --oauth, and doctor checks work end-to-end', async () => {
  const homeDir = createTempDir('meta-agentic-oauth-cli-');
  const servers = await startMockOAuthMcpServers();

  try {
    // 1. Add remote OAuth MCP via CLI
    const addCode = await runCli([
      'add',
      'notion-remote',
      '--url',
      servers.mcpUrl,
      '--auth',
      'oauth',
      '--scopes',
      'mcp:read,mcp:write',
      '--home',
      homeDir,
    ]);
    assert.equal(addCode, 0);

    // 2. Doctor should flag missing OAuth credentials with actionable command
    const beforeDoc = runDoctor(homeDir);
    const mcpCheckBefore = beforeDoc.checks.find((c) => c.component === 'mcp:notion-remote');
    assert.equal(mcpCheckBefore?.status, 'red');
    assert.equal(mcpCheckBefore?.fixCommand, 'meta-agentic-mcp auth notion-remote --oauth');

    // 3. Run `meta-agentic-mcp auth notion-remote --oauth --no-open`
    const authCode = await runCli(
      ['auth', 'notion-remote', '--oauth', '--no-open', '--home', homeDir],
      {
        onOAuthUrl: async (url) => {
          const res = await fetch(url, { redirect: 'follow' });
          assert.equal(res.status, 200);
        },
      },
    );
    assert.equal(authCode, 0);

    // 4. Doctor should now report green for notion-remote
    const afterDoc = runDoctor(homeDir);
    const mcpCheckAfter = afterDoc.checks.find((c) => c.component === 'mcp:notion-remote');
    assert.equal(mcpCheckAfter?.status, 'green');
    assert.ok(mcpCheckAfter?.message.includes('oauth=authenticated'));
  } finally {
    await servers.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

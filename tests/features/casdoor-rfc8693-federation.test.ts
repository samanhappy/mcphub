jest.mock('openid-client', () => ({}));

import { createHash, randomUUID } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import express from 'express';
import {
  createRemoteJWKSet,
  decodeJwt,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  SignJWT,
  type CryptoKey,
} from 'jose';
import { clearSettingsCache } from '../../src/config/index.js';
import { JsonFileDaoFactory, setDaoFactory } from '../../src/dao/DaoFactory.js';
import { EeFederationOrchestrator } from '../../src/features/identityFederation/orchestrator.js';
import { JsonEeFederationStore } from '../../src/features/identityFederation/store.js';
import { registerKeycloakRfc8693Strategy } from '../../src/features/identityFederation/strategies/rfc8693.js';
import { sseUserContextMiddleware } from '../../src/middlewares/userContext.js';
import { resetForwardAuthStateForTests } from '../../src/services/forwardAuthService.js';
import { cleanupAllServers, initializeClientsFromSettings } from '../../src/services/mcpService.js';
import {
  closeModernMcpHandler,
  handleMcpOtherRequest,
  handleMcpPostRequest,
} from '../../src/services/sseService.js';
import type { McpSettings } from '../../src/types/index.js';
import { mcpConnectionRateLimiter } from '../../src/utils/rateLimit.js';

jest.mock('../../src/services/oauthService.js', () => ({ initializeAllOAuthClients: jest.fn() }));
jest.mock('../../src/services/vectorSearchService.js', () => ({
  removeServerToolEmbeddings: jest.fn(),
  removeToolEmbeddings: jest.fn(),
  saveToolsAsVectorEmbeddings: jest.fn(),
  syncAllServerToolsEmbeddings: jest.fn(),
}));

const realCasdoor = process.env.MCPHUB_EE_CASDOOR_URL;
const realSecret = process.env.MCPHUB_EE_CASDOOR_SECRET;
const realPassword = process.env.MCPHUB_EE_CASDOOR_PASSWORD;
const exchangeGrant = 'urn:ietf:params:oauth:grant-type:token-exchange';
const accessTokenType = 'urn:ietf:params:oauth:token-type:access_token';

const hubAudience = 'mcphub';
const targetAudience = 'protected-tools';
const inboundScope = 'openid';
const targetScope = 'profile';
const fullScope = `${inboundScope} ${targetScope}`;
const targetId = 'e4cc9c93-c3fd-4fee-d9f5-88b7823f662f';

const listeners: HttpServer[] = [];
const originalPath = process.env.MCPHUB_SETTING_PATH;
const originalUseDb = process.env.USE_DB;

let directory: string;
let signingKey: CryptoKey;
let issuer: string;
let tokenUrl: URL;
let hubUrl: string;
let orchestrator: EeFederationOrchestrator;
const calls: Array<{ user: string; tokenHash: string }> = [];

async function casdoorToken(params: Record<string, string>): Promise<string> {
  const response = await fetch(tokenUrl, { method: 'POST', body: new URLSearchParams(params) });
  const result = (await response.json()) as { access_token?: string; error?: string };
  if (!response.ok || typeof result.access_token !== 'string') {
    throw new Error(
      `Casdoor grant ${params.grant_type} failed (${response.status}, ${result.error || 'unknown'})`,
    );
  }
  return result.access_token;
}

async function agentToken(user: string, scope = fullScope): Promise<string> {
  if (!realCasdoor) return issueCasdoorToken(user, hubAudience, scope);
  const client = { client_id: 'agent', client_secret: `${realSecret}-agent` };
  const initial = await casdoorToken({
    ...client,
    grant_type: 'password',
    username: user,
    password: realPassword!,
    scope,
  });
  return casdoorToken({
    ...client,
    grant_type: exchangeGrant,
    subject_token: initial,
    subject_token_type: accessTokenType,
    audience: hubAudience,
    scope,
  });
}

async function listen(app: express.Express): Promise<string> {
  return new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => {
      listeners.push(listener);
      resolve(`http://127.0.0.1:${(listener.address() as { port: number }).port}`);
    });
  });
}

function issueCasdoorToken(sub: string, audience: string, scope: string, azp = 'agent') {
  return new SignJWT({ name: sub, azp, scope, tokenType: 'access-token' })
    .setProtectedHeader({ alg: 'RS256', kid: 'casdoor-key' })
    .setIssuer(issuer)
    .setSubject(sub)
    .setAudience(audience)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signingKey);
}

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  signingKey = privateKey;
  const jwk = { ...(await exportJWK(publicKey)), kid: 'casdoor-key', alg: 'RS256' };

  const idp = express();
  idp.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
  idp.use(express.urlencoded({ extended: false }));
  idp.get('/jwks', (_req, res) => res.json({ keys: [jwk] }));
  idp.post('/token', async (req, res) => {
    try {
      const { payload } = await jwtVerify(req.body.subject_token, publicKey, {
        issuer,
        audience: hubAudience,
      });
      if (req.body.audience !== targetAudience || req.body.scope !== targetScope) {
        res.sendStatus(400);
        return;
      }
      // Casdoor v4.32.0 omits `issued_token_type` in RFC 8693 exchange responses.
      res.json({
        access_token: await issueCasdoorToken(
          payload.sub!,
          targetAudience,
          targetScope,
          hubAudience,
        ),
        token_type: 'Bearer',
      });
    } catch {
      res.sendStatus(400);
    }
  });

  issuer = await listen(idp);
  let jwksUrl = new URL(`${issuer}/jwks`);
  tokenUrl = new URL(`${issuer}/token`);
  if (realCasdoor) {
    if (!realSecret || !realPassword) throw new Error('Missing isolated Casdoor seed credentials');
    const response = await fetch(`${realCasdoor}/.well-known/openid-configuration`);
    if (!response.ok) throw new Error('Casdoor discovery failed');
    const discovery = (await response.json()) as {
      issuer: string;
      jwks_uri: string;
      token_endpoint: string;
    };
    issuer = discovery.issuer;
    jwksUrl = new URL(discovery.jwks_uri);
    tokenUrl = new URL(discovery.token_endpoint);
  }
  const keys = createRemoteJWKSet(jwksUrl);

  const downstream = express();
  downstream.use(rateLimit({ windowMs: 60_000, limit: 1000 }));
  downstream.use(express.json());
  downstream.post('/mcp', async (req, res) => {
    let sub: string;
    try {
      const token = req.get('authorization')?.slice(7) || '';
      const { payload } = await jwtVerify(token, keys, {
        issuer,
        audience: targetAudience,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp'],
      });
      if (
        payload.tokenType !== 'access-token' ||
        payload.scope !== targetScope ||
        payload.azp !== hubAudience
      ) {
        throw new Error('Casdoor downstream validation failed');
      }
      sub = payload.sub!;
      if (req.get('mcp-method') === 'tools/call') {
        calls.push({ user: sub, tokenHash: createHash('sha256').update(token).digest('hex') });
      }
    } catch {
      res.sendStatus(401);
      return;
    }
    const server = new Server(
      { name: 'protected-tools', version: '1' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'identity', inputSchema: { type: 'object' } }],
    }));
    server.setRequestHandler('tools/call', async () => ({
      content: [{ type: 'text', text: sub }],
    }));
    const handler = createMcpHandler(() => server, { legacy: 'reject' });
    try {
      await toNodeHandler(handler)(req, res, req.body);
    } finally {
      await handler.close();
    }
  });
  const downstreamUrl = await listen(downstream);

  directory = mkdtempSync(join(tmpdir(), 'mcphub-ee-casdoor-rfc8693-'));
  process.env.MCPHUB_SETTING_PATH = join(directory, 'settings.json');
  process.env.USE_DB = 'false';

  const settings: McpSettings = {
    mcpServers: {
      protected: {
        id: targetId,
        type: 'streamable-http',
        url: `${downstreamUrl}/mcp`,
        owner: 'admin',
        visibility: 'public',
      },
    },
    users: [{ username: 'admin', password: 'unused', isAdmin: true }],
    groups: [],
    systemConfig: {
      oauthServer: { enabled: false },
      auth: {
        forwardAuth: {
          enabled: true,
          usernameClaim: 'name',
          jwks: { uri: jwksUrl.href, issuer, audience: hubAudience, algorithms: ['RS256'] },
        },
      },
    },
  };
  writeFileSync(process.env.MCPHUB_SETTING_PATH, JSON.stringify(settings));
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
  setDaoFactory(JsonFileDaoFactory.getInstance());

  const store = new JsonEeFederationStore(join(directory, 'federation.json'), {
    allowLoopbackHttp: true,
  });
  const provider = await store.upsertProvider({
    name: 'casdoor-ref',
    protocol: 'casdoor_rfc8693',
    enabled: true,
    issuer,
    jwksUri: jwksUrl.href,
    tokenEndpoint: tokenUrl.href,
    clientId: hubAudience,
    clientAuthMethod: 'client_secret_post',
    clientSecretRef: 'env:MCPHUB_EE_FED_CASDOOR_TEST_SECRET',
    hubAudience,
    allowedCallers: ['agent'],
    inboundScopes: [inboundScope, targetScope],
    allowedAlgorithms: ['RS256'],
  });
  await store.upsertTarget({
    serverId: targetId,
    providerId: provider.id,
    enabled: true,
    expectedUrl: `${downstreamUrl}/mcp`,
    targetAudience,
    targetScopes: [targetScope],
    requireExactDownstreamScopes: true,
  });

  orchestrator = new EeFederationOrchestrator({
    store,
    env: {
      MCPHUB_EE_FED_CASDOOR_TEST_SECRET: realCasdoor
        ? `${realSecret}-${hubAudience}`
        : 'casdoor-fixture-secret',
    },
  });
  await orchestrator.reload();
  registerKeycloakRfc8693Strategy(orchestrator);

  await initializeClientsFromSettings(true);

  const hub = express();
  hub.use(express.json());
  hub.post('/mcp', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpPostRequest);
  hub.delete('/mcp', mcpConnectionRateLimiter, sseUserContextMiddleware, handleMcpOtherRequest);
  hubUrl = await listen(hub);
});

afterAll(async () => {
  orchestrator?.shutdown();
  await closeModernMcpHandler();
  cleanupAllServers();
  for (const listener of listeners.reverse()) {
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
  if (directory) rmSync(directory, { recursive: true, force: true });
  if (originalPath === undefined) delete process.env.MCPHUB_SETTING_PATH;
  else process.env.MCPHUB_SETTING_PATH = originalPath;
  if (originalUseDb === undefined) delete process.env.USE_DB;
  else process.env.USE_DB = originalUseDb;
  resetForwardAuthStateForTests();
  clearSettingsCache();
  JsonFileDaoFactory.getInstance().resetInstances();
});

async function withClient<T>(token: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client(
    { name: 'agent', version: '1' },
    { versionNegotiation: { mode: 'auto' } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(`${hubUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  try {
    await client.connect(transport);
    return await run(client);
  } finally {
    await client.close();
  }
}

test('casdoor_rfc8693 exchanges tokens with Casdoor tokenType claim and omitted issued_token_type while isolating users', async () => {
  const tokenAlice = await agentToken('alice', fullScope);
  const tokenBob = await agentToken('bob', fullScope);
  const subAlice = decodeJwt(tokenAlice).sub!;
  const subBob = decodeJwt(tokenBob).sub!;
  expect(subAlice).not.toBe(subBob);

  const [alice, bob] = await Promise.all([
    withClient(tokenAlice, (c) => c.callTool({ name: 'protected-identity', arguments: {} })),
    withClient(tokenBob, (c) => c.callTool({ name: 'protected-identity', arguments: {} })),
  ]);

  expect(alice.content).toEqual([{ type: 'text', text: subAlice }]);
  expect(bob.content).toEqual([{ type: 'text', text: subBob }]);
  expect(new Set(calls.map((c) => c.tokenHash)).size).toBe(2);

  // Insufficient scope is denied locally before exchange
  const narrow = await agentToken('alice', inboundScope);
  await withClient(narrow, async (c) => {
    expect((await c.listTools()).tools).toEqual([]);
  });
});

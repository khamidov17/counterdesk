// DEVELOPMENT ONLY. A minimal OAuth 2.1 authorization server so the remote MCP server can be run and
// tested without an external identity provider.
//
// What it does: authorization code flow with mandatory PKCE (S256), exact redirect URI matching, RFC 8707
// resource indicators, short-lived signed JWT access tokens, a JWKS endpoint, RFC 8414 metadata.
// What it deliberately does not do: authenticate anyone (every request from a registered client is
// approved), dynamic client registration, refresh tokens, revocation, or persist anything. Never expose it.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { localhostHostValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { JWK } from 'jose';

export interface DevClient {
  /** Registered redirect URIs. Matched exactly. */
  redirectUris: string[];
  scopes: string[];
  /** Identity placed in the token. A real issuer would derive these from the signed-in user. */
  tenantId: string;
  ticketId: string;
  subject: string;
}

export interface DevAuthOptions {
  issuer: string;
  /** Resource identifiers this server will issue tokens for. */
  resources: string[];
  clients: Record<string, DevClient>;
  tokenTtlSeconds?: number;
}

export const defaultDevClients: Record<string, DevClient> = {
  'agent-acme': {
    redirectUris: ['http://127.0.0.1:8976/callback'],
    scopes: ['orders:read', 'tickets:write', 'refunds:request', 'accounts:request_deletion'],
    tenantId: 'acme',
    ticketId: 'T-1001',
    subject: 'agent-acme',
  },
  'readonly-acme': {
    redirectUris: ['http://127.0.0.1:8976/callback'],
    scopes: ['orders:read'],
    tenantId: 'acme',
    ticketId: 'T-1001',
    subject: 'readonly-acme',
  },
  'agent-globex': {
    redirectUris: ['http://127.0.0.1:8976/callback'],
    scopes: ['orders:read', 'tickets:write', 'refunds:request'],
    tenantId: 'globex',
    ticketId: 'T-2001',
    subject: 'agent-globex',
  },
};

interface Grant {
  clientId: string;
  redirectUri: string;
  challenge: string;
  scopes: string[];
  resource: string;
  expiresAt: number;
}

const b64url = (buffer: Buffer) => buffer.toString('base64url');
function sameText(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function createDevAuthServer(options: DevAuthOptions) {
  if (process.env.NODE_ENV === 'production')
    throw new Error('The dev authorization server is for development only');
  const ttl = options.tokenTtlSeconds ?? 300;
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const kid = b64url(randomBytes(8));
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' };
  const grants = new Map<string, Grant>();
  const issuer = options.issuer.replace(/\/$/, '');

  async function sign(claims: Record<string, unknown>) {
    return new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid, typ: 'at+jwt' }).sign(privateKey);
  }

  const app = express();
  app.disable('x-powered-by');
  app.use(localhostHostValidation());
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.json({
      issuer,
      authorization_endpoint: issuer + '/authorize',
      token_endpoint: issuer + '/token',
      jwks_uri: issuer + '/jwks.json',
      authorization_response_iss_parameter_supported: true,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...new Set(Object.values(options.clients).flatMap((c) => c.scopes))],
    });
  });
  app.get('/jwks.json', (_req, res) => {
    res.json({ keys: [jwk] });
  });
  app.get('/authorize', (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const client =
      q.client_id && Object.hasOwn(options.clients, q.client_id) ? options.clients[q.client_id] : undefined;
    // Without a trusted client and redirect URI there is nowhere safe to send an error.
    if (!client || !q.redirect_uri || !client.redirectUris.includes(q.redirect_uri)) {
      res.status(400).json({ error: 'invalid_request', error_description: 'Unknown client or redirect_uri' });
      return;
    }
    const back = new URL(q.redirect_uri);
    back.searchParams.set('iss', issuer);
    const refuse = (error: string, description: string) => {
      back.searchParams.set('error', error);
      back.searchParams.set('error_description', description);
      if (q.state) back.searchParams.set('state', q.state);
      res.redirect(302, back.href);
    };
    if (q.response_type !== 'code') return refuse('unsupported_response_type', 'Only response_type=code');
    if (
      !q.code_challenge ||
      q.code_challenge_method !== 'S256' ||
      !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)
    )
      return refuse('invalid_request', 'PKCE with S256 is required');
    if (!q.resource || !options.resources.includes(q.resource))
      return refuse('invalid_target', 'resource must name a known MCP server');
    const requested = q.scope ? q.scope.split(' ').filter(Boolean) : client.scopes;
    if (requested.some((scope) => !client.scopes.includes(scope)))
      return refuse('invalid_scope', 'Scope not allowed');
    for (const [key, grant] of grants) if (grant.expiresAt <= Date.now()) grants.delete(key);
    const code = b64url(randomBytes(32));
    grants.set(code, {
      clientId: q.client_id!,
      redirectUri: q.redirect_uri,
      challenge: q.code_challenge,
      scopes: requested,
      resource: q.resource,
      expiresAt: Date.now() + 60_000,
    });
    back.searchParams.set('code', code);
    if (q.state) back.searchParams.set('state', q.state);
    back.searchParams.set('iss', issuer);
    res.redirect(302, back.href);
  });
  app.post('/token', express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
    const b = req.body as Record<string, string | undefined>;
    const fail = (status: number, error: string, description: string) =>
      res.status(status).json({ error, error_description: description });
    if (b.grant_type !== 'authorization_code')
      return fail(400, 'unsupported_grant_type', 'authorization_code only');
    // Single use: the code is gone whether or not the rest of the request is valid.
    const grant = b.code ? grants.get(b.code) : undefined;
    if (b.code) grants.delete(b.code);
    if (!grant || grant.expiresAt < Date.now()) return fail(400, 'invalid_grant', 'Unknown or expired code');
    if (b.client_id !== grant.clientId || b.redirect_uri !== grant.redirectUri)
      return fail(400, 'invalid_grant', 'Client or redirect_uri mismatch');
    if (!b.code_verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(b.code_verifier))
      return fail(400, 'invalid_request', 'code_verifier is required');
    const expected = b64url(createHash('sha256').update(b.code_verifier).digest());
    if (!sameText(expected, grant.challenge)) return fail(400, 'invalid_grant', 'PKCE verification failed');
    if (b.resource !== grant.resource) return fail(400, 'invalid_target', 'resource mismatch');
    const client = options.clients[grant.clientId]!;
    const now = Math.floor(Date.now() / 1000);
    const token = await sign({
      iss: issuer,
      sub: client.subject,
      aud: grant.resource,
      iat: now,
      exp: now + ttl,
      jti: b64url(randomBytes(12)),
      client_id: grant.clientId,
      scope: grant.scopes.join(' '),
      tenant_id: client.tenantId,
      ticket_id: client.ticketId,
    });
    res.json({ access_token: token, token_type: 'Bearer', expires_in: ttl, scope: grant.scopes.join(' ') });
  });
  return { app };
}

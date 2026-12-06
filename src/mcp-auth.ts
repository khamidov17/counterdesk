import { createRemoteJWKSet, customFetch, errors as joseErrors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { InvalidTokenError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';

/**
 * The identity a verified access token carries. Tool handlers take tenant and ticket from here and
 * from nowhere else: tool arguments cannot name either.
 */
export interface Principal {
  tenantId: string;
  ticketId: string;
  subject: string;
}

export interface VerifierOptions {
  issuer: string;
  /** Canonical URI of this MCP server (RFC 8707 resource indicator). Tokens must carry it as `aud`. */
  audience: string;
  /** Key source. Production: createRemoteJWKSet(issuer's jwks_uri). Tests may pass a local key set. */
  keys: JWTVerifyGetKey;
  tenantClaim?: string;
  ticketClaim?: string;
  algorithms?: string[];
  clockToleranceSeconds?: number;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const TICKET = /^T-\d{4,12}$/;

function authInfo(
  token: string,
  payload: Record<string, unknown>,
  options: Pick<VerifierOptions, 'audience' | 'tenantClaim' | 'ticketClaim'>,
): AuthInfo {
  if (typeof payload.sub !== 'string' || !payload.sub)
    throw new InvalidTokenError('Token has no valid subject');
  const tenantId = payload[options.tenantClaim ?? 'tenant_id'];
  const ticketId = payload[options.ticketClaim ?? 'ticket_id'];
  if (typeof tenantId !== 'string' || !ID.test(tenantId))
    throw new InvalidTokenError('Token has no valid tenant claim');
  if (typeof ticketId !== 'string' || !TICKET.test(ticketId))
    throw new InvalidTokenError('Token has no valid ticket claim');
  const scope = payload.scope;
  const scopes = typeof scope === 'string' ? scope.split(' ').filter(Boolean) : [];
  const principal: Principal = { tenantId, ticketId, subject: payload.sub };
  return {
    token,
    clientId: typeof payload.client_id === 'string' ? payload.client_id : payload.sub,
    scopes,
    expiresAt: typeof payload.exp === 'number' ? payload.exp : undefined,
    resource: new URL(options.audience),
    extra: { principal, jti: payload.jti },
  };
}

/**
 * Validates a bearer JWT as an OAuth 2.1 resource server: signature against the issuer's JWKS, issuer,
 * audience (this server's resource URI), expiry, and the presence of the tenant and ticket claims.
 * The token is never forwarded anywhere.
 */
export function createJwtVerifier(options: VerifierOptions): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let payload;
      try {
        ({ payload } = await jwtVerify(token, options.keys, {
          issuer: options.issuer,
          audience: options.audience,
          algorithms: options.algorithms ?? ['ES256', 'RS256', 'EdDSA'],
          requiredClaims: ['exp', 'iat', 'sub'],
          clockTolerance: options.clockToleranceSeconds ?? 5,
        }));
      } catch (error) {
        // JWKS fetch failures are our problem or the issuer's, not the caller's.
        if (error instanceof joseErrors.JWKSTimeout || !(error instanceof joseErrors.JOSEError))
          throw new ServerError('Token verification unavailable');
        if (error instanceof joseErrors.JWTExpired) throw new InvalidTokenError('Token has expired');
        throw new InvalidTokenError('Token validation failed');
      }
      return authInfo(token, payload, options);
    },
  };
}

export function principalOf(auth: AuthInfo | undefined): Principal {
  const principal = auth?.extra?.principal as Principal | undefined;
  if (!principal) throw new Error('Request has no verified principal');
  return principal;
}

/**
 * Finds the authorization server's metadata (RFC 8414, then OpenID Connect discovery) and checks that its
 * `issuer` equals the configured one.
 */
export async function discoverIssuer(
  issuer: string,
  fetchImpl: typeof fetch = fetch,
): Promise<OAuthMetadata> {
  const url = new URL(issuer);
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '');
  const candidates = [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}/.well-known/openid-configuration${path}`,
    `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`,
  ];
  for (const candidate of candidates) {
    try {
      const response = await fetchImpl(candidate, { signal: AbortSignal.timeout(5000), redirect: 'error' });
      if (!response.ok) continue;
      const metadata = (await response.json()) as OAuthMetadata;
      if (metadata.issuer !== issuer) throw new Error('Issuer metadata does not match the configured issuer');
      return metadata;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Issuer metadata')) throw error;
    }
  }
  throw new Error('Could not discover authorization server metadata for ' + issuer);
}

export interface AuthConfig {
  issuer: string;
  /** Resource identifier, e.g. https://mcp.example.com/mcp */
  resource: string;
  jwksUri?: string;
  introspection?: { endpoint: string; clientId: string; secret: string };
  tenantClaim?: string;
  ticketClaim?: string;
}

/** Reads the resource server's OAuth settings. Nothing here is specific to the bundled dev issuer. */
export function readAuthConfig(env: Record<string, string | undefined>): AuthConfig | undefined {
  if (!env.OAUTH_ISSUER) return undefined;
  if (!env.MCP_RESOURCE_URL) throw new Error('Set MCP_RESOURCE_URL to the public URL of the MCP endpoint');
  let introspection;
  if (env.OAUTH_INTROSPECTION_URL) {
    if (!env.OAUTH_INTROSPECTION_CLIENT_ID || !env.OAUTH_INTROSPECTION_CLIENT_SECRET)
      throw new Error('Set the introspection client ID and secret');
    introspection = {
      endpoint: env.OAUTH_INTROSPECTION_URL,
      clientId: env.OAUTH_INTROSPECTION_CLIENT_ID,
      secret: env.OAUTH_INTROSPECTION_CLIENT_SECRET,
    };
  }
  return {
    introspection,
    issuer: env.OAUTH_ISSUER,
    resource: env.MCP_RESOURCE_URL,
    jwksUri: env.OAUTH_JWKS_URI,
    tenantClaim: env.OAUTH_TENANT_CLAIM,
    ticketClaim: env.OAUTH_TICKET_CLAIM,
  };
}

function trustedUrl(value: string): URL {
  const url = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))
  )
    throw new Error(
      'OAuth URLs require HTTPS (HTTP allowed on loopback only) and no credentials, query or fragment',
    );
  return url;
}

export async function verifierFromConfig(config: AuthConfig, fetchImpl: typeof fetch = fetch) {
  trustedUrl(config.issuer);
  trustedUrl(config.resource);
  const metadata = await discoverIssuer(config.issuer, fetchImpl);
  if (config.introspection) {
    const { endpoint, clientId, secret } = config.introspection;
    const url = trustedUrl(endpoint);
    const encode = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
    const credentials = Buffer.from(encode(clientId) + ':' + encode(secret)).toString('base64');
    const verifier: OAuthTokenVerifier = {
      async verifyAccessToken(token) {
        let payload;
        try {
          const response = await fetchImpl(url, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(5000),
            headers: { authorization: 'Basic ' + credentials, accept: 'application/json' },
            body: new URLSearchParams({ token, token_type_hint: 'access_token' }),
          });
          if (!response.ok) throw new Error();
          payload = await response.json();
        } catch {
          throw new ServerError('Token introspection unavailable');
        }
        const now = Date.now() / 1000;
        if (
          !payload ||
          payload.active !== true ||
          (payload.iss !== undefined && payload.iss !== config.issuer) ||
          !(Array.isArray(payload.aud)
            ? payload.aud.includes(config.resource)
            : payload.aud === config.resource) ||
          typeof payload.exp !== 'number' ||
          !Number.isFinite(payload.exp) ||
          payload.exp <= now ||
          (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf > now))
        )
          throw new InvalidTokenError('Token validation failed');
        return authInfo(token, payload, { ...config, audience: config.resource });
      },
    };
    return { metadata, verifier };
  }
  const jwksUri = config.jwksUri ?? metadata.jwks_uri;
  if (typeof jwksUri !== 'string' || !jwksUri)
    throw new Error('The issuer publishes no jwks_uri; set OAUTH_JWKS_URI');
  return {
    metadata,
    verifier: createJwtVerifier({
      issuer: config.issuer,
      audience: config.resource,
      keys: createRemoteJWKSet(trustedUrl(jwksUri), {
        timeoutDuration: 5000,
        cooldownDuration: 30_000,
        [customFetch]: fetchImpl,
      }),
      tenantClaim: config.tenantClaim,
      ticketClaim: config.ticketClaim,
    }),
  };
}

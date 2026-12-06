import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createServer, request } from 'node:http';
import { duplexPair } from 'node:stream';
import { createRemoteMcpApp } from '../src/mcp-http.ts';
import { createJwtVerifier } from '../src/mcp-auth.ts';
import { createRateLimiter, limiterFromEnv } from '../src/rate-limit.ts';

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms) => (now += ms) };
}

test('a token bucket allows a burst, refuses the next call with a wait time, and refills over time', () => {
  const time = clock();
  const limiter = createRateLimiter({
    tenant: { burst: 5, perSecond: 1 },
    token: { burst: 3, perSecond: 1 },
    now: time.now,
  });
  for (let i = 0; i < 3; i++) assert.deepEqual(limiter.check('acme', 'tok'), { allowed: true });
  assert.deepEqual(limiter.check('acme', 'tok'), { allowed: false, scope: 'token', retryAfterSeconds: 1 });
  time.advance(1000);
  assert.deepEqual(limiter.check('acme', 'tok'), { allowed: true });
  assert.equal(limiter.check('acme', 'tok').allowed, false);
  // The bucket never holds more than its burst, however long it idles.
  time.advance(3600_000);
  for (let i = 0; i < 3; i++) assert.equal(limiter.check('acme', 'tok').allowed, true);
  assert.equal(limiter.check('acme', 'tok').allowed, false);
});

test('tenants have separate buckets, and one tenant exhausting its limit leaves another untouched', () => {
  const limiter = createRateLimiter({
    tenant: { burst: 4, perSecond: 0.1 },
    token: { burst: 100, perSecond: 100 },
    now: clock().now,
  });
  // Different tokens, same tenant: the tenant bucket is shared.
  for (let i = 0; i < 4; i++) assert.equal(limiter.check('acme', 'token-' + i).allowed, true);
  const refused = limiter.check('acme', 'token-new');
  assert.equal(refused.allowed, false);
  assert.equal(refused.scope, 'tenant');
  assert.equal(refused.retryAfterSeconds, 10);
  assert.equal(limiter.check('globex', 'token-g').allowed, true);
});

test('a refused call charges neither bucket, and a batch costs one request per message', () => {
  const limiter = createRateLimiter({
    tenant: { burst: 6, perSecond: 0.01 },
    token: { burst: 2, perSecond: 0.01 },
    now: clock().now,
  });
  assert.equal(limiter.check('acme', 'noisy').allowed, true);
  assert.equal(limiter.check('acme', 'noisy').allowed, true);
  for (let i = 0; i < 50; i++) assert.equal(limiter.check('acme', 'noisy').allowed, false);
  // The refusals did not drain the tenant: 4 of 6 remain for another token.
  assert.equal(limiter.check('acme', 'quiet', 2).allowed, true);
  assert.equal(limiter.check('acme', 'quiet2', 2).allowed, true);
  assert.equal(limiter.check('acme', 'quiet3', 1).allowed, false);
  // A batch larger than the burst can never pass.
  assert.equal(
    createRateLimiter({ tenant: { burst: 5, perSecond: 1 }, token: { burst: 5, perSecond: 1 } }).check(
      'a',
      'b',
      6,
    ).allowed,
    false,
  );
});

test('rate limit settings are validated', () => {
  assert.throws(() =>
    createRateLimiter({ tenant: { burst: 0, perSecond: 1 }, token: { burst: 1, perSecond: 1 } }),
  );
  assert.throws(() => limiterFromEnv({ MCP_RATE_TENANT_BURST: 'many' }), /positive number/);
  assert.throws(() => limiterFromEnv({ MCP_RATE_TOKEN_PER_SECOND: '-1' }), /positive number/);
  limiterFromEnv({});
});

test('the MCP endpoint answers 429 with Retry-After once a tenant or token is over its limit', async (t) => {
  const issuer = 'http://127.0.0.1:9001';
  const resource = 'http://127.0.0.1:9002/mcp';
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const time = clock(Date.now());
  const executed = [];
  const app = createRemoteMcpApp({
    resource,
    oauthMetadata: { issuer },
    allowedHosts: ['127.0.0.1'],
    execute: async (name, _input, context) => {
      executed.push(context.tenantId);
      return { ok: true };
    },
    verifier: createJwtVerifier({
      issuer,
      audience: resource,
      keys: createLocalJWKSet({ keys: [await exportJWK(publicKey)] }),
    }),
    rateLimiter: createRateLimiter({
      tenant: { burst: 4, perSecond: 0.5 },
      token: { burst: 2, perSecond: 0.5 },
      now: time.now,
    }),
  });
  const now = Math.floor(Date.now() / 1000);
  const token = (tenant, jti) =>
    new SignJWT({
      iss: issuer,
      aud: resource,
      sub: 'agent-' + tenant,
      jti,
      iat: now,
      exp: now + 300,
      scope: 'orders:read',
      tenant_id: tenant,
      ticket_id: 'T-1001',
    })
      .setProtectedHeader({ alg: 'ES256' })
      .sign(privateKey);
  async function call(jwt, body = { jsonrpc: '2.0', id: 1, method: 'tools/list' }) {
    const [client, peer] = duplexPair();
    const server = createServer(app);
    server.emit('connection', peer);
    try {
      const response = await new Promise((resolve, reject) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            path: '/mcp',
            method: 'POST',
            createConnection: () => client,
            headers: {
              accept: 'application/json, text/event-stream',
              'content-type': 'application/json',
              authorization: 'Bearer ' + jwt,
            },
          },
          resolve,
        );
        req.on('error', reject);
        req.end(JSON.stringify(body));
      });
      let text = '';
      for await (const part of response) text += part;
      return { status: response.statusCode, headers: response.headers, body: text };
    } finally {
      client.destroy();
      peer.destroy();
    }
  }
  const a1 = await token('acme', 'a1');
  const a2 = await token('acme', 'a2');
  const a3 = await token('acme', 'a3');
  const g1 = await token('globex', 'g1');
  assert.equal((await call(a1)).status, 200);
  assert.equal((await call(a1)).status, 200);
  const perToken = await call(a1);
  assert.equal(perToken.status, 429);
  assert.equal(perToken.headers['retry-after'], '2');
  assert.equal(JSON.parse(perToken.body).scope, 'token');
  // Another token of the same tenant still passes until the tenant's own bucket is empty.
  assert.equal((await call(a2)).status, 200);
  assert.equal((await call(a2)).status, 200);
  const perTenant = await call(a3);
  assert.equal(perTenant.status, 429);
  assert.equal(JSON.parse(perTenant.body).scope, 'tenant');
  // Another tenant is unaffected.
  assert.equal((await call(g1)).status, 200);
  // Time refills the buckets.
  time.advance(4000);
  assert.equal((await call(a3)).status, 200);
  // Unauthenticated requests are rejected before they can create any bucket.
  const none = await call('not-a-token');
  assert.equal(none.status, 401);
  t.diagnostic('executed ' + executed.length + ' tool calls');
});

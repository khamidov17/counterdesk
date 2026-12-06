import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, request } from 'node:http';
import { duplexPair } from 'node:stream';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createHelpdesk } from './helpers.mjs';
import { createRemoteMcpApp } from '../src/mcp-http.ts';
import { createJwtVerifier, verifierFromConfig } from '../src/mcp-auth.ts';
import { createDevAuthServer, defaultDevClients } from '../src/dev-auth-server.ts';

const issuer = 'http://127.0.0.1:9001';
const resource = 'http://127.0.0.1:9002/mcp';

// Exercise Node's HTTP parser and the Express/SDK handlers without reserving a TCP port.
async function http(app, path, { method = 'GET', body, headers = {} } = {}) {
  const [client, peer] = duplexPair();
  const server = createServer(app);
  server.emit('connection', peer);
  try {
    const response = await new Promise((resolve, reject) => {
      const req = request(
        { hostname: '127.0.0.1', path, method, headers, createConnection: () => client },
        resolve,
      );
      req.on('error', reject);
      req.end(body);
    });
    const chunks = [];
    for await (const part of response) chunks.push(part);
    return { status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() };
  } finally {
    client.destroy();
    peer.destroy();
  }
}

test('remote HTTP enforces resource, scope and tenant before exposing helpdesk data', async (t) => {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const desk = await createHelpdesk({ agentToken: 'agent', reviewerToken: 'reviewer' });
  t.after(() => desk.close());
  const app = createRemoteMcpApp({
    resource,
    oauthMetadata: { issuer },
    allowedHosts: ['127.0.0.1'],
    execute: desk.execute,
    verifier: createJwtVerifier({
      issuer,
      audience: resource,
      keys: createLocalJWKSet({ keys: [await exportJWK(publicKey)] }),
    }),
  });
  const now = Math.floor(Date.now() / 1000);
  const sign = (claims = {}, key = privateKey) =>
    new SignJWT({
      iss: issuer,
      aud: resource,
      sub: 'agent',
      iat: now,
      exp: now + 300,
      scope: 'orders:read',
      tenant_id: 'acme',
      ticket_id: 'T-1001',
      ...claims,
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt' })
      .sign(key);
  const call = (token, name = 'lookup_order', args = { orderId: 'O-1001' }, headers = {}) =>
    http(app, '/mcp', {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...(token && { authorization: 'Bearer ' + token }),
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
  const metadata = await http(app, '/.well-known/oauth-protected-resource/mcp');
  assert.equal(metadata.status, 200);
  assert.equal(JSON.parse(metadata.body).resource, resource);
  assert.deepEqual(JSON.parse(metadata.body).authorization_servers, [issuer]);
  const other = await generateKeyPair('ES256');
  for (const token of [
    undefined,
    await sign({ exp: now - 60 }),
    await sign({ aud: 'https://another.example/mcp' }),
    await sign({ iss: 'https://another.example' }),
    await sign({}, other.privateKey),
    await sign({ tenant_id: null }),
  ]) {
    const response = await call(token);
    assert.equal(response.status, 401, response.body);
    assert.match(response.headers['www-authenticate'], /resource_metadata=/);
  }
  const token = await sign();
  const sdk = new Client({ name: 'integration', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { authorization: 'Bearer ' + token } },
    fetch: async (url, init) => {
      const req = new Request(url, init);
      const reply = await http(app, new URL(req.url).pathname, {
        method: req.method,
        headers: Object.fromEntries(req.headers),
        body: await req.text(),
      });
      return new Response(reply.body || null, { status: reply.status, headers: reply.headers });
    },
  });
  try {
    await sdk.connect(transport);
    const catalog = await sdk.listTools();
    assert.deepEqual(
      catalog.tools.map((tool) => tool.name),
      ['lookup_order'],
    );
    const order = await sdk.callTool({ name: 'lookup_order', arguments: { orderId: 'O-1001' } });
    assert.equal(order.isError, false);
    assert.match(order.content[0].text, /O-1001/);
  } finally {
    await sdk.close();
  }
  const denied = await call(token, 'update_ticket', { note: 'hello' });
  assert.equal(denied.status, 403);
  assert.match(denied.headers['www-authenticate'], /scope="tickets:write"/);
  assert.equal((await call(token, undefined, undefined, { origin: 'https://other.example' })).status, 403);
  const lookup = await call(token);
  assert.equal(lookup.status, 200, lookup.body);
  assert.equal(JSON.parse(lookup.body).result.isError, false, lookup.body);
  assert.match(lookup.body, /O-1001/);
  for (const [response, code] of [
    [await call(token, 'lookup_order', { orderId: 'O-1001', tenantId: 'other' }), 'invalid_arguments'],
    [await call(await sign({ tenant_id: 'other' })), 'not_found'],
  ]) {
    const result = JSON.parse(response.body).result;
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).error.code, code);
  }
});

test('development issuer binds one-use PKCE grants to client, redirect and resource', async () => {
  const { app } = await createDevAuthServer({ issuer, resources: [resource], clients: defaultDevClients });
  const verifier = randomBytes(32).toString('base64url');
  const redirect = defaultDevClients['readonly-acme'].redirectUris[0];
  const params = {
    client_id: 'readonly-acme',
    redirect_uri: redirect,
    resource,
    response_type: 'code',
    scope: 'orders:read',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    state: 'state',
  };
  const authorize = (overrides) =>
    http(app, '/authorize?' + new URLSearchParams({ ...params, ...overrides }));
  const grant = async () => {
    const res = await authorize({});
    assert.equal(res.status, 302);
    const back = new URL(res.headers.location);
    assert.equal(back.searchParams.get('state'), 'state');
    assert.equal(back.searchParams.get('iss'), issuer);
    return back.searchParams.get('code');
  };
  const exchange = (code, overrides = {}) =>
    http(app, '/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        resource,
        code,
        grant_type: 'authorization_code',
        client_id: params.client_id,
        redirect_uri: redirect,
        code_verifier: verifier,
        ...overrides,
      }).toString(),
    });
  assert.equal((await authorize({ redirect_uri: 'https://other.example' })).status, 400);
  for (const override of [{ code_challenge_method: 'plain' }, { scope: 'refunds:request' }]) {
    assert.ok(new URL((await authorize(override)).headers.location).searchParams.has('error'));
  }
  for (const override of [
    { code_verifier: 'a'.repeat(43) },
    { resource: '' },
    { redirect_uri: 'https://other.example' },
    { client_id: 'agent-acme' },
  ]) {
    assert.equal((await exchange(await grant(), override)).status, 400);
  }
  const code = await grant();
  const token = await exchange(code);
  assert.equal(token.status, 200, token.body);
  assert.equal((await exchange(code)).status, 400);
  const viaIssuer = async (url) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.origin, issuer);
    const reply = await http(app, endpoint.pathname);
    return new Response(reply.body, { status: reply.status, headers: reply.headers });
  };
  const { verifier: resourceVerifier } = await verifierFromConfig({ issuer, resource }, viaIssuer);
  const verified = await resourceVerifier.verifyAccessToken(JSON.parse(token.body).access_token);
  assert.deepEqual(verified.scopes, ['orders:read']);
  assert.equal(verified.extra.principal.tenantId, 'acme');
});

test('opaque tokens require an active grant for this resource', async () => {
  const claims = {
    active: true,
    sub: 'agent',
    aud: resource,
    exp: Math.floor(Date.now() / 1000) + 300,
    tenant_id: 'acme',
    ticket_id: 'T-1001',
    scope: 'orders:read',
  };
  let reply = claims;
  const endpoint = issuer + '/introspect';
  const { verifier } = await verifierFromConfig(
    { issuer, resource, introspection: { endpoint, clientId: 'demo', secret: 'fixture' } },
    async (url, init) => {
      if (String(url).includes('.well-known')) return Response.json({ issuer });
      assert.equal(String(url), endpoint);
      assert.equal(init.redirect, 'error');
      assert.equal(init.body.get('token'), 'opaque');
      assert.equal(init.headers.authorization, 'Basic ' + Buffer.from('demo:fixture').toString('base64'));
      return Response.json(reply);
    },
  );
  assert.equal((await verifier.verifyAccessToken('opaque')).extra.principal.tenantId, 'acme');
  for (const invalid of [{ active: false }, { aud: 'another-resource' }, { exp: 0 }, { tenant_id: null }]) {
    reply = { ...claims, ...invalid };
    await assert.rejects(verifier.verifyAccessToken('opaque'));
  }
});

test('the tenant that a tool call acts for comes from the token, never from arguments', async (t) => {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const desk = await createHelpdesk({ agentToken: 'agent', reviewerToken: 'reviewer' });
  t.after(() => desk.close());
  const app = createRemoteMcpApp({
    resource,
    oauthMetadata: { issuer },
    allowedHosts: ['127.0.0.1'],
    execute: desk.execute,
    verifier: createJwtVerifier({
      issuer,
      audience: resource,
      keys: createLocalJWKSet({ keys: [await exportJWK(publicKey)] }),
    }),
  });
  const now = Math.floor(Date.now() / 1000);
  const token = (tenant, ticket) =>
    new SignJWT({
      iss: issuer,
      aud: resource,
      sub: 'agent-' + tenant,
      iat: now,
      exp: now + 300,
      scope: 'orders:read tickets:write',
      tenant_id: tenant,
      ticket_id: ticket,
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt' })
      .sign(privateKey);
  const call = async (jwt, name, args) => {
    const response = await http(app, '/mcp', {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        authorization: 'Bearer ' + (await jwt),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    assert.equal(response.status, 200, response.body);
    const result = JSON.parse(response.body).result;
    return { isError: result.isError, data: JSON.parse(result.content[0].text) };
  };
  const acme = token('acme', 'T-1001');
  const globex = token('globex', 'T-2001');
  assert.equal((await call(globex, 'lookup_order', { orderId: 'O-2001' })).data.amountCents, 7700);
  assert.equal((await call(acme, 'lookup_order', { orderId: 'O-1001' })).data.amountCents, 4900);
  // Each token reaches only its own tenant's rows, whatever order ids the model asks for.
  assert.equal((await call(acme, 'lookup_order', { orderId: 'O-2001' })).data.error.code, 'not_found');
  assert.equal((await call(globex, 'lookup_order', { orderId: 'O-1001' })).data.error.code, 'not_found');
  // Arguments that try to name a tenant or a ticket are rejected before any query runs.
  for (const extra of [{ tenantId: 'globex' }, { tenant_id: 'globex' }, { ticketId: 'T-2001' }]) {
    const attempt = await call(acme, 'lookup_order', { orderId: 'O-2001', ...extra });
    assert.equal(attempt.data.error.code, 'invalid_arguments');
  }
  // A write lands in the token's tenant and ticket.
  await call(globex, 'update_ticket', { note: 'from globex' });
  assert.deepEqual((await desk.getTicket('T-2001', 'globex')).notes, ['from globex']);
  assert.deepEqual((await desk.getTicket('T-1001', 'acme')).notes, []);
});

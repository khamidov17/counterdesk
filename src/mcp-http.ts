import { randomUUID } from 'node:crypto';
import express from 'express';
import type { Request, Response } from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthMetadataRouter,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { isObject, tools, validationError } from '../packages/mcp/src/tools.ts';
import { HelpdeskError } from './helpdesk-domain.ts';
import type { ToolContext } from './helpdesk-domain.ts';
import { principalOf } from './mcp-auth.ts';
import type { RateLimiter } from './rate-limit.ts';
import { toolScopes } from './mcp-scopes.ts';

export interface RemoteMcpOptions {
  /** Runs a tool. The context carries the tenant and ticket from the verified token. */
  execute(name: string, input: unknown, context: ToolContext): Promise<unknown>;
  verifier: OAuthTokenVerifier;
  /** Canonical URL of the MCP endpoint. It is also the audience tokens must carry. */
  resource: string;
  oauthMetadata: OAuthMetadata;
  /** Host header values accepted (DNS-rebinding protection), e.g. ['127.0.0.1']. */
  allowedHosts: string[];
  /** Per-tenant and per-token token buckets, applied after the token is verified. */
  rateLimiter?: RateLimiter;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

function result(data: unknown, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], isError };
}

function toolsFor(scopes: string[]) {
  return tools.filter((tool) => scopes.includes(toolScopes[tool.name]!));
}

/** One MCP server per request (stateless transport). It sees only this request's verified token. */
function buildServer(options: RemoteMcpOptions) {
  const server = new Server({ name: 'counterdesk-mcp', version: '0.2.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => ({
    tools: toolsFor(extra.authInfo?.scopes ?? []),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    const spec = tools.find((tool) => tool.name === name);
    if (!spec)
      return result({ error: { code: 'unknown_tool', message: 'Unknown tool.', status: 404 } }, true);
    // The HTTP layer already rejected this with 403. This is the same check again, in case a caller
    // reaches the handler by another route.
    if (!extra.authInfo?.scopes.includes(toolScopes[name]!))
      return result({ error: { code: 'insufficient_scope', message: 'Missing scope.', status: 403 } }, true);
    const invalid = validationError(spec, args);
    if (invalid) return result({ error: { code: 'invalid_arguments', message: invalid, status: 400 } }, true);
    const principal = principalOf(extra.authInfo);
    const meta = isObject(extra._meta) ? extra._meta : {};
    const key = meta['support-agent/idempotencyKey'];
    const parent = meta.traceparent;
    try {
      const data = await options.execute(name, args, {
        // From the token only. No tool argument can carry either value.
        tenantId: principal.tenantId,
        ticketId: principal.ticketId,
        idempotencyKey: typeof key === 'string' && IDEMPOTENCY_KEY.test(key) ? key : randomUUID(),
        traceparent: typeof parent === 'string' && TRACEPARENT.test(parent) ? parent : undefined,
      });
      return result(data);
    } catch (error) {
      if (error instanceof HelpdeskError)
        return result({ error: { code: error.code, message: error.message, status: error.status } }, true);
      return result({ error: { code: 'internal_error', message: 'Tool failed.', status: 500 } }, true);
    }
  });
  return server;
}

/** JSON-RPC calls in a request body (a single message or a batch). */
function toolCalls(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body];
  const names: string[] = [];
  for (const message of messages) {
    if (isObject(message) && message.method === 'tools/call') {
      const params = isObject(message.params) ? message.params : {};
      names.push(typeof params.name === 'string' ? params.name : '');
    }
  }
  return names;
}

export function createRemoteMcpApp(options: RemoteMcpOptions) {
  const resource = new URL(options.resource);
  const endpoint = resource.pathname;
  const metadataUrl = getOAuthProtectedResourceMetadataUrl(resource);
  const app = express();
  app.disable('x-powered-by');
  app.use(hostHeaderValidation(options.allowedHosts));
  app.use(
    mcpAuthMetadataRouter({
      oauthMetadata: options.oauthMetadata,
      resourceServerUrl: resource,
      scopesSupported: Object.values(toolScopes),
      resourceName: 'Counterdesk support tools',
    }),
  );
  const bearer = requireBearerAuth({
    verifier: options.verifier,
    resourceMetadataUrl: metadataUrl,
    expectedResource: resource,
  });
  app.use(
    endpoint,
    (req, res, next) => {
      if (req.headers.origin && req.headers.origin !== resource.origin) {
        res.status(403).json({ error: 'invalid_origin' });
        return;
      }
      next();
    },
    bearer,
  );
  app.post(endpoint, express.json({ limit: '64kb' }), async (req: Request, res: Response) => {
    const auth = req.auth!;
    if (options.rateLimiter) {
      const principal = principalOf(auth);
      // Every JSON-RPC message costs one request, so a batch cannot get around the limit.
      const cost = Array.isArray(req.body) ? Math.max(1, req.body.length) : 1;
      const jti = auth.extra?.jti;
      const decision = options.rateLimiter.check(
        principal.tenantId,
        typeof jti === 'string' ? jti : principal.subject,
        cost,
      );
      if (!decision.allowed) {
        res.status(429).set('Retry-After', String(decision.retryAfterSeconds)).json({
          error: 'rate_limited',
          scope: decision.scope,
          retry_after_seconds: decision.retryAfterSeconds,
        });
        return;
      }
    }
    const calls = toolCalls(req.body);
    // Per-tool scope check. A missing scope is a 403 with the scope to request (step-up), not a tool error.
    const missing = [
      ...new Set(
        calls
          .map((name) => (Object.hasOwn(toolScopes, name) ? toolScopes[name] : undefined))
          .filter((s) => s && !auth.scopes.includes(s)),
      ),
    ];
    if (missing.length > 0) {
      res
        .status(403)
        .set(
          'WWW-Authenticate',
          `Bearer error="insufficient_scope", scope="${missing.join(' ')}", resource_metadata="${metadataUrl}"`,
        )
        .json({
          error: 'insufficient_scope',
          error_description: 'The token lacks a scope this tool requires.',
        });
      return;
    }
    const server = buildServer(options);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent)
        res
          .status(500)
          .json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
    }
  });
  // Stateless server: no server-initiated stream and no session to delete.
  app.all(endpoint, (_req, res) => {
    res.status(405).set('Allow', 'POST').json({ error: 'method_not_allowed' });
  });
  app.use((error: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
    const status = isObject(error) && typeof error.status === 'number' ? error.status : 500;
    res.status(status >= 400 && status < 600 ? status : 500).json({ error: 'invalid_request' });
  });
  return app;
}

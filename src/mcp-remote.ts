import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { createDevAuthServer, defaultDevClients } from './dev-auth-server.ts';
import { readAuthConfig, verifierFromConfig } from './mcp-auth.ts';
import { createRemoteMcpApp, type RemoteMcpOptions } from './mcp-http.ts';
import { limiterFromEnv } from './rate-limit.ts';

async function listen(server: Server, port: number, host: string) {
  server.listen(port, host);
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

/**
 * Starts the remote (Streamable HTTP) MCP server. With OAUTH_ISSUER set it validates tokens from that
 * issuer. Without it, and only on loopback, it also starts the bundled dev authorization server.
 */
export async function startRemoteMcp(
  env: Record<string, string | undefined>,
  execute: RemoteMcpOptions['execute'],
) {
  const host = env.MCP_HTTP_HOST ?? '127.0.0.1';
  const requestedPort = Number(env.MCP_HTTP_PORT);
  const servers: Server[] = [];
  let config = readAuthConfig(env);
  let devIssuer: string | undefined;
  // The resource URL must be known before a dev token can be issued for it, so bind the MCP listener first.
  const mcpServer = createServer();
  servers.push(mcpServer);
  async function close() {
    await Promise.all(
      servers
        .filter((s) => s.listening)
        .map(async (s) => {
          const closed = once(s, 'close');
          s.close();
          s.closeAllConnections();
          await closed;
        }),
    );
  }
  try {
    const port = await listen(mcpServer, requestedPort, host);
    const resource = env.MCP_RESOURCE_URL ?? `http://${host}:${port}/mcp`;
    if (!config) {
      if (env.MCP_DEV_AUTH !== '1' || (host !== '127.0.0.1' && host !== 'localhost') || env.MCP_RESOURCE_URL)
        throw new Error(
          'Configure OAUTH_ISSUER or enable MCP_DEV_AUTH=1 on loopback with the default resource URL.',
        );
      const authPort = Number(env.DEV_AUTH_PORT ?? 0);
      const authServer = createServer();
      servers.push(authServer);
      const boundAuthPort = await listen(authServer, authPort, '127.0.0.1');
      const issuer = `http://127.0.0.1:${boundAuthPort}`;
      const dev = await createDevAuthServer({ issuer, resources: [resource], clients: defaultDevClients });
      authServer.on('request', dev.app);
      devIssuer = issuer;
      config = { issuer, resource };
      console.warn(
        'DEV ONLY: bundled authorization server at ' + issuer + ' approves every request. Do not expose it.',
      );
    }
    const { metadata, verifier } = await verifierFromConfig({ ...config, resource });
    const app = createRemoteMcpApp({
      execute,
      verifier,
      resource,
      oauthMetadata: metadata,
      rateLimiter: limiterFromEnv(env),
      allowedHosts: (env.MCP_ALLOWED_HOSTS ?? new URL(resource).hostname).split(','),
    });
    mcpServer.on('request', app);
    console.log('Remote MCP endpoint ' + resource);
    return {
      resource,
      devIssuer,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

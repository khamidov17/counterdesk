import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { RetryableError, type Tool, type ToolClient } from './agent-types.ts';

/**
 * Tool client for the remote MCP server (Streamable HTTP, bearer token). The token decides tenant, ticket
 * and tools; nothing the model says can change them. Obtaining the token is the caller's job.
 */
export async function createRemoteMcpClient(options: {
  url: string;
  token: string;
}): Promise<ToolClient & { close(): Promise<void> }> {
  const client = new Client({ name: 'support-agent', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(options.url), {
      requestInit: { headers: { authorization: 'Bearer ' + options.token } },
    }),
  );
  function httpCode(error: unknown): number | undefined {
    const code = (error as { code?: unknown })?.code;
    return typeof code === 'number' ? code : undefined;
  }
  return {
    close: () => client.close(),
    async listTools(signal) {
      const { tools } = await client.listTools(undefined, { signal });
      return tools.map((t) => ({
        name: t.name,
        description: t.description ?? '',
        inputSchema: t.inputSchema as Record<string, unknown>,
      })) satisfies Tool[];
    },
    async callTool(name, args, signal, requestId, traceparent) {
      let response;
      try {
        response = await client.callTool(
          {
            name,
            arguments: args,
            _meta: { 'support-agent/idempotencyKey': requestId, ...(traceparent && { traceparent }) },
          },
          undefined,
          { signal },
        );
      } catch (error) {
        const status = httpCode(error);
        if (status === 403) throw new Error('insufficient_scope');
        if (status === 429) throw new RetryableError('rate_limited');
        if (status === 401) throw new Error('unauthorized');
        throw error;
      }
      const text = (response.content as { type: string; text?: string }[] | undefined)?.find(
        (item) => item.type === 'text',
      )?.text;
      if (typeof text !== 'string') throw new Error('Invalid MCP tool result');
      const value = JSON.parse(text);
      if (response.isError) {
        const error = value?.error;
        const code =
          typeof error?.code === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(error.code)
            ? error.code
            : 'tool_error';
        if ([408, 429, 500, 502, 503, 504].includes(error?.status)) throw new RetryableError(code);
        throw new Error(code);
      }
      return value;
    },
  };
}

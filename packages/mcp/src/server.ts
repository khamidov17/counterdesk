import { randomUUID } from 'node:crypto';
import { isObject, tools, validationError } from './tools.js';

type Config = { url: URL; token: string; ticket: string; timeout: number };
export function readConfig(env: Record<string, string | undefined>): Config {
  const url = new URL(env.HELPDESK_BASE_URL ?? 'http://127.0.0.1:4317');
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  ) {
    throw new Error('Set HELPDESK_BASE_URL to an HTTPS origin or a loopback HTTP origin.');
  }
  const token = env.HELPDESK_AGENT_TOKEN;
  const ticket = env.HELPDESK_TICKET_ID;
  if (!token || /[^!-~]/.test(token))
    throw new Error('Set HELPDESK_AGENT_TOKEN to the helpdesk agent credential.');
  if (!ticket || !/^T-[0-9]{4,12}$/.test(ticket))
    throw new Error('Set HELPDESK_TICKET_ID to a ticket ID, e.g. T-1001.');
  const timeout = Number(env.HELPDESK_TIMEOUT_MS ?? 8000);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60000)
    throw new Error('HELPDESK_TIMEOUT_MS must be 1..60000.');
  return { url, token, ticket, timeout };
}
function content(data: unknown, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], isError };
}
function toolError(code: string, message: string, status: number) {
  return content({ error: { code, message, status } }, true);
}
async function readJson(response: Response) {
  let size = 0;
  const chunks: Uint8Array[] = [];
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty response');
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 256 * 1024) {
      await reader.cancel();
      throw new Error('Response too large');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
// W3C Trace Context. The server does not create spans (it has no runtime dependencies). It forwards the
// caller's context so the helpdesk's spans join the agent's trace.
const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;
async function call(config: Config, name: string, args: unknown, meta: unknown) {
  const key =
    isObject(meta) && meta['support-agent/idempotencyKey'] !== undefined
      ? meta['support-agent/idempotencyKey']
      : randomUUID();
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(key))
    return toolError('invalid_request', 'Invalid idempotency key.', 400);
  const parent = isObject(meta) ? meta.traceparent : undefined;
  const traceparent = typeof parent === 'string' && TRACEPARENT.test(parent) ? parent : undefined;
  const signal = AbortSignal.timeout(config.timeout);
  try {
    const response = await fetch(new URL('/api/tools/' + name, config.url), {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + config.token,
        'x-ticket-id': config.ticket,
        'idempotency-key': key,
        ...(traceparent && { traceparent }),
      },
      body: JSON.stringify(args),
    });
    const result = await readJson(response);
    if (!response.ok) {
      const error = isObject(result) && isObject(result.error) ? result.error : {};
      return toolError(
        typeof error.code === 'string' ? error.code : 'helpdesk_error',
        typeof error.message === 'string' ? error.message : 'Helpdesk rejected the request.',
        response.status,
      );
    }
    return content(result);
  } catch {
    return signal.aborted
      ? toolError('timeout', 'Helpdesk timed out.', 504)
      : toolError('upstream_error', 'Helpdesk unavailable or returned invalid data.', 502);
  }
}

export function session(config: Config) {
  let state: 'new' | 'negotiated' | 'ready' = 'new';
  return async function dispatch(msg: unknown) {
    const valid = isObject(msg);
    const id = valid && (typeof msg.id === 'string' || Number.isSafeInteger(msg.id)) ? msg.id : null;
    const error = (code: number, message: string) => ({
      jsonrpc: '2.0',
      id,
      error: { code, message },
    });
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    if (
      !valid ||
      msg.jsonrpc !== '2.0' ||
      typeof msg.method !== 'string' ||
      (Object.hasOwn(msg, 'id') && id === null)
    )
      return error(-32600, 'Invalid Request');
    if (!Object.hasOwn(msg, 'id')) {
      if (msg.method === 'notifications/initialized' && state === 'negotiated') state = 'ready';
      return;
    }
    const params = msg.params ?? {};
    if (!isObject(params)) return error(-32602, 'Invalid params');
    if (msg.method === 'ping') return ok({});
    if (msg.method === 'initialize') {
      if (state !== 'new') return error(-32600, 'Already initialized');
      if (
        typeof params.protocolVersion !== 'string' ||
        !isObject(params.capabilities) ||
        !isObject(params.clientInfo) ||
        typeof params.clientInfo.name !== 'string' ||
        typeof params.clientInfo.version !== 'string'
      )
        return error(-32602, 'Invalid initialization parameters');
      state = 'negotiated';
      return ok({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'counterdesk-mcp', version: '__PACKAGE_VERSION__' },
      });
    }
    if (state !== 'ready') return error(-32002, 'Complete MCP initialization first');
    if (msg.method === 'tools/list')
      return params.cursor === undefined ? ok({ tools }) : error(-32602, 'Unknown cursor');
    if (msg.method !== 'tools/call') return error(-32601, 'Method not found');
    const spec = tools.find((tool) => tool.name === params.name);
    if (!spec) return error(-32602, 'Unknown tool');
    const invalid = validationError(spec, params.arguments);
    if (invalid) return ok(toolError('invalid_arguments', invalid, 400));
    return ok(await call(config, spec.name, params.arguments, params._meta));
  };
}

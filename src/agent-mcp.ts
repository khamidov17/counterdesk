import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { RetryableError, type Tool, type ToolClient } from "./agent-types.ts";

interface ClientOptions {
  command?: string;
  args?: string[];
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export async function createMcpClient(
  options: ClientOptions = {},
): Promise<ToolClient & { close(): void }> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
  };
  for (const key of [
    "HELPDESK_BASE_URL",
    "HELPDESK_AGENT_TOKEN",
    "HELPDESK_TICKET_ID",
  ]) {
    env[key] = process.env[key];
  }
  Object.assign(env, options.env);
  const cli = fileURLToPath(
    new URL("../packages/mcp/dist/cli.js", import.meta.url),
  );
  const child = spawn(
    options.command ?? process.execPath,
    options.args ?? [cli],
    { env, stdio: ["pipe", "pipe", "ignore"] },
  );
  const pending = new Map<
    string,
    { resolve(value: unknown): void; reject(err: Error): void }
  >();
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    for (const waiter of [...pending.values()])
      waiter.reject(new Error("MCP connection closed"));
    child.stdin.destroy();
    child.kill();
  }
  child.on("error", close);
  child.on("exit", close);
  child.stdin.on("error", close);
  child.stdout.setEncoding("utf8");
  let buffer = "";
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > 1_000_000) return close();
    let cut: number;
    while ((cut = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      if (!line) continue;
      try {
        const message = JSON.parse(line);
        const waiter = pending.get(message.id);
        if (message.jsonrpc !== "2.0") return close();
        if (message.error) waiter?.reject(new Error("MCP request rejected"));
        else waiter?.resolve(message.result);
      } catch {
        return close();
      }
    }
  });
  function request(
    method: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<any> {
    if (closed) return Promise.reject(new Error("MCP connection closed"));
    signal.throwIfAborted();
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      function abort() {
        finish();
        reject(new RetryableError("MCP request timed out"));
      }
      function finish() {
        pending.delete(id);
        signal.removeEventListener("abort", abort);
      }
      pending.set(id, {
        resolve(value) {
          finish();
          resolve(value);
        },
        reject(err) {
          finish();
          reject(err);
        },
      });
      signal.addEventListener("abort", abort, { once: true });
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
  }
  try {
    const version = "2025-06-18";
    const server = await request(
      "initialize",
      {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: "support-agent", version: "1.0.0" },
      },
      AbortSignal.timeout(options.timeoutMs ?? 10_000),
    );
    if (
      !["2024-11-05", "2025-03-26", version, "2025-11-25"].includes(
        server?.protocolVersion,
      ) ||
      !server?.capabilities?.tools
    )
      throw new Error("Unsupported MCP server");
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n",
    );
  } catch (error) {
    close();
    throw error;
  }

  return {
    close,
    async listTools(signal) {
      const response = await request("tools/list", {}, signal);
      if (!Array.isArray(response?.tools))
        throw new Error("Invalid tool catalog");
      return response.tools as Tool[];
    },
    async callTool(name, args, signal, requestId) {
      const response = await request(
        "tools/call",
        {
          name,
          arguments: args,
          _meta: { "support-agent/idempotencyKey": requestId },
        },
        signal,
      );
      const text = response?.content?.find(
        (item: { type: string }) => item.type === "text",
      )?.text;
      if (typeof text !== "string") throw new Error("Invalid MCP tool result");
      const value = JSON.parse(text);
      if (response.isError) {
        const error = value?.error;
        const code =
          typeof error?.code === "string" &&
          /^[a-zA-Z0-9_-]{1,64}$/.test(error.code)
            ? error.code
            : "tool_error";
        if ([408, 429, 500, 502, 503, 504].includes(error?.status))
          throw new RetryableError(code);
        throw new Error(code);
      }
      return value;
    },
  };
}

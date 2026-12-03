# Counterdesk MCP

Connect an MCP client to the Counterdesk helpdesk API. Each server process operates on one ticket chosen by its host. Refund and account deletion tools create requests that a human reviews in the helpdesk.

## Quick start with npx

```sh
npx -y counterdesk-mcp
```

The server speaks MCP over stdio, so you normally let your MCP host launch it. For Claude Desktop, Claude Code or any stdio client:

```json
{
  "mcpServers": {
    "counterdesk": {
      "command": "npx",
      "args": ["-y", "counterdesk-mcp"],
      "env": {
        "HELPDESK_BASE_URL": "http://127.0.0.1:4317",
        "HELPDESK_TICKET_ID": "T-1001",
        "HELPDESK_AGENT_TOKEN": "replace-with-your-agent-token"
      }
    }
  }
}
```

The package needs Node.js 24 or later and a running Counterdesk helpdesk (`npm start` in the [repository](https://github.com/khamidov17/counterdesk)). If a trace context is supplied in a request's `_meta` (`traceparent`), the server forwards it to the helpdesk so the calls join one distributed trace.

## Install a GitHub release

Use Node.js 24 or later and a running Counterdesk API. From the directory where you want to install the client, download the versioned release and verify its checksum:

```sh
gh release download v0.1.2 --repo khamidov17/counterdesk \
  --pattern 'counterdesk-mcp-0.1.2.tgz' --pattern 'SHA256SUMS'
shasum -a 256 -c SHA256SUMS
npm install --offline --ignore-scripts --no-audit --no-fund ./counterdesk-mcp-0.1.2.tgz
```

You can also download both files from the [release page](https://github.com/khamidov17/counterdesk/releases/tag/v0.1.2). The archive contains the built stdio server and has zero runtime dependencies. In your MCP host, set the command to the **absolute path** to the installed executable. Supply the agent token configured on the helpdesk server and the ticket it belongs to.

```json
{
  "mcpServers": {
    "counterdesk": {
      "command": "/absolute/path/to/your/project/node_modules/.bin/counterdesk-mcp",
      "env": {
        "HELPDESK_BASE_URL": "http://127.0.0.1:4317",
        "HELPDESK_TICKET_ID": "T-1001",
        "HELPDESK_AGENT_TOKEN": "replace-with-your-agent-token"
      }
    }
  }
}
```

On Windows, point the host's command at `node` and set its arguments to the absolute path to `node_modules/counterdesk-mcp/dist/cli.js`. For a source checkout, run `npm run build` from `packages/mcp` and pass the path to that directory's `dist/cli.js` instead. The server communicates over stdin and stdout. The Counterdesk console starts its own MCP subprocess automatically.

## Tools

| Tool | Required arguments | Effect |
| --- | --- | --- |
| `lookup_order` | `orderId` | Read order details for this ticket's customer |
| `update_ticket` | `note` | Append a support note |
| `request_refund` | `orderId`, `amountCents`, `reason` | Record a refund request for review |
| `request_account_deletion` | `reason` | Record an account deletion request for review |

Order IDs use `O-` followed by 4–12 digits. Refund amounts are integers between 1 and 1,000,000 cents. Notes allow up to 2,000 characters and reasons up to 500. Both require non-whitespace content. The helpdesk binds the supplied credential to a ticket. Configure the same HELPDESK_TICKET_ID on both sides (default server scope T-1001). Keep human reviewer credentials in the helpdesk.

Tool results contain a JSON payload in `content[0].text`. Business and validation failures set `isError` and include `error.code`, `error.message` and `error.status`. Unknown tool names return JSON-RPC invalid-params errors. For retries, supply a stable host-generated operation ID in `params._meta["support-agent/idempotencyKey"]` for every attempt. The bridge generates a fresh key when one is omitted. The default upstream timeout is 8 seconds. Set `HELPDESK_TIMEOUT_MS` to 1–60000 to change it.

Remote helpdesk origins require HTTPS. Plain HTTP is supported on loopback. A transport session negotiates revision `2025-06-18`; the SDK interop suite uses the official MCP client over child-process stdio.

## Development and release

```sh
npm ci
npm test
npm pack --dry-run
```

The package ships executable JavaScript and has zero runtime dependencies. Its build uses Node's TypeScript type-stripping API. The official MCP SDK is a development dependency for interoperability tests. The [release guide](https://github.com/khamidov17/counterdesk/blob/main/docs/releasing.md) covers version tags and archive verification.

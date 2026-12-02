# Counterdesk MCP

Connect an MCP client to the Counterdesk helpdesk API. Each server process operates on one ticket chosen by its host. Refund and account deletion tools create requests that a human reviews in the helpdesk.

## Run from a checkout

Requires Node.js 24 or later and a running Counterdesk API. From this package directory:

```sh
npm run build
export HELPDESK_BASE_URL=http://127.0.0.1:4317
export HELPDESK_TICKET_ID=T-1001
# Supply the same agent credential configured by the API operator.
export HELPDESK_AGENT_TOKEN=replace-with-your-agent-token
node dist/cli.js
```

The server reads newline-delimited MCP JSON-RPC on stdin. Point your MCP host at the installed executable or at the built CLI. For example, from a checkout:

```json
{
  "mcpServers": {
    "counterdesk": {
      "command": "node",
      "args": ["/absolute/path/to/counterdesk/packages/mcp/dist/cli.js"],
      "env": {
        "HELPDESK_BASE_URL": "http://127.0.0.1:4317",
        "HELPDESK_TICKET_ID": "T-1001",
        "HELPDESK_AGENT_TOKEN": "replace-with-your-agent-token"
      }
    }
  }
}
```

To install the **packed release** locally, run `npm pack` in this folder, then `npm install --global ./counterdesk-mcp-0.1.1.tgz`. Set the host's command to `counterdesk-mcp` and remove its arguments. For a version available on the public registry, the equivalent host configuration is `"command": "npx", "args": ["-y", "counterdesk-mcp@0.1.1"]`.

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
npm install
npm test
npm pack --dry-run
```

The package ships executable JavaScript and has zero runtime dependencies. Its build uses Node's TypeScript type-stripping API. The official MCP SDK is a development dependency for interoperability tests. Tag releases with the package version and record changes in CHANGELOG.md.

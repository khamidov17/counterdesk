# Rate limits and per-tenant cost

## Rate limits on the remote MCP server

`src/rate-limit.ts` keeps two token buckets per request: one for the tenant (from the verified `tenant_id` claim) and one for the access token (its `jti`, or the subject if the token has none). A request needs room in both, and a refused request charges neither. Each JSON-RPC message in a body costs one request, so a batch does not bypass the limit. Over the limit the server answers `429` with `Retry-After` and a JSON body naming which bucket was empty.

| Setting | Default | Meaning |
|---|---|---|
| `MCP_RATE_TENANT_BURST`, `MCP_RATE_TENANT_PER_SECOND` | 60, 5 | Capacity and refill of a tenant's bucket |
| `MCP_RATE_TOKEN_BURST`, `MCP_RATE_TOKEN_PER_SECOND` | 30, 2 | Capacity and refill of a token's bucket |

Limits apply after the token is verified, so a request without a valid token never creates a bucket.

What this does not do:

- **In memory, per process.** Two replicas allow twice the configured rate, and a restart resets every bucket. Sharing the state needs PostgreSQL or Redis, which is not added here.
- **A new token starts with a full bucket.** The dev issuer's tokens live five minutes, so a client that re-authenticates often gets fresh per-token burst. The tenant bucket is the limit that cannot be reset that way.
- **No protection for unauthenticated traffic.** Put a rate limit at the reverse proxy for that.
- The limits cover the MCP endpoint only, not the console or the reviewer API.

## Cost tracing

Each agent turn's root span (`invoke_agent counterdesk-support`) carries `support.tenant.id`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `support.cost_usd`, `support.cost.estimated` and `support.cost.price_table_as_of`. Every `chat` span carries its own usage and cost.

Costs are **estimates**: the token counts the provider reports multiplied by the rates in [`config/model-prices.json`](../config/model-prices.json), or the cost the `claude-cli` provider reports about itself. The table records its source and date (`asOf`). Its two real entries were carried over from v1 code and have not been re-checked against the providers' pricing pages. A model that is not in the table must be priced with `INPUT_USD_PER_MILLION` and `OUTPUT_USD_PER_MILLION`; there is no silent default.

Each completed turn also writes one row to `usage_events` in PostgreSQL through the `cd_usage` role. `GET /api/usage` (reviewer credentials) returns totals per tenant and model:

```json
{ "tenants": [{ "tenantId": "acme", "turns": 2, "inputTokens": 1500, "outputTokens": 300,
                "costUsd": 0.003, "models": [{ "model": "claude-haiku-4-5", "turns": 2 }] }],
  "estimate": { "source": "...", "asOf": "2026-12-06" } }
```

The demo console serves one tenant (`acme`), so only that tenant has rows unless another process records usage for another. The demo provider reports simulated token counts at a price of zero. A turn that throws before finishing records no usage.

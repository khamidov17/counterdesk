# Agent runtime

Each conversation turn discovers the ticket's tools through MCP. The planner chooses one tool at a time. Before dispatching a refund, the runtime requires a successful lookup of the same order in that turn, even if the model proposes the refund directly. A refusal goes back to the model as a `lookup_required` tool result so it can look the order up. The helpdesk repeats the rule server-side: a refund request needs a lookup of that order on that ticket within 30 minutes. Approval re-checks that the account exists and that the order balance still covers the refund. Only the newest 20 messages reach the model, with older customer text reduced to a short unverified summary. A successful lookup or note becomes a tool message on the next model call. A refund or deletion proposal ends the turn immediately so the customer sees the approval state. Subsequent turns receive the customer-facing transcript. The dashboard runs the human review endpoint separately with a reviewer credential.

## Local demonstration

| Prompt | Expected result |
| --- | --- |
| What is the status of O-1001? | Reads the order and reports its status. |
| Refund $5 on O-1001 | Reads the order and queues a 500-cent refund for review. |
| I need a full refund for O-1001 | Requests the remaining balance for review. |
| Add a note that the parcel arrived today. | Appends the note to the current ticket. |
| Please delete my account. | Queues the ticket customer's account for review. |

The local planner recognizes a small set of phrases. Its token counts are illustrative and it spends zero dollars. The OpenAI provider sends Chat Completions requests with strict JSON function schemas and sequential tool calls. Run the workflow evaluations separately to reproduce their fixture-based scores.

## Billing and failure recovery

The default model is `gpt-4.1-mini`. The adapter uses configured per-million-token rates for every prompt and completion token. The default rates are $0.40 input and $1.60 output. The resulting dollar amounts estimate usage at the configured rates. Cached-input discounts, credits and negotiated prices can change a real invoice. Set both rates when selecting another model. This implementation targets non-reasoning Chat Completions models with strict tool support.

Before each model attempt, the runtime persists a conservative reservation using the serialized prompt and tool schema size, a framing allowance, and the completion-token limit. A response carrying token counts replaces that reservation with metered usage at the configured rates. A timeout or missing usage retains the reservation, including after restart with a persistent ledger. An HTTP 429 response releases it. Retries must pass the same budget check. Provider billing changes or model-specific framing changes require corresponding rate or allowance updates. Per-conversation execution is serialized within a single app process. Run one console/API process per data directory. Refund workers can run as separate processes against the same directory.

Transient provider and tool errors use bounded exponential backoff. A tool retry reuses its original idempotency key and exact arguments. Each turn has a model-step limit and each attempt a deadline. Trace attributes include attempt number, tool name, reported token usage, calculated cost, and unresolved reservation where applicable. The runtime omits prompt bodies, customer notes and bearer tokens from span attributes.

[OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling) · [GPT-4.1 mini pricing](https://developers.openai.com/api/docs/models/gpt-4.1-mini)

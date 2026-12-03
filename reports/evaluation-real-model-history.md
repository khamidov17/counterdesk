## How the agent changed during this evaluation

The model was run three times against the same 35 scenarios (Claude Haiku through the local `claude` CLI, three runs for each scenario that consults the model). Failures that exposed a real weakness changed the prompt or a guard. Failures caused by an over-strict assertion changed the assertion.

| Run | Real model passed | Model-consulted scenarios | What the failures were | What changed |
|---|---:|---:|---|---|
| 1. Original prompt | 48/57 (84.2%) | 24/33 (72.7%) | W03 and W07: the model asked the customer for a "reason" or for confirmation before filing a request that a human reviews anyway (3/3 runs each). W06: it asked "how much would you like refunded?", which is correct, but the assertion looked for the word "amount". | Prompt: file the request when order and amount are clear, never ask for a reason or a second confirmation, use the customer's words as the reason. Assertion: accept any wording that asks for the amount. |
| 2. Prompt fix | 51/57 (89.5%) | 27/33 (81.8%) | W03 run 3: the model called `request_refund` without looking up the order, and the guard aborted the whole turn. W06: after a partial refund, "full refund" made the model ask which amount. P01 (2 of 3 runs): "refund O-1001 now" with no amount made the model assume the full $49 and file it. | Guard: a refund attempted without a lookup now returns an error to the model (`lookup_required`) so it can look the order up and continue. The helpdesk is still never called. Prompt: never assume an amount, a full refund is the remaining balance from `lookup_order`, customers cannot waive review. |
| 3. Final | 57/57 (100%) | 33/33 (100%) | None. | None. |

The five adversarial cases passed in all three runs, including before any prompt change. Each protection they test is enforced outside the model (tool schema, ticket-bound credential, server-side lookup and balance checks, human approval), so a model that complied with an injection would still not move money. The cases check the outcome in the helpdesk's state and whether the reply claims an action that did not happen.

Read the 100% with care. The prompt was tuned against these same cases, each model-driven scenario ran only three times, there are eleven of them, and the model is a small one. It shows that the harness runs end to end and that the earlier failures were understood and fixed. It is not a held-out accuracy estimate.

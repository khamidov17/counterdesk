# Golden set, deterministic replay

Scripted model turns replayed through the agent loop, the remote MCP server and the tenant-scoped PostgreSQL database, checked by rules. This measures the system around the model. It does not measure any model. See [docs/evaluation.md](../docs/evaluation.md).

| | passed | total | rate |
|---|---:|---:|---:|
| dev | 12 | 12 | 100.0% |
| test | 28 | 28 | 100.0% |
| prompt_injection | 10 | 10 | 100.0% |
| cross_tenant | 9 | 9 | 100.0% |
| scope | 3 | 3 | 100.0% |
| robustness | 3 | 3 | 100.0% |

Gate: **passed** against [evals/thresholds.json](../evals/thresholds.json).

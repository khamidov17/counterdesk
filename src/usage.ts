import type { Db } from './db.ts';
import { priceTable } from './model-prices.ts';

export interface TurnUsage {
  tenantId: string;
  ticketId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Estimated USD: the provider's reported cost, or tokens times config/model-prices.json. */
  costUsd: number;
  traceId?: string;
}

export interface TenantUsage {
  tenantId: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  models: { model: string; turns: number; inputTokens: number; outputTokens: number; costUsd: number }[];
}

/** Per-tenant model usage in PostgreSQL, written and read through the cd_usage role only. */
export function createUsageStore(db: Db) {
  return {
    async record(usage: TurnUsage, at = Date.now()) {
      await db.tx('usage', usage.tenantId, (c) =>
        c.query(
          'INSERT INTO usage_events(tenant_id,at,ticket,model,input_tokens,output_tokens,cost_usd,trace_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
          [
            usage.tenantId,
            at,
            usage.ticketId,
            usage.model,
            usage.inputTokens,
            usage.outputTokens,
            usage.costUsd.toFixed(8),
            usage.traceId ?? null,
          ],
        ),
      );
    },
    /** Totals for every tenant. The report policy of cd_usage allows reading across tenants. */
    async totals(): Promise<{ tenants: TenantUsage[]; estimate: { source: string; asOf: string } }> {
      const { rows } = await db.tx('usage', undefined, (c) =>
        c.query(
          `SELECT tenant_id, model, count(*)::int AS turns, sum(input_tokens)::bigint AS input_tokens,
                  sum(output_tokens)::bigint AS output_tokens, sum(cost_usd) AS cost_usd
           FROM usage_events GROUP BY tenant_id, model ORDER BY tenant_id, model`,
        ),
      );
      const byTenant = new Map<string, TenantUsage>();
      for (const row of rows) {
        const tenant = byTenant.get(row.tenant_id) ?? {
          tenantId: row.tenant_id as string,
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          models: [],
        };
        const model = {
          model: row.model as string,
          turns: row.turns as number,
          inputTokens: Number(row.input_tokens),
          outputTokens: Number(row.output_tokens),
          costUsd: Number(row.cost_usd),
        };
        tenant.models.push(model);
        tenant.turns += model.turns;
        tenant.inputTokens += model.inputTokens;
        tenant.outputTokens += model.outputTokens;
        tenant.costUsd += model.costUsd;
        byTenant.set(tenant.tenantId, tenant);
      }
      return {
        tenants: [...byTenant.values()],
        estimate: { source: priceTable.source, asOf: priceTable.asOf },
      };
    },
  };
}

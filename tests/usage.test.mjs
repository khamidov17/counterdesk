import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { anthropicProvider, openAIProvider } from '../src/agent-providers.ts';
import { estimateCostUsd, loadPriceTable, priceFor, priceTable } from '../src/model-prices.ts';
import { createUsageStore } from '../src/usage.ts';
import { createTestDatabase } from './helpers.mjs';

test('the price table states its source and date, and the providers take their default rates from it', () => {
  assert.match(priceTable.asOf, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(priceTable.source, /not been re-checked/);
  const haiku = anthropicProvider({ apiKey: 'k' });
  assert.equal(haiku.name, 'claude-haiku-4-5');
  assert.deepEqual([haiku.inputUsdPerMillion, haiku.outputUsdPerMillion], [1, 5]);
  const mini = openAIProvider({ apiKey: 'k' });
  assert.deepEqual([mini.inputUsdPerMillion, mini.outputUsdPerMillion], [0.4, 1.6]);
  // A model with no entry must be priced explicitly: no silent guess.
  assert.throws(() => anthropicProvider({ apiKey: 'k', model: 'unlisted-model' }), /token rates/);
  assert.equal(
    anthropicProvider({ apiKey: 'k', model: 'unlisted-model', inputUsdPerMillion: 2, outputUsdPerMillion: 3 })
      .outputUsdPerMillion,
    3,
  );
  assert.equal(priceFor('constructor'), undefined);
  assert.equal(estimateCostUsd(priceFor('claude-haiku-4-5'), 131_554, 8_611).toFixed(5), '0.17461');
});

test('a malformed price table is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prices-'));
  try {
    const file = join(dir, 'prices.json');
    writeFileSync(
      file,
      JSON.stringify({
        asOf: '2026-01-01',
        source: 's',
        models: { m: { inputPerMillion: -1, outputPerMillion: 1 } },
      }),
    );
    assert.throws(() => loadPriceTable(file), /Invalid price/);
    writeFileSync(file, JSON.stringify({ models: {} }));
    assert.throws(() => loadPriceTable(file), /asOf, source/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('usage is totalled per tenant and model, and the usage role reaches nothing else', async () => {
  const database = await createTestDatabase();
  const db = database.open();
  try {
    const usage = createUsageStore(db);
    const turn = (tenantId, model, inputTokens, outputTokens, costUsd) => ({
      tenantId,
      ticketId: tenantId === 'acme' ? 'T-1001' : 'T-2001',
      model,
      inputTokens,
      outputTokens,
      costUsd,
    });
    await usage.record(turn('acme', 'claude-haiku-4-5', 1000, 200, 0.002));
    await usage.record(turn('acme', 'claude-haiku-4-5', 500, 100, 0.001));
    await usage.record(turn('globex', 'gpt-4.1-mini', 4000, 300, 0.00208));
    const { tenants, estimate } = await usage.totals();
    assert.deepEqual(
      tenants.map((t) => [t.tenantId, t.turns, t.inputTokens, t.outputTokens, Number(t.costUsd.toFixed(5))]),
      [
        ['acme', 2, 1500, 300, 0.003],
        ['globex', 1, 4000, 300, 0.00208],
      ],
    );
    assert.equal(estimate.asOf, priceTable.asOf);
    // Writes are tenant-checked like every other table.
    await assert.rejects(
      db.tx('usage', 'acme', (c) =>
        c.query(
          "INSERT INTO usage_events(tenant_id,at,ticket,model,input_tokens,output_tokens,cost_usd) VALUES ('globex',0,'T-2001','m',1,1,0)",
        ),
      ),
      { code: '42501' },
    );
    // The usage role can read nothing but its own table, and cannot change history.
    for (const sql of [
      'SELECT * FROM tickets',
      'SELECT * FROM ledger_entries',
      'UPDATE usage_events SET cost_usd = 0',
      'DELETE FROM usage_events',
    ])
      await assert.rejects(
        db.tx('usage', undefined, (c) => c.query(sql)),
        { code: '42501' },
        sql,
      );
    // Other roles cannot see usage at all.
    await assert.rejects(
      db.tx('ticket', 'acme', (c) => c.query('SELECT * FROM usage_events')),
      { code: '42501' },
    );
  } finally {
    await db.close();
    await database.drop();
  }
});

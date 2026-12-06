import { readFileSync } from 'node:fs';

export interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
}
export interface PriceTable {
  asOf: string;
  source: string;
  models: Record<string, ModelPrice>;
}

/** Loads config/model-prices.json. Costs derived from it are estimates, labeled with its source and date. */
export function loadPriceTable(
  file: URL | string = new URL('../config/model-prices.json', import.meta.url),
): PriceTable {
  const table = JSON.parse(readFileSync(file, 'utf8')) as PriceTable;
  if (!table.asOf || !table.source || typeof table.models !== 'object')
    throw new Error('Price table needs asOf, source and models');
  for (const [model, price] of Object.entries(table.models))
    if (![price.inputPerMillion, price.outputPerMillion].every((n) => Number.isFinite(n) && n >= 0))
      throw new Error('Invalid price for ' + model);
  return table;
}

export const priceTable = loadPriceTable();

export function priceFor(model: string, table: PriceTable = priceTable): ModelPrice | undefined {
  return Object.hasOwn(table.models, model) ? table.models[model] : undefined;
}

export function estimateCostUsd(price: ModelPrice, inputTokens: number, outputTokens: number): number {
  return (inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion) / 1e6;
}

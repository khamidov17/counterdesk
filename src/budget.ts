export interface BudgetLedger {
  get(id: string): number | undefined;
  set(id: string, amount: number): unknown;
}

export type BudgetAction = { action: 'reset' } | { action: 'topup'; amountUsd: number };

/** Largest single top-up a reviewer can grant. */
export const MAX_TOPUP_USD = 10;

export function parseBudgetAction(body: Record<string, unknown>): BudgetAction | undefined {
  if (body.action === 'reset' && Object.keys(body).length === 2) return { action: 'reset' };
  const amount = body.amountUsd;
  if (
    body.action === 'topup' &&
    Object.keys(body).length === 3 &&
    typeof amount === 'number' &&
    Number.isFinite(amount) &&
    amount > 0 &&
    amount <= MAX_TOPUP_USD
  )
    return { action: 'topup', amountUsd: amount };
  return undefined;
}

/** Lowers the recorded spend for a conversation, which raises its remaining budget. Returns the new spend. */
export function adjustBudget(ledger: BudgetLedger, id: string, change: BudgetAction): number {
  const spent = ledger.get(id) ?? 0;
  const next = change.action === 'reset' ? 0 : Math.max(0, spent - change.amountUsd);
  ledger.set(id, next);
  return next;
}

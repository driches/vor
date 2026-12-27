import { calculateTotal, type LineItem } from '../lib/pricing.js';

export function buildCheckoutSummary(items: readonly LineItem[]): { dueCents: number } {
  const { total } = calculateTotal(items);
  return { dueCents: total };
}

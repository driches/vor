import { parseDiscountRate } from '../pricing/discount.js';

export function computeInvoiceTotalCents(subtotalCents: number, discountPct: string): number {
  const rate = parseDiscountRate(discountPct);
  return Math.round(subtotalCents * (1 - rate));
}

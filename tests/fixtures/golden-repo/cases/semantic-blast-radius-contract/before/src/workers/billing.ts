import { calculateTotal, type LineItem } from '../lib/pricing.js';

export function computeInvoiceAmount(items: readonly LineItem[]): number {
  const { subtotal, total } = calculateTotal(items);
  return Math.max(subtotal, total);
}

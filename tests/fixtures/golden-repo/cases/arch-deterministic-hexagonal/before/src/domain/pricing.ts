// PLANT_ANCHOR: arch-forbidden-orm
export function applyBulkDiscount(totalCents: number): number {
  return Math.round(totalCents * 0.9);
}

export interface InventoryDb {
  query(sql: string, params: readonly unknown[]): Promise<{ rows: Array<{ available: number }> }>;
}

export async function reserveUnitsAtomic(
  db: InventoryDb,
  sku: string,
  qty: number,
): Promise<boolean> {
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new Error('Quantity must be a positive integer');
  }
  // PLANT_ANCHOR: safe-atomic-update
}

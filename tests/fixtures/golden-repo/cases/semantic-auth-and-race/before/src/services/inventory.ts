export interface InventoryStore {
  getAvailable(sku: string): Promise<number>;
  setAvailable(sku: string, next: number): Promise<void>;
}

export async function reserveUnits(
  store: InventoryStore,
  sku: string,
  qty: number,
): Promise<boolean> {
  // PLANT_ANCHOR: toctou-race
  return false;
}

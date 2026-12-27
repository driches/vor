// PLANT_ANCHOR: clean-helper
export function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

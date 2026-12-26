const ALLOWED_SORT_COLUMNS = new Map<string, string>([
  ['createdAt', 'created_at'],
  ['totalCents', 'total_cents'],
  ['status', 'status'],
]);

export interface QueryExecutor {
  query(sql: string, params: readonly unknown[]): Promise<{ rows: unknown[] }>;
}

export async function listOrders(
  db: QueryExecutor,
  tenantId: string,
  sortBy: string,
  limit: number,
): Promise<unknown[]> {
  const column = ALLOWED_SORT_COLUMNS.get(sortBy) ?? 'created_at';
  const boundedLimit = Math.min(Math.max(Math.trunc(limit), 1), 100);
  // PLANT_ANCHOR: safe-dynamic-sql
}

declare const db: {
  query(sql: string, params: readonly unknown[]): Promise<unknown[]>;
};

export async function listInvoicesForAccount(accountId: string): Promise<unknown[]> {
  // PLANT_ANCHOR: sql-query-standard
}

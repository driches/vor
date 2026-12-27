import { requireActiveSession } from '../auth/session-guard.js';

export interface ExportRequest {
  token: string;
  tenantId: string;
}

export async function handleAdminExport(
  req: ExportRequest,
  lookup: (tok: string) => Promise<{ userId: string; tenantId: string; revoked: boolean } | null>,
  exportTenantRecords: (tenantId: string) => Promise<string[]>,
): Promise<{ status: number; rows?: string[] }> {
  await requireActiveSession(req.token, lookup);
  const rows = await exportTenantRecords(req.tenantId);
  return { status: 200, rows };
}

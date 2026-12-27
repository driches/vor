export interface Invoice {
  id: string;
  ownerId: string;
  totalCents: number;
}

export interface AuthedRequest {
  params: { id: string };
  user: { id: string };
}

export async function getInvoiceHandler(
  req: AuthedRequest,
  loadInvoice: (id: string) => Promise<Invoice | null>,
): Promise<{ status: number; body: unknown }> {
  const invoice = await loadInvoice(req.params.id);
  // PLANT_ANCHOR: idor-check
  return { status: 200, body: invoice };
}

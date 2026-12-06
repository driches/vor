import type { OrderRepo } from '../../ports/out/order-repo.js';

export async function handleGetOrder(
  req: { orderId: string; requestId: string },
  repo: OrderRepo,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const order = await repo.findById(req.orderId);
  if (!order) {
    // PLANT_ANCHOR: compliant-error-envelope
  }
  return { status: 200, body: { data: order, error: null } };
}

export interface HttpOrderRequest {
  orderId: string;
  tier: string;
  totalCents: number;
  creditLimitCents: number;
}

export interface PlaceOrderUseCase {
  execute(orderId: string, finalCents: number): Promise<void>;
}

export async function handleCreateOrder(
  req: HttpOrderRequest,
  useCase: PlaceOrderUseCase,
): Promise<{ status: number }> {
  // PLANT_ANCHOR: controller-business-logic
  await useCase.execute(req.orderId, req.totalCents);
  return { status: 201 };
}

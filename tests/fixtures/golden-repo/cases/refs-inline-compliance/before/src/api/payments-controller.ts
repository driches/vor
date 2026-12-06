export interface ChargeRequest {
  amountCents: number;
  cardToken: string;
  idempotencyKey?: string;
}

declare function chargeCardWithoutKey(token: string, amountCents: number): Promise<string>;

export async function handleChargePayment(req: ChargeRequest): Promise<{
  status: number;
  body: Record<string, unknown>;
}> {
  if (req.amountCents <= 0) {
    // PLANT_ANCHOR: error-envelope-violation
  }
  const chargeId =
    // PLANT_ANCHOR: idempotency-violation
  // PLANT_ANCHOR: compliant-sibling
}

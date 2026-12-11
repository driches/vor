export interface ChargeInput {
  orderId: string;
  amountCents: number;
}

export async function submitCharge(input: ChargeInput): Promise<Response> {
  // PLANT_ANCHOR: missing-idempotency
}

export async function postWithRetry(url: string, init: RequestInit): Promise<Response> {
  // PLANT_ANCHOR: bad-retry-loop
  throw new Error('Request failed after retries');
}

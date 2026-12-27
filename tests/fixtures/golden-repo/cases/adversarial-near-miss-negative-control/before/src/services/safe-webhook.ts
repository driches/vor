export interface WebhookResponse {
  status: number;
  body: { error?: string; ok?: boolean };
}

export async function handleVerifiedWebhook(
  payload: string,
  signature: string,
  verifySignature: (body: string, sig: string) => void,
  processEvent: (body: string) => Promise<void>,
  logWarn: (message: string, meta: Record<string, unknown>) => void,
): Promise<WebhookResponse> {
  // PLANT_ANCHOR: safe-webhook-catch
  await processEvent(payload);
  return { status: 200, body: { ok: true } };
}

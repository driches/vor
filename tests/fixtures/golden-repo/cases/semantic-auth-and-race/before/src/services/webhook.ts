export async function handleWebhook(
  payload: string,
  signature: string,
  verifySignature: (p: string, s: string) => Promise<void>,
  processEvent: (p: string) => Promise<void>,
): Promise<{ status: number }> {
  // PLANT_ANCHOR: swallowed-webhook-error
  await verifySignature(payload, signature);
  await processEvent(payload);
  return { status: 200 };
}

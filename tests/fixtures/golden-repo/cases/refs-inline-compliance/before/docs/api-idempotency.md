# API Idempotency Standard (`api-idempotency`)

All mutating payment and billing endpoints MUST require a non-empty `Idempotency-Key`
header and pass it down to `chargeCardWithKey(token, amountCents, idempotencyKey)` so
client retries never double-charge customers.

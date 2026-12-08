# Payments Idempotency Standard (ADR-PAY-101)

- Rule ADR-PAY-101: Every external payment charge request MUST pass an explicit `Idempotency-Key` header derived from the immutable order/charge attempt ID.

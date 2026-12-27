# Outbound HTTP Retry Policy (ADR-RETRY-202)

- Rule ADR-RETRY-202: Outbound payment gateway HTTP calls MUST use bounded exponential backoff with randomized jitter and an explicit per-request timeout; never retry blindly in a tight zero-delay `for` loop.

# ADR-001: Standard Error Envelope

All HTTP API error responses MUST return the canonical envelope shape:
`{ error: { code: string, message: string, requestId: string } }`.
Never return flat `{ error: "string" }` or ad-hoc `{ message: "..." }` payloads.

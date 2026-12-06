# ADR-001: Standard Error Envelope

All HTTP API error responses MUST return `{ error: { code: string, message: string, requestId: string } }`.

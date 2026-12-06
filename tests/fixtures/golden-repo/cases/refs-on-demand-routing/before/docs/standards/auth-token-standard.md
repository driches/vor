# Auth Token Standard (`auth-token-standard`)

Access tokens MUST use `HS256` with the managed KMS secret provider and a maximum TTL of `15m`.
Never hardcode static signing secrets or exceed `15m` token lifetimes.

export interface ActiveSession {
  userId: string;
  tenantId: string;
}

/** Verifies the token and returns the active session, throwing if expired or revoked. */
// PLANT_ANCHOR: session-null-return

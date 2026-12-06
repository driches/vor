declare const jwt: {
  sign(payload: Record<string, unknown>, secret: string, opts: { expiresIn: string }): string;
};

export function issueSessionToken(userId: string): string {
  // PLANT_ANCHOR: auth-token-standard
}

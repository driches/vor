export class StripeGateway {
  charge(amountCents: number): string {
    return `charged:${amountCents}`;
  }
}

export interface Order {
  readonly id: string;
  readonly totalCents: number;
}

export function applyOrderDiscount(order: Order, discountCents: number): Order {
  // PLANT_ANCHOR: compliant-domain-method
}

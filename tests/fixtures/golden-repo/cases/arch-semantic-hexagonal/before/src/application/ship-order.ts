export interface OrderRecord {
  id: string;
  status: 'PENDING' | 'PAID' | 'SHIPPED';
  shippedAt?: Date;
}

export function shipOrderUseCase(order: OrderRecord): OrderRecord {
  if (order.status !== 'PAID') {
    throw new Error('Only paid orders can be shipped');
  }
  // PLANT_ANCHOR: anemic-aggregate-mutation
  return order;
}

import type { Order } from '../../domain/order.js';

export interface OrderRepo {
  findById(id: string): Promise<Order | null>;
}

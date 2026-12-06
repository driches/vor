import type { OrderOrmEntity } from '../../adapters/out/order-orm-entity.js';

export interface OrderRepository {
  findById(id: string): Promise<OrderOrmEntity | null>;
  // PLANT_ANCHOR: orm-entity-in-port
}

export class SqlOrderRepo {
  findById(id: string): { id: string } | null {
    return id ? { id } : null;
  }
}

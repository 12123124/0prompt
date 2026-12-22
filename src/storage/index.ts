/** Storage is a small document store so every backend shares one contract. */
export interface Row { kind: string; id: string; ref: string; at: string; data: any }
export interface Storage {
  name: string;
  migrate(): Promise<void>;
  put(kind: string, id: string, data: unknown, ref?: string, at?: string): Promise<void>;
  get<T>(kind: string, id: string): Promise<T | undefined>;
  list<T>(kind: string, ref?: string): Promise<T[]>;
  delete(kind: string, id: string): Promise<void>;
  /** Atomic task lease acquisition; returns the updated row only when the lease was acquired. */
  claim(kind: string, id: string, lease: { workerId: string; leaseUntil: string; at: string }): Promise<any | undefined>;
  /** Atomically reserve request budget across concurrent processes. */
  consumeRequestBudget(engagementId: string, amount: number, limit: number, at: string): Promise<{ used: number } | undefined>;
  dump(): Promise<Row[]>;
  ping(): Promise<number>;
  close(): Promise<void>;
}
export const SCHEMA_VERSION = 2;

/** Copy rows; existing rows in the destination with the same key are overwritten. */
export async function copy(from: Storage, to: Storage) {
  const rows = await from.dump();
  for (const r of rows) await to.put(r.kind, r.id, r.data, r.ref, r.at);
  return rows.length;
}

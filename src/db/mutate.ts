import type { RowOf, SyncTable } from "../../shared/schema";
import { reconcile } from "../sync/pending";
import { db as defaultDb, versionOf, withVersion, withoutVersion, type OutboxEntry, type TravelDB } from "./db";
import { newId } from "./ids";

export type Draft<T extends SyncTable> = Omit<RowOf<T>, "updated_at" | "deleted"> & { deleted?: 0 | 1 };
export type DraftChange = { [T in SyncTable]: { table: T; row: Draft<T> } }[SyncTable];

type Listener = () => void;
const listeners = new Set<Listener>();

/** Notified after every local write, so the sync engine can schedule an upload. */
export function onLocalWrite(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Writes rows locally and queues them for upload in one transaction. updated_at is always
 * strictly greater than the previous local value, even if the device clock went backwards,
 * so a later local edit can never lose to an earlier one from the same device.
 */
export async function writeRows(changes: DraftChange[], database: TravelDB = defaultDb): Promise<void> {
  if (changes.length === 0) return;
  const tables = [...new Set(changes.map((c) => c.table))].map((t) => database.syncTable(t));
  const op = newId();
  await database.transaction("rw", [...tables, database.outbox, database.deletions], async () => {
    const now = Date.now();
    for (const { table, row } of changes) {
      const store = database.syncTable(table);
      const previous = await store.get(row.id);
      const stamped = withoutVersion({
        ...row,
        deleted: row.deleted ?? 0,
        updated_at: Math.max(now, (previous?.updated_at ?? 0) + 1),
      });
      await store.put(withVersion(stamped, versionOf(previous)));
      if (stamped.deleted === 1 && previous?.deleted !== 1) await database.deletions.put({ table, id: row.id, op });
      const pending = await database.outbox.get([table, row.id]);
      // A row with no queued edit holds exactly what the cloud last confirmed, so it is the edit's base.
      const entry: OutboxEntry = pending
        ? { ...pending, row: stamped, queued_at: now, op }
        : {
            table,
            id: row.id,
            row: stamped,
            queued_at: now,
            base: previous ? withoutVersion(previous) : null,
            base_version: versionOf(previous),
            op,
            conflict: null,
          };
      if (entry.conflict) await reconcile(database, entry, entry.conflict.cloud);
      else await database.outbox.put(entry);
    }
  });
  notifyLocalWrite();
}

export function notifyLocalWrite(): void {
  for (const listener of listeners) listener();
}

export async function updateRow<T extends SyncTable>(
  table: T,
  id: string,
  patch: Partial<Draft<T>>,
  database: TravelDB = defaultDb,
): Promise<void> {
  const current = await database.syncTable(table).get(id);
  if (!current) throw new Error(`${table}/${id} not found`);
  await writeRows([{ table, row: { ...current, ...patch } } as DraftChange], database);
}

export async function softDelete(table: SyncTable, ids: string[], database: TravelDB = defaultDb): Promise<void> {
  const rows = await database.syncTable(table).bulkGet(ids);
  await writeRows(
    rows.filter((r) => r !== undefined).map((row) => ({ table, row: { ...row, deleted: 1 } }) as DraftChange),
    database,
  );
}

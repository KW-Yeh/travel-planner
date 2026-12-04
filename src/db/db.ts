import { ATTACHMENT_CACHE } from "../../shared/cache";
import Dexie, { type EntityTable, type Table } from "dexie";
import type { AnyRow, Attachment, Day, Leg, Reservation, Stop, SyncTable, Trip, Versioned } from "../../shared/schema";
import type { ConflictGroup } from "../sync/merge";

/** The cloud row an edit could not be merged with, and the groups the user has to decide. */
export type PendingConflict = { cloud: Versioned<AnyRow>; groups: ConflictGroup[] };

/**
 * A local edit waiting for upload. `base` is the cloud row it started from (null for a new row, or an
 * edit queued before this app version); `op` is shared by every row written by one action.
 */
export type OutboxEntry = {
  table: SyncTable;
  id: string;
  row: AnyRow;
  queued_at: number;
  base: AnyRow | null;
  base_version: number | null;
  op: string;
  conflict: PendingConflict | null;
};
/** Which local action deleted a row, so keeping one row of a cascade can bring back the rest. */
export type DeletionEntry = { table: SyncTable; id: string; op: string };
export type MetaEntry = { key: string; value: unknown };
/** Attachment file contents, kept locally so they open offline. */
export type BlobEntry = { id: string; blob: Blob };

export class TravelDB extends Dexie {
  declare trips: EntityTable<Trip, "id">;
  declare days: EntityTable<Day, "id">;
  declare stops: EntityTable<Stop, "id">;
  declare legs: EntityTable<Leg, "id">;
  declare reservations: EntityTable<Reservation, "id">;
  declare attachments: EntityTable<Attachment, "id">;
  declare outbox: Table<OutboxEntry, [SyncTable, string]>;
  declare meta: EntityTable<MetaEntry, "key">;
  declare blobs: EntityTable<BlobEntry, "id">;
  declare deletions: Table<DeletionEntry, [SyncTable, string]>;

  constructor(name = "travel-planner") {
    super(name);
    this.version(1).stores({
      trips: "id, start_date",
      days: "id, trip_id, [trip_id+date]",
      stops: "id, trip_id, day_id, [day_id+position]",
      legs: "id, trip_id, [from_stop_id+to_stop_id]",
      reservations: "id, trip_id, stop_id",
      attachments: "id, reservation_id",
      outbox: "[table+id], queued_at",
      meta: "key",
    });
    this.version(2).stores({ blobs: "id" });
    this.version(3)
      .stores({})
      .upgrade((tx) =>
        tx
          .table("legs")
          .toCollection()
          .modify((leg: { note?: string | null }) => {
            leg.note ??= null;
          }),
      );
    this.version(4)
      .stores({ deletions: "[table+id], op" })
      .upgrade(async (tx) => {
        for (const table of SYNC_STORES) {
          await tx
            .table(table)
            .toCollection()
            .modify((row: { version?: number | null }) => {
              row.version ??= null;
            });
        }
        await tx
          .table("outbox")
          .toCollection()
          .modify((entry: Partial<OutboxEntry> & { table: string; id: string }) => {
            entry.base ??= null;
            entry.base_version ??= null;
            entry.op ??= `legacy:${entry.table}/${entry.id}`;
            entry.conflict ??= null;
          });
        // Rows synced before this version have no cloud version; pulling everything again fills it in.
        await tx.table("meta").put({ key: SYNC_CURSOR_KEY, value: 0 });
      });
  }

  syncTable(table: SyncTable): Table<AnyRow, string> {
    return this.table(table);
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    return (await this.meta.get(key))?.value as T | undefined;
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    await this.meta.put({ key, value });
  }
}

export const SYNC_CURSOR_KEY = "syncCursor";

/** The cloud version a local row was last synced at; null for rows the server has not confirmed. */
export function versionOf(row: AnyRow | undefined): number | null {
  return (row as { version?: number | null } | undefined)?.version ?? null;
}

export function withVersion(row: AnyRow, version: number | null): AnyRow {
  const copy: AnyRow & { version: number | null } = { ...row, version };
  return copy;
}

export function withoutVersion(row: AnyRow): AnyRow {
  const copy = { ...row } as AnyRow & { version?: unknown };
  delete copy.version;
  return copy;
}

export const SYNC_STORES = ["trips", "days", "stops", "legs", "reservations", "attachments"] as const satisfies readonly SyncTable[];

export const db = new TravelDB();

/** Removes every local row, queued change and sync cursor (logout, or a different account signed in). */
export async function clearLocalData(database: TravelDB = db): Promise<void> {
  await database.transaction("rw", database.tables, async () => {
    await Promise.all(database.tables.map((t) => t.clear()));
  });
  // Downloaded tickets belong to the signed-in account as much as the trips do.
  if (typeof caches !== "undefined") await caches.delete(ATTACHMENT_CACHE);
}

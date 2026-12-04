import { useLiveQuery } from "dexie-react-hooks";
import type { AnyRow, SyncTable } from "../../shared/schema";
import { db as defaultDb, SYNC_STORES, withVersion, withoutVersion, type OutboxEntry, type TravelDB } from "../db/db";
import { notifyLocalWrite, writeRows, type DraftChange } from "../db/mutate";
import { applyChoices, mergeRow, sameContent, type Choice } from "./merge";

export type Conflict = OutboxEntry & { conflict: NonNullable<OutboxEntry["conflict"]> };

export type RowRef = { table: SyncTable; row: AnyRow };

function isConflict(entry: OutboxEntry): entry is Conflict {
  return entry.conflict !== null;
}

export function listConflicts(database: TravelDB = defaultDb): Promise<Conflict[]> {
  return database.outbox.filter(isConflict).toArray() as Promise<Conflict[]>;
}

export function useConflicts(): Conflict[] | undefined {
  return useLiveQuery(() => listConflicts(), []);
}

/** The rows a kept row cannot live without (spec: attachment → booking → stop → trip, leg → both stops, day → trip). */
function parentsOf(table: SyncTable, row: AnyRow): { table: SyncTable; id: string }[] {
  const r = row as Record<string, unknown>;
  const ref = (t: SyncTable, key: string) => (typeof r[key] === "string" ? [{ table: t, id: r[key] }] : []);
  switch (table) {
    case "attachments":
      return ref("reservations", "reservation_id");
    case "reservations":
      return ref("stops", "stop_id");
    case "legs":
      return [...ref("stops", "from_stop_id"), ...ref("stops", "to_stop_id")];
    case "stops":
    case "days":
      return ref("trips", "trip_id");
    case "trips":
      return [];
  }
}

/**
 * Rows to bring back when the user keeps `row` of `entry`: rows this device deleted in the same action
 * (only when this device was the one deleting), and any deleted parent of a revived row.
 */
export async function rowsToRevive(entry: OutboxEntry, row: AnyRow, database: TravelDB = defaultDb): Promise<RowRef[]> {
  if (row.deleted === 1) return [];
  const found = new Map<string, RowRef>();
  const queue: RowRef[] = [{ table: entry.table, row }];

  if (entry.row.deleted === 1) {
    const deletion = await database.deletions.get([entry.table, entry.id]);
    if (deletion) {
      for (const sibling of await database.deletions.where("op").equals(deletion.op).toArray()) {
        const current = await database.syncTable(sibling.table).get(sibling.id);
        if (current?.deleted === 1 && !(sibling.table === entry.table && sibling.id === entry.id)) {
          found.set(`${sibling.table}/${sibling.id}`, { table: sibling.table, row: current });
          queue.push({ table: sibling.table, row: current });
        }
      }
    }
  }

  while (queue.length > 0) {
    const next = queue.shift();
    if (!next) break;
    for (const parent of parentsOf(next.table, next.row)) {
      const k = `${parent.table}/${parent.id}`;
      if (found.has(k)) continue;
      const current = await database.syncTable(parent.table).get(parent.id);
      if (current?.deleted !== 1) continue;
      const ref = { table: parent.table, row: current };
      found.set(k, ref);
      queue.push(ref);
    }
  }
  return [...found.values()];
}

/** The row the user's choices produce, for previewing the outcome before it is applied. */
export function chosenRow(entry: Conflict, choices: Readonly<Record<string, Choice>>): AnyRow {
  const cloud = withoutVersion(entry.conflict.cloud);
  const { row } = mergeRow(entry.table, entry.base, entry.row, cloud);
  return applyChoices(row, entry.row, cloud, entry.conflict.groups, choices);
}

/**
 * Applies the user's choice for every conflicting group of one row. The result is based on the cloud row
 * the conflict was found against; if the cloud moved on since, the next push merges again.
 */
export async function resolveConflict(
  table: SyncTable,
  id: string,
  choices: Readonly<Record<string, Choice>>,
  database: TravelDB = defaultDb,
): Promise<void> {
  const stores = SYNC_STORES.map((t) => database.syncTable(t));
  await database.transaction("rw", [...stores, database.outbox, database.deletions], async () => {
    const entry = await database.outbox.get([table, id]);
    if (!entry || !isConflict(entry)) return;
    const { cloud } = entry.conflict;
    const cloudRow = withoutVersion(cloud);
    const chosen = chosenRow(entry, choices);
    const revive = await rowsToRevive(entry, chosen, database);
    const store = database.syncTable(table);

    if (sameContent(table, chosen, cloudRow)) {
      await store.put(cloud);
      await database.outbox.delete([table, id]);
    } else {
      const row = { ...chosen, updated_at: Math.max(Date.now(), entry.row.updated_at + 1, cloud.updated_at + 1) };
      await store.put(withVersion(row, cloud.version));
      await database.outbox.put({ ...entry, row, base: cloudRow, base_version: cloud.version, conflict: null });
    }
    if (revive.length > 0) {
      await writeRows(revive.map(({ table: t, row }) => ({ table: t, row: { ...row, deleted: 0 } }) as DraftChange), database);
    }
  });
  notifyLocalWrite();
}

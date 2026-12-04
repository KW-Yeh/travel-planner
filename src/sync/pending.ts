import type { AnyRow, Versioned } from "../../shared/schema";
import { versionOf, withVersion, withoutVersion, type OutboxEntry, type TravelDB } from "../db/db";
import { mergeRow, sameContent } from "./merge";

/**
 * Brings a pending local edit up to date with a newer cloud row; run inside a transaction covering the
 * entry's table and the outbox. On conflict the queued edit is left as this device wrote it, so a later
 * cloud row is merged against what this device actually changed rather than against an earlier merge.
 */
export async function reconcile(database: TravelDB, entry: OutboxEntry, cloud: Versioned<AnyRow>): Promise<void> {
  const store = database.syncTable(entry.table);
  const cloudRow = withoutVersion(cloud);
  const { row, conflicts } = mergeRow(entry.table, entry.base, entry.row, cloudRow);

  if (conflicts.length > 0) {
    const current = await store.get(entry.id);
    await store.put(withVersion(row, versionOf(current)));
    await database.outbox.put({ ...entry, conflict: { cloud, groups: conflicts } });
    return;
  }
  if (sameContent(entry.table, row, cloudRow)) {
    await store.put(cloud);
    await database.outbox.delete([entry.table, entry.id]);
    return;
  }
  const merged = { ...row, updated_at: Math.max(Date.now(), entry.row.updated_at + 1, cloud.updated_at + 1) };
  await store.put(withVersion(merged, cloud.version));
  await database.outbox.put({ ...entry, row: merged, base: cloudRow, base_version: cloud.version, conflict: null });
}

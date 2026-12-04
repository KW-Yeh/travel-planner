import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, describe, expect, it } from "vitest";
import type { Trip } from "../../shared/schema";
import { SyncEngine, type SyncTransport } from "../sync/engine";
import { SYNC_CURSOR_KEY, TravelDB, versionOf } from "./db";
import { newId } from "./ids";

const names: string[] = [];
afterEach(async () => {
  await Promise.all(names.splice(0).map((n) => Dexie.delete(n)));
});

/** The schema as app versions before three-way merge left it. */
async function seedVersion3(name: string, synced: Trip, edited: Trip): Promise<void> {
  const old = new Dexie(name);
  old.version(3).stores({
    trips: "id, start_date",
    days: "id, trip_id, [trip_id+date]",
    stops: "id, trip_id, day_id, [day_id+position]",
    legs: "id, trip_id, [from_stop_id+to_stop_id]",
    reservations: "id, trip_id, stop_id",
    attachments: "id, reservation_id",
    outbox: "[table+id], queued_at",
    meta: "key",
    blobs: "id",
  });
  await old.table("trips").bulkPut([synced, edited]);
  await old.table("outbox").put({ table: "trips", id: edited.id, row: edited, queued_at: 1 });
  await old.table("meta").put({ key: SYNC_CURSOR_KEY, value: 42 });
  old.close();
}

const trip = (name: string): Trip => ({
  id: newId(),
  name,
  start_date: null,
  end_date: null,
  party_size: 2,
  time_zone: "Asia/Tokyo",
  updated_at: 1,
  deleted: 0,
});

describe("database version 4", () => {
  it("adds versions, marks queued edits as having no base, and pulls everything again", async () => {
    const name = `migrate-${newId()}`;
    names.push(name);
    const synced = trip("已同步");
    const edited = trip("離線改過");
    await seedVersion3(name, synced, edited);

    const database = new TravelDB(name);
    await database.open();
    expect(versionOf(await database.trips.get(synced.id))).toBeNull();
    expect(await database.outbox.get(["trips", edited.id])).toMatchObject({
      row: edited,
      base: null,
      base_version: null,
      conflict: null,
      op: `legacy:trips/${edited.id}`,
    });
    expect(await database.getMeta(SYNC_CURSOR_KEY)).toBe(0);
    database.close();
  });

  it("turns a queued pre-upgrade edit that differs from the cloud into a conflict instead of overwriting (AC-7)", async () => {
    const name = `migrate-${newId()}`;
    names.push(name);
    const edited = trip("離線改過");
    await seedVersion3(name, trip("無關"), edited);
    const cloud = { ...edited, name: "雲端改過", version: 7 };

    const pushed: unknown[] = [];
    const transport: SyncTransport = {
      push: (changes) => {
        pushed.push(...changes);
        return Promise.resolve({ applied: [], stale: [{ table: "trips", row: cloud }], rejected: [] });
      },
      pull: () => Promise.resolve({ changes: [], cursor: 7, more: false }),
      upload: () => Promise.resolve(),
      download: () => Promise.reject(new Error("unused")),
    };
    const database = new TravelDB(name);
    await new SyncEngine(database, transport).syncNow();

    expect(pushed).toEqual([{ table: "trips", row: edited, base_version: null }]);
    const entry = await database.outbox.get(["trips", edited.id]);
    expect(entry?.conflict?.groups.map((g) => g.group)).toEqual(["name"]);
    expect((await database.trips.get(edited.id))?.name).toBe("離線改過");
    database.close();
  });
});

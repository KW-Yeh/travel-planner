import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { buildConflictView } from "../data/conflictView";
import { TravelDB } from "../db/db";
import { newId } from "../db/ids";
import { writeRows, type Draft } from "../db/mutate";
import { listConflicts, resolveConflict, rowsToRevive } from "./conflicts";
import { SyncEngine } from "./engine";
import { FakeServer } from "./fakeServer";

const databases: TravelDB[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((d) => d.delete()));
});

/** What older app versions did on deleting a stop: its bookings and their files went with it, in one action. */
async function oldAppDeleteStop(database: TravelDB, stopId: string) {
  const stop = await database.stops.get(stopId);
  if (!stop) throw new Error("fixture");
  const bookings = (await database.reservations.where("stop_id").equals(stopId).toArray()).filter((r) => r.deleted === 0);
  const files = (await database.attachments.where("reservation_id").anyOf(bookings.map((r) => r.id)).toArray()).filter((f) => f.deleted === 0);
  await writeRows(
    [
      { table: "stops", row: { ...stop, deleted: 1 } },
      ...bookings.map((row) => ({ table: "reservations" as const, row: { ...row, deleted: 1 as const } })),
      ...files.map((row) => ({ table: "attachments" as const, row: { ...row, deleted: 1 as const } })),
    ],
    database,
  );
  await database.blobs.bulkDelete(files.map((f) => f.id));
}

/** Two devices that have both synced one trip with one stop and its booking. */
async function twoDevices() {
  const server = new FakeServer();
  const a = new TravelDB(`conflicts-${newId()}`);
  const b = new TravelDB(`conflicts-${newId()}`);
  databases.push(a, b);
  const engineA = new SyncEngine(a, server);
  const engineB = new SyncEngine(b, server);
  const tripId = newId();
  const stop: Draft<"stops"> = {
    id: newId(),
    trip_id: tripId,
    day_id: null,
    position: "m",
    place_id: null,
    name: "清水寺",
    address: null,
    lat: null,
    lng: null,
    place_fetched_at: null,
    kind: "sight",
    arrival_mode: "auto",
    fixed_time: null,
    stay_minutes: 60,
    note: null,
  };
  const booking: Draft<"reservations"> = {
    id: newId(),
    trip_id: tripId,
    stop_id: stop.id,
    title: null,
    time: "10:00",
    party_size: 2,
    code: "OLD",
    url: null,
    status: "confirmed",
  };
  await writeRows(
    [
      {
        table: "trips",
        row: { id: tripId, name: "京都", start_date: null, end_date: null, party_size: 2, time_zone: "Asia/Tokyo" },
      },
      { table: "stops", row: stop },
      { table: "reservations", row: booking },
    ],
    a,
  );
  await engineA.syncNow();
  await engineB.syncNow();
  return { server, a, b, engineA, engineB, stop, booking };
}

async function conflictOnNote(local: string, cloud: string) {
  const env = await twoDevices();
  const { a, b, engineA, engineB, stop } = env;
  await writeRows([{ table: "stops", row: { ...stop, note: cloud } }], b);
  await engineB.syncNow();
  await writeRows([{ table: "stops", row: { ...stop, note: local } }], a);
  await engineA.syncNow();
  return env;
}

describe("resolving conflicts", () => {
  it("lists only rows waiting on the user", async () => {
    const { a } = await conflictOnNote("Y", "X");
    expect((await listConflicts(a)).map((c) => c.table)).toEqual(["stops"]);
  });

  it("uploads this device's value when chosen, and the other device receives it (AC-3)", async () => {
    const { server, a, b, engineA, engineB, stop } = await conflictOnNote("Y", "X");
    await resolveConflict("stops", stop.id, { note: "local" }, a);
    await engineA.syncNow();
    await engineB.syncNow();
    expect(server.row("stops", stop.id).note).toBe("Y");
    expect((await b.stops.get(stop.id))?.note).toBe("Y");
    expect(await a.outbox.count()).toBe(0);
  });

  it("drops this device's value when the cloud is chosen (AC-3)", async () => {
    const { server, a, engineA, stop } = await conflictOnNote("Y", "X");
    await resolveConflict("stops", stop.id, { note: "cloud" }, a);
    expect(await a.outbox.count()).toBe(0);
    await engineA.syncNow();
    expect((await a.stops.get(stop.id))?.note).toBe("X");
    expect(server.row("stops", stop.id).note).toBe("X");
  });

  it("keeps both notes, cloud first (AC-3b)", async () => {
    const { a, b, engineA, engineB, stop } = await conflictOnNote("Y", "X");
    await resolveConflict("stops", stop.id, { note: "both" }, a);
    await engineA.syncNow();
    await engineB.syncNow();
    for (const d of [a, b]) expect((await d.stops.get(stop.id))?.note).toBe("X\n\nY");
  });

  it("keeping a booking this device deleted with its stop brings the stop back too (AC-5)", async () => {
    const { server, a, b, engineA, engineB, stop, booking } = await twoDevices();
    await writeRows([{ table: "reservations", row: { ...booking, code: "NEW" } }], b);
    await engineB.syncNow();

    await oldAppDeleteStop(a, stop.id);
    await engineA.syncNow();
    expect(server.row("stops", stop.id).deleted).toBe(1);
    const [conflict] = await listConflicts(a);
    expect(conflict?.table).toBe("reservations");
    if (!conflict) throw new Error("fixture");
    expect((await rowsToRevive(conflict, conflict.conflict.cloud, a)).revive.map((r) => r.table)).toEqual(["stops"]);

    await resolveConflict("reservations", booking.id, { deleted: "cloud" }, a);
    await engineA.syncNow();
    await engineB.syncNow();
    for (const d of [a, b]) {
      expect((await d.stops.get(stop.id))?.deleted).toBe(0);
      expect(await d.reservations.get(booking.id)).toMatchObject({ deleted: 0, code: "NEW" });
    }
    expect(await a.outbox.count()).toBe(0);
  });

  it("an unbound item's parent is its trip, and its conflict is titled by its name", async () => {
    const { server, a, b, engineA, engineB, booking } = await twoDevices();
    await writeRows([{ table: "reservations", row: { ...booking, stop_id: null, title: "護照影本" } }], b);
    await engineB.syncNow();

    const trip = await a.trips.get(booking.trip_id);
    if (!trip) throw new Error("fixture");
    await writeRows([{ table: "trips", row: { ...trip, deleted: 1 } }], a);
    await writeRows([{ table: "reservations", row: { ...booking, deleted: 1 } }], a);
    await engineA.syncNow();
    expect(server.row("trips", trip.id).deleted).toBe(1);
    const [conflict] = await listConflicts(a);
    if (!conflict) throw new Error("fixture");
    const { revive } = await rowsToRevive(conflict, conflict.conflict.cloud, a);
    expect(revive.map((r) => r.table)).toEqual(["trips"]);
    expect((await buildConflictView(conflict, a)).title).toBe("附件：護照影本");
  });

  it("shows each device's title and bound stop", async () => {
    const { a, b, engineA, engineB, stop, booking } = await twoDevices();
    const other = { ...stop, id: newId(), name: "錦市場", position: "n" };
    await writeRows([{ table: "stops", row: other }], a);
    await engineA.syncNow();
    await engineB.syncNow();
    await writeRows([{ table: "reservations", row: { ...booking, stop_id: null, title: "早餐券" } }], b);
    await engineB.syncNow();
    await writeRows([{ table: "reservations", row: { ...booking, stop_id: other.id, title: "晚餐" } }], a);
    await engineA.syncNow();
    const [conflict] = await listConflicts(a);
    if (!conflict) throw new Error("fixture");
    const view = await buildConflictView(conflict, a);
    expect(view.groups.map((g) => [g.group, g.local, g.cloud])).toEqual([
      ["title", "晚餐", "早餐券"],
      ["stop", "錦市場", "未綁定"],
    ]);
    expect(view.title).toBe("附件：晚餐");
  });

  it("does not bring back an attachment whose file the delete already removed", async () => {
    const { server, a, b, engineA, engineB, stop, booking } = await twoDevices();
    const attachment: Draft<"attachments"> = {
      id: newId(),
      reservation_id: booking.id,
      filename: "確認信.pdf",
      content_type: "application/pdf",
      size: 4,
      uploaded: 0,
    };
    await writeRows([{ table: "attachments", row: attachment }], a);
    await a.blobs.put({ id: attachment.id, blob: new Blob(["%PDF"], { type: "application/pdf" }) });
    await engineA.syncNow();
    await engineB.syncNow();
    await writeRows([{ table: "reservations", row: { ...booking, code: "NEW" } }], b);
    await engineB.syncNow();

    await oldAppDeleteStop(a, stop.id);
    await engineA.syncNow();
    expect(server.row("attachments", attachment.id).deleted).toBe(1);
    expect(await a.blobs.get(attachment.id)).toBeUndefined();

    const [conflict] = await listConflicts(a);
    if (!conflict) throw new Error("fixture");
    const revival = await rowsToRevive(conflict, conflict.conflict.cloud, a);
    expect(revival.revive.map((r) => r.table)).toEqual(["stops"]);
    expect(revival.lost.map((r) => r.row.id)).toEqual([attachment.id]);
    const view = await buildConflictView(conflict, a);
    expect(view.revives.cloud).toEqual(["停靠點「清水寺」"]);
    expect(view.lost.cloud).toEqual(["附件「確認信.pdf」"]);

    await resolveConflict("reservations", booking.id, { deleted: "cloud" }, a);
    await engineA.syncNow();
    expect(server.row("stops", stop.id).deleted).toBe(0);
    expect(server.row("reservations", booking.id).deleted).toBe(0);
    expect(server.row("attachments", attachment.id).deleted).toBe(1);

    await a.blobs.put({ id: attachment.id, blob: new Blob(["%PDF"], { type: "application/pdf" }) });
    expect(await rowsToRevive(conflict, conflict.conflict.cloud, a)).toMatchObject({
      revive: [{ table: "attachments", row: { id: attachment.id } }],
      lost: [],
    });
  });

  it("keeping a booking the other device deleted brings its deleted stop back", async () => {
    const { server, a, b, engineA, engineB, stop, booking } = await twoDevices();
    await oldAppDeleteStop(b, stop.id);
    await engineB.syncNow();
    await writeRows([{ table: "reservations", row: { ...booking, code: "A 改的" } }], a);
    await engineA.syncNow();

    await resolveConflict("reservations", booking.id, { deleted: "local" }, a);
    await engineA.syncNow();
    expect(server.row("stops", stop.id).deleted).toBe(0);
    expect(server.row("reservations", booking.id)).toMatchObject({ deleted: 0, code: "A 改的" });
  });

  it("choosing the delete keeps the row deleted and revives nothing", async () => {
    const { server, a, b, engineA, engineB, stop, booking } = await twoDevices();
    await writeRows([{ table: "reservations", row: { ...booking, code: "NEW" } }], b);
    await engineB.syncNow();
    await oldAppDeleteStop(a, stop.id);
    await engineA.syncNow();

    await resolveConflict("reservations", booking.id, { deleted: "local" }, a);
    await engineA.syncNow();
    expect(server.row("reservations", booking.id).deleted).toBe(1);
    expect(server.row("stops", stop.id).deleted).toBe(1);
  });
});

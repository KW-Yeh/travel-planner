import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { TravelDB } from "../db/db";
import { newId } from "../db/ids";
import { bindItem, deleteItem, renameFile, saveItem, safeUrl, type ItemInput, type PendingFile } from "./bookings";

const databases: TravelDB[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((d) => d.delete()));
});
function freshDb() {
  const d = new TravelDB(`bookings-${newId()}`);
  databases.push(d);
  return d;
}

const file = (name: string): PendingFile => ({
  id: newId(),
  filename: name,
  contentType: "application/pdf",
  blob: new Blob(["%PDF"], { type: "application/pdf" }),
});

const STOP = newId();
const input: ItemInput = { title: null, stop_id: STOP, time: "13:30", party_size: 2, code: "KY-2048", url: null, status: "confirmed" };

describe("safeUrl", () => {
  it.each([
    ["https://example.com/booking?id=1", "https://example.com/booking?id=1"],
    ["  http://example.com  ", "http://example.com/"],
    ["javascript:alert(1)", null],
    ["data:text/html,<b>x</b>", null],
    ["not a url", null],
  ])("%s → %s", (value, expected) => {
    expect(safeUrl(value)).toBe(expected);
  });
});

describe("saveItem", () => {
  it("creates the reservation with its files, stores the files locally, and queues everything", async () => {
    const d = freshDb();
    const trip = newId();
    const pdf = file("confirm.pdf");
    await saveItem(trip, null, input, [pdf], [], {}, d);

    const [res] = await d.reservations.toArray();
    expect(res).toMatchObject({ trip_id: trip, stop_id: STOP, code: "KY-2048", deleted: 0 });
    const [att] = await d.attachments.toArray();
    expect(att).toMatchObject({ id: pdf.id, reservation_id: res?.id, size: 4, uploaded: 0 });
    expect(await d.blobs.get(pdf.id)).toBeDefined();
    expect(await d.outbox.count()).toBe(2);
  });

  it("removes single files, and deleteItem removes the item, its files and their local copies in one action", async () => {
    const d = freshDb();
    const trip = newId();
    const a = file("a.pdf");
    const b = file("b.pdf");
    await saveItem(trip, null, input, [a, b], [], {}, d);
    const res = (await d.reservations.toArray())[0];
    if (!res) throw new Error("fixture");
    const attA = await d.attachments.get(a.id);
    if (!attA) throw new Error("fixture");

    await saveItem(trip, res, input, [], [attA], {}, d);
    expect((await d.attachments.get(a.id))?.deleted).toBe(1);
    expect(await d.blobs.get(a.id)).toBeUndefined();
    expect(await d.blobs.get(b.id)).toBeDefined();

    await deleteItem(res, d);
    expect((await d.reservations.get(res.id))?.deleted).toBe(1);
    expect((await d.attachments.get(b.id))?.deleted).toBe(1);
    expect(await d.blobs.count()).toBe(0);
    const queuedAt = (await d.outbox.get(["reservations", res.id]))?.queued_at;
    expect((await d.outbox.get(["attachments", b.id]))?.queued_at).toBe(queuedAt);
  });

  it("renames a kept file without touching its upload state or local copy", async () => {
    const d = freshDb();
    const trip = newId();
    const a = file("a.pdf");
    await saveItem(trip, null, input, [a], [], {}, d);
    const res = (await d.reservations.toArray())[0];
    if (!res) throw new Error("fixture");
    await d.attachments.update(a.id, { uploaded: 1 });
    await d.outbox.clear();

    await saveItem(trip, res, input, [], [], { [a.id]: "飯店確認信.pdf" }, d);
    expect(await d.attachments.get(a.id)).toMatchObject({ filename: "飯店確認信.pdf", uploaded: 1, deleted: 0 });
    expect(await d.blobs.get(a.id)).toBeDefined();
    expect((await d.outbox.get(["attachments", a.id]))?.row).toMatchObject({ filename: "飯店確認信.pdf" });
  });

  it("ignores a rename for a file removed in the same save", async () => {
    const d = freshDb();
    const trip = newId();
    const a = file("a.pdf");
    await saveItem(trip, null, input, [a], [], {}, d);
    const res = (await d.reservations.toArray())[0];
    const attA = await d.attachments.get(a.id);
    if (!res || !attA) throw new Error("fixture");

    await saveItem(trip, res, input, [], [attA], { [a.id]: "b.pdf" }, d);
    expect(await d.attachments.get(a.id)).toMatchObject({ filename: "a.pdf", deleted: 1 });
  });
});

describe("items without a stop", () => {
  it("saves an unbound item with a trimmed title and no files", async () => {
    const d = freshDb();
    const id = await saveItem(newId(), null, { ...input, stop_id: null, title: "  護照影本 " }, [], [], {}, d);
    expect(await d.reservations.get(id)).toMatchObject({ title: "護照影本", stop_id: null, deleted: 0 });
    expect(await d.attachments.count()).toBe(0);
  });

  it("stores a blank title as null", async () => {
    const d = freshDb();
    const id = await saveItem(newId(), null, { ...input, title: "   " }, [], [], {}, d);
    expect((await d.reservations.get(id))?.title).toBeNull();
  });

  it("bindItem changes only stop_id", async () => {
    const d = freshDb();
    const id = await saveItem(newId(), null, { ...input, title: "早餐券" }, [], [], {}, d);
    const before = await d.reservations.get(id);
    if (!before) throw new Error("fixture");
    await bindItem(before, null, d);
    const after = await d.reservations.get(id);
    expect(after).toMatchObject({ ...before, stop_id: null, updated_at: after?.updated_at });
  });
});

describe("renameFile", () => {
  it("keeps the extension and ignores a blank name", () => {
    expect(renameFile("IMG_0042.jpg", " 機票 ")).toBe("機票.jpg");
    expect(renameFile("confirm.pdf", "   ")).toBe("confirm.pdf");
    expect(renameFile("README", "notes")).toBe("notes");
    expect(renameFile(".hidden", "x")).toBe("x");
    expect(renameFile("a.pdf", "x".repeat(300))).toHaveLength(255);
  });
});

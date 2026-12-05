import { describe, expect, it } from "vitest";
import type { Leg, Reservation, Stop } from "../../shared/schema";
import { applyChoices, DELETED_GROUP, mergeRow } from "./merge";

const stop: Stop = {
  id: "00000000-0000-4000-8000-000000000001",
  trip_id: "00000000-0000-4000-8000-000000000002",
  day_id: "00000000-0000-4000-8000-000000000003",
  position: "m",
  place_id: "ChIJ-kiyomizu",
  name: "清水寺",
  address: "京都市東山区",
  lat: 34.99,
  lng: 135.78,
  place_fetched_at: 1000,
  kind: "sight",
  arrival_mode: "auto",
  fixed_time: null,
  stay_minutes: 60,
  note: null,
  updated_at: 1,
  deleted: 0,
};

const leg: Leg = {
  id: "00000000-0000-4000-8000-000000000010",
  trip_id: stop.trip_id,
  from_stop_id: stop.id,
  to_stop_id: "00000000-0000-4000-8000-000000000011",
  mode: "transit",
  minutes: 20,
  steps: null,
  polyline: null,
  source: "google",
  fetched_at: 1000,
  query_depart_at: null,
  note: null,
  updated_at: 1,
  deleted: 0,
};

const item: Reservation = {
  id: "00000000-0000-4000-8000-000000000020",
  trip_id: stop.trip_id,
  stop_id: stop.id,
  title: null,
  time: "12:00",
  party_size: 2,
  code: "A",
  url: null,
  status: "confirmed",
  updated_at: 1,
  deleted: 0,
};

describe("mergeRow", () => {
  it("merges unbinding on one device with a code edit on the other", () => {
    const local = { ...item, stop_id: null };
    const cloud = { ...item, code: "B" };
    const { row, conflicts } = mergeRow("reservations", item, local, cloud);
    expect(conflicts).toEqual([]);
    expect(row).toMatchObject({ stop_id: null, code: "B" });
  });

  it("asks when two devices bind an item to different stops", () => {
    const local = { ...item, stop_id: "00000000-0000-4000-8000-000000000031" };
    const cloud = { ...item, stop_id: "00000000-0000-4000-8000-000000000032" };
    expect(mergeRow("reservations", item, local, cloud).conflicts.map((c) => c.group)).toEqual(["stop"]);
  });

  it("merges a title edit like any other field", () => {
    const local = { ...item, title: "晚餐" };
    const cloud = { ...item, status: "pending" as const };
    expect(mergeRow("reservations", item, local, cloud)).toMatchObject({ row: { title: "晚餐", status: "pending" }, conflicts: [] });
  });

  it("combines edits to different groups without conflicts", () => {
    const local = { ...stop, note: "早點去", updated_at: 9 };
    const cloud = { ...stop, stay_minutes: 90, updated_at: 5 };
    expect(mergeRow("stops", stop, local, cloud)).toEqual({
      row: { ...cloud, note: "早點去" },
      conflicts: [],
    });
  });

  it("treats identical edits on both sides as no conflict", () => {
    const local = { ...stop, note: "同一句" };
    const cloud = { ...stop, note: "同一句" };
    expect(mergeRow("stops", stop, local, cloud).conflicts).toEqual([]);
  });

  it("reports a group both sides changed differently, keeping this device's value meanwhile", () => {
    const local = { ...stop, note: "Y", updated_at: 99 };
    const cloud = { ...stop, note: "X", updated_at: 2 };
    const { row, conflicts } = mergeRow("stops", stop, local, cloud);
    expect(conflicts).toEqual([{ group: "note", fields: ["note"], canJoin: true }]);
    expect(row).toMatchObject({ note: "Y" });
  });

  it("does not let a later updated_at decide a conflict", () => {
    const local = { ...stop, stay_minutes: 30, updated_at: Number.MAX_SAFE_INTEGER };
    const cloud = { ...stop, stay_minutes: 45, updated_at: 2 };
    expect(mergeRow("stops", stop, local, cloud).conflicts.map((c) => c.group)).toEqual(["stay"]);
  });

  it("compares linked fields as one group", () => {
    const local = { ...stop, arrival_mode: "fixed" as const, fixed_time: "10:00" };
    const cloud = { ...stop, arrival_mode: "fixed" as const, fixed_time: "11:00" };
    expect(mergeRow("stops", stop, local, cloud).conflicts).toEqual([
      { group: "arrival", fields: ["arrival_mode", "fixed_time"], canJoin: false },
    ]);
  });

  it("disables keep-both when the joined note would exceed the column", () => {
    const local = { ...leg, note: "y".repeat(1500) };
    const cloud = { ...leg, note: "x".repeat(1500) };
    expect(mergeRow("legs", leg, local, cloud).conflicts).toEqual([{ group: "note", fields: ["note"], canJoin: false }]);
  });

  it("takes the newer Google route when both devices fetched one", () => {
    const local = { ...leg, minutes: 25, fetched_at: 3000 };
    const cloud = { ...leg, minutes: 22, fetched_at: 2000 };
    expect(mergeRow("legs", leg, local, cloud)).toEqual({ row: { ...cloud, minutes: 25, fetched_at: 3000 }, conflicts: [] });
    expect(mergeRow("legs", leg, cloud, local).row).toMatchObject({ minutes: 25 });
  });

  it("asks when one side entered the route by hand", () => {
    const local = { ...leg, minutes: 25, source: "manual" as const };
    const cloud = { ...leg, minutes: 22, fetched_at: 2000 };
    expect(mergeRow("legs", leg, local, cloud).conflicts.map((c) => c.group)).toEqual(["route"]);
  });

  it("takes the newer coordinates of the same place, but asks when the place differs", () => {
    const local = { ...stop, lat: 35, place_fetched_at: 3000 };
    const cloud = { ...stop, lat: 34.5, place_fetched_at: 2000 };
    expect(mergeRow("stops", stop, local, cloud)).toEqual({ row: { ...cloud, lat: 35, place_fetched_at: 3000 }, conflicts: [] });

    const moved = { ...stop, place_id: "ChIJ-other", name: "金閣寺" };
    expect(mergeRow("stops", stop, moved, cloud).conflicts.map((c) => c.group)).toEqual(["place"]);
  });

  it("raises a delete conflict when one side deleted and the other edited", () => {
    const local = { ...stop, deleted: 1 as const };
    const cloud = { ...stop, note: "改過" };
    expect(mergeRow("stops", stop, local, cloud)).toEqual({
      row: local,
      conflicts: [{ group: DELETED_GROUP, fields: ["deleted"], canJoin: false }],
    });
    expect(mergeRow("stops", stop, cloud, local).conflicts.map((c) => c.group)).toEqual([DELETED_GROUP]);
  });

  it("follows a delete when the other side did not edit, and still merges a revival's edits", () => {
    const local = { ...stop, deleted: 1 as const };
    expect(mergeRow("stops", stop, local, stop)).toEqual({ row: local, conflicts: [] });

    const deletedBase = { ...stop, deleted: 1 as const };
    const revived = { ...stop, deleted: 0 as const, note: "回來了" };
    expect(mergeRow("stops", deletedBase, revived, deletedBase)).toEqual({ row: revived, conflicts: [] });
  });

  it("without a base, asks about every group that differs", () => {
    const local = { ...stop, note: "本機", stay_minutes: 30 };
    const cloud = { ...stop, note: "雲端" };
    expect(mergeRow("stops", null, local, cloud).conflicts.map((c) => c.group)).toEqual(["stay", "note"]);
    expect(mergeRow("stops", null, { ...stop, deleted: 1 }, stop).conflicts.map((c) => c.group)).toEqual([DELETED_GROUP]);
  });

  it("without a base, still settles fetched routes automatically", () => {
    const local = { ...leg, minutes: 25, fetched_at: 3000 };
    expect(mergeRow("legs", null, local, leg)).toEqual({ row: local, conflicts: [] });
  });
});

describe("applyChoices", () => {
  const local = { ...stop, note: "Y", stay_minutes: 30 };
  const cloud = { ...stop, note: "X", stay_minutes: 45 };
  const { row, conflicts } = mergeRow("stops", stop, local, cloud);

  it("applies each chosen side per group", () => {
    expect(applyChoices(row, local, cloud, conflicts, { note: "cloud", stay: "local" })).toMatchObject({
      note: "X",
      stay_minutes: 30,
    });
  });

  it("joins notes cloud first, then this device, separated by a blank line", () => {
    expect(applyChoices(row, local, cloud, conflicts, { note: "both", stay: "cloud" })).toMatchObject({
      note: "X\n\nY",
      stay_minutes: 45,
    });
  });

  it("refuses a missing choice or keep-both on a group that cannot join", () => {
    expect(() => applyChoices(row, local, cloud, conflicts, { note: "local" })).toThrow();
    expect(() => applyChoices(row, local, cloud, conflicts, { note: "local", stay: "both" })).toThrow();
  });

  it("resolves a delete conflict with the whole chosen row", () => {
    const deleted = { ...stop, deleted: 1 as const };
    const edited = { ...stop, note: "改過" };
    const merged = mergeRow("stops", stop, deleted, edited);
    expect(applyChoices(merged.row, deleted, edited, merged.conflicts, { deleted: "cloud" })).toEqual(edited);
    expect(applyChoices(merged.row, deleted, edited, merged.conflicts, { deleted: "local" })).toEqual(deleted);
  });
});

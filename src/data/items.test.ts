import { describe, expect, it } from "vitest";
import type { Attachment, Day, Reservation, Stop, Trip } from "../../shared/schema";
import type { TripBundle } from "./queries";
import { boundStopId, groupItems, hasBookingInfo, itemTitle } from "./items";

let seq = 0;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

const trip: Trip = {
  id: uid(),
  updated_at: 1,
  deleted: 0,
  name: "京都",
  start_date: "2027-03-26",
  end_date: "2027-03-27",
  party_size: 2,
  time_zone: "Asia/Tokyo",
};

function day(date: string): Day {
  return {
    id: uid(),
    updated_at: 1,
    deleted: 0,
    trip_id: trip.id,
    date,
    depart_time: "09:00",
  };
}

function stop(name: string, dayId: string | null, position: string): Stop {
  return {
    id: uid(),
    updated_at: 1,
    deleted: 0,
    trip_id: trip.id,
    day_id: dayId,
    position,
    place_id: null,
    name,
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
}

function item(stopId: string | null, extra: Partial<Reservation> = {}): Reservation {
  return {
    id: uid(),
    updated_at: 1,
    deleted: 0,
    trip_id: trip.id,
    stop_id: stopId,
    title: null,
    time: null,
    party_size: null,
    code: null,
    url: null,
    status: "confirmed",
    ...extra,
  };
}

function bundle(days: Day[], stops: Stop[], reservations: Reservation[], attachments: Attachment[] = []): TripBundle {
  return { trip, days, stops, legs: [], reservations, attachments };
}

const titles = (b: TripBundle) => groupItems(b).map((g) => [g.title, g.items.map((i) => i.title)]);

describe("groupItems", () => {
  it("orders days by date, then unscheduled stops, then unbound items last", () => {
    const d1 = day("2027-03-26");
    const d2 = day("2027-03-27");
    const a = stop("清水寺", d1.id, "a");
    const b = stop("嵐山", d2.id, "a");
    const loose = stop("伏見稻荷", null, "a");
    const b1 = bundle([d1, d2], [a, b, loose], [item(null, { title: "護照" }), item(loose.id), item(b.id), item(a.id)]);
    expect(titles(b1)).toEqual([
      ["Day 1 · 3/26（五）", ["清水寺"]],
      ["Day 2 · 3/27（六）", ["嵐山"]],
      ["尚未排入", ["伏見稻荷"]],
      ["未綁定行程", ["護照"]],
    ]);
    expect(groupItems(b1).map((g) => g.key)).toEqual([d1.id, d2.id, "unscheduled", "unbound"]);
  });

  it("within a day, items with a time come first by time, then the rest by stop order", () => {
    const d1 = day("2027-03-26");
    const first = stop("早", d1.id, "a");
    const second = stop("晚", d1.id, "b");
    const b1 = bundle(
      [d1],
      [first, second],
      [
        item(second.id, { title: "晚・無時間" }),
        item(first.id, { title: "早・無時間" }),
        item(second.id, { title: "19:00", time: "19:00" }),
        item(first.id, { title: "12:00", time: "12:00" }),
      ],
    );
    expect(titles(b1)).toEqual([["Day 1 · 3/26（五）", ["12:00", "19:00", "早・無時間", "晚・無時間"]]]);
  });

  it("sorts unbound items by title", () => {
    const b1 = bundle([], [], [item(null, { title: "護照影本" }), item(null, { title: "JR Pass" }), item(null, { title: "旅平險" })]);
    const names = groupItems(b1)[0]?.items.map((i) => i.title);
    expect(names).toEqual([...(names ?? [])].sort((x, y) => x.localeCompare(y, "zh-Hant")));
    expect(names).toHaveLength(3);
  });

  it("treats an item whose stop is missing from the trip as unbound", () => {
    const b1 = bundle([], [], [item(uid(), { title: "孤兒" })]);
    expect(groupItems(b1).map((g) => [g.key, g.items.map((i) => i.stop)])).toEqual([["unbound", [null]]]);
  });

  it("falls back to the stop name when an item has no title", () => {
    const s = stop("錦市場", null, "a");
    expect(itemTitle(item(s.id), s)).toBe("錦市場");
    expect(itemTitle(item(s.id, { title: "午餐" }), s)).toBe("午餐");
  });

  it("never marks an unbound item late, even with a time", () => {
    const d1 = day("2027-03-26");
    const s = stop("清水寺", d1.id, "a");
    const late = item(s.id, { time: "08:00" });
    const loose = item(null, { title: "早鳥票", time: "08:00" });
    const groups = groupItems(bundle([d1], [s], [late, loose]));
    expect(groups[0]?.items[0]?.late).toEqual({ arrival: 9 * 60, lateBy: 60 });
    expect(groups[1]?.items[0]?.late).toBeNull();
  });

  it("collects each item's live files", () => {
    const i = item(null, { title: "護照" });
    const file = (deleted: 0 | 1): Attachment => ({
      id: uid(),
      updated_at: 1,
      deleted,
      reservation_id: i.id,
      filename: "p.jpg",
      content_type: "image/jpeg",
      size: 1,
      uploaded: 1,
    });
    const kept = file(0);
    expect(groupItems(bundle([], [], [i], [kept]))[0]?.items[0]?.files).toEqual([kept]);
  });
});

describe("hasBookingInfo", () => {
  it("is true when any booking field is filled or the status is not confirmed", () => {
    expect(hasBookingInfo(item(null))).toBe(false);
    expect(hasBookingInfo(item(null, { code: "X" }))).toBe(true);
    expect(hasBookingInfo(item(null, { status: "pending" }))).toBe(true);
    expect(hasBookingInfo(item(null, { party_size: 2 }))).toBe(true);
  });
});

describe("boundStopId", () => {
  it("keeps an item's stop when the user did not pick one, even if that stop is not loaded", () => {
    const missing = uid();
    expect(boundStopId(item(missing), undefined)).toBe(missing);
  });

  it("uses what the user picked, including no stop", () => {
    const s = uid();
    expect(boundStopId(item(uid()), s)).toBe(s);
    expect(boundStopId(item(uid()), null)).toBeNull();
    expect(boundStopId(null, undefined)).toBeNull();
  });
});

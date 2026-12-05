import { byPosition } from "../../shared/position";
import type { Attachment, Day, Reservation, Stop } from "../../shared/schema";
import { describeDate, parseHhmm } from "../../shared/time";
import type { TripBundle } from "./queries";
import { dayTimeline } from "./summary";

export type ItemView = {
  item: Reservation;
  /** Null when the item is kept for the whole trip, or its stop is not (or no longer) in this trip. */
  stop: Stop | null;
  files: Attachment[];
  title: string;
  late: { arrival: number; lateBy: number } | null;
};

/** `key` is a day id, "unscheduled" (stops not on a day yet) or "unbound" (items without a stop). */
export type ItemGroup = {
  key: string;
  title: string;
  day: Day | null;
  items: ItemView[];
};

export function itemTitle(item: Reservation, stop: Stop | null): string {
  return item.title ?? stop?.name ?? "";
}

/**
 * The stop an edited item is saved with: what the user picked (`null` = none), or, untouched (`undefined`),
 * the item's own stop even when that stop is not on this device yet. Saving must never unbind by accident.
 */
export function boundStopId(item: Reservation | null, picked: string | null | undefined): string | null {
  return picked === undefined ? (item?.stop_id ?? null) : picked;
}

/** Whether the item carries anything beyond its files: a booking time, party, code, link or a status to watch. */
export function hasBookingInfo(item: Reservation): boolean {
  return item.time !== null || item.party_size !== null || item.code !== null || item.url !== null || item.status !== "confirmed";
}

function lateByItem(bundle: TripBundle): Map<string, { arrival: number; lateBy: number }> {
  const late = new Map<string, { arrival: number; lateBy: number }>();
  for (const day of bundle.days) {
    for (const entry of dayTimeline(bundle, day).entries) {
      for (const c of entry.conflicts) {
        if (c.kind !== "late_for_reservation") continue;
        const time = bundle.reservations.find((r) => r.id === c.reservationId)?.time;
        if (time)
          late.set(c.reservationId, {
            arrival: parseHhmm(time) + c.lateBy,
            lateBy: c.lateBy,
          });
      }
    }
  }
  return late;
}

const byTitle = (a: ItemView, b: ItemView) => a.title.localeCompare(b.title, "zh-Hant");

/**
 * The trip's items in trip order: one group per day (items with a time first, by time, then the rest by
 * stop order), then stops not on a day yet, then items without a stop, by title. Empty groups are left out.
 */
export function groupItems(bundle: TripBundle): ItemGroup[] {
  const stopById = new Map(bundle.stops.map((s) => [s.id, s]));
  const late = lateByItem(bundle);
  const groups: ItemGroup[] = [
    ...bundle.days.map((day, i) => {
      const d = describeDate(day.date);
      return {
        key: day.id,
        title: `Day ${i + 1} · ${d.md}（${d.weekday}）`,
        day,
        items: [] as ItemView[],
      };
    }),
    { key: "unscheduled", title: "尚未排入", day: null, items: [] },
    { key: "unbound", title: "未綁定行程", day: null, items: [] },
  ];
  const groupOf = (stop: Stop | null) => (stop ? groups.find((g) => g.key === (stop.day_id ?? "unscheduled")) : groups[groups.length - 1]);

  for (const item of bundle.reservations) {
    const stop = (item.stop_id ? stopById.get(item.stop_id) : undefined) ?? null;
    const view: ItemView = {
      item,
      stop,
      files: bundle.attachments.filter((a) => a.reservation_id === item.id),
      title: itemTitle(item, stop),
      late: stop ? (late.get(item.id) ?? null) : null,
    };
    (groupOf(stop) ?? groups.find((g) => g.key === "unscheduled"))?.items.push(view);
  }

  for (const g of groups) {
    if (g.key === "unbound") {
      g.items.sort(byTitle);
      continue;
    }
    g.items.sort((a, b) => {
      const at = a.item.time;
      const bt = b.item.time;
      if (at && bt && at !== bt) return at.localeCompare(bt);
      if (at && !bt) return -1;
      if (!at && bt) return 1;
      if (a.stop && b.stop && a.stop.id !== b.stop.id) return byPosition(a.stop, b.stop);
      return byTitle(a, b);
    });
  }
  return groups.filter((g) => g.items.length > 0);
}

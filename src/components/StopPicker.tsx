import { useState } from "react";
import { byPosition } from "../../shared/position";
import type { Stop } from "../../shared/schema";
import { describeDate, formatHhmm } from "../../shared/time";
import { KIND_LABEL } from "../data/labels";
import type { TripBundle } from "../data/queries";
import { dayTimeline } from "../data/summary";
import { Sheet } from "./form";
import styles from "./StopPicker.module.css";

type Section = {
  key: string;
  title: string;
  stops: { stop: Stop; arrival: number | null }[];
};

function sections(bundle: TripBundle): Section[] {
  const days = bundle.days.map((day, i) => {
    const d = describeDate(day.date);
    return {
      key: day.id,
      title: `Day ${i + 1} · ${d.md}（${d.weekday}）`,
      stops: dayTimeline(bundle, day).entries.map((e) => ({
        stop: e.stop,
        arrival: e.arrival,
      })),
    };
  });
  const unscheduled = bundle.stops
    .filter((s) => s.day_id === null)
    .sort(byPosition);
  return [
    ...days,
    {
      key: "unscheduled",
      title: "尚未排入",
      stops: unscheduled.map((stop) => ({ stop, arrival: null })),
    },
  ];
}

/** Bottom sheet for choosing which of the trip's stops an item belongs to, or none. */
export function StopPicker({
  open,
  onOpenChange,
  bundle,
  selected,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bundle: TripBundle;
  selected: string | null;
  onPick: (stopId: string | null) => void;
}) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const countOf = (stopId: string) =>
    bundle.reservations.filter((r) => r.stop_id === stopId).length;
  const visible = sections(bundle)
    .map((s) => ({
      ...s,
      stops: s.stops.filter(
        ({ stop }) => !q || stop.name.toLowerCase().includes(q),
      ),
    }))
    .filter((s) => s.stops.length > 0);
  const pick = (stopId: string | null) => {
    onPick(stopId);
    onOpenChange(false);
    setQuery("");
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange} title="綁定到行程景點">
      <input
        type="search"
        className="command-input"
        aria-label="搜尋景點"
        placeholder="搜尋這趟行程的景點"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
        }}
      />
      <div
        role="radiogroup"
        aria-label="綁定到行程景點"
        className={styles.list}
      >
        {!q && (
          <button
            type="button"
            role="radio"
            aria-checked={selected === null}
            className={styles.option}
            onClick={() => {
              pick(null);
            }}
          >
            <span className={styles.text}>
              <strong>不綁定</strong>
              <small>放在附件列表最後</small>
            </span>
          </button>
        )}
        {visible.map((section) => (
          <div
            key={section.key}
            role="group"
            aria-label={section.title}
            className={styles.section}
          >
            <p className="group-caption">{section.title}</p>
            {section.stops.map(({ stop, arrival }) => {
              const count = countOf(stop.id);
              return (
                <button
                  key={stop.id}
                  type="button"
                  role="radio"
                  aria-checked={selected === stop.id}
                  className={styles.option}
                  onClick={() => {
                    pick(stop.id);
                  }}
                >
                  <span className={styles.time}>
                    {arrival === null ? "—" : formatHhmm(arrival)}
                  </span>
                  <span className={styles.text}>
                    <strong>{stop.name}</strong>
                    <small>
                      {KIND_LABEL[stop.kind]}
                      {count > 0 && ` · 已有 ${count} 項附件`}
                    </small>
                  </span>
                </button>
              );
            })}
          </div>
        ))}
        {q && visible.length === 0 && (
          <p className="hint">這趟行程沒有符合的景點。</p>
        )}
      </div>
    </Sheet>
  );
}

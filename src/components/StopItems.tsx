import { useNavigate } from "react-router";
import type { Attachment, Reservation, Stop } from "../../shared/schema";
import { hasBookingInfo, itemTitle } from "../data/items";
import { STATUS_LABEL } from "../data/labels";
import { ChevronIcon, FileIcon, PlusIcon, TicketIcon } from "./icons";
import styles from "./StopItems.module.css";

type Props = {
  tripId: string;
  /** Null while the stop is new: items need a saved stop to bind to. */
  stop: Stop | null;
  dayId: string | null;
  items: Reservation[];
  files: Attachment[];
  /** Runs before leaving for the item editor; false keeps the user here (e.g. the stop failed to save). */
  onBeforeLeave: () => Promise<boolean>;
};

/** The stop editor's list of items bound to this stop, each opening the item editor. */
export function StopItems({ tripId, stop, dayId, items, files, onBeforeLeave }: Props) {
  const navigate = useNavigate();
  if (!stop) {
    return (
      <div>
        <p className="group-caption">附件與票券</p>
        <p className="hint">儲存地點後就能加入附件</p>
      </div>
    );
  }
  const query = `?from=stop&stop=${stop.id}${dayId ? `&day=${dayId}` : ""}`;
  const go = (to: string) => (event: { preventDefault: () => void }) => {
    event.preventDefault();
    void onBeforeLeave().then((ok) => {
      if (ok) void navigate(to);
    });
  };

  return (
    <section aria-label="附件與票券">
      <p className="group-caption">附件與票券</p>
      <div className="group glass">
        {items.map((item) => {
          const own = files.filter((f) => f.reservation_id === item.id);
          const booked = hasBookingInfo(item);
          const sub = [booked ? item.time : null, item.code ? `代號 ${item.code}` : null, own.length > 0 ? `${own.length} 個檔案` : "沒有檔案"]
            .filter(Boolean)
            .join(" · ");
          const to = `/trips/${tripId}/items/${item.id}${query}`;
          return (
            <a key={item.id} href={to} className={`row row-button ${styles.item}`} onClick={go(to)}>
              <span className="icon-tile">{own.length > 0 ? <FileIcon size={18} /> : <TicketIcon size={18} />}</span>
              <span className="row-text">
                <span className="row-title">{itemTitle(item, stop)}</span>
                <small>{sub}</small>
              </span>
              {booked && <span className="badge badge-muted">{STATUS_LABEL[item.status]}</span>}
              <span className="row-chevron">
                <ChevronIcon size={16} />
              </span>
            </a>
          );
        })}
        <a href={`/trips/${tripId}/items/new${query}`} className={styles.add} onClick={go(`/trips/${tripId}/items/new${query}`)}>
          <PlusIcon size={18} />
          新增附件到這個地點
        </a>
      </div>
    </section>
  );
}

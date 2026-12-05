import { useState } from "react";
import { Link } from "react-router";
import type { Reservation, ReservationStatus } from "../../shared/schema";
import { formatHhmm } from "../../shared/time";
import {
  AttachmentViewer,
  viewerFile,
  type ViewerFile,
} from "../components/AttachmentViewer";
import {
  ChevronIcon,
  CopyIcon,
  FileIcon,
  PinIcon,
  PlusIcon,
  TicketIcon,
  WarningIcon,
} from "../components/icons";
import { StopPicker } from "../components/StopPicker";
import { bindItem, safeUrl } from "../data/bookings";
import { groupItems, hasBookingInfo, type ItemView } from "../data/items";
import { STATUS_LABEL } from "../data/labels";
import { useTripContext } from "./TripLayout";
import styles from "./Bookings.module.css";

const STATUS_BADGE: Record<ReservationStatus, string> = {
  confirmed: "badge-ok",
  pending: "badge-warn",
  payment_due: "badge-danger",
};

function TypeTile({ view }: { view: ItemView }) {
  if (view.files.some((f) => f.content_type === "application/pdf")) {
    return <span className={`${styles.tile} ${styles.pdf}`}>PDF</span>;
  }
  if (view.files.length > 0) {
    return (
      <span className={styles.tile}>
        <FileIcon size={20} />
      </span>
    );
  }
  return (
    <span className={`${styles.tile} ${styles.ticket}`}>
      <TicketIcon size={20} />
    </span>
  );
}

type CardProps = {
  view: ItemView;
  tripId: string;
  onOpenFile: (file: ViewerFile) => void;
  onBind: (item: Reservation) => void;
};

function ItemCard({ view, tripId, onOpenFile, onBind }: CardProps) {
  const { item: r, stop, files, late, title } = view;
  const [notice, setNotice] = useState<string | null>(null);
  const url = r.url ? safeUrl(r.url) : null;
  const booked = hasBookingInfo(r);
  const fileText = files.length > 0 ? `${files.length} 個檔案` : "沒有檔案";
  const meta = [
    stop && booked ? (r.time ?? "時間未填") : null,
    stop && r.party_size ? `${r.party_size} 位` : null,
    fileText,
  ]
    .filter(Boolean)
    .join(" · ");
  const dayQuery = stop?.day_id ? `?day=${stop.day_id}` : "";

  async function copy(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      setNotice("已複製訂位代號");
    } catch {
      setNotice("無法複製，請長按代號手動複製");
    }
  }

  return (
    <article className={`${styles.card} card glass`}>
      <div className={styles.body}>
        <div className={styles.head}>
          <TypeTile view={view} />
          <div className={styles.titles}>
            <h3>
              <Link to={`/trips/${tripId}/items/${r.id}${dayQuery}`}>
                {title}
              </Link>
            </h3>
            <p>{meta}</p>
          </div>
          {(stop || booked) && (
            <span className={`badge ${STATUS_BADGE[r.status]}`}>
              {STATUS_LABEL[r.status]}
            </span>
          )}
        </div>

        {r.code && (
          <div className={styles.code}>
            <span className={styles.codeLabel}>訂位代號</span>
            <span className={styles.codeValue}>{r.code}</span>
            <button
              type="button"
              className="icon-btn"
              aria-label="複製訂位代號"
              onClick={() => void copy(r.code ?? "")}
            >
              <CopyIcon size={20} />
            </button>
          </div>
        )}
        <p className={styles.notice} role="status" aria-live="polite">
          {notice}
        </p>

        {late && (
          <p className={styles.late}>
            <WarningIcon size={16} />
            目前行程預計 {formatHhmm(late.arrival)} 抵達，晚 {late.lateBy} 分
          </p>
        )}

        {(files.length > 0 || url) && (
          <div className={styles.actions}>
            {files.map((f) => (
              <button
                key={f.id}
                type="button"
                className={`btn btn-quiet ${styles.file}`}
                aria-haspopup="dialog"
                onClick={() => {
                  onOpenFile(viewerFile(f));
                }}
              >
                <FileIcon size={16} />
                <span className={styles.fileName}>{f.filename}</span>
              </button>
            ))}
            {url && (
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-quiet"
              >
                開啟訂位連結
              </a>
            )}
          </div>
        )}
      </div>

      {stop ? (
        <Link to={`/trips/${tripId}${dayQuery}`} className={styles.footer}>
          <PinIcon size={16} />
          <span>前往行程 · {stop.name}</span>
          <ChevronIcon size={16} />
        </Link>
      ) : (
        <button
          type="button"
          className={`${styles.footer} ${styles.muted}`}
          aria-haspopup="dialog"
          onClick={() => {
            onBind(r);
          }}
        >
          <PinIcon size={16} />
          <span>綁定到行程景點…</span>
        </button>
      )}
    </article>
  );
}

export function Bookings() {
  const { bundle, day } = useTripContext();
  const groups = groupItems(bundle);
  const [viewing, setViewing] = useState<ViewerFile | null>(null);
  const [binding, setBinding] = useState<Reservation | null>(null);
  const count = bundle.reservations.length;
  const dayQuery = day ? `?day=${day.id}` : "";

  return (
    <div className="screen">
      <header className={`topbar glass ${styles.header}`}>
        <div className="topbar-titles">
          <h1>票券與附件</h1>
          <p>
            {bundle.trip.name} · 共 {count} 項
          </p>
        </div>
        <Link
          to={`/trips/${bundle.trip.id}/items/new${dayQuery}`}
          className={`icon-btn ${styles.add}`}
          aria-label="新增附件"
        >
          <PlusIcon size={20} />
        </Link>
      </header>
      <main className={styles.main}>
        {count === 0 && (
          <p className="empty">還沒有附件。按右上角新增，或在地點裡加入。</p>
        )}
        {groups.map((g) => (
          <section key={g.key} className={styles.group} aria-label={g.title}>
            <div className={styles.groupHead}>
              <h2 className="section-title">{g.title}</h2>
              {g.key === "unbound" && (
                <p className="hint">護照、保單這類整趟旅程都用得到的文件</p>
              )}
            </div>
            {g.items.map((view) => (
              <ItemCard
                key={view.item.id}
                view={view}
                tripId={bundle.trip.id}
                onOpenFile={setViewing}
                onBind={setBinding}
              />
            ))}
          </section>
        ))}
      </main>
      <AttachmentViewer
        file={viewing}
        onClose={() => {
          setViewing(null);
        }}
      />
      <StopPicker
        open={binding !== null}
        onOpenChange={(open) => {
          if (!open) setBinding(null);
        }}
        bundle={bundle}
        selected={null}
        onPick={(stopId) => {
          if (binding && stopId) void bindItem(binding, stopId);
        }}
      />
    </div>
  );
}

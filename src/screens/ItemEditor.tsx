import { useState, type SubmitEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import {
  RESERVATION_STATUSES,
  type Reservation,
  type ReservationStatus,
} from "../../shared/schema";
import { describeDate } from "../../shared/time";
import {
  AttachmentFiles,
  EMPTY_FILE_DRAFT,
  type FileDraft,
} from "../components/AttachmentFiles";
import { ConflictNotice } from "../components/ConflictNotice";
import {
  FieldError,
  Segmented,
  Sheet,
  Stepper,
  Switch,
} from "../components/form";
import { ChevronIcon, PinIcon, TicketIcon } from "../components/icons";
import { StopPicker } from "../components/StopPicker";
import {
  deleteItem,
  safeUrl,
  saveItem,
  type ItemInput,
} from "../data/bookings";
import { hasBookingInfo } from "../data/items";
import { STATUS_LABEL } from "../data/labels";
import { useTripBundle, type TripBundle } from "../data/queries";

const STATUS_TONE: Record<ReservationStatus, string> = {
  confirmed: "var(--color-ok)",
  pending: "var(--color-transit)",
  payment_due: "var(--color-danger)",
};

type Errors = { title?: string | undefined; url?: string | undefined };
type EditorProps = {
  bundle: TripBundle;
  item: Reservation | null;
  initialStopId: string | null;
  back: string;
};

function Editor({ bundle, item, initialStopId, back }: EditorProps) {
  const navigate = useNavigate();
  const { trip } = bundle;
  const existingFiles = item
    ? bundle.attachments.filter((a) => a.reservation_id === item.id)
    : [];
  const [title, setTitle] = useState(item?.title ?? "");
  const [stopId, setStopId] = useState<string | null>(initialStopId);
  const [files, setFiles] = useState<FileDraft>(EMPTY_FILE_DRAFT);
  const [bookingOn, setBookingOn] = useState(
    item ? hasBookingInfo(item) : false,
  );
  const [time, setTime] = useState(item?.time ?? "");
  const [party, setParty] = useState<number | null>(
    item ? item.party_size : trip.party_size,
  );
  const [code, setCode] = useState(item?.code ?? "");
  const [url, setUrl] = useState(item?.url ?? "");
  const [status, setStatus] = useState<ReservationStatus>(
    item?.status ?? "confirmed",
  );
  const [errors, setErrors] = useState<Errors>({});
  const [picking, setPicking] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const stop = stopId
    ? (bundle.stops.find((s) => s.id === stopId) ?? null)
    : null;
  const dayIndex = stop
    ? bundle.days.findIndex((d) => d.id === stop.day_id)
    : -1;
  const day = bundle.days[dayIndex];
  const stopWhere = day
    ? `Day ${dayIndex + 1} · ${describeDate(day.date).md}`
    : "尚未排入";

  async function onSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const found: Errors = {};
    if (!title.trim() && !stop) found.title = "請填名稱";
    const link = bookingOn && url.trim() ? safeUrl(url) : null;
    if (bookingOn && url.trim() && !link)
      found.url = "確認連結需要是 http 或 https 開頭的網址。";
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    const input: ItemInput = bookingOn
      ? {
          title,
          stop_id: stop?.id ?? null,
          time: time || null,
          party_size: party,
          code: code.trim() || null,
          url: link,
          status,
        }
      : {
          title,
          stop_id: stop?.id ?? null,
          time: null,
          party_size: null,
          code: null,
          url: null,
          status: "confirmed",
        };
    await saveItem(
      trip.id,
      item,
      input,
      files.added,
      files.removed,
      files.renamed,
    );
    void navigate(back, { replace: true });
  }

  return (
    <div className="screen">
      <header className="topbar glass">
        <Link to={back} className="topbar-text-btn">
          取消
        </Link>
        <h1 className="topbar-center">{item ? "編輯附件" : "新增附件"}</h1>
        <button
          type="submit"
          form="item-form"
          className="btn btn-primary btn-pill topbar-save"
        >
          儲存
        </button>
      </header>
      <form
        id="item-form"
        className="form"
        onSubmit={(e) => void onSubmit(e)}
        noValidate
      >
        {item && (
          <ConflictNotice
            rows={[
              { table: "reservations", id: item.id },
              ...existingFiles.map((a) => ({
                table: "attachments" as const,
                id: a.id,
              })),
            ]}
          />
        )}

        <div>
          <p className="group-caption">名稱與檔案</p>
          <div className="group glass">
            <div className="row">
              <label htmlFor="item-title" className="row-label fixed">
                名稱
              </label>
              <input
                id="item-title"
                className="row-input"
                value={title}
                maxLength={200}
                placeholder={stop?.name ?? "例如 護照影本"}
                aria-invalid={errors.title ? true : undefined}
                aria-describedby={errors.title ? "item-title-err" : undefined}
                onChange={(e) => {
                  setTitle(e.target.value);
                  setErrors((prev) => ({ ...prev, title: undefined }));
                }}
              />
            </div>
            <FieldError id="item-title-err" message={errors.title} />
            <AttachmentFiles
              existing={existingFiles}
              draft={files}
              onChange={setFiles}
            />
          </div>
        </div>

        <div>
          <p className="group-caption">行程景點（選填）</p>
          <div className="group glass">
            <button
              type="button"
              className="row row-button"
              aria-haspopup="dialog"
              onClick={() => {
                setPicking(true);
              }}
            >
              <span className="icon-tile">
                <PinIcon size={18} />
              </span>
              <span className="row-text">
                <span className="row-title">{stop?.name ?? "未綁定"}</span>
                <small>{stop ? stopWhere : "會排在附件列表最後"}</small>
              </span>
              <span className="row-chevron">
                <ChevronIcon size={16} />
              </span>
            </button>
          </div>
        </div>

        <div className="group glass" role="group" aria-label="訂位或票券資訊">
          <div className="row">
            <span className="icon-tile ok">
              <TicketIcon size={18} />
            </span>
            <span className="row-text">
              <label htmlFor="item-booking" className="row-title">
                訂位或票券資訊
              </label>
              <small>
                {stop
                  ? "時間、人數、代號、狀態與連結"
                  : "代號、狀態與連結；時間與人數需先綁定景點"}
              </small>
            </span>
            <Switch
              id="item-booking"
              label="訂位或票券資訊"
              checked={bookingOn}
              onChange={setBookingOn}
            />
          </div>
          {bookingOn && (
            <>
              {stop && (
                <>
                  <div className="row">
                    <label htmlFor="item-time" className="row-label">
                      訂位時間
                    </label>
                    <input
                      id="item-time"
                      type="time"
                      className="pill-input"
                      value={time}
                      onChange={(e) => {
                        setTime(e.target.value);
                      }}
                    />
                  </div>
                  <div className="row">
                    <Stepper
                      label="人數"
                      value={party}
                      min={1}
                      max={999}
                      nullable
                      onChange={setParty}
                    />
                  </div>
                </>
              )}
              <div className="row">
                <label htmlFor="item-code" className="row-label fixed">
                  訂位代號
                </label>
                <input
                  id="item-code"
                  className="row-input mono"
                  maxLength={200}
                  placeholder="例如 KY-2048"
                  value={code}
                  onChange={(e) => {
                    setCode(e.target.value);
                  }}
                />
              </div>
              <div className="row">
                <label htmlFor="item-url" className="row-label fixed">
                  確認連結
                </label>
                <input
                  id="item-url"
                  type="url"
                  inputMode="url"
                  className="row-input"
                  maxLength={2000}
                  placeholder="https://…"
                  aria-invalid={errors.url ? true : undefined}
                  aria-describedby={errors.url ? "item-url-err" : undefined}
                  value={url}
                  onChange={(e) => {
                    setUrl(e.target.value);
                    setErrors((prev) => ({ ...prev, url: undefined }));
                  }}
                />
              </div>
              <FieldError id="item-url-err" message={errors.url} />
              <div className="row">
                <span className="row-label">狀態</span>
              </div>
              <div className="row">
                <Segmented
                  label="訂位狀態"
                  value={status}
                  options={RESERVATION_STATUSES.map((s) => ({
                    value: s,
                    label: STATUS_LABEL[s],
                    icon: (
                      <span
                        className="dot"
                        style={{ color: STATUS_TONE[s] }}
                        aria-hidden="true"
                      />
                    ),
                  }))}
                  onChange={setStatus}
                />
              </div>
            </>
          )}
        </div>

        {item && (
          <>
            <button
              type="button"
              className="btn btn-danger btn-block"
              onClick={() => {
                setConfirmDelete(true);
              }}
            >
              刪除這個附件
            </button>
            <Sheet
              open={confirmDelete}
              onOpenChange={setConfirmDelete}
              title={`刪除「${item.title ?? stop?.name ?? "附件"}」？`}
            >
              <p className="hint">檔案會一起刪除，所有裝置上都會消失。</p>
              <button
                type="button"
                className="btn btn-danger btn-block"
                onClick={() => {
                  void deleteItem(item).then(() =>
                    navigate(back, { replace: true }),
                  );
                }}
              >
                刪除
              </button>
            </Sheet>
          </>
        )}
      </form>
      <StopPicker
        open={picking}
        onOpenChange={setPicking}
        bundle={bundle}
        selected={stopId}
        onPick={setStopId}
      />
    </div>
  );
}

/** Adds or edits an item. `?stop=` pre-binds a new item; `?from=stop` returns to that stop's editor. */
export function ItemEditor() {
  const { tripId, itemId } = useParams();
  const [params] = useSearchParams();
  const bundle = useTripBundle(tripId);
  if (bundle === undefined) return null;
  if (bundle === null) return <p className="empty">找不到這趟旅程。</p>;
  const item = itemId
    ? (bundle.reservations.find((r) => r.id === itemId) ?? null)
    : null;
  if (itemId && !item)
    return <p className="empty">找不到這個附件，可能已被刪除。</p>;
  const stopParam = params.get("stop");
  const known = (id: string | null) =>
    id && bundle.stops.some((s) => s.id === id) ? id : null;
  const dayParam = params.get("day");
  const dayQuery = dayParam ? `?day=${dayParam}` : "";
  const back =
    params.get("from") === "stop" && known(stopParam)
      ? `/trips/${bundle.trip.id}/stops/${stopParam}${dayQuery}`
      : `/trips/${bundle.trip.id}/bookings${dayQuery}`;
  return (
    <Editor
      key={item?.id ?? "new"}
      bundle={bundle}
      item={item}
      initialStopId={item ? known(item.stop_id) : known(stopParam)}
      back={back}
    />
  );
}

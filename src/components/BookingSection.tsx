import { useId } from "react";
import { RESERVATION_STATUSES, type Attachment, type ReservationStatus } from "../../shared/schema";
import type { PendingFile } from "../data/bookings";
import { STATUS_LABEL } from "../data/labels";
import { AttachmentFiles } from "./AttachmentFiles";
import { FieldError, Segmented, Stepper, Switch } from "./form";
import { TicketIcon } from "./icons";
import styles from "./BookingSection.module.css";

export type BookingDraft = {
  enabled: boolean;
  time: string;
  party: number | null;
  code: string;
  url: string;
  status: ReservationStatus;
  added: PendingFile[];
  removed: Attachment[];
  renamed: Record<string, string>;
};

export type BookingErrors = { url?: string | undefined };

type Props = {
  draft: BookingDraft;
  existing: Attachment[];
  errors: BookingErrors;
  subtitle: string;
  onChange: (next: BookingDraft) => void;
};

const STATUS_TONE: Record<ReservationStatus, string> = {
  confirmed: "var(--color-ok)",
  pending: "var(--color-transit)",
  payment_due: "var(--color-danger)",
};

export function BookingSection({ draft, existing, errors, subtitle, onChange }: Props) {
  const ids = useId();
  const set = (patch: Partial<BookingDraft>) => {
    onChange({ ...draft, ...patch });
  };

  return (
    <section className="group glass" aria-label="訂位資訊">
      <div className="row">
        <span className="icon-tile ok">
          <TicketIcon size={18} />
        </span>
        <span className="row-text">
          <label htmlFor={`${ids}-on`} className="row-title">
            有訂位或票券
          </label>
          <small>{draft.enabled ? subtitle : "時間、代號、確認信與附件"}</small>
        </span>
        <Switch
          id={`${ids}-on`}
          label="有訂位或票券"
          checked={draft.enabled}
          onChange={(enabled) => {
            set({ enabled });
          }}
        />
      </div>

      {draft.enabled && (
        <>
          <div className="row">
            <label htmlFor={`${ids}-time`} className="row-label">
              訂位時間
            </label>
            <input
              id={`${ids}-time`}
              type="time"
              className="pill-input"
              value={draft.time}
              onChange={(e) => {
                set({ time: e.target.value });
              }}
            />
          <div className="row">
            <Stepper
              label="人數"
              value={draft.party}
              min={1}
              max={999}
              nullable
              onChange={(party) => {
                set({ party });
              }}
            />
          </div>
          <div className="row">
            <label htmlFor={`${ids}-code`} className="row-label fixed">
              訂位代號
            </label>
            <input
              id={`${ids}-code`}
              className="row-input mono"
              maxLength={200}
              placeholder="例如 KY-2048"
              value={draft.code}
              onChange={(e) => {
                set({ code: e.target.value });
              }}
            />
          </div>
          <div className="row">
            <label htmlFor={`${ids}-url`} className="row-label fixed">
              確認連結
            </label>
            <input
              id={`${ids}-url`}
              type="url"
              inputMode="url"
              className="row-input"
              maxLength={2000}
              placeholder="https://…"
              aria-invalid={errors.url ? true : undefined}
              aria-describedby={errors.url ? `${ids}-url-err` : undefined}
              value={draft.url}
              onChange={(e) => {
                set({ url: e.target.value });
              }}
            />
          </div>
          <FieldError id={`${ids}-url-err`} message={errors.url} />

          <div className={styles.block}>
            <span className="row-label">狀態</span>
            <Segmented
              label="訂位狀態"
              value={draft.status}
              options={RESERVATION_STATUSES.map((s) => ({
                value: s,
                label: STATUS_LABEL[s],
                icon: <span className="dot" style={{ color: STATUS_TONE[s] }} aria-hidden="true" />,
              }))}
              onChange={(status) => {
                set({ status });
              }}
            />
          </div>

          <AttachmentFiles
              existing={existing}
              draft={{ added: draft.added, removed: draft.removed, renamed: draft.renamed }}
              onChange={(files) => {
                set(files);
              }}
            />
          </div>
        </>
      )}
    </section>
  );
}

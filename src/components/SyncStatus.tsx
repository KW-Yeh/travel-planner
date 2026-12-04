import { useLiveQuery } from "dexie-react-hooks";
import { useSyncExternalStore } from "react";
import { Link } from "react-router";
import { db } from "../db/db";
import type { SyncPhase } from "../sync/engine";
import { syncEngine } from "../sync/instance";
import styles from "./SyncStatus.module.css";

export function describeSync(
  phase: SyncPhase,
  pending: number,
  conflicts = 0,
): { text: string; tone: "ok" | "busy" | "warn" | "error"; toConflicts: boolean } {
  if (conflicts > 0 && phase !== "unauthorized") return { text: `${conflicts} 筆需要你決定`, tone: "warn", toConflicts: true };
  return { ...describePhase(phase, pending), toConflicts: false };
}

function describePhase(phase: SyncPhase, pending: number): { text: string; tone: "ok" | "busy" | "warn" | "error" } {
  switch (phase) {
    case "syncing":
      return { text: "同步中…", tone: "busy" };
    case "offline":
      return { text: pending > 0 ? `離線（${pending} 筆待上傳）` : "離線，顯示本機資料", tone: "warn" };
    case "error":
      return { text: "同步失敗，稍後重試", tone: "error" };
    case "unauthorized":
      return { text: "登入已過期", tone: "error" };
    case "idle":
      return pending > 0 ? { text: `${pending} 筆待上傳`, tone: "busy" } : { text: "已同步到雲端", tone: "ok" };
  }
}

/** Number of local changes not yet uploaded, conflicts included; undefined until IndexedDB has answered. */
export function usePendingCount(): number | undefined {
  return useLiveQuery(() => db.outbox.count(), []);
}

function useConflictCount(): number {
  return useLiveQuery(() => db.outbox.filter((e) => e.conflict !== null).count(), []) ?? 0;
}

export function SyncStatus() {
  const { phase } = useSyncExternalStore(syncEngine.subscribe, syncEngine.getStatus);
  const pending = usePendingCount();
  const conflicts = useConflictCount();
  const { text, tone, toConflicts } = describeSync(pending === undefined ? "syncing" : phase, (pending ?? 0) - conflicts, conflicts);
  return (
    <footer className={styles.bar} role="status" aria-live="polite">
      <span className={`${styles.dot} ${styles[tone]}`} aria-hidden="true" />
      {toConflicts ? (
        <Link to="/conflicts" className={styles.link}>
          {text}
        </Link>
      ) : (
        text
      )}
    </footer>
  );
}

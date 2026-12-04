import { useLiveQuery } from "dexie-react-hooks";
import { Link } from "react-router";
import type { SyncTable } from "../../shared/schema";
import { db } from "../db/db";
import { WarningIcon } from "./icons";
import styles from "./ConflictNotice.module.css";

/** Shown on an edit screen while any of the given rows waits on the user to resolve a sync conflict. */
export function ConflictNotice({ rows }: { rows: { table: SyncTable; id: string }[] }) {
  const key = rows.map((r) => `${r.table}/${r.id}`).join(",");
  const waiting = useLiveQuery(
    async () => {
      const entries = await db.outbox.bulkGet(rows.map((r) => [r.table, r.id] as [SyncTable, string]));
      return entries.some((e) => e?.conflict);
    },
    [key],
  );
  if (!waiting) return null;
  return (
    <p className={styles.notice} role="status">
      <WarningIcon size={18} />
      <span>
        這筆資料與雲端有衝突，尚未決定。<Link to="/conflicts">前往決定</Link>
      </span>
    </p>
  );
}

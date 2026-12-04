import { SYNC_SCHEMAS, type AnyRow, type Attachment, type PullResponse, type PushChange, type PushResponse, type RowOf, type ServerChange, type SyncTable } from "../../shared/schema";
import { ApiError } from "../api/client";
import type { SyncTransport } from "./engine";

/** In-memory stand-in for the Worker sync endpoints, following the same rules. */
export class FakeServer implements SyncTransport {
  rows = new Map<string, ServerChange>();
  files = new Map<string, Blob>();
  version = 0;
  pushes = 0;

  upload(id: string, blob: Blob): Promise<void> {
    const entry = this.rows.get(`attachments/${id}`);
    if (!entry) return Promise.reject(new ApiError(404, "not_found"));
    this.files.set(id, blob);
    this.rows.set(`attachments/${id}`, {
      table: "attachments",
      row: { ...(entry.row as Attachment), uploaded: 1, version: ++this.version },
    });
    return Promise.resolve();
  }

  download(id: string): Promise<Blob> {
    const blob = this.files.get(id);
    return blob ? Promise.resolve(blob) : Promise.reject(new ApiError(404, "not_found"));
  }

  push(changes: PushChange[]): Promise<PushResponse> {
    this.pushes++;
    const res: PushResponse = { applied: [], stale: [], rejected: [] };
    for (const change of changes) {
      const parsed = SYNC_SCHEMAS[change.table].safeParse(change.row);
      if (!parsed.success) {
        res.rejected.push({ table: change.table, id: change.row.id, reason: "invalid_row" });
        continue;
      }
      const k = `${change.table}/${change.row.id}`;
      const existing = this.rows.get(k);
      if ((existing?.row.version ?? null) === change.base_version) {
        const version = ++this.version;
        this.rows.set(k, { table: change.table, row: { ...structuredClone(parsed.data), version } } as ServerChange);
        res.applied.push({ table: change.table, id: change.row.id, version });
      } else if (existing) {
        res.stale.push(structuredClone(existing));
      }
    }
    return Promise.resolve(res);
  }

  pull(since: number): Promise<PullResponse> {
    const changes = [...this.rows.values()].filter((c) => c.row.version > since).sort((a, b) => a.row.version - b.row.version);
    return Promise.resolve({
      changes: changes.map((c) => structuredClone(c)),
      cursor: changes.at(-1)?.row.version ?? since,
      more: false,
    });
  }

  /** Writes a row as another device would, on top of the current cloud version. */
  put(table: SyncTable, row: AnyRow): Promise<PushResponse> {
    return this.push([{ table, row, base_version: this.rows.get(`${table}/${row.id}`)?.row.version ?? null } as PushChange]);
  }

  row<T extends SyncTable>(table: T, id: string): RowOf<T> {
    return this.rows.get(`${table}/${id}`)?.row as RowOf<T>;
  }
}


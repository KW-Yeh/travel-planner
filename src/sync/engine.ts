import {
  MAX_PUSH_CHANGES,
  type PullResponse,
  type PushChange,
  type PushResponse,
  type SyncTable,
} from "../../shared/schema";
import { ApiError, NetworkError, apiDownload, apiRequest, apiUpload } from "../api/client";
import { SYNC_CURSOR_KEY, versionOf, withVersion, withoutVersion, type OutboxEntry, type TravelDB } from "../db/db";
import { onLocalWrite } from "../db/mutate";
import { reconcile } from "./pending";

export interface SyncTransport {
  push(changes: PushChange[]): Promise<PushResponse>;
  pull(since: number): Promise<PullResponse>;
  upload(id: string, blob: Blob, contentType: string): Promise<void>;
  download(id: string): Promise<Blob>;
}

export const httpTransport: SyncTransport = {
  push: (changes) => apiRequest<PushResponse>("/api/sync/push", { json: { changes } }),
  pull: (since) => apiRequest<PullResponse>(`/api/sync/pull?since=${since}`),
  upload: (id, blob, contentType) => apiUpload(`/api/attachments/${id}`, blob, contentType),
  download: (id) => apiDownload(`/api/attachments/${id}`),
};

export type SyncPhase = "idle" | "syncing" | "offline" | "error" | "unauthorized";
export type SyncStatus = { phase: SyncPhase; lastSyncAt: number | null };

const LAST_SYNC_KEY = "lastSyncAt";
const DEBOUNCE_MS = 1000;
const INTERVAL_MS = 60_000;

const key = (table: SyncTable, id: string): [SyncTable, string] => [table, id];

export class SyncEngine {
  // Nothing is known to be in sync until the first cycle finishes.
  private status: SyncStatus = { phase: "syncing", lastSyncAt: null };
  private readonly subscribers = new Set<() => void>();
  private running: Promise<void> | null = null;
  private rerun = false;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private teardown: (() => void)[] = [];

  constructor(
    private readonly db: TravelDB,
    private readonly transport: SyncTransport,
    private readonly onUnauthorized: () => void = () => undefined,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  };

  getStatus = (): SyncStatus => this.status;

  private setStatus(next: Partial<SyncStatus>) {
    this.status = { ...this.status, ...next };
    for (const s of this.subscribers) s();
  }

  /** Starts automatic sync: now, after local writes, when back online or visible, and every minute. */
  start(): void {
    this.stop();
    void this.db.getMeta<number>(LAST_SYNC_KEY).then((lastSyncAt) => {
      if (lastSyncAt) this.setStatus({ lastSyncAt });
    });
    const trigger = () => {
      void this.syncNow();
    };
    this.teardown.push(onLocalWrite(() => {
      this.schedule();
    }));
    if (typeof window !== "undefined") {
      const onVisible = () => {
        if (document.visibilityState === "visible") trigger();
      };
      window.addEventListener("online", trigger);
      document.addEventListener("visibilitychange", onVisible);
      const interval = setInterval(() => {
        if (document.visibilityState === "visible") trigger();
      }, INTERVAL_MS);
      this.teardown.push(() => {
        window.removeEventListener("online", trigger);
        document.removeEventListener("visibilitychange", onVisible);
        clearInterval(interval);
      });
    }
    trigger();
  }

  stop(): void {
    for (const fn of this.teardown) fn();
    this.teardown = [];
    clearTimeout(this.debounce);
  }

  schedule(delay = DEBOUNCE_MS): void {
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      void this.syncNow();
    }, delay);
  }

  /** Runs one push-then-pull cycle; concurrent calls coalesce into at most one extra run. */
  syncNow(): Promise<void> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    this.running = (async () => {
      let again = true;
      while (again) {
        this.rerun = false;
        await this.cycle();
        again = this.rerunRequested();
      }
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Another trigger arrived during the last cycle; only worth acting on if that cycle succeeded. */
  private rerunRequested(): boolean {
    return this.rerun && this.status.phase === "idle";
  }

  private async cycle(): Promise<void> {
    if (typeof navigator !== "undefined" && (navigator.onLine as boolean | undefined) === false) {
      this.setStatus({ phase: "offline" });
      return;
    }
    this.setStatus({ phase: "syncing" });
    try {
      await this.pushAll();
      await this.uploadFiles();
      await this.pullAll();
      await this.downloadFiles();
      const lastSyncAt = Date.now();
      await this.db.setMeta(LAST_SYNC_KEY, lastSyncAt);
      this.setStatus({ phase: "idle", lastSyncAt });
    } catch (error) {
      if (error instanceof NetworkError) {
        this.setStatus({ phase: "offline" });
      } else if (error instanceof ApiError && error.status === 401) {
        this.setStatus({ phase: "unauthorized" });
        this.stop();
        this.onUnauthorized();
      } else {
        console.error("Sync failed", error);
        this.setStatus({ phase: "error" });
      }
    }
  }

  private async pushAll(): Promise<void> {
    for (;;) {
      const batch = await this.db.outbox
        .orderBy("queued_at")
        .filter((e) => e.conflict === null)
        .limit(MAX_PUSH_CHANGES)
        .toArray();
      if (batch.length === 0) return;
      const sent = batch.map((e) => ({ table: e.table, row: withoutVersion(e.row), base_version: e.base_version }) as PushChange);
      const res = await this.transport.push(sent);
      const progressed = await this.applyPushResult(batch, res);
      if (!progressed) return;
    }
  }

  private async applyPushResult(batch: OutboxEntry[], res: PushResponse): Promise<boolean> {
    const sentRows = new Map(batch.map((e) => [`${e.table}/${e.id}`, e.row]));
    let progressed = false;
    const tables = [...new Set(batch.map((e) => e.table))].map((t) => this.db.syncTable(t));

    await this.db.transaction("rw", [...tables, this.db.outbox], async () => {
      const pending = async (table: SyncTable, id: string) => {
        const entry = await this.db.outbox.get(key(table, id));
        const sent = sentRows.get(`${table}/${id}`);
        return { entry, sent, unchanged: entry !== undefined && entry.row.updated_at === sent?.updated_at };
      };
      for (const { table, id, version } of res.applied) {
        const { entry, sent, unchanged } = await pending(table, id);
        const store = this.db.syncTable(table);
        const local = await store.get(id);
        if (local) await store.put(withVersion(local, version));
        if (!entry || !sent) continue;
        if (unchanged) {
          await this.db.outbox.delete(key(table, id));
          progressed = true;
        } else {
          await this.db.outbox.put({ ...entry, base: sent, base_version: version });
        }
      }
      for (const { table, row } of res.stale) {
        const entry = await this.db.outbox.get(key(table, row.id));
        if (!entry) continue;
        await reconcile(this.db, entry, row);
        progressed = true;
      }
      // A rejected row would be rejected again on every retry, so it leaves the queue.
      for (const { table, id, reason } of res.rejected) {
        if (!id || !sentRows.has(`${table}/${id}`)) continue;
        const { unchanged } = await pending(table as SyncTable, id);
        if (!unchanged) continue;
        await this.db.outbox.delete(key(table as SyncTable, id));
        progressed = true;
        console.warn(`Dropped change ${table}/${id} rejected by server: ${reason}`);
      }
    });
    return progressed;
  }

  /** Sends local files whose attachment row the server already has. */
  private async uploadFiles(): Promise<void> {
    const waiting = (await this.db.attachments.toArray()).filter((a) => a.deleted === 0 && a.uploaded === 0);
    for (const att of waiting) {
      if (versionOf(att) === null) continue;
      const local = await this.db.blobs.get(att.id);
      if (!local) continue;
      try {
        await this.transport.upload(att.id, local.blob, att.content_type);
      } catch (error) {
        // The row may not have reached the server yet; try again next cycle.
        if (error instanceof ApiError && error.status === 404) continue;
        throw error;
      }
    }
  }

  /** Keeps every uploaded attachment available offline. */
  private async downloadFiles(): Promise<void> {
    const uploaded = (await this.db.attachments.toArray()).filter((a) => a.deleted === 0 && a.uploaded === 1);
    for (const att of uploaded) {
      if (await this.db.blobs.get(att.id)) continue;
      try {
        await this.db.blobs.put({ id: att.id, blob: await this.transport.download(att.id) });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) continue;
        throw error;
      }
    }
  }

  private async pullAll(): Promise<void> {
    let cursor = (await this.db.getMeta<number>(SYNC_CURSOR_KEY)) ?? 0;
    for (;;) {
      const page = await this.transport.pull(cursor);
      const tables = [...new Set(page.changes.map((c) => c.table))].map((t) => this.db.syncTable(t));
      await this.db.transaction("rw", [...tables, this.db.outbox, this.db.meta], async () => {
        for (const { table, row } of page.changes) {
          const entry = await this.db.outbox.get(key(table, row.id));
          if (entry) await reconcile(this.db, entry, row);
          else await this.db.syncTable(table).put(row);
        }
        await this.db.setMeta(SYNC_CURSOR_KEY, page.cursor);
      });
      cursor = page.cursor;
      if (!page.more) return;
    }
  }
}

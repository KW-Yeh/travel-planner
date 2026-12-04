import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SYNC_SCHEMAS,
  type AnyRow,
  type Attachment,
  type PullResponse,
  type PushChange,
  type PushResponse,
  type RowOf,
  type ServerChange,
  type SyncTable,
  type Trip,
} from "../../shared/schema";
import { ApiError, NetworkError } from "../api/client";
import { TravelDB, withoutVersion } from "../db/db";
import { newId } from "../db/ids";
import { writeRows, type Draft } from "../db/mutate";
import { SyncEngine, type SyncTransport } from "./engine";

/** In-memory stand-in for the Worker sync endpoints, following the same rules. */
class FakeServer implements SyncTransport {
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

/** For transports in tests that never deal with files. */
const noFiles = {
  upload: () => Promise.resolve(),
  download: () => Promise.reject(new ApiError(404, "not_found")),
};

const databases: TravelDB[] = [];
function freshDb(): TravelDB {
  const database = new TravelDB(`test-${newId()}`);
  databases.push(database);
  return database;
}

afterEach(async () => {
  await Promise.all(databases.splice(0).map((d) => d.delete()));
});

function trip(overrides: Partial<Draft<"trips">> = {}): Draft<"trips"> {
  return {
    id: newId(),
    name: "京都",
    start_date: "2027-03-26",
    end_date: "2027-03-28",
    party_size: 2,
    time_zone: "Asia/Tokyo",
    ...overrides,
  };
}

describe("local writes", () => {
  it("stamps updated_at, queues one outbox entry per row, and keeps only the latest edit", async () => {
    const database = freshDb();
    const t = trip();
    await writeRows([{ table: "trips", row: t }], database);
    await writeRows([{ table: "trips", row: { ...t, name: "改名" } }], database);

    const stored = await database.trips.get(t.id);
    expect(stored?.name).toBe("改名");
    expect(stored?.deleted).toBe(0);
    const outbox = await database.outbox.toArray();
    expect(outbox).toHaveLength(1);
    expect(stored && withoutVersion(stored)).toEqual(outbox[0]?.row);
    expect(outbox[0]).toMatchObject({ base: null, base_version: null, conflict: null });
  });

  it("keeps updated_at increasing even if the clock goes backwards", async () => {
    const database = freshDb();
    const t = trip();
    vi.spyOn(Date, "now").mockReturnValue(5_000);
    await writeRows([{ table: "trips", row: t }], database);
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    await writeRows([{ table: "trips", row: { ...t, name: "later" } }], database);
    vi.restoreAllMocks();
    expect((await database.trips.get(t.id))?.updated_at).toBe(5_001);
  });
});

describe("sync engine", () => {
  it("pushes queued writes, then pulls; two devices converge", async () => {
    const server = new FakeServer();
    const a = freshDb();
    const b = freshDb();
    const engineA = new SyncEngine(a, server);
    const engineB = new SyncEngine(b, server);

    const t = trip();
    await writeRows([{ table: "trips", row: t }], a);
    await engineA.syncNow();
    expect(await a.outbox.count()).toBe(0);
    expect(engineA.getStatus().phase).toBe("idle");

    await engineB.syncNow();
    expect((await b.trips.get(t.id))?.name).toBe("京都");

    await writeRows([{ table: "trips", row: { ...t, name: "B 改的" } }], b);
    await engineB.syncNow();
    await engineA.syncNow();
    expect((await a.trips.get(t.id))?.name).toBe("B 改的");
  });

  it("merges offline edits to different fields of the same row (AC-1)", async () => {
    const server = new FakeServer();
    const [a, b] = [freshDb(), freshDb()];
    const [engineA, engineB] = [new SyncEngine(a, server), new SyncEngine(b, server)];
    const t = trip();
    await writeRows([{ table: "trips", row: t }], a);
    await engineA.syncNow();
    await engineB.syncNow();

    await writeRows([{ table: "trips", row: { ...t, party_size: 4 } }], b);
    await engineB.syncNow();
    await writeRows([{ table: "trips", row: { ...t, name: "A 改名" } }], a);
    await engineA.syncNow();
    await engineB.syncNow();

    for (const d of [a, b]) expect(await d.trips.get(t.id)).toMatchObject({ name: "A 改名", party_size: 4 });
    expect(server.row("trips", t.id)).toMatchObject({ name: "A 改名", party_size: 4 });
    expect(await a.outbox.count()).toBe(0);
  });

  it("holds a conflicting edit for the user instead of overwriting the cloud, even with a later clock (AC-2, AC-9)", async () => {
    const server = new FakeServer();
    const [a, b] = [freshDb(), freshDb()];
    const [engineA, engineB] = [new SyncEngine(a, server), new SyncEngine(b, server)];
    const t = trip();
    await writeRows([{ table: "trips", row: t }], a);
    await engineA.syncNow();
    await engineB.syncNow();

    await writeRows([{ table: "trips", row: { ...t, name: "X" } }], b);
    await engineB.syncNow();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_000);
    await writeRows([{ table: "trips", row: { ...t, name: "Y" } }], a);
    vi.restoreAllMocks();
    await engineA.syncNow();

    expect(server.row("trips", t.id).name).toBe("X");
    expect((await a.trips.get(t.id))?.name).toBe("Y");
    const [entry] = await a.outbox.toArray();
    expect(entry?.conflict?.groups.map((g) => g.group)).toEqual(["name"]);
    expect(entry?.conflict?.cloud).toMatchObject({ name: "X" });
    expect(engineA.getStatus().phase).toBe("idle");
  });

  it("keeps syncing other rows while one waits on a conflict (AC-4)", async () => {
    const server = new FakeServer();
    const [a, b] = [freshDb(), freshDb()];
    const [engineA, engineB] = [new SyncEngine(a, server), new SyncEngine(b, server)];
    const t = trip();
    await writeRows([{ table: "trips", row: t }], a);
    await engineA.syncNow();
    await engineB.syncNow();
    await writeRows([{ table: "trips", row: { ...t, name: "X" } }], b);
    await engineB.syncNow();
    await writeRows([{ table: "trips", row: { ...t, name: "Y" } }], a);
    await engineA.syncNow();

    const other = trip({ name: "另一個行程" });
    await writeRows([{ table: "trips", row: other }], a);
    await engineA.syncNow();
    expect(server.row("trips", other.id).name).toBe("另一個行程");
    expect(await a.outbox.count()).toBe(1);
  });

  it("re-merges a conflict when this device edits the row again, clearing it once the values agree", async () => {
    const server = new FakeServer();
    const [a, b] = [freshDb(), freshDb()];
    const [engineA, engineB] = [new SyncEngine(a, server), new SyncEngine(b, server)];
    const t = trip();
    await writeRows([{ table: "trips", row: t }], a);
    await engineA.syncNow();
    await engineB.syncNow();
    await writeRows([{ table: "trips", row: { ...t, name: "X", party_size: 3 } }], b);
    await engineB.syncNow();
    await writeRows([{ table: "trips", row: { ...t, name: "Y" } }], a);
    await engineA.syncNow();

    const shown = await a.trips.get(t.id);
    if (!shown) throw new Error("fixture");
    await writeRows([{ table: "trips", row: { ...shown, name: "X" } }], a);
    expect((await a.outbox.toArray())[0]?.conflict ?? null).toBeNull();
    await engineA.syncNow();
    expect(await a.outbox.count()).toBe(0);
    expect(await a.trips.get(t.id)).toMatchObject({ name: "X", party_size: 3 });
  });

  it("re-merges a waiting conflict against a newer cloud row from a pull", async () => {
    const server = new FakeServer();
    const [a, b] = [freshDb(), freshDb()];
    const [engineA, engineB] = [new SyncEngine(a, server), new SyncEngine(b, server)];
    const t = trip();
    await writeRows([{ table: "trips", row: t }], a);
    await engineA.syncNow();
    await engineB.syncNow();
    await writeRows([{ table: "trips", row: { ...t, name: "X" } }], b);
    await engineB.syncNow();
    await writeRows([{ table: "trips", row: { ...t, name: "Y" } }], a);
    await engineA.syncNow();

    await writeRows([{ table: "trips", row: { ...t, name: "Y", party_size: 5 } }], b);
    await engineB.syncNow();
    await engineA.syncNow();
    expect(await a.outbox.count()).toBe(0);
    expect(await a.trips.get(t.id)).toMatchObject({ name: "Y", party_size: 5 });
  });

  it("settles routes both devices fetched from Google without asking (AC-6)", async () => {
    const server = new FakeServer();
    const [a, b] = [freshDb(), freshDb()];
    const [engineA, engineB] = [new SyncEngine(a, server), new SyncEngine(b, server)];
    const leg: Draft<"legs"> = {
      id: newId(),
      trip_id: newId(),
      from_stop_id: newId(),
      to_stop_id: newId(),
      mode: "transit",
      minutes: null,
      steps: null,
      polyline: null,
      source: "google",
      fetched_at: null,
      query_depart_at: null,
      note: null,
    };
    await writeRows([{ table: "legs", row: leg }], a);
    await engineA.syncNow();
    await engineB.syncNow();
    await writeRows([{ table: "legs", row: { ...leg, minutes: 22, fetched_at: 2_000 } }], b);
    await engineB.syncNow();
    await writeRows([{ table: "legs", row: { ...leg, minutes: 25, fetched_at: 3_000 } }], a);
    await engineA.syncNow();
    await engineB.syncNow();

    expect(await a.outbox.count()).toBe(0);
    for (const d of [a, b]) expect((await d.legs.get(leg.id))?.minutes).toBe(25);
    expect(server.row("legs", leg.id).minutes).toBe(25);
  });

  it("does not drop an edit made while its previous version was being uploaded", async () => {
    const server = new FakeServer();
    const database = freshDb();
    const t = trip();
    await writeRows([{ table: "trips", row: t }], database);

    const racing: SyncTransport = {
      ...noFiles,
      push: async (changes) => {
        await writeRows([{ table: "trips", row: { ...t, name: "上傳中又改" } }], database);
        return server.push(changes);
      },
      pull: (since) => server.pull(since),
    };
    await new SyncEngine(database, racing).syncNow();
    expect(await database.outbox.count()).toBe(1);
    expect((await database.trips.get(t.id))?.name).toBe("上傳中又改");

    await new SyncEngine(database, server).syncNow();
    expect(await database.outbox.count()).toBe(0);
    expect(server.row("trips", t.id).name).toBe("上傳中又改");
  });

  it("does not let a pull overwrite a pending local edit", async () => {
    const server = new FakeServer();
    const database = freshDb();
    const t = trip();
    const remote: Trip = { ...t, deleted: 0, updated_at: 1, name: "server" };
    await server.put("trips", remote);
    await writeRows([{ table: "trips", row: { ...t, name: "local" } }], database);

    const pullOnly: SyncTransport = { ...noFiles, push: () => Promise.reject(new NetworkError("down")), pull: (s) => server.pull(s) };
    const engine = new SyncEngine(database, pullOnly);
    await engine.syncNow();
    expect((await database.trips.get(t.id))?.name).toBe("local");
  });

  it("reports offline and keeps the queue when the network is down", async () => {
    const database = freshDb();
    await writeRows([{ table: "trips", row: trip() }], database);
    const down: SyncTransport = {
      ...noFiles,
      push: () => Promise.reject(new NetworkError(new TypeError("Failed to fetch"))),
      pull: () => Promise.reject(new NetworkError(new TypeError("Failed to fetch"))),
    };
    const engine = new SyncEngine(database, down);
    await engine.syncNow();
    expect(engine.getStatus().phase).toBe("offline");
    expect(await database.outbox.count()).toBe(1);

    await new SyncEngine(database, new FakeServer()).syncNow();
    expect(await database.outbox.count()).toBe(0);
  });

  it("signals unauthorized on 401 without touching local data", async () => {
    const database = freshDb();
    await writeRows([{ table: "trips", row: trip() }], database);
    const onUnauthorized = vi.fn();
    const expired: SyncTransport = {
      ...noFiles,
      push: () => Promise.reject(new ApiError(401, "unauthorized")),
      pull: () => Promise.reject(new ApiError(401, "unauthorized")),
    };
    const engine = new SyncEngine(database, expired, onUnauthorized);
    await engine.syncNow();
    expect(engine.getStatus().phase).toBe("unauthorized");
    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(await database.trips.count()).toBe(1);
    expect(await database.outbox.count()).toBe(1);
  });

  it("drops a change the server rejects so it cannot block the queue", async () => {
    const server = new FakeServer();
    const database = freshDb();
    const bad = { ...trip(), party_size: 0 } as unknown as Draft<"trips">;
    const good = trip();
    await writeRows([{ table: "trips", row: bad }, { table: "trips", row: good }], database);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await new SyncEngine(database, server).syncNow();
    expect(await database.outbox.count()).toBe(0);
    expect(server.rows.has(`trips/${good.id}`)).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("applies soft deletes from other devices", async () => {
    const server = new FakeServer();
    const database = freshDb();
    const t: AnyRow = { ...trip(), deleted: 0, updated_at: 1 };
    await server.put("trips", t);
    await new SyncEngine(database, server).syncNow();
    await server.put("trips", { ...t, deleted: 1, updated_at: 2 });
    await new SyncEngine(database, server).syncNow();
    expect((await database.trips.get(t.id))?.deleted).toBe(1);
  });

  it("uploads a file once its row is synced, and another device downloads it for offline use", async () => {
    const server = new FakeServer();
    const a = freshDb();
    const b = freshDb();
    const att: Draft<"attachments"> = {
      id: newId(),
      reservation_id: newId(),
      filename: "ticket.png",
      content_type: "image/png",
      size: 3,
      uploaded: 0,
    };
    await writeRows([{ table: "attachments", row: att }], a);
    await a.blobs.put({ id: att.id, blob: new Blob(["png"], { type: "image/png" }) });

    await new SyncEngine(a, server).syncNow();
    expect(server.files.has(att.id)).toBe(true);
    expect((await a.attachments.get(att.id))?.uploaded).toBe(1);

    await new SyncEngine(b, server).syncNow();
    const copy = await b.blobs.get(att.id);
    expect(copy?.blob.size).toBe(3);
  });

  it("generates ids the server schema accepts", () => {
    expect(SYNC_SCHEMAS.trips.shape.id.safeParse(newId()).success).toBe(true);
  });
});

import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { PullResponse, PushResponse, Trip } from "../../shared/schema";
import { createSession } from "../../worker/auth/session";
import { api, loggedInCookie } from "./helpers";

let cookie: string;

beforeEach(async () => {
  cookie = await loggedInCookie();
});

function trip(overrides: Partial<Trip> = {}): Trip {
  return {
    id: crypto.randomUUID(),
    updated_at: 1_000,
    deleted: 0,
    name: "京都",
    start_date: "2027-03-26",
    end_date: "2027-03-28",
    party_size: 2,
    time_zone: "Asia/Tokyo",
    ...overrides,
  };
}

function postPush(changes: unknown[], as = cookie): Promise<Response> {
  return api("/api/sync/push", {
    method: "POST",
    cookie: as,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ changes }),
  });
}

/** Changes without a base_version are sent as new rows. */
async function push(changes: { table: string; row: unknown; base_version?: number | null }[], as = cookie): Promise<PushResponse> {
  const res = await postPush(
    changes.map((c) => ({ base_version: null, ...c })),
    as,
  );
  expect(res.status).toBe(200);
  return res.json<PushResponse>();
}

async function pull(since: number, limit?: number, as = cookie): Promise<PullResponse> {
  const q = limit ? `since=${since}&limit=${limit}` : `since=${since}`;
  const res = await api(`/api/sync/pull?${q}`, { cookie: as });
  expect(res.status).toBe(200);
  return res.json<PullResponse>();
}

async function otherUserCookie(): Promise<string> {
  const userId = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO users (id, username, created_at) VALUES (?, ?, 0)").bind(userId, `other-${userId}`).run();
  const { cookieValue } = await createSession(env.DB, env.SESSION_SECRET, userId, undefined, Date.now());
  return `__Host-tp_session=${cookieValue}`;
}

describe("sync push", () => {
  it("applies a new row, returns its version, and pulls it with the version but no server-only columns", async () => {
    const t = trip();
    const res = await push([{ table: "trips", row: t }]);
    const version = res.applied[0]?.version ?? -1;
    expect(res).toEqual({ applied: [{ table: "trips", id: t.id, version }], stale: [], rejected: [] });

    const pulled = await pull(0);
    expect(pulled.changes).toContainEqual({ table: "trips", row: { ...t, version } });
  });

  it("numbers the rows of one push in order", async () => {
    const [a, b] = [trip(), trip()];
    const res = await push([
      { table: "trips", row: a },
      { table: "trips", row: b },
    ]);
    const [va, vb] = res.applied.map((r) => r.version);
    expect(vb).toBe((va ?? 0) + 1);
    const pulled = (await pull(0)).changes.filter((c) => c.row.id === a.id || c.row.id === b.id);
    expect(pulled.map((c) => c.row.version)).toEqual([va, vb]);
  });

  it("writes an edit only while the cloud is still at its base version", async () => {
    const t = trip({ name: "v1" });
    const v1 = (await push([{ table: "trips", row: t }])).applied[0]?.version ?? -1;

    const fromV1 = await push([{ table: "trips", row: { ...t, name: "v2" }, base_version: v1 }]);
    const v2 = fromV1.applied[0]?.version ?? -1;
    expect(v2).toBeGreaterThan(v1);

    const staleEdit = await push([{ table: "trips", row: { ...t, name: "from old base", updated_at: 9_999_999 }, base_version: v1 }]);
    expect(staleEdit.applied).toEqual([]);
    expect(staleEdit.stale).toEqual([{ table: "trips", row: { ...t, name: "v2", version: v2 } }]);
  });

  it("does not let updated_at decide: an edit from the current base wins even if stamped earlier", async () => {
    const t = trip({ updated_at: 5_000 });
    const v1 = (await push([{ table: "trips", row: t }])).applied[0]?.version ?? -1;
    const res = await push([{ table: "trips", row: { ...t, updated_at: 1, name: "older clock" }, base_version: v1 }]);
    expect(res.applied).toHaveLength(1);
  });

  it("treats a row without a base as new: it never replaces an existing row", async () => {
    const t = trip({ name: "first" });
    const v1 = (await push([{ table: "trips", row: t }])).applied[0]?.version ?? -1;
    const res = await push([{ table: "trips", row: { ...t, name: "second", updated_at: 9_000 } }]);
    expect(res.applied).toEqual([]);
    expect(res.stale).toEqual([{ table: "trips", row: { ...t, version: v1 } }]);
  });

  it("refuses a whole push from an app version that sends no base version", async () => {
    const t = trip();
    const res = await postPush([{ table: "trips", row: t, base_version: null }, { table: "trips", row: trip() }]);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "upgrade_required" });
    const stored = await env.DB.prepare("SELECT id FROM trips WHERE id = ?").bind(t.id).first();
    expect(stored).toBeNull();
  });

  it("rejects a malformed base version", async () => {
    const res = await push([{ table: "trips", row: trip(), base_version: -1 }]);
    expect(res.rejected.map((r) => r.reason)).toEqual(["invalid_row"]);
  });

  it("clamps edits stamped far in the future", async () => {
    const t = trip({ updated_at: Date.now() + 365 * 86_400_000 });
    await push([{ table: "trips", row: t }]);
    const stored = await env.DB.prepare("SELECT updated_at FROM trips WHERE id = ?").bind(t.id).first<{ updated_at: number }>();
    expect(stored?.updated_at).toBeLessThanOrEqual(Date.now() + 5 * 60 * 1000);
  });

  it("rejects invalid rows and unknown tables without failing the batch", async () => {
    const good = trip();
    const res = await push([
      { table: "trips", row: good },
      { table: "trips", row: { ...trip(), party_size: 0 } },
      { table: "users", row: { id: "x" } },
      { table: "stops", row: { ...trip(), kind: "sight" } },
    ]);
    expect(res.applied.map((r) => r.id)).toEqual([good.id]);
    expect(res.rejected.map((r) => r.reason)).toEqual(["invalid_row", "unknown_table", "invalid_row"]);
  });

  it("ignores user_id sent by the client", async () => {
    const t = trip();
    await push([{ table: "trips", row: { ...t, user_id: "someone-else" } }]);
    const me = await (await api("/api/auth/me", { cookie })).json<{ userId: string }>();
    const stored = await env.DB.prepare("SELECT user_id FROM trips WHERE id = ?").bind(t.id).first<{ user_id: string }>();
    expect(stored?.user_id).toBe(me.userId);
  });

  it("never lets one user overwrite or read another user's row", async () => {
    const other = await otherUserCookie();
    const theirs = trip({ name: "theirs" });
    await push([{ table: "trips", row: theirs }], other);

    const attempt = await push([{ table: "trips", row: { ...theirs, updated_at: 9_999, name: "hijack" } }]);
    expect(attempt.applied).toEqual([]);
    expect(attempt.stale).toEqual([]);
    expect(attempt.rejected).toEqual([{ table: "trips", id: theirs.id, reason: "conflict" }]);

    const mine = await pull(0);
    expect(mine.changes.map((c) => c.row.id)).not.toContain(theirs.id);
    const stored = await env.DB.prepare("SELECT name FROM trips WHERE id = ?").bind(theirs.id).first<{ name: string }>();
    expect(stored?.name).toBe("theirs");
  });

  it("does not accept the server-owned uploaded flag from clients", async () => {
    const att = {
      id: crypto.randomUUID(),
      updated_at: 1,
      deleted: 0,
      reservation_id: crypto.randomUUID(),
      filename: "a.pdf",
      content_type: "application/pdf",
      size: 10,
      uploaded: 1,
    };
    await push([{ table: "attachments", row: att }]);
    const stored = await env.DB.prepare("SELECT uploaded, r2_key FROM attachments WHERE id = ?")
      .bind(att.id)
      .first<{ uploaded: number; r2_key: string }>();
    expect(stored?.uploaded).toBe(0);
    expect(stored?.r2_key).toMatch(new RegExp(`^users/[0-9a-f-]+/attachments/${att.id}$`));
  });

  it("rejects more than 100 changes per push", async () => {
    const res = await postPush(Array.from({ length: 101 }, () => ({ table: "trips", row: trip(), base_version: null })));
    expect(res.status).toBe(400);
  });

  it("stores an item title and an unbound item, and accepts reservations from app versions without a title", async () => {
    const base = {
      updated_at: 1_000,
      deleted: 0,
      trip_id: crypto.randomUUID(),
      time: "12:00",
      party_size: 2,
      code: null,
      url: null,
      status: "confirmed",
    };
    const old = { ...base, id: crypto.randomUUID(), stop_id: crypto.randomUUID() };
    const unbound = { ...base, id: crypto.randomUUID(), stop_id: null, title: "護照影本" };
    const tooLong = { ...base, id: crypto.randomUUID(), stop_id: null, title: "x".repeat(201) };
    const res = await push([
      { table: "reservations", row: old },
      { table: "reservations", row: unbound },
      { table: "reservations", row: tooLong },
    ]);
    expect(res.rejected.map((r) => r.id)).toEqual([tooLong.id]);
    const { changes } = await pull(0);
    const rows = Object.fromEntries(
      changes.filter((c) => c.table === "reservations").map((c) => [c.row.id, c.row as { title: string | null; stop_id: string | null }]),
    );
    expect(rows[old.id]).toMatchObject({ title: null, stop_id: old.stop_id });
    expect(rows[unbound.id]).toMatchObject({ title: "護照影本", stop_id: null });
  });

  it("stores a leg note and accepts legs from app versions without one", async () => {
    const leg = {
      id: crypto.randomUUID(),
      updated_at: 1_000,
      deleted: 0,
      trip_id: crypto.randomUUID(),
      from_stop_id: crypto.randomUUID(),
      to_stop_id: crypto.randomUUID(),
      mode: "transit",
      minutes: 25,
      steps: null,
      polyline: null,
      source: "manual",
      fetched_at: null,
      query_depart_at: null,
    };
    const noted = { ...leg, id: crypto.randomUUID(), from_stop_id: crypto.randomUUID(), note: "JR 奈良線 2 號月台" };
    const res = await push([
      { table: "legs", row: leg },
      { table: "legs", row: noted },
    ]);
    expect(res.rejected).toEqual([]);
    const { changes } = await pull(0);
    const notes = Object.fromEntries(changes.filter((c) => c.table === "legs").map((c) => [c.row.id, (c.row as { note: string | null }).note]));
    expect(notes).toEqual({ [leg.id]: null, [noted.id]: "JR 奈良線 2 號月台" });
  });

  it("requires a session", async () => {
    const res = await api("/api/sync/push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ changes: [] }),
    });
    expect(res.status).toBe(401);
  });
});

describe("sync pull", () => {
  it("returns changes in write order across tables and resumes from the cursor", async () => {
    const start = (await pull(0)).cursor;
    const t = trip();
    const day = { id: crypto.randomUUID(), updated_at: 1, deleted: 0, trip_id: t.id, date: "2027-03-26", depart_time: "09:00" };
    const v1 = (await push([{ table: "trips", row: t }])).applied[0]?.version ?? -1;
    await push([{ table: "days", row: day }]);
    await push([{ table: "trips", row: { ...t, updated_at: 5_000, name: "renamed" }, base_version: v1 }]);

    const after = await pull(start);
    expect(after.changes.map((c) => [c.table, c.row.id])).toEqual([
      ["days", day.id],
      ["trips", t.id],
    ]);
    expect(after.changes[1]?.row).toMatchObject({ name: "renamed" });
    expect(after.more).toBe(false);

    expect((await pull(after.cursor)).changes).toEqual([]);
  });

  it("delivers a late upload of an old edit to a device that already synced", async () => {
    const cursor = (await pull(0)).cursor;
    const offlineEdit = trip({ updated_at: 1 });
    await push([{ table: "trips", row: offlineEdit }]);
    const next = await pull(cursor);
    expect(next.changes.map((c) => c.row.id)).toContain(offlineEdit.id);
  });

  it("includes soft-deleted rows", async () => {
    const t = trip();
    const v1 = (await push([{ table: "trips", row: t }])).applied[0]?.version ?? -1;
    const cursor = (await pull(0)).cursor;
    const res = await push([{ table: "trips", row: { ...t, updated_at: 2_000, deleted: 1 }, base_version: v1 }]);
    const v2 = res.applied[0]?.version ?? -1;
    expect((await pull(cursor)).changes).toEqual([{ table: "trips", row: { ...t, updated_at: 2_000, deleted: 1, version: v2 } }]);
  });

  it("pages with limit and more", async () => {
    const cursor = (await pull(0)).cursor;
    await push(Array.from({ length: 5 }, () => ({ table: "trips", row: trip() })));
    const first = await pull(cursor, 3);
    expect(first.changes).toHaveLength(3);
    expect(first.more).toBe(true);
    const second = await pull(first.cursor, 3);
    expect(second.changes).toHaveLength(2);
    expect(second.more).toBe(false);
  });

  it("rejects a bad cursor", async () => {
    expect((await api("/api/sync/pull?since=-1", { cookie })).status).toBe(400);
    expect((await api("/api/sync/pull?since=abc", { cookie })).status).toBe(400);
  });
});

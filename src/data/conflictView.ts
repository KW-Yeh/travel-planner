import type { AnyRow, Attachment, Day, Leg, Reservation, Stop, SyncTable, Trip } from "../../shared/schema";
import { describeDate, formatDuration } from "../../shared/time";
import { db as defaultDb, withoutVersion, type TravelDB } from "../db/db";
import { rowsToRevive, type Conflict } from "../sync/conflicts";
import { DELETED_GROUP, joinNotes, mergeRow, type Side } from "../sync/merge";
import { GROUP_LABEL, KIND_LABEL, MODE_LABEL, STATUS_LABEL, TABLE_LABEL } from "./labels";

export const EMPTY = "（空白）";

export type GroupView = {
  group: string;
  label: string;
  local: string;
  cloud: string;
  /** Text of "keep both" for note groups; null when the joined note would not fit. */
  joined: string | null;
  joinable: boolean;
};

export type ConflictView = {
  table: SyncTable;
  id: string;
  title: string;
  groups: GroupView[];
  /** What keeping each side of a delete conflict would also bring back, e.g. "停靠點「清水寺」". */
  revives: Record<Side, string[]>;
  /** Attachments of the same delete that cannot come back because their files are gone. */
  lost: Record<Side, string[]>;
};

function shortDate(iso: string): string {
  const d = describeDate(iso);
  return `${d.md}（${d.weekday}）`;
}

const text = (v: unknown): string => (typeof v === "string" && v.trim() !== "" ? v : EMPTY);

async function stopName(database: TravelDB, id: string | null | undefined): Promise<string> {
  return (id && (await database.stops.get(id))?.name) || "已刪除的地點";
}

async function dayText(database: TravelDB, dayId: string | null): Promise<string> {
  if (!dayId) return "尚未排入";
  const day = await database.days.get(dayId);
  return day ? shortDate(day.date) : "已刪除的日子";
}

/** One line describing a group's value on one side. */
async function formatGroup(database: TravelDB, table: SyncTable, group: string, row: AnyRow): Promise<string> {
  if (group === DELETED_GROUP) return row.deleted === 1 ? "刪除" : "保留";
  switch (table) {
    case "trips": {
      const t = row as Trip;
      if (group === "name") return text(t.name);
      if (group === "dates") return t.start_date && t.end_date ? `${shortDate(t.start_date)} – ${shortDate(t.end_date)}` : EMPTY;
      if (group === "party") return `${t.party_size} 人`;
      return t.time_zone;
    }
    case "days": {
      const d = row as Day;
      return group === "date" ? shortDate(d.date) : d.depart_time;
    }
    case "stops": {
      const s = row as Stop;
      if (group === "place") return s.address ? `${s.name} · ${s.address}` : s.name;
      if (group === "order") return await dayText(database, s.day_id);
      if (group === "kind") return KIND_LABEL[s.kind];
      if (group === "arrival") return s.arrival_mode === "fixed" && s.fixed_time ? `固定 ${s.fixed_time} 抵達` : "依前一站自動計算";
      if (group === "stay") return formatDuration(s.stay_minutes);
      return text(s.note);
    }
    case "legs": {
      const l = row as Leg;
      if (group === "note") return text(l.note);
      const minutes = l.minutes === null ? "時間未定" : formatDuration(l.minutes);
      return `${MODE_LABEL[l.mode]} · ${minutes} · ${l.source === "manual" ? "手動輸入" : "自動查詢"}`;
    }
    case "reservations": {
      const r = row as Reservation;
      if (group === "title") return text(r.title);
      if (group === "stop") return r.stop_id ? await stopName(database, r.stop_id) : "未綁定";
      if (group === "time") return text(r.time);
      if (group === "party") return r.party_size === null ? EMPTY : `${r.party_size} 人`;
      if (group === "code") return text(r.code);
      if (group === "url") return text(r.url);
      return STATUS_LABEL[r.status];
    }
    case "attachments":
      return (row as Attachment).filename;
  }
}

async function titleOf(database: TravelDB, table: SyncTable, row: AnyRow): Promise<string> {
  const label = TABLE_LABEL[table];
  switch (table) {
    case "trips":
      return `${label}：${(row as Trip).name}`;
    case "days":
      return `${label}：${shortDate((row as Day).date)}`;
    case "stops":
      return `${label}：${(row as Stop).name}`;
    case "legs":
      return `${label}：${await stopName(database, (row as Leg).from_stop_id)} → ${await stopName(database, (row as Leg).to_stop_id)}`;
    case "reservations":
      return `${label}：${(row as Reservation).title ?? (await stopName(database, (row as Reservation).stop_id))}`;
    case "attachments":
      return `${label}：${(row as Attachment).filename}`;
  }
}

async function reviveText(database: TravelDB, refs: { table: SyncTable; row: AnyRow }[]): Promise<string[]> {
  return Promise.all(
    refs.map(async ({ table, row }) => {
      const title = await titleOf(database, table, row);
      return title.replace("：", "「") + "」";
    }),
  );
}

export async function buildConflictView(conflict: Conflict, database: TravelDB = defaultDb): Promise<ConflictView> {
  const { table } = conflict;
  const cloud = withoutVersion(conflict.conflict.cloud);
  const local = conflict.row;
  const merged = mergeRow(table, conflict.base, local, cloud).row;
  const labels: Record<string, string> = GROUP_LABEL[table];

  const groups = await Promise.all(
    conflict.conflict.groups.map(async (g): Promise<GroupView> => {
      const field = g.fields[0] ?? "";
      const joined = g.canJoin ? joinNotes((cloud as Record<string, unknown>)[field], (local as Record<string, unknown>)[field]) : null;
      return {
        group: g.group,
        label: g.group === DELETED_GROUP ? "刪除或保留" : (labels[g.group] ?? g.group),
        local: await formatGroup(database, table, g.group, local),
        cloud: await formatGroup(database, table, g.group, cloud),
        joined,
        joinable: g.group === "note",
      };
    }),
  );

  const isDelete = conflict.conflict.groups.some((g) => g.group === DELETED_GROUP);
  const revives: Record<Side, string[]> = { local: [], cloud: [] };
  const lost: Record<Side, string[]> = { local: [], cloud: [] };
  if (isDelete) {
    for (const [side, row] of [
      ["local", local],
      ["cloud", cloud],
    ] as const) {
      const revival = await rowsToRevive(conflict, row, database);
      revives[side] = await reviveText(database, revival.revive);
      lost[side] = await reviveText(database, revival.lost);
    }
  }

  const title = await titleOf(database, table, local.deleted === 1 ? cloud : merged);
  return { table, id: conflict.id, title, groups, revives, lost };
}

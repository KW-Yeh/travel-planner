import type { AnyRow, SyncTable } from "../../shared/schema";

/** Fields compared and chosen together. Fields not listed (ids, parents, server-owned) always follow the cloud. */
export const FIELD_GROUPS = {
  trips: { name: ["name"], dates: ["start_date", "end_date"], party: ["party_size"], time_zone: ["time_zone"] },
  days: { depart: ["depart_time"], date: ["date"] },
  stops: {
    place: ["place_id", "name", "address", "lat", "lng", "place_fetched_at"],
    order: ["day_id", "position"],
    kind: ["kind"],
    arrival: ["arrival_mode", "fixed_time"],
    stay: ["stay_minutes"],
    note: ["note"],
  },
  legs: {
    route: ["mode", "minutes", "steps", "polyline", "source", "fetched_at", "query_depart_at"],
    note: ["note"],
  },
  reservations: { title: ["title"], stop: ["stop_id"], time: ["time"], party: ["party_size"], code: ["code"], url: ["url"], status: ["status"] },
  attachments: { filename: ["filename"] },
} as const satisfies Record<SyncTable, Record<string, readonly string[]>>;

/** Groups offering "keep both", with the column's length limit. */
const JOINABLE: Partial<Record<string, number>> = { "stops.note": 5000, "legs.note": 2000 };

export const DELETED_GROUP = "deleted";

export type Side = "local" | "cloud";
export type Choice = Side | "both";

export type ConflictGroup = {
  /** A key of FIELD_GROUPS[table], or DELETED_GROUP when one side deleted the row and the other edited it. */
  group: string;
  fields: readonly string[];
  /** Whether "keep both" can be offered: a note group whose joined text fits the column. */
  canJoin: boolean;
};

export type MergeResult = {
  /** The merged row; conflicting groups hold this device's values until the user decides. */
  row: AnyRow;
  conflicts: ConflictGroup[];
};

type Fields = Record<string, unknown>;

function same(a: Fields, b: Fields, fields: readonly string[]): boolean {
  return fields.every((f) => Object.is(a[f] ?? null, b[f] ?? null));
}

function pick(target: Fields, from: Fields, fields: readonly string[]): void {
  for (const f of fields) target[f] = from[f] ?? null;
}

/** Fetched data both devices wrote on their own: the newer fetch wins without asking. */
function autoResolve(table: SyncTable, group: string, local: Fields, cloud: Fields): Side | null {
  const newer = (key: string): Side => ((local[key] as number | null) ?? -1) > ((cloud[key] as number | null) ?? -1) ? "local" : "cloud";
  if (table === "legs" && group === "route" && local.source === "google" && cloud.source === "google") {
    return newer("fetched_at");
  }
  if (table === "stops" && group === "place" && local.place_id !== null && local.place_id === cloud.place_id && local.name === cloud.name) {
    return newer("place_fetched_at");
  }
  return null;
}

export function joinNotes(cloud: unknown, local: unknown): string {
  return [cloud, local].filter((v): v is string => typeof v === "string" && v.length > 0).join("\n\n");
}

const GROUPS: Record<SyncTable, Record<string, readonly string[]>> = FIELD_GROUPS;

function groupsOf(table: SyncTable): [string, readonly string[]][] {
  return Object.entries(GROUPS[table]);
}

/**
 * Three-way merge of one row. `base` is the cloud row this device's edit started from, or null when
 * unknown (a row both devices created, or an edit queued before this app version).
 */
export function mergeRow(table: SyncTable, base: AnyRow | null, local: AnyRow, cloud: AnyRow): MergeResult {
  const b = base as Fields | null;
  const l = local as Fields;
  const c = cloud as Fields;
  const changed = (side: Fields, fields: readonly string[]) => b === null || !same(b, side, fields);
  const groups = groupsOf(table);

  let deleted = cloud.deleted;
  if (local.deleted !== cloud.deleted) {
    const deleter = local.deleted === 1 ? l : c;
    const keeper = local.deleted === 1 ? c : l;
    const deleterMoved = b === null || b.deleted !== deleter.deleted;
    const keeperEdited = groups.some(([, fields]) => changed(keeper, fields));
    if (deleterMoved && keeperEdited) {
      return { row: local, conflicts: [{ group: DELETED_GROUP, fields: ["deleted"], canJoin: false }] };
    }
    deleted = (deleterMoved ? deleter : keeper).deleted as 0 | 1;
  }

  const row: Fields = { ...c, deleted };
  const conflicts: ConflictGroup[] = [];
  for (const [group, fields] of groups) {
    if (same(l, c, fields)) continue;
    const localChanged = changed(l, fields);
    const cloudChanged = changed(c, fields);
    if (localChanged && !cloudChanged) {
      pick(row, l, fields);
      continue;
    }
    if (!localChanged) continue;
    const auto = autoResolve(table, group, l, c);
    if (auto) {
      if (auto === "local") pick(row, l, fields);
      continue;
    }
    pick(row, l, fields);
    const limit = JOINABLE[`${table}.${group}`];
    const canJoin = limit !== undefined && joinNotes(c[fields[0] ?? ""], l[fields[0] ?? ""]).length <= limit;
    conflicts.push({ group, fields, canJoin });
  }
  return { row: row as AnyRow, conflicts };
}

/** Whether two versions of a row agree on everything a user can change. */
export function sameContent(table: SyncTable, a: AnyRow, b: AnyRow): boolean {
  return a.deleted === b.deleted && groupsOf(table).every(([, fields]) => same(a, b, fields));
}

/** Builds the row the user chose. `merged` is mergeRow's row; each conflict needs a choice. */
export function applyChoices(
  merged: AnyRow,
  local: AnyRow,
  cloud: AnyRow,
  conflicts: ConflictGroup[],
  choices: Readonly<Record<string, Choice>>,
): AnyRow {
  const deleted = conflicts.find((c) => c.group === DELETED_GROUP);
  if (deleted) return choices[DELETED_GROUP] === "local" ? local : cloud;
  const row: Fields = { ...merged };
  for (const conflict of conflicts) {
    const choice = choices[conflict.group];
    if (choice === undefined) throw new Error(`no choice for ${conflict.group}`);
    if (choice === "both") {
      if (!conflict.canJoin) throw new Error(`${conflict.group} cannot keep both`);
      const field = conflict.fields[0] ?? "";
      row[field] = joinNotes((cloud as Fields)[field], (local as Fields)[field]);
    } else {
      pick(row, choice === "local" ? local : cloud, conflict.fields);
    }
  }
  return row as AnyRow;
}

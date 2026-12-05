import type { LegMode, ReservationStatus, StopKind, SyncTable } from "../../shared/schema";
import type { FIELD_GROUPS } from "../sync/merge";

export const KIND_LABEL: Record<StopKind, string> = {
  sight: "景點",
  food: "餐廳",
  lodging: "住宿",
  transport: "交通",
  other: "其他",
};

/** Default stay when a type is picked; the user can change it. */
export const KIND_DEFAULT_STAY: Record<StopKind, number> = {
  sight: 90,
  food: 60,
  lodging: 0,
  transport: 15,
  other: 30,
};

export const MODE_LABEL: Record<LegMode, string> = {
  transit: "大眾運輸",
  drive: "開車／計程車",
  walk: "步行",
  bicycle: "自行車",
};

export const MODE_SHORT: Record<LegMode, string> = {
  transit: "大眾運輸",
  drive: "開車",
  walk: "步行",
  bicycle: "自行車",
};

export const STATUS_LABEL: Record<ReservationStatus, string> = {
  confirmed: "已確認",
  pending: "待確認",
  payment_due: "需付款",
};

export const STAY_OPTIONS = [0, 15, 30, 45, 60, 75, 90, 105, 120, 150, 180, 210, 240, 300, 360, 480, 600, 720];

export const TABLE_LABEL: Record<SyncTable, string> = {
  trips: "行程",
  days: "天",
  stops: "停靠點",
  legs: "交通路段",
  reservations: "附件",
  attachments: "附件",
};

/** Names of the merge field groups in src/sync/merge.ts, shown on the conflict screen. */
export const GROUP_LABEL: { [T in SyncTable]: Record<keyof (typeof FIELD_GROUPS)[T], string> } = {
  trips: { name: "名稱", dates: "日期", party: "人數", time_zone: "時區" },
  days: { depart: "出發時間", date: "日期" },
  stops: { place: "地點", order: "排序", kind: "類型", arrival: "抵達方式", stay: "停留時間", note: "備註" },
  legs: { route: "交通方式與時間", note: "備註" },
  reservations: { title: "名稱", stop: "綁定的地點", time: "訂位時間", party: "人數", code: "訂位代號", url: "確認連結", status: "狀態" },
  attachments: { filename: "檔名" },
};

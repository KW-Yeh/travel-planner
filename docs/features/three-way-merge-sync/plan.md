# Plan：三方合併同步

- 狀態：已確認
- 對應 Spec：[spec.md](./spec.md)
- Spec 確認依據：spec.md 2026-12-04 版，2026-12-04 確認。
- 更新日期：2026-12-04
- 確認紀錄：2026-12-04 使用者確認 Spec 與 Plan，授權依計畫實作。

## 現有程式碼調查

| 檔案 | 現有行為與調查依據 |
| --- | --- |
| [worker/sync/routes.ts](../../../worker/sync/routes.ts) | `POST /push` 對每筆資料做 upsert，條件是 `excluded.updated_at > table.updated_at`。寫不進去的資料放進 `stale` 回傳雲端版本。`version` 由 `sync_counter` 依提交順序配發，但 `SERVER_ONLY_COLUMNS` 會把它從回應中拿掉，所以用戶端不知道每筆資料的雲端版本。`GET /pull` 依 `version` 分頁。 |
| [shared/schema.ts](../../../shared/schema.ts) | 各資料表的 Zod schema，`PushResponse`／`PullResponse` 型別，`MAX_CLOCK_SKEW_MS`。`isNewer` 只剩定義，沒有呼叫端。 |
| [src/db/mutate.ts](../../../src/db/mutate.ts) | `writeRows` 是本機所有寫入的唯一入口（`updateRow`、`softDelete` 也經過它）。它會寫入本機資料表，並把整筆資料放進 `outbox`，同一筆只保留最新一份。 |
| [src/db/db.ts](../../../src/db/db.ts) | Dexie 目前是 version 3。`outbox` 的 key 是 `[table+id]`。 |
| [src/sync/engine.ts](../../../src/sync/engine.ts) | 同步順序是 push、上傳附件、pull、下載附件。`applyPushResult` 收到 `stale` 時，直接用雲端版本覆蓋本機。`pullAll` 會跳過有待上傳修改的資料，其餘資料依 `updated_at` 比較。非 401 的 `ApiError` 只會把狀態設成 `error`，`outbox` 不會被清掉，舊版 App 遇到新伺服器拒絕時可以依靠這一點保住修改。 |
| [src/data/actions.ts](../../../src/data/actions.ts)、[src/data/bookings.ts](../../../src/data/bookings.ts) | 使用者操作都透過 `writeRows`。刪除停靠點時，交通路段、訂位、附件在同一次 `writeRows` 一起刪除，所以可以用同一個操作 id 找回連帶刪除的資料。 |
| [src/maps/routes.ts](../../../src/maps/routes.ts)、[src/maps/places.ts](../../../src/maps/places.ts) | 自動寫入：路線查詢結果寫入交通路段（`source: "google"`），地點座標在 25 天後自動重新取得。Spec 規定這兩種衝突要自動解決。 |
| [shared/ids.ts](../../../shared/ids.ts) | 交通路段 id 由起訖停靠點推算，兩台裝置建立同一段路時 id 相同，所以會出現「沒有原版、雲端已存在」的情況。 |
| [shared/position.ts](../../../shared/position.ts) | 排序用分數鍵，`byPosition` 在鍵相同時用 id 排序，所以兩台裝置產生相同排序鍵也不會出錯。 |
| [src/components/SyncStatus.tsx](../../../src/components/SyncStatus.tsx) | 底部同步狀態列，用 `outbox.count()` 顯示待上傳筆數。 |
| [vite.config.ts](../../../vite.config.ts)、[sw/sw.ts](../../../sw/sw.ts) | `registerType: "autoUpdate"` 加上 `skipWaiting`、`clientsClaim`，舊版頁面重新載入後就會換成新版。 |
| [test/worker/sync.test.ts](../../../test/worker/sync.test.ts)、[src/sync/engine.test.ts](../../../src/sync/engine.test.ts) | 現有的「保留較新寫入」測試（`keeps the newer write...`、`keeps the newer edit when two offline devices...`）描述的是要淘汰的行為，需要改寫。 |

## 方案與取捨

**伺服器只做條件寫入，合併在用戶端做。** 每筆待上傳的修改都帶著 `base_version`，也就是它根據的雲端版本號。伺服器只在雲端版本等於 `base_version` 時寫入，否則回傳目前的雲端版本。合併需要原版內容，原版只有用戶端有，而且衝突要由使用者在用戶端決定，所以合併放在用戶端。伺服器邏輯會比現在更簡單。

**原版存在待上傳佇列裡。** `writeRows` 為一筆資料建立第一個 `outbox` 項目時，把當下的本機資料（也就是最後一次同步到的雲端版本）存成 `base`，連同 `base_version`。同一筆資料之後再修改，`base` 維持不變。

**不採用的方案：**

- 伺服器端合併：伺服器得保存每個版本的歷史才能找到原版，D1 的儲存量和寫入量都會大幅增加。
- 只改成「雲端一律勝出」：這是上一輪討論的方案，但會默默丟掉沒有衝突的本機修改，不符合使用者的要求。
- 欄位層級的時間戳記（每個欄位記錄自己的 `updated_at`）：可以自動合併，但兩邊都改同一欄位時仍是時間較晚的勝出，做不到讓使用者決定。

**舊版 App 的相容處理。** 推送請求沒有 `base_version` 時，伺服器回 409 `upgrade_required`，整批都不寫入。舊版 App 會把它當成一般錯誤並保留 `outbox`，重新載入換成新版後，資料庫遷移會接手處理那些修改。

## 預計修改

| 檔案 | 修改內容 | 對應驗收條件 |
| --- | --- | --- |
| `shared/schema.ts` | 推送項目改成 `{ table, row, base_version: number \| null }`。`PushResponse.applied` 加上 `version`；`stale` 與 `PullResponse.changes` 的資料都帶 `version`。新增 `Versioned<T>` 型別（資料加上 `version: number \| null`）。刪除沒有呼叫端的 `isNewer`。 | AC-1、AC-8 |
| `worker/sync/routes.ts` | upsert 條件改成 `table.version = base_version AND table.user_id = excluded.user_id`；`base_version` 為 null 時只能新增，id 已存在就回 `stale`。第一個語句用 `RETURNING value` 取得計數器，算出每筆的新版本號放進 `applied`。`version` 不再從回應中移除。缺少 `base_version` 時整批回 409。`updated_at` 的時鐘上限保留，但只用於顯示，不再影響勝負。 | AC-2、AC-8、AC-9 |
| `src/sync/merge.ts`（新增） | `FIELD_GROUPS`：每個資料表的欄位群組，內容同 Spec 表格。`mergeRow(table, base, local, cloud)` 回傳 `{ row, conflicts }`，處理群組比較、刪除與修改的衝突、沒有原版的情況，以及自動寫入群組的規則（路線群組比 `fetched_at`，地點群組在 `place_id` 相同時比 `place_fetched_at`）。這是純函式，不碰資料庫。 | AC-1、AC-2、AC-6、AC-9 |
| `src/db/db.ts` | Dexie version 4。`OutboxEntry` 加上 `base`、`base_version`、`op`（同一次 `writeRows` 的操作 id）、`conflict`（雲端版本與衝突群組，沒有衝突時為 null）。升級時本機資料補上 `version: null`；既有 `outbox` 項目設 `base: null`、`base_version: null`；同步游標歸零，讓下一次 pull 補齊所有資料的雲端版本號。 | AC-7 |
| `src/db/mutate.ts` | `writeRows` 依上面的規則記錄 `base`、`base_version`、`op`。如果那筆資料目前有衝突，重新用新的本機版本和已存的雲端版本執行 `mergeRow`，更新衝突內容。 | AC-3、Spec「衝突未解決時又修改」 |
| `src/sync/engine.ts` | `pushAll` 跳過有衝突的項目，並送出 `base_version`。`applyPushResult` 遇到 `applied` 時更新本機的 `version`；那筆在上傳期間又被修改時，把 `outbox` 的 `base` 改成剛送出的版本。遇到 `stale` 時執行 `mergeRow`：沒有衝突就把合併結果寫回本機與 `outbox` 並繼續推送，有衝突就記錄在 `conflict`。`pullAll` 在沒有待上傳修改時一律採用雲端版本；有衝突的項目則用新的雲端版本重新比對。 | AC-1、AC-2、AC-4、AC-6 |
| `src/sync/conflicts.ts`（新增） | `resolveConflict(table, id, choices)`：依使用者的選擇（`local`、`cloud`，備註群組另有 `both`）組出結果，寫入本機，更新 `outbox`（`base` 改成雲端版本、清除 `conflict`），觸發同步。選擇保留一筆被刪除的資料時，用 `op` 找出同一次操作刪除的其他資料一起恢復，並依 Spec 的上層規則恢復上層資料。`useConflicts()` 提供衝突清單給畫面使用。 | AC-3、AC-5 |
| `src/screens/Conflicts.tsx`（新增）、`src/App.tsx` | 新路由 `/conflicts`。每個衝突項目以資料名稱當標題，列出衝突群組，每組有「這台裝置」與「雲端」兩個選項，值用既有的格式與 [labels.ts](../../../src/data/labels.ts) 顯示。備註群組多一個「兩段都保留」選項，超過字數上限時停用。全部選完才能套用。 | AC-3、AC-3b、AC-5 |
| `src/data/labels.ts` | 欄位群組的中文名稱。 | AC-3 |
| `src/components/SyncStatus.tsx` | 有衝突時顯示「N 筆需要你決定」，連到 `/conflicts`；待上傳筆數不含有衝突的項目。 | AC-2 |
| `src/components/ConflictNotice.tsx`（新增）、`src/screens/StopEditor.tsx`、`src/screens/LegEditor.tsx`、`src/screens/TripForm.tsx` | 編輯畫面上方的提示「這筆資料與雲端有衝突，尚未決定」，連到衝突畫面。停靠點畫面也會檢查該停靠點的訂位與附件。 | Spec「衝突未解決時打開那筆資料」 |
| `test/worker/sync.test.ts` | 改寫以 `updated_at` 判斷勝負的測試，新增 `base_version` 相符與不符、只能新增、409、`applied` 版本號、時鐘超前不勝出等測試。 | AC-8、AC-9 |
| `src/sync/merge.test.ts`（新增） | 每條合併規則一個測試。 | AC-1、AC-2、AC-6 |
| `src/sync/engine.test.ts` | 改寫 `keeps the newer edit when two offline devices change the same row`，新增 AC-1 到 AC-7 的雙裝置情境。 | AC-1 到 AC-7 |
| `src/db/db.test.ts`（新增） | 用 fake-indexeddb 建立 version 3 的資料庫、放入待上傳修改，升級到 version 4 後檢查欄位與同步游標。 | AC-7 |
| `test/e2e/conflicts.spec.ts`（新增） | 兩個頁面模擬兩台裝置，透過畫面走完 AC-2、AC-3：一台離線修改、另一台修改，上線後狀態列出現提示，在衝突畫面選擇，最後兩台內容一致。 | AC-2、AC-3 |

## 實作順序

從 `main` 開 `feat/three-way-merge-sync` 分支。附件改名已依使用者指示先 commit 並 push 到 `main`。

1. **合併規則。** 新增 `merge.ts` 與測試，加入 `shared/schema.ts` 的型別。不改變任何現有行為。驗證：`npx tsc -b`、`npx vitest run src/sync/merge.test.ts`。
2. **協定與用戶端同步一起改。** 伺服器路由、Dexie version 4、`writeRows`、同步引擎。這三部分只改一半時 App 無法同步，所以放在同一個 commit。驗證：`npx vitest run`（含 worker 與 engine 測試）。
3. **解決衝突的資料層。** `conflicts.ts`，包含同次操作與上層資料的恢復。驗證：AC-3、AC-5 的 engine 測試。
4. **畫面。** 衝突畫面、同步狀態列、編輯畫面提示。驗證：`npx playwright test`，並在 375px 與 768px 寬度實際操作與截圖。
5. **整體驗收。** 執行全部檢查，把結果記在本文件的「實作與驗證紀錄」。

每個階段完成後在功能分支上 commit 一次。

## 風險與依賴

- **推送 API 契約改變。** Worker 與前端由同一個 Worker 一起部署，不會出現新前端配舊伺服器的情況。舊前端配新伺服器時，靠 409 與舊版保留 `outbox` 的行為處理，第 2 階段的 worker 測試會涵蓋這一點。
- **本機資料遷移。** 同步游標歸零後，第一次同步會重新下載使用者的全部資料。以單一帳號的資料量來說可以接受。
- **`outbox` 變大。** 每個待上傳項目多存一份原版；交通路段的 `polyline` 最多 200 KB。只影響離線期間累積的項目，同步後就清掉。
- **衝突反覆出現。** 衝突解決後再推送時，如果雲端又被改了，會再合併一次，可能產生新的衝突。這是正確行為，畫面要能處理衝突清單在使用者操作時變動的情況。
- **刪除的上層恢復可能連帶恢復使用者原本想刪的東西。** 例如保留一筆訂位時會恢復停靠點。衝突畫面在選項下方說明「會一起恢復停靠點：清水寺」，讓使用者知道後果。
- **重複的「天」不在這次範圍。** 兩台裝置離線時各自延長行程日期，會產生同一日期的兩筆「天」。這個問題現在就存在，本次不處理也不會更嚴重。

## 驗證計畫

專案的檢查命令來自 [README.md](../../../README.md)。

| 檢查 | 命令或操作 | 對應驗收條件 |
| --- | --- | --- |
| 型別 | `npx tsc -b` | 工程品質 |
| Lint | `npx eslint .` | 工程品質 |
| 單元與 Worker 測試 | `npx vitest run` | AC-1 到 AC-9 |
| E2E | `npx playwright test` | AC-2、AC-3，以及既有流程不退步 |
| 畫面 | 在 375px 與 768px 寬度開啟衝突畫面與有衝突的編輯畫面並截圖，確認沒有水平捲動、選項可用鍵盤操作 | AC-3 |

## 待確認事項

- 無。Spec 的三個待確認事項與附件改名的處理方式已在 2026-12-04 決定。

## 實作與驗證紀錄

2026-12-04，分支 `feat/three-way-merge-sync`，依計畫分 4 個 commit：

1. `7f32832` 合併規則（`src/sync/merge.ts`）。
2. `0076ab8` 協定、本機資料庫 v4、`writeRows`、同步引擎（含新增的 `src/sync/pending.ts`）。
3. `677b0dc` 解決衝突的資料層（`src/sync/conflicts.ts`）。
4. `fb04aaa` 衝突畫面、同步狀態列、編輯畫面提示。

與計畫不同的地方：

- 本機資料庫 v4 多了一個 `deletions` 表，記錄每筆本機刪除屬於哪一次操作。沒有衝突的連帶刪除會先上傳並離開 `outbox`，只靠 `outbox` 的 `op` 找不回來。
- 拉取時，有待上傳修改的資料一律立刻合併（計畫原本只寫有衝突的才合併），所以不必等到下一次推送失敗才合併。
- `FakeServer` 從 `src/sync/engine.test.ts` 移到 `src/sync/fakeServer.ts`，讓 `conflicts.test.ts` 也能用。

驗收條件對應的測試：

| 驗收條件 | 測試 |
| --- | --- |
| AC-1 | `src/sync/engine.test.ts`「merges offline edits to different fields of the same row (AC-1)」 |
| AC-2、AC-9 | `src/sync/engine.test.ts`「holds a conflicting edit for the user instead of overwriting the cloud, even with a later clock」；`test/worker/sync.test.ts`「does not let updated_at decide…」；`test/e2e/conflicts.spec.ts` |
| AC-3、AC-3b | `src/sync/conflicts.test.ts` 的三個選項測試；`test/e2e/conflicts.spec.ts` |
| AC-4 | `src/sync/engine.test.ts`「keeps syncing other rows while one waits on a conflict (AC-4)」 |
| AC-5 | `src/sync/conflicts.test.ts`「keeping a booking this device deleted with its stop brings the stop back too (AC-5)」，以及上層恢復與選擇刪除的兩個測試 |
| AC-6 | `src/sync/engine.test.ts`「settles routes both devices fetched from Google without asking (AC-6)」 |
| AC-7 | `src/db/db.test.ts` 兩個升級測試 |
| AC-8 | `test/worker/sync.test.ts`「refuses a whole push from an app version that sends no base version」 |

檢查結果（全部在 `fb04aaa` 上執行）：

| 檢查 | 結果 |
| --- | --- |
| `npx tsc -b` | 通過 |
| `npx eslint .` | 通過 |
| `npx vitest run` | 26 個檔案、233 個測試全部通過 |
| `npm run build` | 通過 |
| `npx playwright test` | 21 通過、1 失敗。失敗的是 `test/e2e/timeline.spec.ts:4`。這個測試在合併前的 `origin/main`（`b4583c2`）就會失敗，原因是 bookings 測試留下的行程也顯示時間衝突，讓定位抓到兩個元素。另一個 session 正在處理。 |
| 畫面 | 用臨時 Playwright 腳本在 375px 與 768px 截圖衝突畫面、停靠點編輯提示、同步狀態列，兩種寬度都沒有水平捲動（`scrollWidth - clientWidth` 為 0）。選項是原生 radio，可以用鍵盤操作。腳本沒有 commit。 |

未解決的限制：

- AC-5 原本寫「連帶刪除訂位與附件」，但 `deleteStop`（`src/data/actions.ts`）只會連帶刪除訂位和交通路段，不會刪除附件。測試照實際的連帶範圍驗證。被刪除停靠點的附件不會被刪除，這是既有行為，不在本次範圍。
- 沒有在真的兩台裝置上測試，只用兩個獨立的瀏覽器 context 模擬。
- 沒有用舊版 App 對新伺服器做端對端測試。409 的行為由 Worker 測試涵蓋；「舊版收到 409 會保留 `outbox`」是讀舊版 `engine.ts` 確認的，沒有實際執行。

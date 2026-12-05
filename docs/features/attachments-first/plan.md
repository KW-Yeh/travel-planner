# 附件頁以項目為主 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 讓「項目」（`reservations` 表）可以不綁景點、有自己的名稱、一個景點可綁多個，附件頁改為以項目卡片為主，既有資料無損遷移。

**Architecture:** 沿用 `reservations` / `attachments` 兩張表：`stop_id` 改可空、加 `title`。D1 以重建表遷移；本機 IndexedDB 不升版。新增純函式 `src/data/items.ts` 負責排序與分組，新的附件編輯頁 `ItemEditor` 取代地點編輯頁裡的訂位表單，地點編輯頁改列出綁定的項目。

**Tech Stack:** React + react-router、Dexie（IndexedDB）、zod、Cloudflare Workers + D1 + R2、Vitest（含 workers pool）、Playwright。

**Spec:** [spec.md](./spec.md)；設計稿：[附件頁改版：以項目為主](https://claude.ai/artifact/MPEhkHZQUnGPn2jYXuq66C)

## Global Constraints

- 上線順序：先 `npm run db:migrate:remote`，再 `npm run deploy`。新 Worker 會寫入 `title` 欄位，舊 schema 上會失敗。（本計畫不執行遠端指令，由使用者自行上線。）
- 既有資料不改內容：migration 只複製，`title` 一律 NULL；`attachments` 表與 R2 不動。
- `title`：`text(200)`，存檔前 trim，空字串存 `null`。
- 卡片標題：`title ?? 景點名稱`。
- 文字（照 spec 原文）：頁面標題「票券與附件」、底部分頁「附件」、分組「尚未排入」「未綁定行程」、未綁定說明「護照、保單這類整趟旅程都用得到的文件」、卡片連結「前往行程 · {景點名}」「綁定到行程景點…」、驗證「請填名稱」、刪除景點確認「綁在這裡的 N 項附件不會刪除，會移到附件頁的『未綁定行程』」、未儲存地點提示「儲存地點後就能加入附件」。
- 連結驗證沿用 `safeUrl` 與錯誤文字「確認連結需要是 http 或 https 開頭的網址。」
- 刪除景點 → 項目 `stop_id = null`，時間與人數保留；刪除行程 → 照舊全部刪除。
- 每個 task 結束前 `npm run typecheck`、`npm run lint`、`npm test` 全過。

## Review Focus

1. **項目的 `stop_id` 指向不在 bundle 裡的景點**（舊版 App 刪了景點但還沒同步完、或景點尚未同步到）→ 當成未綁定顯示，不 crash。Task 3 `groupItems` 測試。
2. **兩台裝置：A 刪除景點（項目改為未綁定），B 同時改了同一項目的代號** → 自動合併，兩邊的修改都保留，不出現衝突。Task 2 merge 測試。
3. **地點編輯頁有未儲存的修改時，點「新增附件到這個地點」或某個項目** → 先存地點（含驗證），存不了就留在原頁顯示錯誤，不默默丟掉修改。Task 6 E2E。
4. **未綁定但保留著時間的項目** → 不出現在行程頁、不觸發遲到警告、附件頁不顯示時間與人數。Task 1 timeline 測試、Task 3 測試。
5. **舊版 App 上傳沒有 `title` 的訂位、或新版上傳 `stop_id: null`** → 伺服器都接受，pull 回來值正確。Task 1 worker 測試。

---

### Task 1: Schema、D1 migration 與型別連帶修正

**Files:**
- Create: `migrations/0003_reservation_title.sql`
- Modify: `shared/schema.ts`（`ReservationRow`）
- Modify: `shared/timeline.ts:55-59`（略過 `stop_id === null`）
- Modify: `src/data/conflictView.ts:103`、`src/screens/Bookings.tsx:43-45`、`src/screens/StopEditor.tsx`（只做讓 `tsc` 通過的 null 判斷，畫面行為不變）
- Test: `test/worker/sync.test.ts`、`shared/timeline.test.ts`

**Interfaces:**
- Produces: `Reservation` 型別新增 `title: string | null`、`stop_id: string | null`。

- [x] **Step 1: 寫失敗的 worker 測試** `it("stores an item title and an unbound item, and accepts reservations from app versions without a title")`：push 三筆 reservations——(a) 舊格式無 `title`、有 `stop_id`；(b) `title: "護照影本"`, `stop_id: null`；(c) `title: "x".repeat(201)`。斷言 `rejected` 只含 (c) 的 id；pull 回來 (a) `title === null`，(b) `{ title: "護照影本", stop_id: null }`。
- [x] **Step 2: 寫失敗的 timeline 測試** `it("ignores reservations without a stop")`：一筆 `stop_id: null, time: "08:00"` 的訂位，`computeTimeline` 的所有 entry 都沒有 `late_for_reservation`。
- [x] **Step 3: 執行** `npx vitest run test/worker/sync.test.ts shared` → 新測試 FAIL。
- [x] **Step 4: 寫 migration**（SQL 需精確，照抄）：

```sql
-- Items no longer need a stop, and carry their own title. SQLite cannot drop NOT NULL, so the table is rebuilt.
CREATE TABLE reservations_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  trip_id TEXT NOT NULL,
  stop_id TEXT,
  title TEXT,
  time TEXT,
  party_size INTEGER,
  code TEXT,
  url TEXT,
  status TEXT NOT NULL CHECK (status IN ('confirmed', 'pending', 'payment_due')),
  updated_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL
);
INSERT INTO reservations_new (id, user_id, trip_id, stop_id, title, time, party_size, code, url, status, updated_at, deleted, version)
  SELECT id, user_id, trip_id, stop_id, NULL, time, party_size, code, url, status, updated_at, deleted, version FROM reservations;
DROP TABLE reservations;
ALTER TABLE reservations_new RENAME TO reservations;
CREATE INDEX reservations_pull ON reservations (user_id, version);
```

  開工前先 `grep -n "reservations" migrations/*.sql` 確認沒有其他 migration 動過這張表的欄位；若有，新表要包含。
- [x] **Step 5: 改 schema**：`stop_id: id.nullable()`、`title: text(200).nullable().default(null)`；修 `computeTimeline` 與其他 `tsc` 錯誤（最小 null 判斷）。
- [x] **Step 6: 執行** `npm run typecheck && npm test` → 全 PASS。
- [x] **Step 7: 本機驗證既有資料遷移**（無法在 workers 測試裡回到 0002 狀態，改用 wrangler 本機 D1）：
  1. 暫時把 `0003_reservation_title.sql` 移到 migrations 資料夾外，`npm run db:migrate:local`（確保本機只到 0002）。
  2. `npx wrangler d1 execute DB --local --command "INSERT INTO reservations (id,user_id,trip_id,stop_id,time,party_size,code,url,status,updated_at,deleted,version) VALUES ('r1','u1','t1','s1','12:00',2,'KY-2048',NULL,'confirmed',1,0,1)"`
  3. 放回 0003，`npm run db:migrate:local`。
  4. `npx wrangler d1 execute DB --local --command "SELECT id,stop_id,title,time,code,version FROM reservations WHERE id='r1'"` → `s1 | NULL | 12:00 | KY-2048 | 1`。
  5. 刪掉 r1。
- [x] **Step 8: Commit** `feat(schema): let items exist without a stop and carry a title`

### Task 2: 合併、衝突與衝突畫面

**Files:**
- Modify: `src/sync/merge.ts`（`FIELD_GROUPS.reservations`）、`src/data/labels.ts`（`GROUP_LABEL.reservations`、`TABLE_LABEL.reservations`）、`src/sync/conflicts.ts:30-31`（`parentsOf`）、`src/data/conflictView.ts:103`
- Test: `src/sync/merge.test.ts`、`src/sync/conflicts.test.ts`

**Interfaces:**
- Produces: `FIELD_GROUPS.reservations` = `{ title: ["title"], stop: ["stop_id"], time, party, code, url, status }`；`GROUP_LABEL.reservations.title = "名稱"`、`.stop = "綁定的地點"`；`TABLE_LABEL.reservations = "附件"`。

- [x] **Step 1: 寫失敗測試**（merge.test.ts）
  - `it("merges unbinding on one device with a code edit on the other")`：base `{stop_id: S, code: "A"}`，local `{stop_id: null, code: "A"}`，cloud `{stop_id: S, code: "B"}` → merged `{stop_id: null, code: "B"}`，conflicts 空。
  - `it("asks when two devices bind an item to different stops")`：local `stop_id: S1`、cloud `stop_id: S2` → conflicts 含 group `"stop"`。
- [x] **Step 2: 寫失敗測試**（conflicts.test.ts）`it("an unbound item's parent is its trip")`：`stop_id: null` 的項目被 A 刪除、B 修改 → `rowsToRevive` 的 revive 對象只會是 `trips`（行程也被刪時）或空。
- [x] **Step 3: 執行** `npx vitest run src/sync` → FAIL。
- [x] **Step 4: 實作**：加群組與標籤；`parentsOf("reservations")` 在 `stop_id` 為字串時回 `stops`，否則回 `trips`；`conflictView` 標題用 `title`，沒有時用景點名稱、都沒有時用「附件」。
- [x] **Step 5: 執行** `npm test` → PASS。
- [x] **Step 6: Commit** `feat(sync): merge item titles and stop bindings`

### Task 3: 資料層——儲存、綁定、刪除與分組

**Files:**
- Modify: `src/data/bookings.ts`（`saveBooking` → `saveItem`，新增 `deleteItem`、`bindItem`）
- Create: `src/data/items.ts`（純函式）、`src/data/items.test.ts`
- Modify: `src/data/actions.ts`（`deleteStop` 改為解除綁定）
- Test: `src/data/bookings.test.ts`、`src/data/actions.test.ts:155-193`、`src/sync/conflicts.test.ts:112`（AC-5）

**Interfaces:**
- Produces（`src/data/bookings.ts`）：
  - `type ItemInput = { title: string | null; stop_id: string | null; time: string | null; party_size: number | null; code: string | null; url: string | null; status: ReservationStatus }`
  - `saveItem(tripId: string, existing: Reservation | null, input: ItemInput, added: PendingFile[], removed: Attachment[], renamed: Readonly<Record<string, string>>, database?: TravelDB): Promise<string>`（回傳項目 id；`title` trim 後空字串存 null）
  - `deleteItem(item: Reservation, database?: TravelDB): Promise<void>`（項目與其附件一起軟刪，刪本機 blob，同一次 `writeRows`）
  - `bindItem(item: Reservation, stopId: string | null, database?: TravelDB): Promise<void>`
  - `saveBooking` 與 `ReservationInput` 移除。
- Produces（`src/data/items.ts`）：
  - `type ItemView = { item: Reservation; stop: Stop | null; files: Attachment[]; title: string; late: { arrival: number; lateBy: number } | null }`
  - `type ItemGroup = { key: string; title: string; day: Day | null; items: ItemView[] }`，`key` 為 day id、`"unscheduled"` 或 `"unbound"`
  - `itemTitle(item: Reservation, stop: Stop | null): string`
  - `hasBookingInfo(item: Reservation): boolean`（time、party_size、code、url 任一非 null，或 status 不是 `confirmed`）
  - `groupItems(bundle: TripBundle): ItemGroup[]`（只回非空的組）

- [x] **Step 1: 寫失敗測試**（items.test.ts）
  - `it("orders days by date, then unscheduled stops, then unbound items last")`
  - `it("within a day, items with a time come first by time, then the rest by stop order")`
  - `it("sorts unbound items by title")`（用 `localeCompare(…, "zh-Hant")`）
  - `it("treats an item whose stop is missing from the trip as unbound")`（Review Focus 1）
  - `it("falls back to the stop name when an item has no title")`
  - `it("never marks an unbound item late, even with a time")`（Review Focus 4）
  - 遲到判斷沿用 `Bookings.tsx` 現有的 `dayTimeline` 邏輯，搬進 `groupItems`。
- [x] **Step 2: 改寫 bookings.test.ts** 既有 `saveBooking` 測試為 `saveItem`，並新增：`it("saves an unbound item with a trimmed title and no files")`、`it("stores a blank title as null")`、`it("deleteItem removes the item, its files and their local copies in one action")`、`it("bindItem changes only stop_id")`。
- [x] **Step 3: 改寫 actions.test.ts:155** 為 `it("deleting a stop unbinds its items and keeps their files")`：兩個項目綁在 b，刪 b 後兩者 `{ deleted: 0, stop_id: null, time 不變 }`，附件 `deleted: 0`，blob 仍在；`:171` 的測試改為驗證 outbox 中項目與景點同一個 `queued_at`。`:195` 刪行程照舊。
- [x] **Step 4: 改寫 conflicts.test.ts:112（AC-5）**：刪景點不再刪項目，改用 `writeRows` 在同一次寫入軟刪景點與項目（模擬舊版 App），其餘斷言不變。
- [x] **Step 5: 執行** `npx vitest run src/data src/sync` → FAIL。
- [x] **Step 6: 實作** 上述函式；`deleteStop` 改為對該景點的有效項目寫入 `{ ...r, stop_id: null }`，不再呼叫 `deleteReservations`（刪行程仍用它）。
- [x] **Step 7: 執行** `npm test` → PASS。
- [x] **Step 8: Commit** `feat(items): save, bind and group items independently of stops`

### Task 4: 附件編輯頁與選擇景點面板

**Files:**
- Create: `src/screens/ItemEditor.tsx`、`src/screens/ItemEditor.module.css`
- Create: `src/components/StopPicker.tsx`、`src/components/StopPicker.module.css`
- Create: `src/components/AttachmentFiles.tsx`（從 `BookingSection.tsx` 抽出檔案列表、改名、移除、加入檔案、預覽；樣式一併搬到 `AttachmentFiles.module.css`）
- Modify: `src/App.tsx`（路由）、`src/components/BookingSection.tsx`（改用 `AttachmentFiles`，Task 6 才刪）

**Interfaces:**
- Consumes: `saveItem`、`deleteItem`、`hasBookingInfo`、`itemTitle`（Task 3）。
- Produces:
  - 路由 `/trips/:tripId/items/new` 與 `/trips/:tripId/items/:itemId`；query：`stop`（預先綁定）、`day`、`from`（`"stop"` 時儲存／取消／刪除後回 `/trips/:tripId/stops/:stopId?day=`，否則回 `/trips/:tripId/bookings?day=`）。
  - `StopPicker({ open, onOpenChange, bundle, selected, onPick }: { open: boolean; onOpenChange: (open: boolean) => void; bundle: TripBundle; selected: string | null; onPick: (stopId: string | null) => void })`——用 `form.tsx` 的 `Sheet`；最上方「不綁定」，依 Day 分組（標題格式同附件頁），再「尚未排入」；每列顯示抵達時間（`dayTimeline`）、名稱、`KIND_LABEL`、「已有 N 項附件」；搜尋框依名稱不分大小寫 `includes` 過濾。
  - `AttachmentFiles({ existing, draft, onChange })`，draft 型別 `{ added: PendingFile[]; removed: Attachment[]; renamed: Record<string, string> }`。

- [x] **Step 1: 實作 `AttachmentFiles`**，`BookingSection` 改用它；`npm test` 與 `npx playwright test test/e2e/bookings.spec.ts` 仍 PASS（純搬移）。Commit `refactor(bookings): extract the attachment file list`。
- [x] **Step 2: 實作 `StopPicker` 與 `ItemEditor`**，照設計稿 2、3：
  - 欄位順序：名稱 → 檔案 → 行程景點（選填，按鈕開 `StopPicker`，未綁定時副標「會排在附件列表最後」）→「訂位或票券資訊」開關（預設 = `hasBookingInfo`；新增時預設關）→ 刪除（僅編輯時，`Sheet` 確認「刪除「{名稱}」？」/「檔案會一起刪除，所有裝置上都會消失。」）。
  - 開關內：狀態、代號、確認連結；時間與人數只在已綁定時顯示。關閉開關儲存時 time、party_size、code、url 存 null，status 存 `confirmed`。改為未綁定時不清掉 time／party_size。
  - 驗證：名稱 trim 後空白且未綁定 → 名稱欄錯誤「請填名稱」；連結用 `safeUrl`。
  - 新增時 `party_size` 預設帶 `trip.party_size`（同現有地點編輯頁）。
  - 頁首：新增「新增附件」、編輯「編輯附件」，左「取消」右「儲存」。
- [x] **Step 3: 執行** `npm run typecheck && npm run lint && npm test` → PASS。
- [x] **Step 4: Commit** `feat(items): add the item editor and stop picker`

### Task 5: 附件列表頁

**Files:**
- Modify: `src/screens/Bookings.tsx`、`src/screens/Bookings.module.css`
- Modify: `src/components/TabBar.tsx`（「附件」，圖示改 `FileIcon`）、`src/components/TripNav.tsx:14`（「附件」）、`src/screens/Trips.tsx:39-40`（「項附件」）

**Interfaces:**
- Consumes: `groupItems`、`hasBookingInfo`（Task 3）、`bindItem`（Task 3）、`StopPicker`（Task 4）。

- [x] **Step 1: 實作** 照設計稿 1：
  - 頁首「票券與附件」、副標「{行程名} · 共 N 項」，「+」連到 `/trips/:tripId/items/new?day=…`。
  - 卡片：類型圖示（PDF／圖片／無檔案時票券圖示）、標題為連到附件編輯頁的 `Link`、副標（已綁定：時間 · 人數 · 檔案數；未綁定：代號或檔案數）、狀態徽章（已綁定，或未綁定且 `hasBookingInfo`）、代號複製、遲到提示、檔案按鈕、「開啟訂位連結」。
  - 卡片底部：已綁定「前往行程 · {景點名}」→ `/trips/:tripId?day=`；未綁定「綁定到行程景點…」開 `StopPicker`，選定即 `bindItem`。
  - 「未綁定行程」組標題下加說明文字。
  - 空狀態：「還沒有附件。按右上角新增，或在地點裡加入。」
- [x] **Step 2: 執行** `npm run typecheck && npm run lint && npm test` → PASS。
- [x] **Step 3: Commit** `feat(bookings): list items first, with unbound items last`

### Task 6: 地點編輯頁與行程頁

**Files:**
- Create: `src/components/StopItems.tsx`、`src/components/StopItems.module.css`
- Modify: `src/screens/StopEditor.tsx`（移除 `BookingSection`、booking 狀態、`saveBooking`、`startWithBooking`；刪除確認文字）
- Delete: `src/components/BookingSection.tsx`、`src/components/BookingSection.module.css`
- Modify: `src/screens/Timeline.tsx:118-123`（`reservationLine` 有 `title` 時前面加「{title} · 」）

**Interfaces:**
- Consumes: `itemTitle`、`hasBookingInfo`（Task 3）；`ItemEditor` 路由與 `from=stop`（Task 4）。
- Produces: `StopItems({ tripId, stop, items, files, onBeforeLeave }: { tripId: string; stop: Stop | null; items: Reservation[]; files: Attachment[]; onBeforeLeave: () => Promise<boolean> })`——`stop` 為 null（新地點）時只顯示「儲存地點後就能加入附件」；點項目或「新增附件到這個地點」前先 `await onBeforeLeave()`，回 false 就不離開。

- [x] **Step 1: 實作** 照設計稿 4。`StopEditor` 把現有儲存流程抽成 `save(): Promise<boolean>`（驗證失敗回 false），表單有修改時 `onBeforeLeave` 呼叫它，沒修改時直接回 true（Review Focus 3）。刪除確認文字：有綁定項目時「綁在這裡的 N 項附件不會刪除，會移到附件頁的『未綁定行程』。」後接「地點會從所有裝置上消失。」
- [x] **Step 2: 執行** `npm run typecheck && npm run lint && npm test` → PASS。
- [x] **Step 3: Commit** `feat(stops): list a stop's items and unbind them on delete`

### Task 7: E2E 與收尾

**Files:**
- Modify: `test/e2e/bookings.spec.ts`
- Modify: `docs/features/attachments-first/plan.md`（勾選完成、記錄實際偏差）

- [x] **Step 1: 改寫** `bookings.spec.ts:31` 的流程：從地點編輯頁「新增附件到這個地點」建立訂位（時間 12:00、代號 KY-2048、連結驗證兩段），儲存後回地點編輯頁，再儲存地點；其餘斷言（遲到 17 分、行程頁文字、附件頁卡片、`前往行程` 連結）改用新文字。底部分頁名改「附件」。`:64`、`:126` 改用附件編輯頁加檔。
- [x] **Step 2: 新增** `test("an item can live without a stop, and deleting a stop keeps its items")`：
  1. 附件頁「+」→ 名稱「護照影本」、加 PNG → 儲存 → 出現在「未綁定行程」。
  2. 不填名稱、不綁定直接儲存 → 顯示「請填名稱」。
  3. 卡片「綁定到行程景點…」→ 選一個景點 → 卡片移到該 Day，底部變「前往行程 · {景點}」。
  4. 同一景點再新增一個項目 → 地點編輯頁列出兩筆。
  5. 在地點編輯頁改名稱但不儲存，點「新增附件到這個地點」→ 回來後名稱已儲存（Review Focus 3）。
  6. 刪除該景點，確認文字含「2 項附件不會刪除」→ 兩筆都在「未綁定行程」，檔案可預覽。
- [x] **Step 3: 執行** `npm run typecheck && npm run lint && npm test && npx playwright test` → 全 PASS。
- [x] **Step 4: Commit** `test(e2e): cover standalone items and unbinding on stop delete`

## 執行紀錄（2026-12-05）

- 全部 7 個 task 完成；決策與偏差見分支上的 commit 訊息與以下摘要。
- 刪除景點解除綁定時，沒有名稱的項目會帶上景點名稱（否則舊資料解除綁定後標題會是空白）。
- 衝突畫面另外補上 `title`／`stop` 兩個群組的顯示文字（計畫漏列）。
- `conflicts.test.ts` 中依賴「刪景點連帶刪訂位」的測試，改用模擬舊版 App 的 `oldAppDeleteStop`。
- 附件編輯頁欄位沿用「訂位時間」「訂位代號」文字，與衝突畫面一致。
- E2E 在 Windows 上需要去掉 `playwright.config.ts` 中 `--var` 的單引號才能登入（cmd.exe 不會剝除單引號）；本分支未修改設定檔。
- `maps.spec.ts` 的「尚未設定 Google 路線金鑰」與 `pwa.spec.ts` 的離線狀態文字兩個測試在 main 上同樣失敗，與本分支無關。

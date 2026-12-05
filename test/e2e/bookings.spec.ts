import { expect, test, type Page } from "@playwright/test";
import { addStop, createTrip, cutApi, setLegMinutes, signIn } from "./helpers";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const PDF = Buffer.from("%PDF-1.4\n%%EOF\n");

function idbRows(page: Page, store: string): Promise<Record<string, unknown>[]> {
  return page.evaluate(
    (name) =>
      new Promise<Record<string, unknown>[]>((resolve) => {
        const open = indexedDB.open("travel-planner");
        open.onsuccess = () => {
          const req = open.result.transaction(name).objectStore(name).getAll();
          req.onsuccess = () => {
            resolve((req.result as Record<string, unknown>[]).map((r) => ({ ...r, blob: undefined })));
            open.result.close();
          };
        };
      }),
    store,
  );
}

async function openStop(page: Page, name: string) {
  await page.getByRole("link", { name: new RegExp(name) }).first().click();
}

/** From a saved stop's editor, opens the item editor for a new item bound to that stop. */
async function addItemToStop(page: Page, stopName: string) {
  await openStop(page, stopName);
  await page.getByRole("link", { name: "新增附件到這個地點" }).click();
  await expect(page.getByRole("heading", { name: "新增附件" })).toBeVisible();
}

/** Saves the item editor, which returns to the stop's editor, then leaves that unchanged. */
async function saveItemBackToTimeline(page: Page) {
  await page.getByRole("button", { name: "儲存" }).click();
  await expect(page.getByRole("heading", { name: "編輯地點" })).toBeVisible();
  await page.getByRole("link", { name: "取消" }).click();
}

test("a late booking shows a conflict, a one-tap fix, and appears on the bookings tab", async ({ page }) => {
  await signIn(page);
  await createTrip(page, "訂位測試", "2027-03-26", "2027-03-26");
  await page.getByLabel("當日出發時間").fill("09:12");
  await addStop(page, "京都車站", { kind: "交通", stay: "不停留" });
  await addStop(page, "清水寺", { stay: "2 小時" });
  await addStop(page, "錦市場 午餐", { kind: "餐廳" });
  await setLegMinutes(page, 0, 40);
  await setLegMinutes(page, 1, 25);

  await addItemToStop(page, "錦市場 午餐");
  await page.getByRole("switch", { name: "訂位或票券資訊" }).click();
  await page.getByLabel("訂位時間").fill("12:00");
  await page.getByLabel("訂位代號").fill("KY-2048");
  await page.getByLabel("確認連結").fill("javascript:alert(1)");
  await page.getByRole("button", { name: "儲存" }).click();
  await expect(page.getByRole("alert")).toHaveText("確認連結需要是 http 或 https 開頭的網址。");
  await page.getByLabel("確認連結").fill("https://example.com/booking/2048");
  await saveItemBackToTimeline(page);

  await expect(page.getByText("預計比訂位時間晚 17 分抵達")).toBeVisible();
  await expect(page.getByText("訂位 12:00 · 2 位 · 代號 KY-2048")).toBeVisible();

  await page.getByRole("navigation").getByRole("link", { name: "附件" }).click();
  await expect(page.getByRole("heading", { name: "錦市場 午餐" })).toBeVisible();
  await expect(page.getByText("目前行程預計 12:17 抵達，晚 17 分")).toBeVisible();
  await expect(page.getByRole("link", { name: "開啟訂位連結" })).toHaveAttribute("href", "https://example.com/booking/2048");
  await page.getByRole("link", { name: "前往行程 · 錦市場 午餐" }).click();

  await page.getByRole("button", { name: "清水寺停留縮短為 1 小時 30 分" }).click();
  await expect(page.getByText(/預計比訂位時間晚/)).toHaveCount(0);
});

test("files attached offline upload later and reach another device", async ({ browser }) => {
  const a = await browser.newPage();
  await signIn(a);
  await createTrip(a, "附件測試", "2027-04-10", "2027-04-10");
  await addStop(a, "旅館", { kind: "住宿" });

  await cutApi(a);
  await addItemToStop(a, "旅館");
  await a.locator('input[type="file"]').setInputFiles([
    { name: "確認信.pdf", mimeType: "application/pdf", buffer: PDF },
    { name: "qr.png", mimeType: "image/png", buffer: PNG },
  ]);
  await expect(a.getByText("確認信.pdf")).toBeVisible();
  await expect(a.getByText("qr.png")).toBeVisible();
  await a.getByRole("button", { name: "重新命名 qr.png" }).click();
  await a.getByRole("textbox", { name: "qr.png 的新名稱" }).fill("入場 QR");
  await a.keyboard.press("Enter");
  await expect(a.getByText("入場 QR.png")).toBeVisible();
  await saveItemBackToTimeline(a);
  await expect(a.getByRole("link", { name: /旅館/ })).toBeVisible();
  expect((await idbRows(a, "attachments")).map((r) => r.uploaded)).toEqual([0, 0]);

  await a.unroute("**/api/**");
  await a.goto("/");
  await expect(a.getByRole("status")).toHaveText("已同步到雲端");
  await expect.poll(async () => (await idbRows(a, "attachments")).map((r) => r.uploaded)).toEqual([1, 1]);

  const ids = (await idbRows(a, "attachments")).map((r) => String(r.id));
  for (const id of ids) {
    const res = await a.request.get(`/api/attachments/${id}`);
    expect(res.status()).toBe(200);
  }

  const b = await browser.newPage();
  await signIn(b);
  await expect.poll(async () => (await idbRows(b, "blobs")).length).toBe(2);
  await b.getByRole("link", { name: /附件測試/ }).click();
  await b.getByRole("navigation").getByRole("link", { name: "附件" }).click();
  await expect(b.getByRole("button", { name: "確認信.pdf" })).toBeVisible();
  await expect(b.getByRole("button", { name: "入場 QR.png" })).toBeVisible();

  await b.getByRole("link", { name: "旅館", exact: true }).click();
  await b.getByRole("button", { name: "重新命名 確認信.pdf" }).click();
  await b.getByRole("textbox", { name: "確認信.pdf 的新名稱" }).fill("飯店確認信");
  await b.keyboard.press("Enter");
  await b.getByRole("button", { name: "儲存", exact: true }).click();
  await expect.poll(async () => (await idbRows(b, "outbox")).length).toBe(0);
  const renamed = (await idbRows(b, "attachments")).find((r) => r.filename === "飯店確認信.pdf");
  expect(renamed).toMatchObject({ uploaded: 1 });
  const download = await b.request.get(`/api/attachments/${String(renamed?.id)}`);
  expect(download.headers()["content-disposition"]).toContain(encodeURIComponent("飯店確認信.pdf"));
  await a.close();
  await b.close();
});

const ONE_PAGE_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);

test("attachments preview inside the app and long names never widen the page", async ({ page }) => {
  const longName = `JR-West-Online-Booking-Confirmation-${"0123456789".repeat(6)}.pdf`;
  await signIn(page);
  await createTrip(page, "預覽測試", "2027-05-01", "2027-05-01");
  await addStop(page, "新幹線", { kind: "交通" });
  await addItemToStop(page, "新幹線");
  await page.locator('input[type="file"]').setInputFiles([
    { name: longName, mimeType: "application/pdf", buffer: ONE_PAGE_PDF },
    { name: "qr.png", mimeType: "image/png", buffer: PNG },
  ]);
  await page.getByRole("button", { name: /^qr\.png/ }).click();
  await expect(page.getByRole("dialog", { name: "預覽 qr.png" }).getByRole("img", { name: "qr.png" })).toBeVisible();
  await page.getByRole("button", { name: "關閉預覽" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await saveItemBackToTimeline(page);

  await page.getByRole("navigation").getByRole("link", { name: "附件" }).click();
  await expect(page.getByRole("button", { name: longName })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.getByRole("button", { name: longName }).click();
  const viewer = page.getByRole("dialog", { name: `預覽 ${longName}` });
  await expect(viewer.getByRole("img", { name: "第 1 頁，共 1 頁" })).toBeVisible();
  await expect(viewer.getByRole("link", { name: "下載" })).toHaveAttribute("download", longName);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("an item can live without a stop, and deleting a stop keeps its items", async ({ page }) => {
  await signIn(page);
  await createTrip(page, "獨立附件", "2027-06-01", "2027-06-01");
  await addStop(page, "清水寺");
  await page.getByRole("navigation").getByRole("link", { name: "附件" }).click();

  await page.getByRole("link", { name: "新增附件" }).click();
  // An editor screen: the bottom tab bar would cover the form's last fields.
  await expect(page.getByRole("navigation", { name: "主要導覽" })).toHaveCount(0);
  await page.getByRole("button", { name: "儲存" }).click();
  await expect(page.getByRole("alert")).toHaveText("請填名稱");
  await page.getByLabel("名稱").fill("護照影本");
  await page.locator('input[type="file"]').setInputFiles([{ name: "passport.png", mimeType: "image/png", buffer: PNG }]);
  await page.getByRole("button", { name: "儲存" }).click();
  const unbound = page.getByRole("region", { name: "未綁定行程" });
  await expect(unbound.getByRole("heading", { name: "護照影本" })).toBeVisible();

  await unbound.getByRole("button", { name: "綁定到行程景點…" }).click();
  await page.getByRole("dialog").getByRole("radio", { name: /清水寺/ }).click();
  const day1 = page.getByRole("region", { name: /^Day 1/ });
  await expect(day1.getByRole("heading", { name: "護照影本" })).toBeVisible();
  await expect(day1.getByRole("link", { name: "前往行程 · 清水寺" })).toBeVisible();
  // Only items carrying booking details show a status.
  await expect(day1.getByText("已確認")).toHaveCount(0);
  // Tapping anywhere on the card body opens the item, not only its title: the title link lies over the card,
  // so a tap on the meta line lands on it. Tap by coordinates once the bind sheet has finished closing.
  await expect(page.locator(".drawer-overlay")).toHaveCount(0);
  const meta = await day1.getByText("1 個檔案").boundingBox();
  if (!meta) throw new Error("the card's meta line is not on screen");
  await page.mouse.click(meta.x + meta.width / 2, meta.y + meta.height / 2);
  await expect(page.getByRole("heading", { name: "編輯附件" })).toBeVisible();
  await page.getByRole("link", { name: "取消" }).click();
  await expect(unbound).toHaveCount(0);

  await page.getByRole("navigation").getByRole("link", { name: "行程" }).click();
  await addItemToStop(page, "清水寺");
  await page.getByLabel("名稱").fill("門票");
  await page.getByRole("button", { name: "儲存" }).click();
  const items = page.getByRole("region", { name: "附件與票券" });
  await expect(items.getByRole("link", { name: /護照影本/ })).toBeVisible();
  await expect(items.getByRole("link", { name: /門票/ })).toBeVisible();

  // Leaving for the item editor saves an edited stop first instead of dropping the edit.
  await page.getByLabel("地點名稱").fill("清水寺 本堂");
  await items.getByRole("link", { name: "新增附件到這個地點" }).click();
  await expect(page.getByRole("heading", { name: "新增附件" })).toBeVisible();
  await page.getByRole("link", { name: "取消" }).click();
  await expect(page.getByLabel("地點名稱")).toHaveValue("清水寺 本堂");

  await page.getByRole("button", { name: "刪除地點" }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet).toContainText("綁在這裡的 2 項附件不會刪除");
  await sheet.getByRole("button", { name: "刪除地點" }).click();
  await page.getByRole("navigation").getByRole("link", { name: "附件" }).click();
  const after = page.getByRole("region", { name: "未綁定行程" });
  await expect(after.getByRole("heading", { name: "護照影本" })).toBeVisible();
  await expect(after.getByRole("heading", { name: "門票" })).toBeVisible();
  await after.getByRole("button", { name: "passport.png" }).click();
  await expect(page.getByRole("dialog", { name: "預覽 passport.png" }).getByRole("img", { name: "passport.png" })).toBeVisible();
});

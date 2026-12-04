import { expect, test, type Page } from "@playwright/test";
import { addStop, createTrip, cutApi, signIn } from "./helpers";

async function openTrip(page: Page, name: string) {
  await page.goto("/");
  await page.getByRole("link", { name: new RegExp(name) }).click();
}

async function setStopNote(page: Page, stop: string, note: string) {
  await page.getByRole("link", { name: new RegExp(stop) }).first().click();
  await page.getByLabel("備註").fill(note);
  await page.getByRole("button", { name: "儲存", exact: true }).click();
  await expect(page.getByRole("link", { name: new RegExp(stop) }).first()).toBeVisible();
}

test("an offline edit that conflicts with the cloud waits for the user, then syncs the choice (AC-2, AC-3)", async ({ browser }) => {
  const a = await browser.newPage();
  const b = await browser.newPage();
  await signIn(a);
  await createTrip(a, "衝突測試", "2027-05-01", "2027-05-01");
  await addStop(a, "伏見稻荷");
  await a.goto("/");
  await expect(a.getByRole("status")).toHaveText("已同步到雲端");

  await signIn(b);
  await openTrip(b, "衝突測試");
  await expect(b.getByRole("link", { name: /伏見稻荷/ })).toBeVisible();

  await cutApi(a);
  await openTrip(a, "衝突測試");
  await setStopNote(a, "伏見稻荷", "Y：早上去");

  await setStopNote(b, "伏見稻荷", "X：傍晚去");
  await b.goto("/");
  await expect(b.getByRole("status")).toHaveText("已同步到雲端");

  await a.unroute("**/api/**");
  await a.goto("/");
  await expect(a.getByRole("status")).toHaveText("1 筆需要你決定");

  await openTrip(a, "衝突測試");
  await a.getByRole("link", { name: /伏見稻荷/ }).first().click();
  await expect(a.getByLabel("備註")).toHaveValue("Y：早上去");
  await a.getByRole("status").filter({ hasText: "這筆資料與雲端有衝突" }).getByRole("link", { name: "前往決定" }).click();

  await expect(a.getByRole("heading", { name: "停靠點：伏見稻荷" })).toBeVisible();
  const apply = a.getByRole("button", { name: "套用" });
  await expect(apply).toBeDisabled();
  await expect(a.getByRole("radio", { name: /雲端\s*X：傍晚去/ })).toBeVisible();
  await expect(a.getByRole("radio", { name: /兩段都保留/ })).toBeEnabled();
  await a.getByRole("radio", { name: /這台裝置\s*Y：早上去/ }).check();
  await apply.click();
  await expect(a.getByText("沒有需要決定的資料。")).toBeVisible();

  await a.goto("/");
  await expect(a.getByRole("status")).toHaveText("已同步到雲端");

  await b.reload();
  await expect(b.getByRole("status")).toHaveText("已同步到雲端");
  await openTrip(b, "衝突測試");
  await b.getByRole("link", { name: /伏見稻荷/ }).first().click();
  await expect(b.getByLabel("備註")).toHaveValue("Y：早上去");
  await a.close();
  await b.close();
});

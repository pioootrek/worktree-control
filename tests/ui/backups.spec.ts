import { expect, test, type Page } from "@playwright/test";
import { dashboardFixture, FIXTURE_INSTALLATION_TOKEN, mountDashboard, openedStreams } from "./dashboard-fixture";
import { openSystemDialog, selectLanguage } from "./shell-actions";
import type { BackupOverview } from "../../src/shared/contracts/backups";
import { translate } from "../../src/i18n/messages";
const token = `wsi_00000000-0000-4000-8000-000000000001_${"a".repeat(64)}`;
const id = "backup-00000000-0000-4000-8000-000000000002";
function overview(): BackupOverview { return {
  policy: { destinationConfigured: true, intervalSeconds: null, retainCount: 30, retainDays: 30, maxBytes: 1024 ** 3, timeoutSeconds: 300, queueLimit: 4, uiActions: ["create", "restore"] },
  schedule: { nextAt: null, lastOperation: null, error: null, retention: "idle" }, maintenance: false, operations: [],
  copies: [{ id, createdAt: "2026-10-01T00:00:00Z", sizeBytes: 100000, compatibility: "supported", verification: "verified", protected: true }],
}; }
async function mount(page: Page, copies = overview().copies) {
  const fixture = await mountDashboard(page, undefined, { accessToken: token });
  let denied = false, loseConnection = false, rejectCreate = false, missingReceipt = false, statusDenial = false;
  const requests: Array<Record<string, unknown>> = [];
  await page.route("**/api/backups", route => {
    if (denied) return route.fulfill({ status: 403, json: { code: "backup_forbidden" } });
    if (route.request().method() === "GET") return route.fulfill({ json: { ...overview(), copies } });
    const input = route.request().postDataJSON(); requests.push(input);
    if (input.action === "status" && statusDenial) return route.fulfill({ status: 403, json: { code: "backup_invalid" } });
    if (input.action === "status" && missingReceipt) return route.fulfill({ status: 404, json: { code: "backup_invalid" } });
    if (input.action === "create" && rejectCreate) { rejectCreate = false; missingReceipt = true; return route.fulfill({ status: 409, json: { code: "backup_limit" } }); }
    if (input.action === "preview") return route.fulfill({ json: { backup: overview().copies[0], scope: "entire-installation", invalidatesScopedCredentials: true, stopsManagedProcessesAndTests: true } });
    if (loseConnection && input.action !== "status") { loseConnection = false; missingReceipt = true; return route.abort("connectionreset"); }
    if (input.action === "create") missingReceipt = false;
    return route.fulfill({ status: 202, json: { operationId: "request-one", backupId: id, state: input.action === "status" ? "verified" : "requested", createdAt: "2026-10-01T00:00:00Z" } });
  });
  return { ...fixture, requests, deny: () => { denied = true; }, denyStatus: () => { statusDenial = true; }, disconnect: () => { loseConnection = true; }, rejectCreate: () => { rejectCreate = true; } };
}
for (const locale of ["en", "pl"] as const) for (const failure of ["limit", "disconnect"] as const) test(`pre-admission ${failure} retains catalog and explicit retry after reopen and reload in ${locale}`, async ({ page }) => {
  const f = await mount(page);
  if (locale === "pl") await selectLanguage(page);
  await openSystemDialog(page, "backups.title", locale);
  const createName = locale === "pl" ? "Utwórz teraz" : "Create now";
  const retryName = locale === "pl" ? "Ponów to samo zlecenie" : "Retry the same request";
  if (failure === "limit") f.rejectCreate(); else f.disconnect();
  await page.getByRole("button", { name: createName, exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  const original = f.requests.find(input => input.action === "create")!;
  for (const reload of [false, true]) {
    await page.keyboard.press("Escape");
    if (reload) await page.reload();
    await openSystemDialog(page, "backups.title", locale);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(id, { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: createName, exact: true })).toBeEnabled();
    await expect(dialog.getByRole("button", { name: retryName, exact: true })).toBeEnabled();
    await expect(dialog.getByRole("status")).toHaveCount(0);
    await expect(dialog.getByRole("alert")).toBeVisible();
    await dialog.getByRole("button", { name: locale === "pl" ? "Odśwież status" : "Refresh status", exact: true }).click();
    await expect(dialog.getByText(id, { exact: true })).toBeVisible();
    expect(f.requests.filter(input => input.action === "create")).toHaveLength(1);
  }
  await page.getByRole("button", { name: retryName, exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("status")).toBeVisible();
  expect(f.requests.filter(input => input.action === "create").map(input => input.idempotencyKey)).toEqual([original.idempotencyKey, original.idempotencyKey]);
});
test("status authorization loss clears catalog even when its error code matches a missing receipt", async ({ page }) => {
  const f = await mount(page); await openSystemDialog(page, "backups.title");
  f.rejectCreate(); await page.getByRole("button", { name: "Create now", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  f.denyStatus(); await page.getByRole("button", { name: "Refresh status", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toContainText("operator authority");
  await expect(dialog.getByText(id, { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Create now", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Retry the same request", exact: true })).toHaveCount(0);
});
for (const locale of ["en", "pl"] as const) {
  test(`migration backup verification states are distinct in ${locale}`, async ({ page }) => {
    const migration = { ...overview().copies[0], id: "pre-migration-v1-00000000-0000-4000-8000-000000000003", verification: "unverified" as const };
    const failed = { ...overview().copies[0], id: "backup-00000000-0000-4000-8000-000000000004", verification: "failed" as const };
    await mount(page, [migration, failed]);
    if (locale === "pl") await selectLanguage(page);
    await openSystemDialog(page, "backups.title", locale);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(locale === "pl" ? /Brak zapisanego wyniku weryfikacji/ : /No stored verification result/)).toBeVisible();
    await expect(dialog.getByText(locale === "pl" ? /Weryfikacja nieudana/ : /Verification failed/)).toBeVisible();
    await expect(dialog.getByRole("button", { name: `${locale === "pl" ? "Odtwórz" : "Restore"} ${migration.id}`, exact: true })).toBeEnabled();
    await page.keyboard.press("Escape"); await expect(dialog).toHaveCount(0);
  });
  test(`operator backup policy, loss confirmation and keyboard in ${locale}`, async ({ page }) => {
    const f = await mount(page);
    if (locale === "pl") await selectLanguage(page);
    await openSystemDialog(page, "backups.title", locale);
    const dialog = page.getByRole("dialog"); await expect(dialog).toBeVisible();
    await expect(dialog.getByText(locale === "pl" ? "Wyłączony" : "Disabled", { exact: true })).toBeVisible();
    expect(await dialog.locator("input:not([type=checkbox])").count()).toBe(0);
    await dialog.getByRole("button", { name: `${locale === "pl" ? "Odtwórz" : "Restore"} ${id}`, exact: true }).click();
    const confirm = dialog.getByRole("button", { name: locale === "pl" ? "Potwierdzam odtworzenie instalacji" : "Confirm installation restore" });
    await expect(confirm).toBeDisabled();
    await dialog.getByRole("checkbox").focus(); await page.keyboard.press("Space");
    await expect(confirm).toBeEnabled(); await confirm.focus(); await page.keyboard.press("Enter");
    await expect(dialog.getByRole("status")).toContainText(locale === "pl" ? "Przyjęta" : "Accepted");
    const restore = f.requests.find(input => input.action === "restore")!;
    expect(Object.keys(restore).sort()).toEqual(["action", "backupId", "confirmation", "idempotencyKey"]);
    await page.keyboard.press("Escape"); await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: locale === "pl" ? "System" : "System", exact: true })).toBeFocused();
    expect(f.errors).toEqual([]);
  });
}
test("lost response and reload retain the same request key, refresh reauthorizes and clears forbidden data", async ({ page }) => {
  const f = await mount(page); await openSystemDialog(page, "backups.title");
  f.disconnect(); await page.getByRole("button", { name: "Create now", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Connection lost");
  await page.getByRole("button", { name: "Retry the same request", exact: true }).click();
  const keys = f.requests.filter(request => request.action === "create").map(request => request.idempotencyKey);
  expect(keys).toHaveLength(2); expect(keys[0]).toBe(keys[1]);
  await page.keyboard.press("Escape"); await openSystemDialog(page, "backups.title");
  await expect(page.getByRole("dialog").getByRole("status")).toContainText("Restored and verified");
  expect(f.requests.find(request => request.action === "status")?.idempotencyKey).toBe(keys[0]);
  f.deny(); await page.getByRole("button", { name: "Refresh status", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("operator authority");
  await expect(page.getByText(id, { exact: true })).toHaveCount(0);
});
test("operator backup list fits mobile", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 }); await mount(page);
  await openSystemDialog(page, "backups.title");
  await expect(page.getByText(id, { exact: true })).toBeVisible();
  const overflow = await page.getByRole("dialog").evaluate(element => element.scrollWidth > element.clientWidth); expect(overflow).toBe(false);
  await page.keyboard.press("Escape");
});
const backupsItem = (page: Page) => page.getByRole("menuitem", { name: translate("en", "backups.title"), exact: true });
async function openSystemMenu(page: Page) {
  await page.getByRole("button", { name: translate("en", "layout.system"), exact: true }).click();
  // The menu is open: its other entries are there, so a missing backups entry is an absence, not a closed menu.
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(page.getByRole("menuitem", { name: translate("en", "accountAdmin.title"), exact: true })).toBeVisible();
}
test("an installation token session offers the installation-backup menu", async ({ page }) => {
  await mountDashboard(page);
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await openSystemMenu(page);
  await expect(backupsItem(page)).toHaveCount(1);
});
test("open session has no installation-backup menu, even after a linked installation token was discarded", async ({ page }) => {
  const data = dashboardFixture();
  data.listen = "127.0.0.1:47831";
  await mountDashboard(page, data, { openMode: true });
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await openSystemMenu(page);
  await expect(backupsItem(page)).toHaveCount(0);
});
test("a legacy pairing credential is refused before it is sent: sign-in, and no installation-backup menu, dialog or request", async ({ page }) => {
  const legacy = "ui-fixture-token";
  const sent: string[] = [];
  const carried: string[] = [];
  page.on("request", request => {
    const { pathname, search } = new URL(request.url());
    if (pathname.startsWith("/api/") && pathname !== "/api/auth/status") sent.push(pathname);
    const transmitted = [pathname, search, request.postData() ?? "", ...Object.values(request.headers())];
    if (transmitted.some(part => part.includes(legacy))) carried.push(pathname);
  });
  // The fixture would refuse it anyway; the page must not even try.
  const { operations, errors } = await mountDashboard(page, undefined, { accessToken: legacy, acceptedTokens: [FIXTURE_INSTALLATION_TOKEN] });
  await expect(page.getByRole("heading", { name: translate("en", "access.title"), exact: true })).toBeVisible();
  await expect(page.getByText(translate("en", "access.invalid"), { exact: true })).toBeVisible();
  await expect(page.getByLabel(translate("en", "access.token"), { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: translate("en", "access.submit"), exact: true })).toBeVisible();
  await openSystemMenu(page);
  await expect(backupsItem(page)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Create now", exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
  expect(await openedStreams(page)).toBe(0);
  expect(operations).toEqual([]);
  expect(sent).toEqual([]);
  expect(carried).toEqual([]);
  expect(errors).toEqual([]);
});
test("backup dialogs remain usable across widths, short screens and both themes", async ({ page }) => {
  await mount(page);
  for (const [width, height, theme] of [[1440, 1000, "dark"], [1366, 650, "light"], [390, 844, "dark"], [320, 320, "light"]] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(theme => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
    await openSystemDialog(page, "backups.title");
    const dialog = page.getByRole("dialog");
    expect(await dialog.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(false);
    await dialog.getByRole("button", { name: `Restore ${id}`, exact: true }).click();
    await expect(dialog.getByRole("region")).toBeFocused();
    await page.keyboard.press("Tab"); await expect(dialog.getByRole("checkbox")).toBeFocused();
    await page.screenshot({ path: test.info().outputPath(`backups-${width}-${height}-${theme}.png`), animations: "disabled" });
    await page.keyboard.press("Escape");
  }
});
const row = (page: Page, copyId: string) => page.locator(`[data-backup-row="${copyId}"]`);
test("the verdict names the age of the last good backup, never an unverified or damaged copy", async ({ page }) => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const good = { ...overview().copies[0]!, createdAt: hoursAgo(5) };
  const unverified = { ...good, id: "pre-migration-v1-00000000-0000-4000-8000-000000000003", createdAt: hoursAgo(1), verification: "unverified" as const };
  const damaged = { ...good, id: "backup-00000000-0000-4000-8000-000000000004", createdAt: hoursAgo(2), compatibility: "unsupported" as const };
  await mount(page, [unverified, damaged, good]);
  await openSystemDialog(page, "backups.title");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(translate("en", "backups.verdict.good", { age: "5 hours ago" }))).toBeVisible();
  // The unsupported copy says why it cannot be restored.
  await expect(row(page, damaged.id)).toContainText(translate("en", "backups.compatibility.unsupported"));
  await expect(row(page, damaged.id).getByRole("button", { name: `Restore ${damaged.id}`, exact: true })).toBeDisabled();

  // The filter narrows the list and names itself; the verdict stays about all copies.
  await dialog.getByRole("combobox", { name: translate("en", "backups.filter"), exact: true }).click();
  await page.getByRole("option", { name: translate("en", "backups.filter.problem"), exact: true }).click();
  await expect(dialog.locator("[data-backup-row]")).toHaveCount(2);
  await expect(row(page, good.id)).toHaveCount(0);
  await expect(dialog.getByText(translate("en", "backups.verdict.good", { age: "5 hours ago" }))).toBeVisible();
});
test("clearing a filter that shows nothing brings the copies back and puts the focus on the filter", async ({ page }) => {
  const second = { ...overview().copies[0]!, id: "backup-00000000-0000-4000-8000-000000000005" };
  await mount(page, [overview().copies[0]!, second]);
  await openSystemDialog(page, "backups.title");
  const dialog = page.getByRole("dialog");
  const filter = dialog.getByRole("combobox", { name: translate("en", "backups.filter"), exact: true });
  await filter.click();
  await page.getByRole("option", { name: translate("en", "backups.filter.problem"), exact: true }).click();
  await expect(dialog.getByText(translate("en", "backups.filter.none"))).toBeVisible();
  await dialog.getByRole("button", { name: translate("en", "backups.filter.clear"), exact: true }).click();
  await expect(dialog.locator("[data-backup-row]")).toHaveCount(2);
  await expect(filter).toBeFocused();
});
test("without a verified copy the verdict is a problem, and an empty list says what a backup holds", async ({ page }) => {
  await mount(page, []);
  await openSystemDialog(page, "backups.title");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(translate("en", "backups.verdict.none"))).toBeVisible();
  await expect(dialog.getByText(translate("en", "backups.emptyHelp"))).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Create now", exact: true })).toBeEnabled();
});
test("a backup ID is copied whole, and Cancel in the preview returns the focus to its Restore button", async ({ page }) => {
  await page.addInitScript(() => {
    const record = window as unknown as { __clipboardWrites: string[] };
    record.__clipboardWrites = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (text: string) => { record.__clipboardWrites.push(text); return Promise.resolve(); } } });
  });
  const f = await mount(page);
  await openSystemDialog(page, "backups.title");
  const dialog = page.getByRole("dialog");
  await row(page, id).getByRole("button", { name: translate("en", "copy.id"), exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __clipboardWrites: string[] }).__clipboardWrites)).toEqual([id]);
  const restore = dialog.getByRole("button", { name: `Restore ${id}`, exact: true });
  await restore.click();
  const preview = dialog.getByRole("region", { name: translate("en", "backups.preview"), exact: true });
  await expect(preview).toBeFocused();
  for (const effect of ["replaces", "stops", "revokes", "keeps"] as const) await expect(preview).toContainText(translate("en", `backups.restoreEffect.${effect}.what`));
  await preview.getByRole("button", { name: translate("en", "common.cancel"), exact: true }).click();
  await expect(restore).toBeFocused();
  expect(f.requests.filter(request => request.action === "restore")).toEqual([]);
  expect(f.errors).toEqual([]);
});

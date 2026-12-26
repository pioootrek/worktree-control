import { expect, test, type Page } from "@playwright/test";
import { dashboardFixture, FIXTURE_INSTALLATION_TOKEN, mountDashboard, openedStreams } from "./dashboard-fixture";
import { mainNavigation, openView, selectLanguage } from "./shell-actions";
import { backupCopy, backupId, type FixtureBackups } from "./backup-fixture";
import { systemRefusal } from "./system-fixture";
import type { BackupCopyDto } from "../../src/shared/contracts/backup-results";
import { translate, type Locale } from "../../src/i18n/messages";
const token = `wsi_00000000-0000-4000-8000-000000000001_${"a".repeat(64)}`;
const id = backupId(2);
const forbidden = systemRefusal("forbidden", 403, "permission_denied", null);
/** One verified copy, both actions allowed; `backups.override` decides single requests otherwise. */
async function mount(page: Page, copies: BackupCopyDto[] = [backupCopy(2)]) {
  const fixture = await mountDashboard(page, undefined, { accessToken: token });
  fixture.backups.copies = copies;
  return fixture;
}
/** The requests of one operation, in the order they arrived. */
const sent = ({ calls }: FixtureBackups, operation: string) => calls.filter(call => call.operation === operation);
/** Decides the next request of `operation` alone. */
function once(backups: FixtureBackups, operation: string, outcome: Awaited<ReturnType<NonNullable<FixtureBackups["override"]>>>) {
  backups.override = call => {
    if (call.operation !== operation) return null;
    backups.override = null;
    return outcome;
  };
}
/** The backups' own part of the System view. */
const backupsPart = (page: Page, locale: Locale = "en") => page.getByRole("region", { name: translate(locale, "backups.title"), exact: true });
async function openBackups(page: Page, locale: Locale = "en") {
  await openView(page, "layout.system", locale);
  const part = backupsPart(page, locale);
  await expect(part).toBeVisible();
  return part;
}
for (const locale of ["en", "pl"] as const) for (const failure of ["limit", "disconnect"] as const) test(`pre-admission ${failure} retains catalog and explicit retry after reopen and reload in ${locale}`, async ({ page }) => {
  const f = await mount(page);
  if (locale === "pl") await selectLanguage(page);
  const part = await openBackups(page, locale);
  const createName = locale === "pl" ? "Utwórz teraz" : "Create now";
  const retryName = locale === "pl" ? "Ponów to samo zlecenie" : "Retry the same request";
  once(f.backups, "backup.create", failure === "limit" ? systemRefusal("conflict", 409, "backup_limit_queue") : "abort");
  await part.getByRole("button", { name: createName, exact: true }).click();
  await expect(part.getByRole("alert")).toBeVisible();
  const [original] = sent(f.backups, "backup.create");
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    else await openView(page, "dashboard.navWorktrees", locale);
    await openBackups(page, locale);
    await expect(part.getByText(id, { exact: true })).toBeVisible();
    await expect(part.getByRole("button", { name: createName, exact: true })).toBeEnabled();
    await expect(part.getByRole("button", { name: retryName, exact: true })).toBeEnabled();
    await expect(part.getByRole("status")).toHaveCount(0);
    await expect(part.getByRole("alert")).toBeVisible();
    await part.getByRole("button", { name: locale === "pl" ? "Odśwież status" : "Refresh status", exact: true }).click();
    await expect(part.getByText(id, { exact: true })).toBeVisible();
    expect(sent(f.backups, "backup.create")).toHaveLength(1);
  }
  await part.getByRole("button", { name: retryName, exact: true }).click();
  await expect(part.getByRole("status")).toBeVisible();
  expect(sent(f.backups, "backup.create").map(call => call.idempotencyKey)).toEqual([original!.idempotencyKey, original!.idempotencyKey]);
  // The page asked for the request by its key, never with a key of the read's own.
  expect(sent(f.backups, "backup.status")[0]).toMatchObject({ body: { request: "create", idempotencyKey: original!.idempotencyKey }, idempotencyKey: null });
  expect(f.errors).toEqual([]);
});
test("status authorization loss clears the catalog", async ({ page }) => {
  const f = await mount(page); const part = await openBackups(page);
  once(f.backups, "backup.create", systemRefusal("conflict", 409, "backup_limit_queue")); await part.getByRole("button", { name: "Create now", exact: true }).click();
  await expect(part.getByRole("alert")).toBeVisible();
  once(f.backups, "backup.status", forbidden); await part.getByRole("button", { name: "Refresh status", exact: true }).click();
  await expect(part.getByRole("alert")).toContainText("operator authority");
  await expect(part.getByText(id, { exact: true })).toHaveCount(0);
  await expect(part.getByRole("button", { name: "Create now", exact: true })).toHaveCount(0);
  await expect(part.getByRole("button", { name: "Retry the same request", exact: true })).toHaveCount(0);
});
for (const locale of ["en", "pl"] as const) {
  test(`migration backup verification states are distinct in ${locale}`, async ({ page }) => {
    const migration = backupCopy(3, { id: "pre-migration-v1-00000000-0000-4000-8000-000000000003", verification: "unverified" });
    const failed = backupCopy(4, { verification: "failed" });
    await mount(page, [migration, failed]);
    if (locale === "pl") await selectLanguage(page);
    const part = await openBackups(page, locale);
    await expect(part.getByText(locale === "pl" ? /Brak zapisanego wyniku weryfikacji/ : /No stored verification result/)).toBeVisible();
    await expect(part.getByText(locale === "pl" ? /Weryfikacja nieudana/ : /Verification failed/)).toBeVisible();
    await expect(part.getByRole("button", { name: `${locale === "pl" ? "Odtwórz" : "Restore"} ${migration.id}`, exact: true })).toBeEnabled();
  });
  test(`operator backup policy, loss confirmation and keyboard in ${locale}`, async ({ page }) => {
    const f = await mount(page);
    if (locale === "pl") await selectLanguage(page);
    const part = await openBackups(page, locale);
    await expect(part.getByText(locale === "pl" ? "Wyłączony" : "Disabled", { exact: true })).toBeVisible();
    expect(await part.locator("input:not([type=checkbox])").count()).toBe(0);
    await part.getByRole("button", { name: `${locale === "pl" ? "Odtwórz" : "Restore"} ${id}`, exact: true }).click();
    const confirm = part.getByRole("button", { name: locale === "pl" ? "Potwierdzam odtworzenie instalacji" : "Confirm installation restore" });
    await expect(confirm).toBeDisabled();
    await part.getByRole("checkbox").focus(); await page.keyboard.press("Space");
    await expect(confirm).toBeEnabled(); await confirm.focus(); await page.keyboard.press("Enter");
    await expect(part.getByRole("status")).toContainText(locale === "pl" ? "Przyjęta" : "Accepted");
    const [restore] = sent(f.backups, "backup.restore");
    expect(restore).toMatchObject({ body: { backupId: id, confirmation: "replace-entire-installation" }, idempotencyKey: expect.stringMatching(/^[a-f0-9]{48}$/) });
    // The preview is gone; the focus returns to the button that opened it.
    await expect(part.getByRole("button", { name: `${locale === "pl" ? "Odtwórz" : "Restore"} ${id}`, exact: true })).toBeFocused();
    expect(f.errors).toEqual([]);
  });
}
test("lost response and reload retain the same request key, refresh reauthorizes and clears forbidden data", async ({ page }) => {
  const f = await mount(page); const part = await openBackups(page);
  // The controller accepted the copy; only its answer was lost.
  once(f.backups, "backup.create", { commit: true, deliver: "abort" }); await part.getByRole("button", { name: "Create now", exact: true }).click();
  await expect(part.getByRole("alert")).toContainText("Connection lost");
  await part.getByRole("button", { name: "Retry the same request", exact: true }).click();
  await expect(part.getByRole("status")).toBeVisible();
  const keys = sent(f.backups, "backup.create").map(call => call.idempotencyKey);
  expect(keys).toHaveLength(2); expect(keys[0]).toBe(keys[1]);
  expect(f.backups.jobs).toHaveLength(1);
  Object.assign(f.backups.jobs[0]!, { state: "succeeded", finishedAt: "2026-10-01T00:01:00.000Z" });
  await openView(page, "dashboard.navWorktrees"); await openBackups(page);
  await expect(part.getByRole("status")).toContainText("Succeeded");
  expect(sent(f.backups, "backup.status").at(-1)?.body).toEqual({ request: "create", idempotencyKey: keys[0] });
  f.backups.override = () => forbidden; await part.getByRole("button", { name: "Refresh status", exact: true }).click();
  await expect(part.getByRole("alert")).toContainText("operator authority");
  await expect(page.getByText(id, { exact: true })).toHaveCount(0);
});
test("operator backup list fits mobile", async ({ page }) => {
  await mount(page);
  const part = await openBackups(page);
  await page.setViewportSize({ width: 320, height: 640 });
  await expect(part.getByText(id, { exact: true })).toBeVisible();
  expect(await part.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});
/** Another part of the view, which every installation session has. */
const queuePart = (page: Page) => page.getByRole("region", { name: translate("en", "tests.queueTitle"), exact: true });
test("an installation token session offers the installation backups in the System view", async ({ page }) => {
  const { backups, errors } = await mountDashboard(page);
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  expect(backups.calls).toEqual([]);
  await openView(page, "layout.system");
  await expect(queuePart(page)).toBeVisible();
  await expect(backupsPart(page)).toHaveCount(1);
  // The bearer alone authenticates the read.
  await expect.poll(() => backups.calls.map(({ operation, body, authorization, productToken }) => ({ operation, body, authorization, productToken })))
    .toEqual([{ operation: "backup.overview", body: {}, authorization: `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, productToken: null }]);
  expect(errors).toEqual([]);
});
test("open session has no installation backups, even after a linked installation token was discarded", async ({ page }) => {
  const data = dashboardFixture();
  data.listen = "127.0.0.1:47831";
  const { backups } = await mountDashboard(page, data, { openMode: true });
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await openView(page, "layout.system");
  // The view is there with its other parts, so a missing backups part is an absence, not a closed view.
  await expect(queuePart(page)).toBeVisible();
  await expect(backupsPart(page)).toHaveCount(0);
  expect(backups.calls).toEqual([]);
});
test("a legacy pairing credential is refused before it is sent: sign-in, and no installation backups, dialog or request", async ({ page }) => {
  const legacy = "ui-fixture-token";
  const requested: string[] = [];
  const carried: string[] = [];
  page.on("request", request => {
    const { pathname, search } = new URL(request.url());
    if (pathname.startsWith("/api/") && pathname !== "/api/auth/status") requested.push(pathname);
    const transmitted = [pathname, search, request.postData() ?? "", ...Object.values(request.headers())];
    if (transmitted.some(part => part.includes(legacy))) carried.push(pathname);
  });
  // The fixture would refuse it anyway; the page must not even try.
  const { operations, errors } = await mountDashboard(page, undefined, { accessToken: legacy, acceptedTokens: [FIXTURE_INSTALLATION_TOKEN] });
  await expect(page.getByRole("heading", { name: translate("en", "access.title"), exact: true })).toBeVisible();
  await expect(page.getByText(translate("en", "access.invalid"), { exact: true })).toBeVisible();
  await expect(page.getByLabel(translate("en", "access.token"), { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: translate("en", "access.submit"), exact: true })).toBeVisible();
  // Without a session there is no view to hold them.
  await expect(mainNavigation(page)).toHaveCount(0);
  await expect(backupsPart(page)).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Create now", exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
  expect(await openedStreams(page)).toBe(0);
  expect(operations).toEqual([]);
  expect(requested).toEqual([]);
  expect(carried).toEqual([]);
  expect(errors).toEqual([]);
});
test("the backups remain usable across widths, short screens and both themes", async ({ page }) => {
  await mount(page);
  const part = await openBackups(page);
  for (const [width, height, theme] of [[1440, 1000, "dark"], [1366, 650, "light"], [390, 844, "dark"], [320, 320, "light"]] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(theme => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
    expect(await part.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(false);
    const restore = part.getByRole("button", { name: `Restore ${id}`, exact: true });
    await restore.click();
    await expect(part.getByRole("region", { name: translate("en", "backups.preview"), exact: true })).toBeFocused();
    await page.keyboard.press("Tab"); await expect(part.getByRole("checkbox")).toBeFocused();
    await page.screenshot({ path: test.info().outputPath(`backups-${width}-${height}-${theme}.png`), animations: "disabled" });
    await part.getByRole("button", { name: translate("en", "common.cancel"), exact: true }).click();
    await expect(restore).toBeFocused();
  }
});
const row = (page: Page, copyId: string) => page.locator(`[data-backup-row="${copyId}"]`);
test("the verdict names the age of the last good backup, never an unverified or damaged copy", async ({ page }) => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const good = backupCopy(2, { createdAt: hoursAgo(5) });
  const unverified = { ...good, id: "pre-migration-v1-00000000-0000-4000-8000-000000000003", createdAt: hoursAgo(1), verification: "unverified" as const };
  const damaged = { ...good, id: "backup-00000000-0000-4000-8000-000000000004", createdAt: hoursAgo(2), compatibility: "unsupported" as const };
  await mount(page, [unverified, damaged, good]);
  const part = await openBackups(page);
  await expect(part.getByText(translate("en", "backups.verdict.good", { age: "5 hours ago" }))).toBeVisible();
  // The unsupported copy says why it cannot be restored.
  await expect(row(page, damaged.id)).toContainText(translate("en", "backups.compatibility.unsupported"));
  await expect(row(page, damaged.id).getByRole("button", { name: `Restore ${damaged.id}`, exact: true })).toBeDisabled();

  // The filter narrows the list and names itself; the verdict stays about all copies.
  await part.getByRole("combobox", { name: translate("en", "backups.filter"), exact: true }).click();
  await page.getByRole("option", { name: translate("en", "backups.filter.problem"), exact: true }).click();
  await expect(part.locator("[data-backup-row]")).toHaveCount(2);
  await expect(row(page, good.id)).toHaveCount(0);
  await expect(part.getByText(translate("en", "backups.verdict.good", { age: "5 hours ago" }))).toBeVisible();
});
test("clearing a filter that shows nothing brings the copies back and puts the focus on the filter", async ({ page }) => {
  await mount(page, [backupCopy(2), backupCopy(5)]);
  const part = await openBackups(page);
  const filter = part.getByRole("combobox", { name: translate("en", "backups.filter"), exact: true });
  await filter.click();
  await page.getByRole("option", { name: translate("en", "backups.filter.problem"), exact: true }).click();
  await expect(part.getByText(translate("en", "backups.filter.none"))).toBeVisible();
  await part.getByRole("button", { name: translate("en", "backups.filter.clear"), exact: true }).click();
  await expect(part.locator("[data-backup-row]")).toHaveCount(2);
  await expect(filter).toBeFocused();
});
test("without a verified copy the verdict is a problem, and an empty list says what a backup holds", async ({ page }) => {
  await mount(page, []);
  const part = await openBackups(page);
  await expect(part.getByText(translate("en", "backups.verdict.none"))).toBeVisible();
  await expect(part.getByText(translate("en", "backups.emptyHelp"))).toBeVisible();
  await expect(part.getByRole("button", { name: "Create now", exact: true })).toBeEnabled();
});
test("a backup ID is copied whole, and Cancel in the preview returns the focus to its Restore button", async ({ page }) => {
  await page.addInitScript(() => {
    const record = window as unknown as { __clipboardWrites: string[] };
    record.__clipboardWrites = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (text: string) => { record.__clipboardWrites.push(text); return Promise.resolve(); } } });
  });
  const f = await mount(page);
  const part = await openBackups(page);
  await row(page, id).getByRole("button", { name: translate("en", "copy.id"), exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __clipboardWrites: string[] }).__clipboardWrites)).toEqual([id]);
  const restore = part.getByRole("button", { name: `Restore ${id}`, exact: true });
  await restore.click();
  const preview = part.getByRole("region", { name: translate("en", "backups.preview"), exact: true });
  await expect(preview).toBeFocused();
  for (const effect of ["replaces", "stops", "revokes", "keeps"] as const) await expect(preview).toContainText(translate("en", `backups.restoreEffect.${effect}.what`));
  await preview.getByRole("button", { name: translate("en", "common.cancel"), exact: true }).click();
  await expect(restore).toBeFocused();
  expect(sent(f.backups, "backup.restore")).toEqual([]);
  expect(f.errors).toEqual([]);
});

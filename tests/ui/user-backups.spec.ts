import { expect, test, type Page } from "@playwright/test";
import { FIXTURE_INSTALLATION_TOKEN, mountDashboard } from "./dashboard-fixture";
import { openPreferences, openSystemDialog, selectLanguage } from "./shell-actions";
import { translate, type Locale } from "../../src/i18n/messages";
import { parseUserScheduleMutationKey, type UserSchedule, type UserScheduleOverview } from "../../src/shared/contracts/user-backups";
const token = `wts_00000000-0000-4000-8000-000000000001_${"a".repeat(64)}`;
/**
 * Opens the schedules dialog. The installation session never serves as a
 * schedule credential, so the first opening connects the scoped one through
 * the dialog; the dialog keeps it for the tab, also across a reload.
 */
async function openSchedules(page: Page, locale: Locale, connect = true) {
  await openSystemDialog(page, "userBackups.title", locale);
  if (!connect) return;
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(translate(locale, "userBackups.credential"), { exact: true }).fill(token);
  await dialog.getByRole("button", { name: translate(locale, "userBackups.connect"), exact: true }).click();
}
async function mount(page: Page) {
  const f = await mountDashboard(page);
  const schedules: UserSchedule[] = [], requests: Array<Record<string, unknown>> = [];
  let missing = false, disconnected = false, forbidden = false, limit = false, expire = false;
  let expiredKey: string | null = null;
  const overview = (): UserScheduleOverview => ({ mutationGeneration: "a".repeat(32), policy: { enabled: true, minIntervalSeconds: 60, maxSchedules: 4, maxBytes: 1024 ** 2, timeoutSeconds: 30, queueLimit: 2, retainCount: 10, retainDays: 30 }, projects: [{ id: "project", name: "Discussion project" }], targets: ["local"], schedules, artifacts: [], maintenance: false });
  await page.route("**/api/user-backups", route => {
    if (forbidden) return route.fulfill({ status: 403, json: { code: "forbidden" } });
    if (route.request().method() === "GET") return route.fulfill({ json: overview() });
    const input = route.request().postDataJSON(); requests.push(input);
    if (expire && input.action === "save") { expiredKey = input.idempotencyKey; expire = false; }
    if (input.idempotencyKey === expiredKey) return route.fulfill({ status: 410, json: { code: "expired" } });
    if (input.action === "status") return route.fulfill({ status: missing ? 404 : 200, json: missing ? { code: "invalid" } : schedules[0] });
    if (disconnected) { disconnected = false; missing = true; return route.abort("connectionreset"); }
    if (limit) { limit = false; missing = true; return route.fulfill({ status: 409, json: { code: "limit" } }); }
    const schedule: UserSchedule = { ...input.configuration, id: input.id, ownerId: "owner", version: input.version + 1, nextAt: input.configuration.enabled ? "2026-10-02T20:00:00Z" : null, reason: input.configuration.enabled ? null : "disabled", lastResult: { executionId: "00000000-0000-4000-8000-000000000002", scheduleId: input.id, version: 1, dueAt: "2026-10-02T19:00:00Z", state: "interrupted", reason: "interrupted", finishedAt: "2026-10-02T19:01:00Z", artifactAvailable: false }, retention: "idle" };
    const index = schedules.findIndex(value => value.id === input.id); if (index < 0) schedules.push(schedule); else schedules[index] = schedule;
    missing = false; return route.fulfill({ json: schedule });
  });
  return { ...f, requests, disconnect: () => { disconnected = true; }, limit: () => { limit = true; }, expire: () => { expire = true; }, deny: () => { forbidden = true; } };
}
for (const locale of ["en", "pl"] as const) {
  const add = locale === "pl" ? "Dodaj harmonogram" : "Add schedule", save = locale === "pl" ? "Zapisz harmonogram" : "Save schedule";
  test(`create/edit/toggle, validation and keyboard in ${locale}`, async ({ page }) => {
    const f = await mount(page); if (locale === "pl") await selectLanguage(page);
    await openSchedules(page, locale);
    const dialog = page.getByRole("dialog"); await dialog.getByRole("button", { name: add }).click();
    const interval = dialog.getByRole("spinbutton", { name: locale === "pl" ? "Interwał (sekundy)" : "Interval (seconds)" });
    await interval.fill("59"); await dialog.getByRole("button", { name: save }).click(); expect(f.requests.filter(value => value.action === "save")).toHaveLength(0);
    await interval.fill("60"); await dialog.getByRole("checkbox").focus(); await page.keyboard.press("Space");
    await dialog.getByRole("button", { name: save }).focus(); await page.keyboard.press("Enter");
    await expect(dialog.getByText("Discussion project / local")).toBeVisible();
    const enable = dialog.getByRole("button", { name: locale === "pl" ? "Włącz" : "Enable", exact: true }); await enable.focus(); await page.keyboard.press("Enter");
    await expect(dialog.getByRole("button", { name: locale === "pl" ? "Wyłącz" : "Disable", exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: locale === "pl" ? "Edytuj harmonogram" : "Edit schedule" }).click();
    await interval.fill("120"); await dialog.getByRole("button", { name: save }).click();
    await expect(dialog.getByText(locale === "pl" ? /Co 2\smin/ : /Every 2\smin/)).toBeVisible();
    const writes = f.requests.filter(value => value.action === "save"); expect(writes.map(value => value.version)).toEqual([0, 1, 2]);
    for (const write of writes) expect(parseUserScheduleMutationKey(String(write.idempotencyKey))).toEqual({ generation: "a".repeat(32), id: write.id, version: write.version });
    expect(writes.every(value => !Object.hasOwn(value, "ownerId") && !Object.hasOwn(value, "directory"))).toBe(true);
    await page.keyboard.press("Escape"); await expect(dialog).toHaveCount(0); await expect(page.getByRole("button", { name: "System", exact: true })).toBeFocused(); expect(f.errors).toEqual([]);
  });
  for (const failure of ["disconnect", "limit"] as const) test(`same-key retry after ${failure}, missing receipt and reload in ${locale}`, async ({ page }) => {
    const f = await mount(page); if (locale === "pl") await selectLanguage(page); await openSchedules(page, locale);
    await page.getByRole("button", { name: add }).click(); f[failure](); await page.getByRole("button", { name: save }).click();
    await expect(page.getByRole("alert")).toBeVisible(); const original = f.requests.find(value => value.action === "save")!;
    await page.keyboard.press("Escape"); await page.reload(); await openSchedules(page, locale, false);
    const dialog = page.getByRole("dialog"); await expect(dialog.getByRole("button", { name: add })).toBeEnabled(); await expect(dialog.getByRole("alert")).toBeVisible();
    const retry = dialog.getByRole("button", { name: locale === "pl" ? "Ponów to samo zlecenie" : "Retry the same request" }); await retry.click();
    await expect(dialog.getByText("Discussion project / local")).toBeVisible();
    expect(f.requests.filter(value => value.action === "save").map(value => value.idempotencyKey)).toEqual([original.idempotencyKey, original.idempotencyKey]);
    f.deny(); await dialog.getByRole("button", { name: locale === "pl" ? "Odśwież status" : "Refresh status" }).click();
    await expect(dialog.getByText("Discussion project / local")).toHaveCount(0); await expect(dialog.getByRole("button", { name: add })).toHaveCount(0);
    expect(f.errors).toEqual([]);
  });
  test(`expired key stays expired across refresh/retry and an explicit new request works in ${locale}`, async ({ page }) => {
    const f = await mount(page); if (locale === "pl") await selectLanguage(page);
    await openSchedules(page, locale); const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: add }).click(); f.expire(); await dialog.getByRole("button", { name: save }).click();
    const message = locale === "pl" ? "Potwierdzenie zlecenia wygasło" : "The request receipt has expired";
    await expect(dialog.getByRole("alert")).toContainText(message);
    const original = f.requests.find(value => value.action === "save")!;
    await dialog.getByRole("button", { name: locale === "pl" ? "Odśwież status" : "Refresh status" }).click();
    await expect(dialog.getByRole("alert")).toContainText(message);
    await dialog.getByRole("button", { name: locale === "pl" ? "Ponów to samo zlecenie" : "Retry the same request" }).click();
    await expect(dialog.getByRole("alert")).toContainText(message);
    expect(f.requests.filter(value => value.action === "save").map(value => value.idempotencyKey)).toEqual([original.idempotencyKey, original.idempotencyKey]);
    await dialog.getByRole("button", { name: add }).click(); await dialog.getByRole("button", { name: save }).click();
    await expect(dialog.getByText("Discussion project / local")).toBeVisible();
    expect(f.requests.filter(value => value.action === "save")[2].idempotencyKey).not.toBe(original.idempotencyKey);
    expect(f.errors).toEqual([]);
  });
  for (const width of [1440, 1366, 390, 320]) test(`layout ${width}px in ${locale}`, async ({ page }, testInfo) => {
    await page.addInitScript(theme => localStorage.setItem("worktree-control-theme", theme), width === 320 || width === 1366 ? "light" : "dark");
    await page.setViewportSize({ width, height: 650 }); await mount(page); if (locale === "pl") await selectLanguage(page);
    await openSchedules(page, locale); await page.getByRole("button", { name: add }).click();
    const dialog = page.getByRole("dialog"); await expect(dialog.getByRole("button", { name: save })).toBeVisible();
    expect(await page.locator("html").evaluate(element => element.classList.contains("dark"))).toBe(width !== 320 && width !== 1366);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`s4u-${locale}-${width}.png`) });
  });
}
test("a request for one schedule leaves the open draft of another one alone", async ({ page }) => {
  const f = await mount(page);
  await openSchedules(page, "en");
  const dialog = page.getByRole("dialog");
  const interval = dialog.getByRole("spinbutton", { name: "Interval (seconds)" });
  const save = dialog.getByRole("button", { name: "Save schedule" });
  for (const count of [1, 2]) {
    await dialog.getByRole("button", { name: "Add schedule" }).click();
    await save.click();
    await expect(interval).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Edit schedule" })).toHaveCount(count);
  }
  await dialog.getByRole("button", { name: "Edit schedule" }).first().click();
  await interval.fill("240");
  // The other schedule is switched off, first with an uncertain answer and then by its retry.
  f.disconnect();
  await dialog.getByRole("button", { name: "Disable", exact: true }).last().click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(interval).toHaveValue("240");
  await dialog.getByRole("button", { name: translate("en", "backups.retry"), exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Enable", exact: true })).toHaveCount(1);
  await expect(interval).toHaveValue("240");
  await save.click();
  await expect(interval).toHaveCount(0);
  await expect(dialog.getByText(/Every 4\smin/)).toBeVisible();
  expect(f.errors).toEqual([]);
});

test("installation session remains separate from a connected schedule credential", async ({ page }) => {
  const installation = `wsi_00000000-0000-4000-8000-000000000003_${"b".repeat(64)}`;
  const f = await mountDashboard(page, undefined, { accessToken: installation });
  const authorization: string[] = [];
  await page.route("**/api/user-backups", route => {
    authorization.push(route.request().headers().authorization);
    return route.fulfill({ json: { mutationGeneration: "a".repeat(32), policy: { enabled: false, minIntervalSeconds: 60, maxSchedules: 4, maxBytes: 1024 ** 2, timeoutSeconds: 30, queueLimit: 2, retainCount: 10, retainDays: 30 }, projects: [], targets: [], schedules: [], artifacts: [], maintenance: false } });
  });
  await openSystemDialog(page, "userBackups.title");
  await page.getByLabel("Scoped credential", { exact: true }).fill(token);
  await page.getByRole("button", { name: "Connect schedules" }).click();
  await expect(page.getByRole("dialog").getByText("Schedules are unavailable or this schedule is disabled. Copies remain.")).toBeVisible();
  expect(authorization).toEqual([`Bearer ${token}`]);
  await page.keyboard.press("Escape"); await openSystemDialog(page, "userBackups.title");
  await expect(page.getByRole("button", { name: "Change schedule credential" })).toBeVisible();
  await page.getByRole("button", { name: "Change schedule credential" }).click();
  await expect(page.getByLabel("Scoped credential", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape"); await page.getByRole("button", { name: "System", exact: true }).click();
  await expect(page.getByRole("menuitem").filter({ hasText: "Installation backups" })).toBeVisible(); expect(f.errors).toEqual([]);
});
test("sign-out forgets the schedule credential; the next session connects its own, which a reload keeps", async ({ page }) => {
  // The scoped credentials stand for two different users of the schedules; neither is an installation token.
  const next = `wts_00000000-0000-4000-8000-000000000004_${"c".repeat(64)}`;
  const f = await mount(page);
  const authorization: string[] = [];
  await page.route("**/api/user-backups", route => { authorization.push(route.request().headers().authorization ?? ""); return route.fallback(); });
  const storedCredential = () => page.evaluate(() => [sessionStorage.getItem("worktree-control-user-schedule-token"), sessionStorage.getItem("worktree-switcher-user-schedule-token")]);
  const dialog = page.getByRole("dialog");
  const change = dialog.getByRole("button", { name: "Change schedule credential", exact: true });
  const add = dialog.getByRole("button", { name: "Add schedule", exact: true });
  // Connecting swaps the credential form for the schedules panel, which then loads its overview. Its enabled Add schedule
  // button shows that the load finished; focusing it puts the keyboard inside the panel without relying on autofocus.
  const keyboardReady = async () => {
    await expect(add).toBeVisible(); await expect(add).toBeEnabled();
    await add.focus(); await expect(add).toBeFocused();
  };
  await openSchedules(page, "en");
  await expect(change).toBeVisible();
  await expect.poll(() => authorization).toEqual([`Bearer ${token}`]);
  await keyboardReady();
  await page.keyboard.press("Escape"); await expect(dialog).toHaveCount(0);

  await openPreferences(page);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toBeVisible();
  await expect.poll(storedCredential).toEqual([null, null]);
  await page.getByLabel("Access token", { exact: true }).fill(FIXTURE_INSTALLATION_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Fixture Web").first()).toBeVisible();

  // The next session asks for a credential and sends nothing with the previous one.
  await openSchedules(page, "en", false);
  await expect(dialog.getByLabel("Scoped credential", { exact: true })).toBeVisible();
  await expect(change).toHaveCount(0);
  await dialog.getByLabel("Scoped credential", { exact: true }).fill(next);
  await dialog.getByRole("button", { name: "Connect schedules", exact: true }).click();
  await expect(change).toBeVisible();
  await expect.poll(() => authorization).toEqual([`Bearer ${token}`, `Bearer ${next}`]);
  await keyboardReady();
  await page.keyboard.press("Escape"); await expect(dialog).toHaveCount(0);

  // A reload continues the session, and with it the new credential.
  await page.reload();
  await expect(page.getByText("Fixture Web").first()).toBeVisible();
  await openSchedules(page, "en", false);
  await expect(change).toBeVisible();
  await expect(add).toBeVisible(); await expect(add).toBeEnabled();
  await expect.poll(() => authorization).toEqual([`Bearer ${token}`, `Bearer ${next}`, `Bearer ${next}`]);
  expect(await storedCredential()).toEqual([next, null]);
  expect(f.errors).toEqual([]);
});
test("the schedules panel explains an empty list, returns the focus from the form, and offers finished exports with their ID", async ({ page }) => {
  const f = await mountDashboard(page);
  const executionId = "00000000-0000-4000-8000-000000000009";
  await page.route("**/api/user-backups", route => route.fulfill({ json: {
    mutationGeneration: "a".repeat(32), policy: { enabled: true, minIntervalSeconds: 60, maxSchedules: 4, maxBytes: 1024 ** 2, timeoutSeconds: 30, queueLimit: 2, retainCount: 10, retainDays: 30 },
    projects: [{ id: "project", name: "Discussion project" }], targets: ["local"], schedules: [], maintenance: false,
    artifacts: [{ executionId, scheduleId: "00000000-0000-4000-8000-000000000008", version: 1, dueAt: "2026-10-02T19:00:00Z", state: "succeeded", reason: null, finishedAt: "2026-10-02T19:01:00Z", artifactAvailable: true }],
  } satisfies UserScheduleOverview }));
  await openSchedules(page, "en");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(translate("en", "userBackups.empty"))).toBeVisible();
  await dialog.getByRole("button", { name: "Add schedule", exact: true }).click();
  // The form takes the focus and stands in the place of the empty state.
  await expect(dialog.getByRole("combobox", { name: translate("en", "userBackups.project"), exact: true })).toBeFocused();
  await expect(dialog.getByText(translate("en", "userBackups.empty"))).toHaveCount(0);
  await dialog.getByRole("button", { name: translate("en", "common.cancel"), exact: true }).click();
  await expect(dialog.getByRole("combobox")).toHaveCount(0);
  // The focus stays in the dialog, so the keyboard still works there.
  expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true);
  const exports = dialog.getByRole("list", { name: translate("en", "userBackups.exports") });
  await expect(exports.getByText(executionId, { exact: true })).toBeVisible();
  await expect(exports.getByRole("button", { name: translate("en", "copy.id"), exact: true })).toHaveCount(1);
  await expect(exports.getByRole("button", { name: translate("en", "userBackups.download"), exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(f.errors).toEqual([]);
});

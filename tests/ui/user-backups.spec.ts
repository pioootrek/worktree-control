import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { translate, type Locale, type TranslationKey } from "../../src/i18n/messages";
import { storageKey } from "../../src/lib/browser-storage";
import type { InstallationPermission } from "../../src/shared/contracts/operations";
import type { UserBackupOperationId } from "../../src/shared/contracts/user-backup-operations";
import { FIXTURE_PROJECT_ID as WEB, fixtureRegistration, mountAccount, type FixtureProject } from "./account-fixture";
import { dashboardFixture, mountDashboard, quiet } from "./dashboard-fixture";
import { openView, shellNotice } from "./shell-actions";
import { systemRefusal } from "./system-fixture";
import { executionId, exportResult, exportSchedule, scheduleId, type FixtureUserBackups } from "./user-backup-fixture";
import { accessibilityFaults, keptByBrowser } from "./view-checks";

/** The export schedules (D3-10) in the built dashboard, for the installation and for an account. Every text is synthetic. */

type Values = Record<string, string | number>;
const en = (key: TranslationKey, values?: Values) => translate("en", key, values);

const API = "22222222-2222-4222-8222-222222222222";
const SELF = { kind: "account", accountId: "acct-1" } as const;
const OTHER = { kind: "account", accountId: "acct-other" } as const;
const PROJECTS = [{ projectId: WEB, name: "Fixture Web" }, { projectId: API, name: "Fixture API" }];
/** A secure context, where the browser has every storage content could reach. */
const ORIGIN = "http://127.0.0.1:3411";
const HOUR = 3_600_000;
const from = (ms: number) => new Date(Date.now() + ms).toISOString();

interface Mount {
  as?: "installation" | "account";
  locale?: Locale;
  state?: Partial<FixtureUserBackups>;
  installationPermissions?: readonly InstallationPermission[];
  /** The projects where the account may export; both when omitted. */
  exportable?: readonly string[];
  clock?: boolean;
}

/** Mounts a session and opens the view, once its state is in place. */
async function openExports(page: Page, { as = "installation", locale = "en", state = {}, installationPermissions = [], exportable = [WEB, API], clock = false }: Mount = {}) {
  await page.addInitScript(([key, value]) => localStorage.setItem(key!, value!), [storageKey("locale"), locale]);
  let fixture: { userBackups: FixtureUserBackups; errors: string[] };
  let accountProjects: FixtureProject[] = [];
  if (as === "installation") {
    const data = dashboardFixture();
    const api = structuredClone(data.projects[0]!);
    Object.assign(api.project, { id: "api", name: "api", repositoryPath: "/fixture/api" });
    data.projects.push(api);
    fixture = await mountDashboard(page, data, {
      origin: ORIGIN, registry: { projects: [{ projectId: WEB, name: "Fixture Web", registrationIds: ["web"] }, { projectId: API, name: "Fixture API", registrationIds: ["api"] }] },
      beforeGoto: async () => { if (clock) await page.clock.install(); },
    });
  } else {
    accountProjects = PROJECTS.map(({ projectId, name }): FixtureProject => ({
      projectId, name, status: "active", registrations: [fixtureRegistration(projectId === WEB ? "web" : "api")], ...(exportable.includes(projectId) ? {} : { permissions: ["project:read"] }),
    }));
    fixture = await mountAccount(page, { preAuthenticated: true, projects: accountProjects, installationPermissions, clock });
  }
  const { userBackups, errors } = fixture;
  Object.assign(userBackups, { projects: PROJECTS, ...state });
  await openView(page, "dashboard.navExports", locale);
  await expect(page.locator("[data-exports-view]")).toBeVisible();
  await quiet(page);
  return {
    userBackups, errors, t: (key: TranslationKey, values?: Values) => translate(locale, key, values),
    /** Takes the right to export a project from the account; the page learns of it only from an answer. */
    revoke: (projectId: string) => { accountProjects.find(project => project.projectId === projectId)!.permissions = ["project:read"]; },
    sent: (operation: UserBackupOperationId) => userBackups.calls.filter(call => call.operation === operation),
  };
}

const button = (within: Page | Locator, name: string) => within.getByRole("button", { name, exact: true });
/** The window comes back; after a read just before it the page rests for two seconds, so a test repeats this. */
const regain = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));
const row = (page: Page, n: number) => page.locator(`[data-export-schedule="${scheduleId(n)}"]`);
const result = (page: Page, n: number) => page.locator(`[data-export-result="${executionId(n)}"]`);
const editor = (page: Page) => page.locator("[data-export-editor]");
const own = (n: number, change: Parameters<typeof exportSchedule>[1] = {}) => exportSchedule(n, { projectId: WEB, owner: SELF, nextAt: from(6 * HOUR), ...change });

const edit = (page: Page, n: number) => page.locator(`[data-export-edit="${scheduleId(n)}"]`);
const toggle = (page: Page, n: number) => row(page, n).getByRole("switch");
/** How much the text of an element stands out from its own background, by the WCAG formula. */
const contrast = (element: Locator) => element.evaluate(node => {
  const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!;
  const luminance = (colour: string) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = colour;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map(value => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const { color, backgroundColor } = getComputedStyle(node);
  const [light, dark] = [luminance(color), luminance(backgroundColor)].sort((a, b) => b - a);
  return (light! + 0.05) / (dark! + 0.05);
});

const LEAK = "FAKE_content_of_a_discussion";
const content = (projectId = WEB) => ({
  project: { id: projectId, name: "Fixture Web" },
  threads: [
    { id: "t1", title: "Release plan", body: `${LEAK} ships in May`, revision: 1, createdAt: from(-9 * HOUR), updatedAt: from(-2 * HOUR) },
    { id: "t2", title: "Colour palette", body: "Warm greys", revision: 2, createdAt: from(-9 * HOUR), updatedAt: from(-1 * HOUR) },
  ],
  replies: [
    { id: "r1", threadId: "t1", body: "Agreed on MAY", revision: 1, createdAt: from(-8 * HOUR), updatedAt: from(-8 * HOUR) },
    { id: "r2", threadId: "t1", body: "Docs come later", revision: 1, createdAt: from(-7 * HOUR), updatedAt: from(-7 * HOUR) },
  ],
});

for (const locale of ["en", "pl"] as const) {
  test(`shows the state, the next and the last export of every schedule, and whose a foreign one is (${locale})`, async ({ page }) => {
    const mine = own(1, { owner: { kind: "installation" } });
    const failing = own(2, { projectId: API, owner: OTHER });
    failing.lastResult = exportResult(2, failing, { state: "failed", reason: "limit", dueAt: from(-HOUR) });
    mine.lastResult = exportResult(1, mine, { dueAt: from(-3 * HOUR) });
    const { t, errors } = await openExports(page, { locale, state: { schedules: [mine, failing, own(3, { owner: { kind: "installation" }, enabled: false, nextAt: null })], results: [failing.lastResult, mine.lastResult] } });
    // What needs the user first, what is off last.
    await expect(page.locator("[data-export-schedule]")).toHaveCount(3);
    expect(await page.locator("[data-export-schedule]").evaluateAll(rows => rows.map(entry => (entry as HTMLElement).dataset.state))).toEqual(["attention", "onTime", "off"]);
    await expect(row(page, 1)).toContainText(t("exports.state.onTime"));
    await expect(row(page, 1)).toContainText(t("exports.result.succeeded"));
    await expect(row(page, 1)).toContainText(new Intl.RelativeTimeFormat(locale, { numeric: "always" }).format(6, "hour"));
    // Only a foreign schedule has an owner to name.
    await expect(row(page, 1)).not.toContainText(t("exports.ownerIs", { owner: "" }).trim());
    await expect(row(page, 2)).toContainText(t("exports.ownerIs", { owner: "acct-other" }));
    await expect(row(page, 2)).toContainText(t("exports.why.limit"));
    await expect(row(page, 3)).toContainText(t("exports.noNext"));
    await expect(page.getByText(t("exports.verdict.attention", { count: 1 }), { exact: true })).toBeVisible();
    // An interval is said in words, never in seconds.
    await expect(page.locator("[data-exports-view]")).not.toContainText("86400");
    expect(errors).toEqual([]);
  });
}

test("an account's own schedule names no owner, and the recovery is neither offered nor read without its permission", async ({ page }) => {
  const { sent, errors } = await openExports(page, { as: "account", state: { schedules: [own(1)] } });
  await expect(row(page, 1).getByRole("heading", { name: "Fixture Web", exact: true })).toBeVisible();
  await expect(row(page, 1)).not.toContainText("Owner");
  await edit(page, 1).click();
  await expect(editor(page)).toBeVisible();
  await expect(page.locator("[data-export-owner]")).toHaveCount(0);
  await button(editor(page), en("common.cancel")).click();
  // An account without the installation permission is not offered the recovery, and does not ask for it.
  await expect(button(page, en("exports.recovery.title"))).toHaveCount(0);
  expect(sent("user_export.recovery_list")).toHaveLength(0);
  expect(errors).toEqual([]);
});

for (const locale of ["en", "pl"] as const) {
  test(`adds a schedule by keyboard (${locale})`, async ({ page }) => {
    const { t, sent, userBackups, errors } = await openExports(page, { as: "account", locale });
    await expect(page.getByText(t("exports.none"), { exact: true })).toBeVisible();
    await page.keyboard.press("n");
    await expect(page.getByRole("heading", { name: t("exports.new"), exact: true })).toBeFocused();
    // One place for the files is no choice, so the form does not ask.
    await expect(editor(page).getByText(t("exports.field.target"), { exact: true })).toHaveCount(0);
    await page.keyboard.press("Tab");
    await expect(editor(page).getByRole("combobox", { name: t("exports.field.project") })).toBeFocused();
    await page.keyboard.press("Enter");
    await page.keyboard.type("API");
    await page.keyboard.press("Enter");
    await expect(editor(page).getByRole("combobox", { name: t("exports.field.project") })).toContainText("Fixture API");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("radio", { name: t("exports.every.daily"), exact: true })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("radio", { name: t("exports.every.weekly"), exact: true })).toBeChecked();
    await page.keyboard.press("Tab");
    await expect(editor(page).getByLabel(t("exports.field.retainCount"), { exact: true })).toBeFocused();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("5");
    await page.keyboard.press("Enter");
    await expect(shellNotice(page)).toContainText(t("exports.saved.new", { project: "Fixture API" }));
    await expect(page.locator("[data-export-schedule]")).toHaveCount(1);
    // The keyboard is at what was just added, although the first schedule replaced the empty view.
    await expect(edit(page, 100)).toBeFocused();
    expect(sent("user_backup.save").map(({ body }) => body)).toEqual([
      { projectId: API, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 604_800, retainCount: 5, retainDays: 30 },
    ]);
    expect(userBackups.schedules[0]!.owner).toEqual(SELF);
    expect(errors).toEqual([]);
  });
}

test("the operator's limits stand beside each field, and a wrong value never leaves the page", async ({ page }) => {
  const { sent, userBackups } = await openExports(page, { state: { targets: ["local", "archive"], policy: { enabled: true, minIntervalSeconds: 7_200, maxSchedules: 4, maxBytes: 1, timeoutSeconds: 1, queueLimit: 1, retainCount: 20, retainDays: 14 } } });
  await page.locator("[data-export-new]").click();
  const form = editor(page);
  await expect(form).toContainText(en("exports.intervalHint", { least: "every 2 hours" }));
  await expect(form.getByRole("radio", { name: en("exports.every.hourly"), exact: true })).toBeDisabled();
  await expect(form.getByLabel(en("exports.field.retainDays"), { exact: true })).toHaveValue("14");
  await form.getByRole("radio", { name: en("exports.every.custom"), exact: true }).check();
  const amount = form.getByLabel(en("exports.custom.every"), { exact: true });
  await amount.fill("30");
  await form.getByRole("combobox", { name: en("exports.custom.unit") }).click();
  await page.getByRole("option", { name: en("exports.unit.minutes"), exact: true }).click();
  await expect(form).toContainText(en("exports.problem.intervalShort", { least: "every 2 hours" }));
  await form.getByLabel(en("exports.field.retainCount"), { exact: true }).fill("21");
  await expect(form).toContainText(en("exports.problem.range", { most: 20 }));
  await page.locator("[data-export-save]").click();
  await expect(amount).toBeFocused();
  expect(sent("user_backup.save")).toHaveLength(0);
  await amount.fill("150");
  await form.getByLabel(en("exports.field.retainCount"), { exact: true }).fill("20");
  await form.getByRole("combobox", { name: en("exports.field.target") }).click();
  await page.getByRole("option", { name: "archive", exact: true }).click();
  await expect(page.locator("[data-export-summary]")).toContainText("150 minutes");
  await page.locator("[data-export-save]").click();
  await expect(page.locator("[data-export-schedule]")).toHaveCount(1);
  expect(userBackups.schedules[0]).toMatchObject({ intervalSeconds: 9_000, targetId: "archive", retainCount: 20, retainDays: 14 });
});

test("switches a schedule off and on in one action, with its settings as they are", async ({ page }) => {
  const { sent, errors } = await openExports(page, { as: "account", state: { schedules: [own(1, { version: 4, intervalSeconds: 5_400 })] } });
  const power = row(page, 1).getByRole("switch", { name: en("exports.switch", { project: "Fixture Web" }), exact: true });
  await power.focus();
  await page.keyboard.press("Space");
  await expect(power).not.toBeChecked();
  await expect(shellNotice(page)).toContainText(en("exports.saved.off", { project: "Fixture Web" }));
  await expect(row(page, 1)).toHaveAttribute("data-state", "off");
  await expect(power).toBeFocused();
  await page.keyboard.press("Space");
  await expect(power).toBeChecked();
  await expect(power).toBeFocused();
  const settings = { projectId: WEB, scope: "knowledge-discussions", targetId: "local", intervalSeconds: 5_400, retainCount: 10, retainDays: 30, scheduleId: scheduleId(1) };
  expect(sent("user_backup.save").map(({ body }) => body)).toEqual([{ ...settings, enabled: false, expectedVersion: 4 }, { ...settings, enabled: true, expectedVersion: 5 }]);
  expect(errors).toEqual([]);
});

for (const locale of ["en", "pl"] as const) {
  test(`says why a schedule is suspended and resumes it with the same settings (${locale})`, async ({ page }) => {
    const reasons = { owner_unavailable: "ownerUnavailable", permission_lost: "permissionLost", project_unavailable: "projectUnavailable", restored: "restored", upgraded: "upgraded" } as const;
    const schedules = Object.keys(reasons).map((reason, index) => own(index + 1, { owner: { kind: "installation" }, suspended: reason as keyof typeof reasons, reason: reason as keyof typeof reasons, nextAt: null, version: 2 }));
    const { t, sent, userBackups } = await openExports(page, { locale, state: { schedules } });
    userBackups.policy.maxSchedules = schedules.length;
    for (const [index, name] of Object.values(reasons).entries()) {
      await expect(row(page, index + 1)).toContainText(t(`exports.suspended.${name}`));
      await expect(row(page, index + 1)).toContainText(t(`exports.suspended.${name}.next`));
    }
    userBackups.override = call => (call.operation === "user_backup.save" && (call.body as { scheduleId: string }).scheduleId === scheduleId(1) ? systemRefusal("conflict", 409, "schedule_owner_not_permitted") : null);
    await button(row(page, 1), t("exports.resume")).click();
    await expect(row(page, 1).locator("[data-export-failure]")).toContainText(t("exports.reason.ownerNotPermitted"));
    await expect(button(row(page, 1), t("exports.resume"))).toBeFocused();
    await button(row(page, 4), t("exports.resume")).click();
    await expect(row(page, 4)).toHaveAttribute("data-state", "onTime");
    // The button went with the reason to resume.
    await expect(toggle(page, 4)).toBeFocused();
    expect(sent("user_backup.save").at(-1)!.body).toEqual({ projectId: WEB, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 86_400, retainCount: 10, retainDays: 30, scheduleId: scheduleId(4), expectedVersion: 2 });
  });
}

test("a schedule the operator's rules no longer allow can only be switched off or changed", async ({ page }) => {
  await openExports(page, { state: { schedules: [own(1, { targetId: "gone" }), own(2, { enabled: false, intervalSeconds: 60, nextAt: null })] } });
  await expect(row(page, 1).locator("[data-export-faults]")).toContainText(en("exports.fault.target", { target: "gone" }));
  await expect(row(page, 2).locator("[data-export-faults]")).toContainText(en("exports.fault.interval", { interval: "every hour" }));
  await expect(toggle(page, 2)).toBeDisabled();
  await toggle(page, 1).click();
  await expect(row(page, 1)).toHaveAttribute("data-state", "off");
  // It cannot be switched on again, so the keyboard goes to what can be done next.
  await expect(toggle(page, 1)).toBeDisabled();
  await expect(edit(page, 1)).toBeFocused();
  await edit(page, 1).click();
  await expect(editor(page)).toContainText(en("exports.problem.target", { target: "gone" }));
});

test("a stored interval that became too short leads to the first one still allowed", async ({ page }) => {
  const { userBackups } = await openExports(page, { state: { schedules: [own(1, { intervalSeconds: 3_600, retainCount: 5 })] } });
  userBackups.policy = { ...userBackups.policy, minIntervalSeconds: 7_200 };
  await button(page, en("exports.refresh")).click();
  await expect(row(page, 1).locator("[data-export-faults]")).toContainText(en("exports.fault.interval", { interval: "every 2 hours" }));
  await edit(page, 1).click();
  await editor(page).getByLabel(en("exports.field.retainCount"), { exact: true }).fill("6");
  await page.locator("[data-export-save]").click();
  await expect(editor(page).getByRole("radio", { name: en("exports.every.daily"), exact: true })).toBeFocused();
});

test("keeps the draft when someone saved the schedule meanwhile, and puts it on top", async ({ page }) => {
  const { sent, userBackups, errors } = await openExports(page, { state: { schedules: [own(1)] } });
  await page.locator(`[data-export-edit="${scheduleId(1)}"]`).click();
  await editor(page).getByRole("radio", { name: en("exports.every.weekly"), exact: true }).check();
  await editor(page).getByLabel(en("exports.field.retainCount"), { exact: true }).fill("20");
  Object.assign(userBackups.schedules[0]!, { version: 2, retainCount: 5, retainDays: 60 });
  await page.locator("[data-export-save]").click();
  const conflict = page.locator("[data-export-conflict]");
  await expect(conflict).toBeVisible();
  await expect(conflict).toContainText(en("exports.conflict.kept"));
  await expect(conflict).toContainText("60");
  await expect(conflict.getByRole("heading", { name: en("exports.editing", { project: "Fixture Web" }), exact: true })).toBeFocused();
  await expect(conflict.locator("[data-export-mine]")).toContainText("every week");
  await expect(conflict.locator("[data-export-mine]")).toContainText("20");
  await expect(page.locator("[data-export-overlap]")).toContainText(en("exports.field.retainCount"));
  await button(conflict, en("exports.conflict.apply")).click();
  await expect(editor(page).getByLabel(en("exports.field.retainDays"), { exact: true })).toHaveValue("60");
  await page.locator("[data-export-save]").click();
  await expect(page.locator(`[data-export-edit="${scheduleId(1)}"]`)).toBeFocused();
  expect(sent("user_backup.save").at(-1)!.body).toMatchObject({ expectedVersion: 2, intervalSeconds: 604_800, retainCount: 20, retainDays: 60 });
  expect(errors).toEqual([]);
});

test("a new schedule whose answer was lost is sent again as it was, and exists once", async ({ page }) => {
  const { sent, userBackups, errors } = await openExports(page);
  userBackups.override = call => (call.operation === "user_backup.save" ? { commit: true, deliver: "abort" } : null);
  await page.locator("[data-export-new]").click();
  await editor(page).getByLabel(en("exports.field.retainCount"), { exact: true }).press("Enter");
  await expect(editor(page)).toContainText(en("projectManage.failure.unknown"));
  // The fields are locked, the used one included.
  await expect(page.locator("[data-export-save]")).toBeFocused();
  // Only the same request can settle it: another one could add a second schedule, which nobody can delete.
  await expect(editor(page).getByRole("radio", { name: en("exports.every.weekly"), exact: true })).toBeDisabled();
  await expect(page.locator("[data-export-save]")).toHaveText(en("exports.sendAgain"));
  await page.locator("[data-export-save]").click();
  await expect(page.locator("[data-export-schedule]")).toHaveCount(1);
  const [first, second, ...more] = sent("user_backup.save");
  expect([second!.idempotencyKey, second!.body, more]).toEqual([first!.idempotencyKey, first!.body, []]);
  expect(userBackups.schedules).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("leaving a new schedule whose answer was lost says that it may exist, and the list shows it", async ({ page }) => {
  const { sent, userBackups, errors } = await openExports(page);
  userBackups.override = call => (call.operation === "user_backup.save" ? { commit: true, deliver: "abort" } : null);
  const reads = () => sent("user_backup.overview").length;
  await page.locator("[data-export-new]").click();
  const opened = reads();
  await page.locator("[data-export-save]").click();
  await expect(editor(page)).toContainText(en("projectManage.failure.unknown"));
  // The lost answer reads the list once; leaving reads it again.
  await expect.poll(reads).toBeGreaterThan(opened);
  await button(editor(page), en("common.cancel")).click();
  const dialog = page.getByRole("alertdialog", { name: en("exports.unsettled.title") });
  await expect(dialog).toContainText(en("exports.unsettled.new"));
  await button(dialog, en("common.cancel")).click();
  await expect(page.locator("[data-export-save]")).toHaveText(en("exports.sendAgain"));
  await button(editor(page), en("common.cancel")).click();
  const before = reads();
  await button(dialog, en("exports.unsettled.leave")).click();
  await expect.poll(reads).toBeGreaterThan(before);
  await expect(page.locator("[data-export-schedule]")).toHaveCount(1);
  expect(sent("user_backup.save")).toHaveLength(1);
  // A plain draft keeps the ordinary question.
  await page.locator("[data-export-new]").click();
  await editor(page).getByRole("radio", { name: en("exports.every.weekly"), exact: true }).check();
  await button(editor(page), en("common.cancel")).click();
  await expect(page.getByRole("alertdialog", { name: en("shell.unsaved.title") })).toContainText(en("shell.unsaved.description"));
  expect(errors).toEqual([]);
});

test("leaving while a save is on its way asks too, although a new schedule holds no change yet", async ({ page }) => {
  const { sent, userBackups, errors } = await openExports(page);
  let answer = () => {};
  const held = new Promise<null>(resolve => { answer = () => resolve(null); });
  userBackups.override = call => (call.operation === "user_backup.save" ? held : null);
  await page.locator("[data-export-new]").click();
  await page.locator("[data-export-save]").click();
  await expect.poll(() => sent("user_backup.save").length).toBe(1);
  await openView(page, "layout.system");
  const dialog = page.getByRole("alertdialog", { name: en("exports.unsettled.title") });
  await expect(dialog).toContainText(en("exports.unsettled.new"));
  await button(dialog, en("exports.unsettled.leave")).click();
  await expect(page.locator("[data-export-editor]")).toHaveCount(0);
  answer();
  await expect.poll(() => userBackups.schedules.length).toBe(1);
  await openView(page, "dashboard.navExports");
  await expect(page.locator("[data-export-schedule]")).toHaveCount(1);
  expect(sent("user_backup.save")).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("a refusal after a lost answer keeps the form locked and the key, because the first attempt is still open", async ({ page }) => {
  const { sent, userBackups } = await openExports(page);
  const answers = ["abort" as const, systemRefusal("conflict", 409, "user_backup_limit"), systemRefusal("forbidden", 403, "permission_denied"), null];
  userBackups.override = call => (call.operation === "user_backup.save" ? answers.shift()! : null);
  await page.locator("[data-export-new]").click();
  await page.locator("[data-export-save]").click();
  await expect(editor(page)).toContainText(en("projectManage.failure.unknown"));
  await page.locator("[data-export-save]").click();
  for (const reason of ["exports.reason.limit", "projectManage.failure.access"] as const) {
    await expect(editor(page)).toContainText(en(reason));
    await expect(editor(page)).toContainText(en("projectManage.failure.unknown"));
    await expect(editor(page).getByRole("radio", { name: en("exports.every.weekly"), exact: true })).toBeDisabled();
    await page.locator("[data-export-save]").click();
  }
  await expect(page.locator("[data-export-schedule]")).toHaveCount(1);
  const keys = sent("user_backup.save").map(({ idempotencyKey }) => idempotencyKey);
  expect([keys.length, new Set(keys).size]).toEqual([4, 1]);
});

test("a switch whose answer was lost is sent again under its key", async ({ page }) => {
  const { sent, userBackups } = await openExports(page, { state: { schedules: [own(1)] } });
  const answers = ["abort" as const, systemRefusal("forbidden", 403, "permission_denied"), null];
  userBackups.override = call => (call.operation === "user_backup.save" ? answers.shift()! : null);
  await row(page, 1).getByRole("switch").click();
  await button(row(page, 1).locator("[data-export-failure]"), en("exports.sendAgain")).click();
  // The refusal says nothing about the first attempt.
  await expect(row(page, 1).locator("[data-export-failure]")).toContainText(en("projectManage.failure.access"));
  await button(row(page, 1).locator("[data-export-failure]"), en("exports.sendAgain")).click();
  await expect(row(page, 1).getByRole("switch")).not.toBeChecked();
  await expect(row(page, 1).locator("[data-export-failure]")).toHaveCount(0);
  await expect(toggle(page, 1)).toBeFocused();
  const keys = sent("user_backup.save").map(({ idempotencyKey }) => idempotencyKey);
  expect([keys.length, new Set(keys).size]).toEqual([3, 1]);
});

test("says what stays behind when a schedule moves, and asks before a draft is lost", async ({ page }) => {
  await openExports(page, { state: { schedules: [own(1)] } });
  await page.locator(`[data-export-edit="${scheduleId(1)}"]`).click();
  await expect(page.locator("[data-export-moved]")).toHaveCount(0);
  await editor(page).getByRole("combobox", { name: en("exports.field.project") }).click();
  await page.getByRole("option", { name: "Fixture API" }).click();
  await expect(page.locator("[data-export-moved]")).toContainText(en("exports.moved", { project: "Fixture Web", target: "local" }));
  await openView(page, "layout.system");
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(editor(page).getByRole("combobox", { name: en("exports.field.project") })).toContainText("Fixture API");
  await button(editor(page), en("common.cancel")).click();
  await button(dialog, en("shell.unsaved.discard")).click();
  await expect(page.locator(`[data-export-edit="${scheduleId(1)}"]`)).toBeFocused();
});

test("pages through the results, newest first, says why one failed, and follows one schedule", async ({ page }) => {
  const first = own(1), second = own(2, { projectId: API });
  const results = Array.from({ length: 30 }, (_, index) => exportResult(index + 1, index === 1 ? second : first, { dueAt: from(-(index + 1) * HOUR), ...(index === 2 ? { state: "denied", reason: "permission_lost" } as const : {}), ...(index === 3 ? { available: false } : {}) }));
  const { sent, errors } = await openExports(page, { state: { schedules: [first, second], results } });
  await page.getByRole("tab", { name: en("exports.results"), exact: true }).click();
  await expect(page.locator("[data-export-result]")).toHaveCount(25);
  await expect(page.locator("[data-export-result]").first()).toHaveAttribute("data-export-result", executionId(1));
  await expect(result(page, 3)).toContainText(en("exports.why.permissionLost"));
  await expect(result(page, 4)).toContainText(en("exports.results.removed"));
  await expect(result(page, 4).getByRole("button")).toHaveCount(0);
  await button(page, en("exports.results.older")).click();
  await expect(page.locator("[data-export-result]")).toHaveCount(30);
  await expect(page.getByText(en("exports.results.end"), { exact: true })).toBeFocused();
  expect(sent("user_backup.status").at(-1)!.body).toEqual({ limit: 25, cursor: executionId(25) });
  await page.getByRole("tab", { name: en("exports.schedules"), exact: true }).click();
  await button(row(page, 2), en("exports.resultsOf", { project: "Fixture API" })).click();
  await expect(page.locator("[data-export-result]")).toHaveCount(1);
  await expect(result(page, 2)).toBeVisible();
  await expect(page.getByRole("tab", { name: en("exports.results"), exact: true })).toBeFocused();
  expect(errors).toEqual([]);
});

test("tells two schedules of one project apart wherever they are named", async ({ page }) => {
  const daily = own(1), weekly = own(2, { intervalSeconds: 604_800, targetId: "archive" }), other = own(3, { projectId: API });
  await openExports(page, { state: { targets: ["local", "archive"], schedules: [daily, weekly, other], results: [exportResult(1, daily), exportResult(2, weekly), exportResult(3, other)] } });
  const [first, second] = ["Fixture Web · every day · to local", "Fixture Web · every week · to archive"];
  await expect(page.getByRole("switch", { name: en("exports.switch", { project: first! }), exact: true })).toBeVisible();
  await expect(button(page, en("exports.editOf", { project: second! }))).toBeVisible();
  await expect(row(page, 3).getByRole("heading", { name: "Fixture API", exact: true })).toBeVisible();
  await button(page, en("exports.resultsOf", { project: second! })).click();
  await expect(page.getByRole("combobox", { name: en("exports.schedule"), exact: true })).toContainText(second!);
  await page.getByRole("combobox", { name: en("exports.schedule"), exact: true }).click();
  await page.getByRole("option", { name: en("exports.allSchedules"), exact: true }).click();
  await expect(result(page, 1)).toContainText(first!);
  await expect(result(page, 2)).toContainText(second!);
});

test("offers no file the operator's rules refuse, and tells what a refused one lacks", async ({ page }) => {
  const mine = own(1), moved = own(2, { version: 2 }), stranded = own(3, { targetId: "gone" });
  const results = [exportResult(1, mine), exportResult(2, { ...mine, projectId: API }), exportResult(3, stranded), exportResult(4, { ...moved, version: 1 })];
  const { userBackups, sent } = await openExports(page, {
    state: { projects: [PROJECTS[0]!], schedules: [mine, moved, stranded], results, places: { [executionId(4)]: "gone" }, contents: Object.fromEntries(results.map(entry => [entry.executionId, content()])) },
  });
  await page.getByRole("tab", { name: en("exports.results"), exact: true }).click();
  await expect(result(page, 2)).toContainText(en("exports.results.project"));
  await expect(result(page, 3)).toContainText(en("exports.results.target"));
  for (const n of [2, 3]) await expect(result(page, n).getByRole("button")).toHaveCount(0);
  // Only the controller knows where an earlier version put its file; its refusal is explained, and not tried again.
  await result(page, 4).getByRole("button", { name: /^Preview the export/ }).click();
  const preview = page.locator("[data-export-preview]");
  await expect(preview).toContainText(en("exports.reason.policyContent"));
  await expect(button(preview, en("viewState.retry"))).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(result(page, 4).getByRole("button", { name: /^Preview the export/ })).toBeFocused();
  // Exports go off: one sentence takes the place of every button, and nothing is asked in vain.
  const asked = sent("user_backup.artifact").length;
  userBackups.policy = { ...userBackups.policy, enabled: false };
  await button(page, en("exports.refresh")).click();
  await expect(page.locator("[data-export-files-off]")).toHaveText(en("exports.results.off"));
  await expect(page.locator("[data-export-result]").getByRole("button")).toHaveCount(0);
  expect(sent("user_backup.artifact")).toHaveLength(asked);
});

test("previews, searches and downloads an export, and leaves nothing of it in the browser", async ({ page }) => {
  const schedule = own(1);
  const { userBackups, sent, errors } = await openExports(page, { as: "account", state: { schedules: [schedule], results: [exportResult(1, schedule, { dueAt: from(-HOUR) })], contents: { [executionId(1)]: content() } } });
  await page.getByRole("tab", { name: en("exports.results"), exact: true }).click();
  const opener = result(page, 1).getByRole("button", { name: /^Preview the export/ });
  await opener.click();
  const preview = page.locator("[data-export-preview]");
  await expect(preview.getByRole("heading", { name: en("exports.preview.title", { project: "Fixture Web" }), exact: true })).toBeFocused();
  await expect(preview).toContainText(en("exports.preview.counts", { threads: 2, replies: 2 }));
  await expect(preview).toContainText(executionId(1));
  await expect(button(preview, en("copy.id"))).toBeVisible();
  // The latest discussion first, closed to its title.
  await expect(preview.locator("[data-export-thread]").first()).toContainText("Colour palette");
  await expect(preview).not.toContainText(LEAK);
  const search = preview.getByLabel(en("exports.preview.search"), { exact: true });
  await search.fill("may");
  await expect(preview.locator("[data-export-thread]")).toHaveCount(1);
  await expect(preview.getByRole("status")).toHaveText(en("exports.preview.found", { threads: 1, replies: 1 }));
  await expect(preview.locator("mark")).toHaveText(["May", "MAY"]);
  await expect(preview).toContainText(LEAK);
  await expect(preview).not.toContainText("Docs come later");
  await search.fill("nothing like this");
  await expect(preview.getByRole("status")).toHaveText(en("exports.preview.noMatch", { query: "nothing like this" }));
  await search.fill("");
  await preview.getByRole("button", { name: /Release plan/ }).click();
  await expect(preview).toContainText("Docs come later");

  const [download] = await Promise.all([page.waitForEvent("download"), button(preview, en("exports.download")).click()]);
  expect(download.suggestedFilename()).toMatch(/^export-fixture-web-\d{8}-\d{4}\.json$/);
  expect(JSON.parse(await readFile(await download.path(), "utf8"))).toMatchObject({ executionId: executionId(1), data: { threads: [{ title: "Release plan" }, { title: "Colour palette" }] } });
  expect(await keptByBrowser(page)).not.toContain(LEAK);
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
  await expect(opener).toBeFocused();
  expect(await page.content()).not.toContain(LEAK);
  expect(await keptByBrowser(page)).not.toContain(LEAK);

  // The file went meanwhile: the list says so instead of offering it again.
  userBackups.results[0]!.available = false;
  await result(page, 1).getByRole("button", { name: /^Download the export/ }).click();
  await expect(result(page, 1)).toContainText(en("exports.results.removed"));
  await expect(page.getByRole("tab", { name: en("exports.results"), exact: true })).toBeFocused();
  expect(sent("user_backup.artifact")).toHaveLength(2);
  expect(errors).toEqual([]);
});

test("an open export and every result of its project leave the page with the right to export it", async ({ page }) => {
  const web = own(1), api = own(2, { projectId: API });
  // Taken turns, so that the older page of one project also holds results of the other.
  const results = Array.from({ length: 30 }, (_, index) => exportResult(index + 1, index % 2 === 0 ? web : api, { dueAt: from(-(index + 1) * HOUR) }));
  const { revoke, errors } = await openExports(page, { as: "account", state: { schedules: [web, api], results, contents: { [executionId(1)]: content() } } });
  await page.getByRole("tab", { name: en("exports.results"), exact: true }).click();
  await button(page, en("exports.results.older")).click();
  await expect(page.locator("[data-export-result]")).toHaveCount(30);
  await result(page, 1).getByRole("button", { name: /^Preview the export/ }).click();
  const preview = page.locator("[data-export-preview]");
  await preview.getByRole("button", { name: /Release plan/ }).click();
  await expect(preview).toContainText(LEAK);
  revoke(WEB);
  await expect(async () => { await regain(page); await expect(preview).toHaveCount(0, { timeout: 500 }); }).toPass();
  expect(await page.content()).not.toContain(LEAK);
  await expect(page.locator("[data-export-withdrawn]")).toContainText(en("exports.preview.withdrawn"));
  await expect(page.getByRole("tab", { name: en("exports.results"), exact: true })).toBeFocused();
  await expect(page.locator("[data-export-result]")).toHaveCount(15);
  await expect(page.locator("[data-exports-view]")).not.toContainText("Fixture Web");
  expect(errors).toEqual([]);
});

test("an open export of another project stays when one project is lost", async ({ page }) => {
  const web = own(1), api = own(2, { projectId: API });
  const { revoke, sent } = await openExports(page, { as: "account", state: { schedules: [web, api], results: [exportResult(1, web), exportResult(2, api)], contents: { [executionId(1)]: content() } } });
  await page.getByRole("tab", { name: en("exports.results"), exact: true }).click();
  await result(page, 1).getByRole("button", { name: /^Preview the export/ }).click();
  await expect(page.locator("[data-export-thread]")).toHaveCount(2);
  revoke(API);
  await expect(async () => { await regain(page); await expect(result(page, 2)).toHaveCount(0, { timeout: 500 }); }).toPass();
  await expect(result(page, 1)).toHaveCount(1);
  await expect(page.locator("[data-export-thread]")).toHaveCount(2);
  expect(sent("user_backup.artifact")).toHaveLength(1);
});

test("the form of a schedule the session no longer sees gives up its settings", async ({ page }) => {
  const { revoke } = await openExports(page, { as: "account", state: { schedules: [own(1), own(2, { projectId: API })] } });
  await edit(page, 1).click();
  await editor(page).getByLabel(en("exports.field.retainCount"), { exact: true }).fill("20");
  revoke(WEB);
  await expect(async () => { await regain(page); await expect(page.locator("[data-export-gone]")).toBeVisible({ timeout: 500 }); }).toPass();
  await expect(editor(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: en("exports.gone"), exact: true })).toBeFocused();
  await expect(page.locator("[data-exports-view]")).not.toContainText("Fixture Web");
  await button(page, en("exports.goneBack")).click();
  await expect(row(page, 2)).toBeVisible();
  await expect(page.locator("[data-export-new]")).toBeFocused();
});

test("a preview of a file that went meanwhile offers no vain retry and corrects the list behind it", async ({ page }) => {
  const schedule = own(1);
  const { userBackups } = await openExports(page, { state: { schedules: [schedule], results: [exportResult(1, schedule)], contents: { [executionId(1)]: content() } } });
  await page.getByRole("tab", { name: en("exports.results"), exact: true }).click();
  userBackups.results[0]!.available = false;
  await result(page, 1).getByRole("button", { name: /^Preview the export/ }).click();
  const preview = page.locator("[data-export-preview]");
  await expect(preview).toContainText(en("exports.reason.notFound"));
  await expect(button(preview, en("viewState.retry"))).toHaveCount(0);
  await expect(result(page, 1)).toContainText(en("exports.results.removed"));
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tab", { name: en("exports.results"), exact: true })).toBeFocused();
});

test("the recovery is read only when opened, names nobody, and deletes a file after its size and dates are shown", async ({ page }) => {
  const mine = own(1);
  const files = [1, 2].map(n => ({ executionId: executionId(n), state: "succeeded" as const, recoveryState: "pending" as const, dueAt: from(-n * 24 * HOUR), finishedAt: from(-n * 24 * HOUR + 5 * 60_000), bytes: n * 1_048_576 }));
  const { sent, userBackups, errors } = await openExports(page, { as: "account", installationPermissions: ["backups:manage"], state: { schedules: [mine], files } });
  expect(sent("user_export.recovery_list")).toHaveLength(0);
  await button(page, en("exports.recovery.title")).click();
  const part = page.locator("[data-export-recovery]");
  await expect(part).toContainText(en("exports.recovery.private"));
  await expect(part.locator("[data-export-file]")).toHaveCount(2);
  const file = part.locator(`[data-export-file="${executionId(2)}"]`);
  await file.getByRole("button").click();
  const dialog = page.getByRole("alertdialog");
  const facts = dialog.locator("[data-export-file-preview]");
  await expect(facts).toContainText("2.0 MiB");
  for (const at of [files[1]!.dueAt, files[1]!.finishedAt]) await expect(facts).toContainText(new Date(at).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" }));
  await page.keyboard.press("Escape");
  await expect(file.getByRole("button")).toBeFocused();
  expect(sent("user_export.recovery_cleanup")).toHaveLength(0);

  const answers = ["abort" as const, systemRefusal("forbidden", 403, "permission_denied"), null];
  userBackups.override = call => (call.operation === "user_export.recovery_cleanup" ? answers.shift()! : null);
  await file.getByRole("button").click();
  await button(dialog, en("exports.recovery.delete")).click();
  await button(file, en("exports.sendAgain")).click();
  await expect(file).toContainText(en("projectManage.failure.access"));
  await button(file, en("exports.sendAgain")).click();
  await expect(file).toHaveCount(0);
  await expect(part.locator("[data-export-file]")).toHaveCount(1);
  await expect(part.locator("[data-export-file]").getByRole("button")).toBeFocused();
  const cleanups = sent("user_export.recovery_cleanup").map(({ idempotencyKey, body }) => JSON.stringify([idempotencyKey, body]));
  expect([cleanups.length, new Set(cleanups).size]).toEqual([3, 1]);
  expect(errors).toEqual([]);
});

test("the recovery starts its list anew when the file the next page follows is gone", async ({ page }) => {
  const files = Array.from({ length: 30 }, (_, index) => ({ executionId: executionId(index + 1), state: "succeeded" as const, recoveryState: "pending" as const, dueAt: from(-HOUR), finishedAt: from(-HOUR), bytes: 1_024 }));
  const { userBackups } = await openExports(page, { as: "account", installationPermissions: ["backups:manage"], state: { files } });
  await button(page, en("exports.recovery.title")).click();
  const listed = page.locator("[data-export-file]");
  await expect(listed).toHaveCount(25);
  userBackups.files.splice(24, 1);
  await button(page, en("exports.recovery.more")).click();
  await expect(page.locator(`[data-export-file="${executionId(25)}"]`)).toHaveCount(0);
  await expect(listed).toHaveCount(25);
  await button(page, en("exports.recovery.more")).click();
  await expect(listed).toHaveCount(29);
  await expect(listed.last().getByRole("button")).toBeFocused();
});

test("whoever may only recover files has the view with the recovery alone", async ({ page }) => {
  const { sent } = await openExports(page, { as: "account", exportable: [], installationPermissions: ["backups:manage"] });
  await expect(page.getByText(en("exports.recoveryOnly"), { exact: true })).toBeVisible();
  await expect(button(page, en("exports.recovery.title"))).toBeVisible();
  expect(sent("user_backup.overview")).toHaveLength(0);
});

test("says what is missing before there can be a schedule", async ({ page }) => {
  const { userBackups } = await openExports(page, { state: { policy: { enabled: false, minIntervalSeconds: 3_600, maxSchedules: 4, maxBytes: 1, timeoutSeconds: 1, queueLimit: 1, retainCount: 100, retainDays: 365 } } });
  const reread = async (change: Partial<FixtureUserBackups>) => {
    Object.assign(userBackups, change);
    await regain(page);
  };
  await expect(page.locator("[data-exports-off]")).toContainText("--user-backup-enabled");
  await expect(page.locator("[data-export-new]")).toHaveCount(0);
  const view = page.locator("[data-exports-view]");
  const policy = { ...userBackups.policy, enabled: true };
  // A regained focus reads again after two seconds of rest.
  await expect(async () => { await reread({ policy, projects: [] }); await expect(page.getByText(en("exports.blocked.noProject"), { exact: true })).toBeVisible({ timeout: 500 }); }).toPass();
  expect(await accessibilityFaults(view)).toEqual([]);
  await expect(async () => { await reread({ projects: PROJECTS, targets: [] }); await expect(page.getByText(en("exports.blocked.noTarget"), { exact: true })).toBeVisible({ timeout: 500 }); }).toPass();
  await expect(async () => { await reread({ targets: ["local"], policy: { ...policy, maxSchedules: 1 }, schedules: [own(1, { owner: { kind: "installation" } })] }); await expect(page.getByText(en("exports.blocked.limit", { limit: 1 }), { exact: true })).toBeVisible({ timeout: 500 }); }).toPass();
  await expect(page.locator("[data-export-new]")).toBeDisabled();
  await expect(async () => { await reread({ busy: true }); await expect(page.getByText(en("exports.verdict.busy"), { exact: true })).toBeVisible({ timeout: 500 }); }).toPass();
  await expect(row(page, 1)).toHaveAttribute("data-state", "waiting");
  await expect(row(page, 1)).toContainText(en("exports.state.waiting.busy"));
  await expect(row(page, 1).getByRole("switch")).toBeDisabled();
  // The operator switched it off again: a schedule stays, can be switched off, and nothing promises a next run.
  await expect(async () => { await reread({ busy: false, policy: { ...policy, enabled: false } }); await expect(page.locator("[data-exports-off]")).toBeVisible({ timeout: 500 }); }).toPass();
  await expect(row(page, 1)).toContainText(en("exports.state.waiting.off"));
  await expect(row(page, 1)).toContainText(en("exports.noNext"));
  await expect(row(page, 1).getByRole("switch")).toBeEnabled();
});

test("a refused read says why, and a failed one keeps what was read", async ({ page }) => {
  const { userBackups } = await openExports(page, { state: { schedules: [own(1)], override: () => systemRefusal("unavailable", 503, "user_backups_failed", null) } });
  await expect(page.getByText(en("exports.unread"), { exact: true })).toBeVisible();
  await expect(page.locator("[data-exports-view]")).toContainText(en("exports.reason.failed"));
  userBackups.override = null;
  await button(page, en("viewState.retry")).click();
  await expect(row(page, 1)).toBeVisible();
  userBackups.override = () => systemRefusal("busy", 503, "user_backups_busy", null);
  await button(page, en("exports.refresh")).first().click();
  await expect(page.locator("[data-exports-view]")).toContainText(en("exports.reason.busy"));
  await expect(row(page, 1)).toBeVisible();
});

test("follows a running export at a slowing pace, and stops once it is over", async ({ page }) => {
  const schedule = own(1, { nextAt: from(48 * HOUR) });
  schedule.lastResult = exportResult(1, schedule, { state: "running", finishedAt: null, available: false, dueAt: from(-1_000) });
  const { sent, userBackups } = await openExports(page, { clock: true, state: { schedules: [schedule] } });
  await expect(row(page, 1)).toHaveAttribute("data-state", "running");
  const reads = () => sent("user_backup.overview").length;
  const before = reads();
  await page.clock.runFor(6_000);
  await expect.poll(reads).toBe(before + 1);
  // The next pause starts once the answer is drawn.
  await expect(page.locator("[data-exports-view] [aria-busy]")).toHaveCount(0);
  await page.clock.runFor(6_000);
  await quiet(page);
  expect(reads()).toBe(before + 1);
  userBackups.schedules[0]!.lastResult = exportResult(1, schedule, { dueAt: from(-1_000) });
  await page.clock.runFor(6_000);
  await expect(row(page, 1)).toHaveAttribute("data-state", "onTime");
  const after = reads();
  await page.clock.runFor(10 * 60_000);
  await quiet(page);
  expect(reads()).toBe(after);
});

test("a controller without a free large slot leaves the schedules on screen, and is asked again by itself", async ({ page }) => {
  const { sent, userBackups } = await openExports(page, { clock: true, state: { schedules: [own(1)], override: () => systemRefusal("busy", 503, "listener_capacity", null) } });
  // Nothing was read yet, so there is only the reason; the next try comes without a click.
  await expect(page.getByText(en("exports.unread"), { exact: true })).toBeVisible();
  userBackups.override = null;
  await page.clock.runFor(5_000);
  await expect(row(page, 1)).toBeVisible();
  userBackups.override = () => systemRefusal("busy", 503, "listener_capacity", null);
  await button(page, en("exports.refresh")).click();
  await expect(page.locator("[data-exports-view]")).toContainText(en("exports.read.busy"));
  await expect(row(page, 1)).toBeVisible();
  const before = sent("user_backup.overview").length;
  userBackups.override = null;
  await page.clock.runFor(11_000);
  await expect(page.getByText(en("exports.read.busy"), { exact: true })).toHaveCount(0);
  await expect(row(page, 1)).toBeVisible();
  expect(sent("user_backup.overview")).toHaveLength(before + 1);
});

test("with more schedules on than a lowered limit allows, each says so and is switched off in place", async ({ page }) => {
  const policy = { enabled: true, minIntervalSeconds: 3_600, maxSchedules: 1, maxBytes: 1, timeoutSeconds: 1, queueLimit: 1, retainCount: 100, retainDays: 365 };
  await openExports(page, { as: "account", state: { policy, schedules: [own(1), own(2, { projectId: API })] } });
  for (const n of [1, 2]) await expect(row(page, n)).toContainText(en("exports.tooManyOn", { limit: 1 }));
  await row(page, 2).getByRole("switch").click();
  await expect(row(page, 2)).toHaveAttribute("data-state", "off");
  await expect(row(page, 1)).toHaveAttribute("data-state", "onTime");
});

test("a schedule that should have run days ago is called late, not on time", async ({ page }) => {
  await openExports(page, { state: { schedules: [own(1, { nextAt: from(-72 * HOUR) })] } });
  await expect(row(page, 1)).toHaveAttribute("data-state", "late");
  await expect(row(page, 1)).toContainText(en("exports.wasDue", { age: "3 days ago" }));
  await expect(page.getByText(en("exports.verdict.late"), { exact: true })).toBeVisible();
});

test("keeps a row on one line on a laptop, and the chosen interval readable in both themes", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await openExports(page, { state: { schedules: [own(1, { owner: OTHER })] } });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1366);
  const [name, action] = [await row(page, 1).getByRole("heading").boundingBox(), await edit(page, 1).boundingBox()];
  expect(Math.abs(name!.y - action!.y)).toBeLessThan(16);
  await edit(page, 1).click();
  await expect(page.locator("[data-export-owner]")).toContainText(en("exports.ownerIs", { owner: "acct-other" }));
  const chosen = editor(page).locator("label", { has: page.getByRole("radio", { name: en("exports.every.daily"), exact: true }) });
  await expect(editor(page).getByRole("radio", { name: en("exports.every.daily"), exact: true })).toBeChecked();
  for (const theme of ["light", "dark"]) {
    await page.evaluate(name => document.documentElement.classList.toggle("dark", name === "dark"), theme);
    await expect.poll(() => contrast(chosen), { message: theme }).toBeGreaterThan(4.5);
  }
});

for (const locale of ["en", "pl"] as const) {
  test(`fits a narrow screen and gives every control a name (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    const schedule = own(1, { owner: OTHER, suspended: "permission_lost", nextAt: null });
    const { t } = await openNarrow(page, locale, {
      targets: ["local", "archive"], schedules: [schedule, own(2, { owner: { kind: "installation" } })], results: [exportResult(1, schedule)], contents: { [executionId(1)]: content() },
      files: [{ executionId: executionId(1), state: "interrupted", recoveryState: "publication", dueAt: from(-HOUR), finishedAt: null, bytes: null, staging: true }],
    });
    const view = page.locator("[data-exports-view]");
    const sound = async () => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
      expect(await accessibilityFaults(view)).toEqual([]);
    };
    await sound();
    await button(page, t("exports.recovery.title")).click();
    await expect(page.locator("[data-export-file]")).toBeVisible();
    await sound();
    await page.locator("[data-export-file] button").click();
    await expect(page.getByRole("alertdialog")).toContainText(t("exports.recovery.partial"));
    await sound();
    await page.keyboard.press("Escape");
    await page.locator(`[data-export-edit="${scheduleId(2)}"]`).click();
    await editor(page).getByRole("radio", { name: t("exports.every.custom"), exact: true }).check();
    await editor(page).getByLabel(t("exports.custom.every"), { exact: true }).fill("x");
    await sound();
    await button(editor(page), t("common.cancel")).click();
    await button(page.getByRole("alertdialog"), t("shell.unsaved.discard")).click();
    await page.getByRole("tab", { name: t("exports.results"), exact: true }).click();
    await result(page, 1).getByRole("button").first().click();
    await expect(page.locator("[data-export-thread]")).toHaveCount(2);
    await sound();
  });
}

/** The view on a narrow screen, where the navigation is behind a button. */
async function openNarrow(page: Page, locale: Locale, state: Partial<FixtureUserBackups>) {
  await page.addInitScript(([key, value]) => localStorage.setItem(key!, value!), [storageKey("locale"), locale]);
  const { userBackups } = await mountDashboard(page, dashboardFixture(), { registry: { projects: [{ projectId: WEB, name: "Fixture Web", registrationIds: ["web"] }] } });
  Object.assign(userBackups, { projects: PROJECTS, ...state });
  const t = (key: TranslationKey, values?: Values) => translate(locale, key, values);
  await button(page, t("dashboard.toggleNavigation")).click();
  await openView(page, "dashboard.navExports", locale);
  await expect(page.locator("[data-export-schedule]")).toHaveCount(2);
  await quiet(page);
  return { t };
}

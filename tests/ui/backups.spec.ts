import { expect, test, type Page } from "@playwright/test";
import { mountAccount } from "./account-fixture";
import { backupCopy, backupId, backupJob, remoteOf, remoteTransfer, requestId, type FixtureBackups } from "./backup-fixture";
import { dashboardFixture, endStreams, FIXTURE_INSTALLATION_TOKEN, mountDashboard, openedStreams, quiet } from "./dashboard-fixture";
import { mainNavigation, openView, selectLanguage } from "./shell-actions";
import { systemRefusal } from "./system-fixture";
import { accessibilityFaults, keptByBrowser } from "./view-checks";
import { formatBytes } from "../../src/features/telemetry/telemetry-model";
import { translate, type Locale, type TranslationKey, type TranslationValues } from "../../src/i18n/messages";

/**
 * The installation backups: whether the data are safe, a new copy, the transfers, and the restore, whose controller goes
 * away on purpose. The fixture's restore stays where a test puts it.
 */

const en = (key: TranslationKey, values?: TranslationValues) => translate("en", key, values);
const HOUR = 3_600_000, GIB = 1024 ** 3;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const id = backupId(2);
const day = (at: string, locale: Locale = "en") => new Date(at).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });

type Mounted = { backups: FixtureBackups; errors: string[] };
/** A schedule that works, and one good copy of three hours ago; `change` makes another state of it before the page asks. */
async function mount(page: Page, change?: (backups: FixtureBackups) => void, options: Parameters<typeof mountDashboard>[2] = {}): Promise<Mounted> {
  const fixture = await mountDashboard(page, undefined, options);
  Object.assign(fixture.backups.policy, { intervalSeconds: 6 * 3_600 });
  Object.assign(fixture.backups, { copies: [backupCopy(2, { createdAt: ago(3) })], schedule: { nextAt: ago(-3), lastOperation: null, error: null, retention: "succeeded" } });
  change?.(fixture.backups);
  return fixture;
}
const view = (page: Page) => page.locator("[data-backups-view]");
async function openBackups(page: Page, locale: Locale = "en") {
  await openView(page, "backups.title", locale);
  await expect(view(page)).toBeVisible();
  return view(page);
}
/** The requests of one operation, in the order they arrived. */
const sent = ({ calls }: FixtureBackups, operation: string) => calls.filter(call => call.operation === operation);
type Outcome = Awaited<ReturnType<NonNullable<FixtureBackups["override"]>>>;
/** Decides the next request of `operation` alone. */
function once(backups: FixtureBackups, operation: string, outcome: Outcome | Promise<Outcome>) {
  backups.override = call => {
    if (call.operation !== operation) return null;
    backups.override = null;
    return outcome;
  };
}
const button = (page: Page, key: TranslationKey, values?: TranslationValues) => page.getByRole("button", { name: en(key, values), exact: true });
const line = (page: Page, name: string) => page.locator(`[data-backup-line="${name}"]`);
const row = (page: Page, copyId: string) => page.locator(`[data-backup-row="${copyId}"]`);
const tab = (page: Page, name: string) => page.locator(`[data-backup-tab="${name}"]`);
const heading = (page: Page) => page.locator("[data-restore-heading]");
const confirmButton = (page: Page) => page.locator("[data-restore-confirm]");
const progress = (page: Page) => page.locator("[data-restore-progress]");
/** Opens the copy's page and confirms its restore. */
async function restore(page: Page, copyId = id) {
  await row(page, copyId).locator("[data-backup-open]").click();
  for (const box of await page.locator("[data-restore-decision]").getByRole("checkbox").all()) await box.check();
  await confirmButton(page).click();
}

test.describe("who has the view", () => {
  test("a token session reads the copies and the transfers with its bearer alone, and only once the view opens", async ({ page }) => {
    const { backups, errors } = await mount(page);
    await expect(page.locator('[data-project-id="web"]')).toBeVisible();
    expect(backups.calls).toEqual([]);
    await openBackups(page);
    // The two are asked at the same time.
    await expect.poll(() => backups.calls.map(({ operation, body, authorization, productToken, idempotencyKey }) => ({ operation, body, authorization, productToken, idempotencyKey })).sort((a, b) => a.operation.localeCompare(b.operation))).toEqual(
      ["backup.overview", "backup.remote_status"].map(operation => ({ operation, body: {}, authorization: `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, productToken: null, idempotencyKey: null })));
    expect(errors).toEqual([]);
  });

  test("an open installation has it too, and is opened again without a token", async ({ page }) => {
    const data = dashboardFixture();
    data.listen = "127.0.0.1:47831";
    const { backups, errors } = await mountDashboard(page, data, { openMode: true });
    await openBackups(page);
    await row(page, id).locator("[data-backup-open]").click();
    await expect(page.locator('[data-way-step="resume"]')).toContainText("--mode open");
    await expect(page.locator('[data-way-step="token"]')).toHaveCount(0);
    expect(backups.calls.every(({ authorization }) => authorization === null)).toBe(true);
    expect(errors).toEqual([]);
  });

  test("an account needs backups:manage: without it nothing is shown or sent, and its way back names no account", async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, installationPermissions: ["backups:manage"] });
    await openBackups(page);
    await row(page, id).locator("[data-backup-open]").click();
    // The copy may be older than the account on screen.
    await expect(page.locator('[data-way-step="recover"]')).toContainText("account recover ACCOUNT_ID --input-file FILE");
    await expect(page.locator("[data-backup-way]")).not.toContainText(fixture.session!.principal.id);
    expect(await page.locator("[data-way-step]").evaluateAll(steps => steps.map(step => step.getAttribute("data-way-step")))).toEqual(
      ["stop", "inspect", "resume", "upgradeInspect", "upgrade", "accounts", "account", "admin", "recover", "start"]);
    expect(fixture.errors).toEqual([]);

    fixture.installationPermissions = [];
    fixture.backups.calls = [];
    await page.reload();
    await expect(page.getByText(en("shell.viewDenied", { view: en("backups.title"), permission: "backups:manage" }))).toBeVisible();
    await expect(mainNavigation(page).getByRole("button", { name: en("backups.title"), exact: true })).toHaveCount(0);
    expect(fixture.backups.calls).toEqual([]);
  });

  test("a pairing credential the tab still keeps is refused before it is sent: sign-in, and no view or request", async ({ page }) => {
    const legacy = "ui-fixture-token";
    const requested: string[] = [], carried: string[] = [];
    page.on("request", request => {
      const { pathname, search } = new URL(request.url());
      if (pathname.startsWith("/api/") && pathname !== "/api/auth/status") requested.push(pathname);
      if ([pathname, search, request.postData() ?? "", ...Object.values(request.headers())].some(part => part.includes(legacy))) carried.push(pathname);
    });
    const { operations, errors } = await mountDashboard(page, undefined, { accessToken: legacy, acceptedTokens: [FIXTURE_INSTALLATION_TOKEN] });
    await expect(page.getByRole("heading", { name: en("access.title"), exact: true })).toBeVisible();
    await expect(page.getByText(en("access.invalid"), { exact: true })).toBeVisible();
    await expect(mainNavigation(page)).toHaveCount(0);
    await expect(view(page)).toHaveCount(0);
    expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
    expect(await openedStreams(page)).toBe(0);
    expect([operations, requested, carried, errors]).toEqual([[], [], [], []]);
  });
});

test.describe("the first look", () => {
  test("says that the data are safe, from the schedule to the copy off this host", async ({ page }) => {
    await mount(page, backups => { backups.remote = remoteOf([remoteTransfer(2, { dataAt: backups.copies[0]!.createdAt! })]); });
    await openBackups(page);
    await expect(page.getByText(en("backups.verdict.offHost", { age: "3 hours ago" }))).toBeVisible();
    for (const layer of ["schedule", "local", "offHost"]) await expect(page.locator(`[data-backup-layer="${layer}"]`)).toHaveAttribute("data-tone", "good");
    await expect(page.locator("[data-backup-needs]")).toHaveCount(0);
    await expect(page.locator("[data-backup-days] li")).toHaveCount(14);
    await expect(page.locator('[data-day="good"]')).toHaveCount(1);
  });

  test("names what needs the user with its numbers, and leads there", async ({ page }) => {
    const { errors } = await mount(page, backups => {
      const limit = { reason: "catalog_bytes", current: 9 * GIB, required: 2 * GIB, maximum: 10 * GIB } as const;
      const failed = backupJob(7, { state: "failed", error: "backup_limit", limit, createdAt: ago(1), finishedAt: ago(1) });
      Object.assign(backups, { jobs: [failed] });
      Object.assign(backups.schedule, { lastOperation: failed, retention: "failed" });
      backups.remote = remoteOf([remoteTransfer(2, { state: "failed", error: "remote_failed", attempts: 3 })]);
    });
    await openBackups(page);
    await expect(page.getByText(en("backups.verdict.attention", { age: "3 hours ago" }))).toBeVisible();
    await expect(page.locator("[data-backup-need]")).toHaveCount(3);
    // The layer says why it needs the user before it says anything good.
    await expect(page.locator('[data-backup-layer="offHost"] [data-layer-reason]')).toHaveText(en("backups.layer.reason.remoteFailed", { count: 1 }));
    const text = en("backups.limit.catalogBytes", { current: formatBytes(9 * GIB)!, required: formatBytes(2 * GIB)!, maximum: formatBytes(10 * GIB)! });
    await expect(page.locator('[data-backup-need="schedule"]')).toContainText(text);
    await page.locator('[data-backup-need="schedule"]').getByRole("button").click();
    await expect(tab(page, "requests")).toBeFocused();
    await expect(page.locator(`[data-backup-job="${requestId(7)}"]`)).toContainText(text);
    await page.locator('[data-backup-need="remoteFailed"]').getByRole("button").click();
    await expect(tab(page, "offHost")).toHaveAttribute("data-state", "active");
    expect(errors).toEqual([]);
  });

  test("counts only good copies as something to return to", async ({ page }) => {
    const unverified = backupCopy(3, { id: "pre-migration-v1-00000000-0000-4000-8000-000000000003", createdAt: ago(1), verification: "unverified" });
    const damaged = backupCopy(4, { createdAt: ago(2), compatibility: "unsupported" });
    await mount(page, backups => { backups.copies = [unverified, damaged, backupCopy(2, { createdAt: ago(5) })]; });
    await openBackups(page);
    await expect(page.getByText(en("backups.verdict.local", { age: "5 hours ago" }))).toBeVisible();
    await expect(row(page, unverified.id)).toContainText(en("backups.before.migration"));
    await expect(row(page, unverified.id)).toContainText(en("backups.copy.unverified"));
    await expect(row(page, damaged.id)).toContainText(en("backups.copy.unsupported"));
    await expect(row(page, damaged.id).locator("[data-backup-open]")).toHaveCount(0);
    // Without a button the row still reads from the top down, as the others do.
    const time = (await row(page, damaged.id).locator("time").boundingBox())!, reason = (await row(page, damaged.id).getByText(en("backups.copy.unsupported")).boundingBox())!;
    expect(reason.x).toBeLessThan(time.x + 32);
    expect(reason.y).toBeGreaterThanOrEqual(time.y + time.height);
    const filter = page.getByRole("combobox", { name: en("backups.filter"), exact: true });
    await filter.click();
    await page.getByRole("option", { name: en("backups.filter.problem"), exact: true }).click();
    await expect(page.locator("[data-backup-row]")).toHaveCount(2);
    await expect(page.getByText(en("backups.verdict.local", { age: "5 hours ago" }))).toBeVisible();
  });

  // Both dashboards show the one view; an account reaches it through its own session.
  for (const dashboard of ["installation", "account"] as const) for (const locale of ["en", "pl"] as const) {
    test(`the copy from before a project ID repair is told apart from the others on the ${dashboard} dashboard, in ${locale}`, async ({ page }) => {
      const repair = backupCopy(5, { id: "pre-project-id-repair-v49-00000000-0000-4000-8000-000000000005", createdAt: ago(1), verification: "unverified" });
      const upgrade = backupCopy(6, { id: "pre-upgrade-v49-00000000-0000-4000-8000-000000000006", createdAt: ago(2), verification: "unverified" });
      const copies = [repair, upgrade, backupCopy(2, { createdAt: ago(5) })];
      const { backups, errors } = dashboard === "installation" ? await mount(page) : await mountAccount(page, { preAuthenticated: true, installationPermissions: ["backups:manage"] });
      backups.copies = copies;
      if (locale === "pl") await selectLanguage(page);
      await openBackups(page, locale);
      const label = (copyId: string, kind: "projectIdRepair" | "upgrade") => row(page, copyId).getByText(translate(locale, `backups.before.${kind}`), { exact: true });
      await expect(label(repair.id, "projectIdRepair")).toBeVisible();
      await expect(label(repair.id, "upgrade")).toHaveCount(0);
      await expect(label(upgrade.id, "upgrade")).toBeVisible();
      await expect(label(upgrade.id, "projectIdRepair")).toHaveCount(0);
      await expect(label(id, "projectIdRepair")).toHaveCount(0);
      // It is restored as any other copy, and without a verification it is not the newest good one.
      await expect(row(page, repair.id).getByRole("button", { name: translate(locale, "backups.restore.of", { date: day(repair.createdAt!, locale) }), exact: true })).toBeVisible();
      await expect(row(page, repair.id)).not.toContainText(translate(locale, "backups.newest"));
      await expect(row(page, id)).toContainText(translate(locale, "backups.newest"));
      expect(await accessibilityFaults(view(page))).toEqual([]);
      await tab(page, "rules").click();
      await expect(page.getByText(translate(locale, "backups.rules.manual"), { exact: true })).toBeVisible();
      expect(errors).toEqual([]);
    });
  }

  test("a need that stands alone is named by the first sentence", async ({ page }) => {
    await mount(page, backups => { backups.remote = remoteOf([remoteTransfer(2, { state: "failed", error: "remote_failed", attempts: 3 })]); });
    await openBackups(page);
    await expect(page.getByText(en("backups.verdict.one", { need: en("backups.need.remoteFailed.title"), age: "3 hours ago" }))).toBeVisible();
    await expect(page.locator("[data-backup-need]")).toHaveCount(1);
  });

  test("a day of the strip shows its copies alone, by keyboard too, and the choice is taken back beside the list", async ({ page }) => {
    const { backups, errors } = await mount(page, state => { state.copies = [backupCopy(2, { createdAt: ago(0) }), backupCopy(3, { createdAt: ago(72) }), backupCopy(4, { createdAt: ago(72.01) })]; });
    await openBackups(page);
    const days = page.locator("[data-backup-day]"), clear = page.locator("[data-backup-day-clear]");
    await expect(days).not.toHaveCount(0);
    await expect(page.locator("[data-backup-row]")).toHaveCount(3);
    await expect(page.locator(`[data-backup-group]`).first().getByRole("heading")).toContainText(en("backups.days.today"));
    await tab(page, "rules").click();
    const start = await page.evaluate(at => { const taken = new Date(at); return new Date(taken.getFullYear(), taken.getMonth(), taken.getDate()).getTime(); }, backups.copies[0]!.createdAt!);
    const today = page.locator(`[data-backup-day="${start}"]`);
    await expect(today).toHaveAccessibleName(new RegExp(`: ${en("backups.days.good.one")}$`));
    await today.focus();
    await page.keyboard.press("Enter");
    await expect(clear).toBeFocused();
    await expect(today).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("[data-backup-row]")).toHaveCount(1);
    await expect(row(page, id)).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(clear).toHaveCount(0);
    await expect(today).toBeFocused();
    await expect(today).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator("[data-backup-row]")).toHaveCount(3);
    await today.click();
    await today.click();
    await expect(clear).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("an installation without copies says what one holds and offers the first", async ({ page }) => {
    await mount(page, backups => { backups.copies = []; });
    await openBackups(page);
    await expect(page.getByText(en("backups.verdict.none"))).toBeVisible();
    await expect(page.getByText(en("backups.emptyHint"))).toBeVisible();
    await expect(button(page, "backups.create")).toHaveCount(1);
  });

  test("without a directory, or without the operator's leave, it says who changes that and how", async ({ page }) => {
    const { backups } = await mount(page, state => { Object.assign(state.policy, { destinations: [], networkActions: [] }); state.copies = []; });
    await openBackups(page);
    await expect(page.locator("[data-backup-setup]")).toContainText("--backup-dir /DIRECTORY");
    await expect(button(page, "backups.create")).toHaveCount(0);

    Object.assign(backups.policy, { destinations: [{ id: "default" }] });
    backups.copies = [backupCopy(2, { createdAt: ago(3) })];
    await button(page, "backups.refresh").click();
    await expect(page.locator("[data-backup-create-off]")).toHaveText(en("backups.create.notAllowed"));
    await expect(button(page, "backups.create")).toHaveCount(0);
    // The copy can still be checked, and the host's command is there.
    await row(page, id).getByRole("button", { name: en("backups.check.of", { date: day(backups.copies[0]!.createdAt!) }), exact: true }).click();
    await expect(page.locator("[data-restore-not-allowed]")).toContainText(`worktree-control backup restore ${id} --confirm replace-entire-installation`);
    await expect(page.locator('[data-restore-check="passed"]')).toBeVisible();
    await expect(confirmButton(page)).toHaveCount(0);
  });

  test("the rules are facts, and the command to change them carries the present values", async ({ page }) => {
    await mount(page);
    await openBackups(page);
    await tab(page, "rules").click();
    await expect(page.locator("[data-backup-rules]")).toContainText("worktree-control service install --refresh --backup-interval-seconds 21600 --backup-retain-count 30");
    await expect(page.locator("[data-backup-rules]").getByRole("textbox")).toHaveCount(0);
  });

  test("a failed refresh keeps the copies as old ones, and a refused one takes them away", async ({ page }) => {
    const { backups } = await mount(page);
    await openBackups(page);
    once(backups, "backup.overview", systemRefusal("unavailable", 503, "backups_unavailable", null));
    await button(page, "backups.refresh").click();
    await expect(page.getByText(en("viewState.stale"))).toBeVisible();
    await expect(row(page, id)).toBeVisible();
    backups.override = () => systemRefusal("forbidden", 403, "permission_denied", null);
    await page.getByTitle(en("backups.refresh"), { exact: true }).click();
    await expect(page.getByText(en("backups.reason.forbidden"))).toBeVisible();
    await expect(row(page, id)).toHaveCount(0);
  });
});

test.describe("a new copy", () => {
  test("takes one click and is followed to its end; nothing is asked before and after", async ({ page }) => {
    const { backups, errors } = await mount(page);
    await openBackups(page);
    await expect.poll(() => backups.calls.length).toBe(2);
    await page.waitForTimeout(3_500);
    expect(backups.calls).toHaveLength(2);

    await button(page, "backups.create").click();
    await expect(line(page, "job")).toContainText(en("backups.job.queued"));
    await expect(button(page, "backups.create")).toHaveAttribute("aria-disabled", "true");
    await expect(button(page, "backups.create")).toHaveAccessibleDescription(en("backups.create.already"));
    await expect(page.getByText(en("backups.create.already"), { exact: true })).toBeVisible();
    expect(sent(backups, "backup.create")).toMatchObject([{ body: {}, idempotencyKey: expect.stringMatching(/^[a-f0-9]{48}$/) }]);
    backups.jobs[0]!.state = "running";
    await expect(line(page, "job")).toContainText(en("backups.job.running"), { timeout: 10_000 });
    const made = backups.jobs[0]!;
    Object.assign(made, { state: "succeeded", finishedAt: new Date(Date.parse(made.createdAt) + 42_000).toISOString() });
    backups.copies.unshift(backupCopy(9, { id: made.backupId, createdAt: made.createdAt }));
    await expect(line(page, "create")).toContainText(en("backups.create.made"), { timeout: 15_000 });
    await expect(line(page, "create")).toContainText(en("backups.create.madeIn", { time: "0:42" }));
    await expect(row(page, made.backupId)).toBeVisible();
    // Its end took it out of the tab, and the reads end with it.
    expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-backup-create"))).toBeNull();
    const calls = backups.calls.length;
    await page.waitForTimeout(4_000);
    expect(backups.calls.length).toBeLessThanOrEqual(calls + 2);
    await line(page, "create").getByRole("button", { name: en("backups.dismiss") }).click();
    await expect(line(page, "create")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("a refusal says why and leaves nothing behind; a failed copy says what to do", async ({ page }) => {
    const { backups } = await mount(page);
    await openBackups(page);
    once(backups, "backup.create", systemRefusal("conflict", 409, "backup_limit_queue"));
    await button(page, "backups.create").click();
    await expect(line(page, "create")).toContainText(en("backups.refused.queue"));
    expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-backup-create"))).toBeNull();
    await button(page, "backups.create").click();
    await expect(line(page, "job")).toBeVisible();
    Object.assign(backups.jobs[0]!, { state: "failed", error: "backup_failed", finishedAt: new Date().toISOString() });
    await expect(line(page, "create")).toContainText(en("backups.error.failed"), { timeout: 10_000 });
    const [first, second] = sent(backups, "backup.create");
    expect(first!.idempotencyKey).not.toBe(second!.idempotencyKey);
  });

  test("a lost answer is settled by the request's key, also after a reload, and no second copy is made", async ({ page }) => {
    const { backups, errors } = await mount(page);
    await openBackups(page);
    // It stays unknown until the reload.
    backups.override = ({ operation }) => (operation === "backup.create" ? { commit: true, deliver: "abort" } : operation === "backup.status" ? "abort" : null);
    await button(page, "backups.create").click();
    await expect(line(page, "create")).toContainText(en("backups.create.open"));
    await openView(page, "dashboard.navTests");
    const question = page.getByRole("alertdialog", { name: en("backups.leave.title") });
    await expect(question).toContainText(en("backups.leave.create"));
    await question.getByRole("button", { name: en("common.cancel") }).click();

    const [create] = sent(backups, "backup.create");
    const kept = await keptByBrowser(page);
    expect(kept).toContain(create!.idempotencyKey!);
    expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-backup-create"))).not.toContain("wsi_");
    backups.override = null;
    page.on("dialog", dialog => void dialog.accept());
    await page.reload();
    await expect(line(page, "job")).toBeVisible();
    expect(sent(backups, "backup.status").at(-1)).toMatchObject({ body: { request: "create", idempotencyKey: create!.idempotencyKey }, idempotencyKey: null });
    expect(sent(backups, "backup.create")).toHaveLength(1);
    expect(backups.jobs).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test("a request that never arrived is told apart after its time, and is sent again under the same key", async ({ page }) => {
    const { backups } = await mount(page);
    await openBackups(page);
    once(backups, "backup.create", "abort");
    await button(page, "backups.create").click();
    // That there is no record yet does not mean that there will be none.
    await expect(line(page, "create")).toContainText(en("backups.create.missing"), { timeout: 10_000 });
    await expect(line(page, "create").getByRole("button", { name: en("backups.dismiss") })).toHaveCount(0);
    await line(page, "create").getByRole("button", { name: en("backups.sendAgain") }).click();
    await expect(line(page, "job")).toBeVisible();
    const keys = sent(backups, "backup.create").map(({ idempotencyKey }) => idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  test("a key the controller lost with its stop is asked about, then replaced by a new one", async ({ page }) => {
    const { backups } = await mount(page);
    await openBackups(page);
    once(backups, "backup.create", systemRefusal("conflict", 409, "previous_attempt_outcome_unknown", null, "inspect_first"));
    await button(page, "backups.create").click();
    await expect(line(page, "create")).toContainText(en("backups.create.absent"), { timeout: 10_000 });
    await line(page, "create").getByRole("button", { name: en("backups.sendAgain") }).click();
    await expect(line(page, "job")).toBeVisible();
    const keys = sent(backups, "backup.create").map(({ idempotencyKey }) => idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(sent(backups, "backup.status")[0]).toMatchObject({ body: { request: "create", idempotencyKey: keys[0] } });
  });

  test("a refused repeat does not settle the first attempt: its key stays until the state of the request is known", async ({ page }) => {
    const { backups, errors } = await mount(page);
    await openBackups(page);
    // The first attempt is not recorded yet: a recorded one would answer its key instead of the refusal.
    backups.override = ({ operation }) => (operation === "backup.create" || operation === "backup.status" ? "abort" : null);
    await button(page, "backups.create").click();
    await expect(line(page, "create")).toContainText(en("backups.open.silent"), { timeout: 10_000 });
    backups.override = ({ operation }) => (operation === "backup.create" ? systemRefusal("forbidden", 403, "backup_forbidden") : operation === "backup.status" ? "abort" : null);
    await line(page, "create").getByRole("button", { name: en("backups.sendAgain") }).click();
    await expect(line(page, "create")).toContainText(en("backups.open.refused", { reason: en("backups.reason.forbidden") }));
    await expect(line(page, "create")).not.toContainText(en("backups.create.refused"));
    const [first, second] = sent(backups, "backup.create");
    expect(second!.idempotencyKey).toBe(first!.idempotencyKey);
    expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-backup-create"))).toContain(first!.idempotencyKey!);
    // It was accepted after all.
    const accepted = backupJob(100, { state: "queued", createdAt: new Date().toISOString() });
    backups.jobs.unshift(accepted);
    backups.keys.set(first!.idempotencyKey!, { request: "create", operationId: accepted.operationId });
    backups.override = null;
    await expect(line(page, "job")).toBeVisible({ timeout: 20_000 });
    await expect(line(page, "create")).toHaveCount(0, { timeout: 20_000 });
    expect(sent(backups, "backup.create")).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  test("a repeated key brings the first answer, and the panel shows what became of the request since", async ({ page }) => {
    const { backups } = await mount(page);
    await openBackups(page);
    backups.override = ({ operation }) => (operation === "backup.create" ? { commit: true, deliver: "abort" } : operation === "backup.status" ? "abort" : null);
    await button(page, "backups.create").click();
    await expect(line(page, "create")).toContainText(en("backups.open.silent"), { timeout: 10_000 });
    Object.assign(backups.jobs[0]!, { state: "failed", error: "backup_failed", finishedAt: new Date().toISOString() });
    // The state cannot be read by the key yet: the request is repeated, and answered with "queued" once more.
    backups.override = ({ operation }) => (operation === "backup.status" ? "abort" : null);
    await line(page, "create").getByRole("button", { name: en("backups.sendAgain") }).click();
    await expect(line(page, "create")).toContainText(en("backups.create.failed"));
    await expect(line(page, "job")).toHaveCount(0);
    await expect(button(page, "backups.sendAgain")).toHaveCount(0);
    const keys = () => sent(backups, "backup.create").map(({ idempotencyKey }) => idempotencyKey);
    expect(new Set(keys()).size).toBe(1);
    const before = keys().length;
    await button(page, "backups.create").click();
    await expect(line(page, "job")).toBeVisible();
    expect(keys()).toHaveLength(before + 1);
    expect(new Set(keys()).size).toBe(2);
  });
});

test.describe("a restore", () => {
  test("shows before the decision what comes back, what is lost, what happens and the way back; it needs the check and both points", async ({ page }) => {
    const { backups, errors } = await mount(page, state => { state.copies.unshift(backupCopy(3, { createdAt: ago(1) })); });
    await openBackups(page);
    const { createdAt } = backups.copies[1]!;
    const date = day(createdAt!);
    let answer!: () => void;
    once(backups, "backup.preview", new Promise(resolve => { answer = () => resolve(null); }));
    await row(page, id).getByRole("button", { name: en("backups.restore.of", { date }), exact: true }).click();
    await expect(heading(page)).toBeFocused();
    await expect(heading(page)).toHaveText(en("backups.restore.title", { date }));
    const opened = page.locator("[data-restore-page]");
    await expect(opened).toContainText(en("backups.loses", { date }));
    await expect(opened).toContainText(en("backups.loses.newer.one"));
    for (const effect of ["replaces", "stops", "revokes", "waits"] as const) await expect(opened).toContainText(en(`backups.effect.${effect}.what`));
    await expect(page.locator("[data-way-step]")).toHaveCount(7);
    await expect(confirmButton(page)).toBeDisabled();

    // The check goes on while the user is back in the list.
    await page.locator("[data-restore-back]").click();
    await expect(row(page, id).locator("[data-backup-open]")).toBeFocused();
    await expect(line(page, "check")).toContainText(en("backups.check.running", { date }));
    answer();
    await expect(line(page, "check")).toContainText(en("backups.check.passed", { date }));
    await line(page, "check").getByRole("button").click();
    await expect(page.locator('[data-restore-check="passed"]')).toBeVisible();
    expect(sent(backups, "backup.preview")).toHaveLength(1);
    await expect(opened).toContainText("0.3.0");
    await expect(confirmButton(page)).toBeDisabled();
    const [loss, host] = await page.locator("[data-restore-decision]").getByRole("checkbox").all();
    await loss!.focus();
    await page.keyboard.press("Space");
    await expect(confirmButton(page)).toBeDisabled();
    await host!.focus();
    await page.keyboard.press("Space");
    await expect(confirmButton(page)).toBeEnabled();
    expect(sent(backups, "backup.restore")).toEqual([]);
    expect(await accessibilityFaults(view(page))).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("offers a copy of the present state first and follows it in place", async ({ page }) => {
    const { backups } = await mount(page);
    await openBackups(page);
    await row(page, id).locator("[data-backup-open]").click();
    await page.locator("[data-current-first]").getByRole("button").click();
    await expect(page.locator('[data-current-first="running"]')).toBeVisible();
    Object.assign(backups.jobs[0]!, { state: "succeeded", finishedAt: new Date().toISOString() });
    await expect(page.locator('[data-current-first="made"]')).toHaveText(en("backups.currentFirst.made", { when: day(backups.jobs[0]!.createdAt) }), { timeout: 10_000 });
  });

  test("once accepted, the controller goes away as expected: no alarm, and the commands stay on screen", async ({ page }) => {
    const { backups, errors } = await mount(page);
    await openBackups(page);
    await restore(page);
    await expect(progress(page)).toContainText(en("backups.going.title"));
    await expect(heading(page)).toBeFocused();
    expect(sent(backups, "backup.restore")).toMatchObject([{ body: { backupId: id, confirmation: "replace-entire-installation" }, idempotencyKey: expect.stringMatching(/^[a-f0-9]{48}$/) }]);
    await expect(page.locator('[data-restore-stage="stopping"]')).toBeVisible();
    backups.gone = true;
    await page.context().setOffline(true);
    await expect(progress(page)).toContainText(en("backups.going.silent"), { timeout: 10_000 });
    await expect(progress(page).getByRole("alert")).toHaveCount(0);
    await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
    await expect(page.locator('[data-way-step="inspect"]')).toBeVisible();
    // Another view says so too, without an alarm, and leads back.
    await openView(page, "dashboard.navTests");
    const notice = page.locator("[data-restoring]");
    await expect(notice).toContainText(en("backups.restoring.title"));
    await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
    await notice.getByRole("button", { name: en("backups.restoring.open") }).click();
    await expect(page.locator('[data-way-step="inspect"]')).toBeVisible();
    expect(errors).toEqual([]);
  });

  for (const state of ["failed", "verified"] as const) test(`another view learns that the restore ended ${state}, and shows failures again`, async ({ page }) => {
    // The questions come ever slower.
    test.setTimeout(75_000);
    // Without a sign-in no session ends with the restore, so nothing else would take the notice away.
    const { backups, events, errors } = await mountDashboard(page, undefined, { openMode: true });
    await openBackups(page);
    await restore(page);
    await expect(progress(page)).toContainText(en("backups.going.title"));
    await openView(page, "dashboard.navTests");
    const notice = page.locator("[data-restoring]"), failure = page.locator("[data-refresh-failure]");
    await expect(notice).toBeVisible();
    const asked = sent(backups, "backup.status").length;
    events.refusal = systemRefusal("unavailable", 503, "database_unavailable", null, "retry") as { status: number; json: unknown };
    await endStreams(page, true);
    // While the restore goes on, the refused stream is no failure. The state is asked for from here.
    await expect.poll(() => sent(backups, "backup.status").length, { timeout: 15_000 }).toBeGreaterThan(asked + 1);
    await expect(notice).toBeVisible();
    await expect(failure).toHaveCount(0);
    backups.restores[0]!.state = state;
    await expect(notice).toHaveCount(0, { timeout: 20_000 });
    // The stream answers that the controller cannot read its database, which is no lost connection.
    await expect(failure).toHaveAttribute("data-refresh-failure", "dataUnavailable");
    // The backups still report how it ended.
    await openView(page, "backups.title");
    await expect(line(page, "restore")).toContainText(en(`backups.restore.${state}`, { date: day(backups.copies[0]!.createdAt!) }));
    expect(errors).toEqual([]);
  });

  test("another view learns that a restore was accepted after the user left, and one unclear answer does not end that", async ({ page }) => {
    // The questions come ever slower.
    test.setTimeout(75_000);
    const { backups, errors } = await mount(page);
    await openBackups(page);
    let answer!: (outcome: null) => void;
    once(backups, "backup.restore", new Promise<null>(resolve => { answer = resolve; }));
    await restore(page);
    await expect.poll(() => sent(backups, "backup.restore").length).toBe(1);
    await openView(page, "dashboard.navTests");
    await page.getByRole("alertdialog", { name: en("backups.leave.title") }).getByRole("button", { name: en("backups.leave.confirm") }).click();
    await expect(view(page)).toHaveCount(0);
    const notice = page.locator("[data-restoring]");
    await expect(notice).toHaveCount(0);
    answer(null);
    await expect(notice).toBeVisible();
    backups.override = ({ operation }) => (operation === "backup.status" ? systemRefusal("forbidden", 403, "permission_denied", null) : null);
    await expect(notice).toHaveCount(0, { timeout: 15_000 });
    backups.override = null;
    await expect(notice).toBeVisible({ timeout: 30_000 });
    expect(sent(backups, "backup.restore")).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  for (const state of ["failed", "interrupted"] as const) test(`a restore that ended ${state} is told apart from a controller that has stopped`, async ({ page }) => {
    const { backups } = await mount(page);
    await openBackups(page);
    await restore(page);
    await expect(progress(page)).toBeVisible();
    backups.restores[0]!.state = state;
    await expect(progress(page)).toContainText(en(`backups.restore.${state}Hint`), { timeout: 10_000 });
    await expect(page.locator("[data-backup-way]")).toHaveCount(0);
    await page.locator("[data-restore-close]").click();
    await expect(row(page, id)).toBeVisible();
    await expect(line(page, "restore")).toHaveCount(0);
    expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-backup-restore"))).toBeNull();

    // A new attempt is a new decision, with its check and a key of its own: the old one would only bring the first answer.
    await restore(page);
    await expect(progress(page)).toContainText(en("backups.going.title"));
    const keys = sent(backups, "backup.restore").map(({ idempotencyKey }) => idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(sent(backups, "backup.preview")).toHaveLength(2);
  });

  test("a finished restore offers no repeat, and one whose key has expired is not brought up", async ({ page }) => {
    const { backups } = await mount(page);
    await openBackups(page);
    await restore(page);
    await expect(progress(page)).toContainText(en("backups.going.title"));
    backups.restores[0]!.state = "verified";
    await expect(progress(page)).toContainText(en("backups.restore.verifiedHint"), { timeout: 10_000 });
    await expect(progress(page).getByRole("button", { name: en("backups.sendAgain") })).toHaveCount(0);
    // The controller answers again, so the commands that brought it back are done with.
    await expect(page.locator("[data-backup-way]")).toHaveCount(0);
    await expect(confirmButton(page)).toHaveCount(0);
    expect(sent(backups, "backup.restore")).toHaveLength(1);

    await page.evaluate(({ copy, sentAt }) => sessionStorage.setItem("worktree-control-backup-restore", JSON.stringify({ owner: "installation", key: "a".repeat(48), sentAt, copyId: copy, copyAt: null })), { copy: id, sentAt: Date.now() - 25 * HOUR });
    page.on("dialog", dialog => void dialog.accept());
    await page.reload();
    const asked = () => sent(backups, "backup.status").filter(({ body }) => (body as { idempotencyKey?: string }).idempotencyKey === "a".repeat(48)).length;
    await expect.poll(asked, { timeout: 10_000 }).toBeGreaterThan(0);
    await expect(line(page, "restore")).toHaveCount(0);
    await expect(row(page, id)).toBeVisible();
    expect(sent(backups, "backup.restore")).toHaveLength(1);
  });

  for (const [reason, status, text] of [["backup_changed", 409, "backups.reason.changed"], ["backup_invalid", 409, "backups.reason.invalid"], ["backup_not_found", 404, "backups.reason.notFound"]] as const) {
    test(`a refusal of the copy (${reason}) stays beside the decision and asks for another check`, async ({ page }) => {
      const { backups } = await mount(page);
      await openBackups(page);
      once(backups, "backup.restore", systemRefusal(status === 404 ? "not_found" : "conflict", status, reason));
      await restore(page);
      await expect(page.locator("[data-restore-refused]")).toContainText(en(text));
      await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
      const checks = page.locator("[data-restore-decision]").getByRole("checkbox");
      for (const box of await checks.all()) { await expect(box).not.toBeChecked(); await box.check(); }
      await expect(confirmButton(page)).toBeDisabled();
      await button(page, "backups.checkAgain").click();
      await expect(page.locator('[data-restore-check="passed"]')).toBeVisible();
      await expect(page.locator("[data-restore-refused]")).toHaveCount(0);
      expect(sent(backups, "backup.preview")).toHaveLength(2);
      await confirmButton(page).click();
      await expect(progress(page)).toContainText(en("backups.going.title"));
      const keys = sent(backups, "backup.restore").map(({ idempotencyKey }) => idempotencyKey);
      expect(keys).toHaveLength(2);
      expect(keys[0]).not.toBe(keys[1]);
    });
  }

  test("a refusal that is not about the copy keeps its check, and an unfinished check does not blame the copy", async ({ page }) => {
    const { backups } = await mount(page);
    await openBackups(page);
    once(backups, "backup.preview", systemRefusal("conflict", 409, "backup_failed", null));
    await row(page, id).locator("[data-backup-open]").click();
    await expect(page.locator('[data-restore-check="failed"]')).toContainText(en("backups.reason.failed"));
    await button(page, "backups.checkAgain").click();
    await expect(page.locator('[data-restore-check="passed"]')).toBeVisible();
    once(backups, "backup.restore", systemRefusal("busy", 503, "backup_busy"));
    for (const box of await page.locator("[data-restore-decision]").getByRole("checkbox").all()) await box.check();
    await confirmButton(page).click();
    await expect(page.locator("[data-restore-refused]")).toContainText(en("backups.reason.busy"));
    await expect(page.locator('[data-restore-check="passed"]')).toBeVisible();
  });

  test("a lost answer of a controller that is gone keeps the way back; when it answers again the outcome is known", async ({ page }) => {
    const { backups, errors } = await mount(page);
    await openBackups(page);
    backups.override = ({ operation }) => {
      if (operation !== "backup.restore") return backups.restores.length > 0 ? "abort" : null;
      return { commit: true, deliver: "abort" };
    };
    await restore(page);
    await expect(progress(page)).toContainText(en("backups.restore.openSilent"), { timeout: 10_000 });
    await expect(page.locator("[data-backup-way]")).toBeVisible();
    backups.override = null;
    backups.restores[0]!.state = "verified";
    await expect(progress(page)).toContainText(en("backups.restore.verifiedHint"), { timeout: 20_000 });
    expect(sent(backups, "backup.restore")).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test("a restore without a record yet is not taken for one that never began, and is found once it is accepted", async ({ page }) => {
    const { backups, errors } = await mount(page);
    await openBackups(page);
    once(backups, "backup.restore", "abort");
    await restore(page);
    await expect.poll(() => sent(backups, "backup.status").length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    await expect(progress(page)).toContainText(en("backups.restore.missing"));
    await expect(progress(page)).toContainText(en("backups.restore.missingHint"));
    await expect(progress(page)).not.toContainText(en("backups.restore.absentHint"));
    await expect(button(page, "backups.restore.leaveIt")).toHaveCount(0);
    await expect(button(page, "backups.sendAgain")).toBeVisible();
    // Leaving still asks.
    await openView(page, "dashboard.navTests");
    const question = page.getByRole("alertdialog", { name: en("backups.leave.title") });
    await expect(question).toContainText(en("backups.leave.restore"));
    await question.getByRole("button", { name: en("common.cancel") }).click();
    const [first] = sent(backups, "backup.restore");
    // The check of the copy ends, and only now is the restore recorded.
    const accepted = { operationId: requestId(500), backupId: id, state: "requested" as const, createdAt: new Date().toISOString() };
    backups.restores.unshift(accepted);
    backups.keys.set(first!.idempotencyKey!, { request: "restore", operationId: accepted.operationId });
    await expect(progress(page)).toContainText(en("backups.going.title"), { timeout: 20_000 });
    expect(sent(backups, "backup.restore")).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test("the time to record a restore counts from the lost answer and not from the click, up to its end, and a reload does not move it", async ({ page }) => {
    test.setTimeout(60_000);
    const { backups } = await mount(page, undefined, { beforeGoto: async () => { await page.clock.install(); } });
    page.on("dialog", dialog => void dialog.accept());
    await openBackups(page);
    let lose = () => {};
    once(backups, "backup.restore", new Promise<Outcome>(resolve => { lose = () => resolve("abort"); }));
    await restore(page);
    await expect(progress(page)).toHaveAttribute("data-restore-progress", "sending");
    // The answer is lost long after the click, later than the controller would take for its check.
    await page.clock.fastForward(10 * 60_000);
    lose();
    await expect(progress(page)).toContainText(en("backups.restore.missing"), { timeout: 10_000 });
    await expect(progress(page)).not.toContainText(en("backups.restore.absentHint"));
    const kept = () => page.evaluate(() => (JSON.parse(sessionStorage.getItem("worktree-control-backup-restore")!) as { openedAt: number }).openedAt);
    const openedAt = await kept();
    await page.clock.fastForward(60_000);
    await page.reload();
    await expect(line(page, "restore")).toContainText(en("backups.restore.missing"), { timeout: 10_000 });
    expect(await kept()).toBe(openedAt);
    // Five minutes of the check and two more: just before their end a missing record still says nothing, just after it does.
    const asked = () => sent(backups, "backup.status").length;
    const before = asked();
    await page.clock.fastForward(openedAt + 420_000 - 15_000 - await page.evaluate(() => Date.now()));
    await expect.poll(asked).toBeGreaterThan(before);
    await quiet(page);
    await expect(line(page, "restore")).toContainText(en("backups.restore.missingHint"));
    await page.clock.fastForward(60_000);
    await expect(line(page, "restore")).toContainText(en("backups.restore.absentHint"));
  });

  test("a refused repeat of a restore stays on its page and never leads back to the decision", async ({ page }) => {
    const { backups, errors } = await mount(page);
    await openBackups(page);
    once(backups, "backup.restore", "abort");
    await restore(page);
    await expect(progress(page)).toContainText(en("backups.restore.missing"), { timeout: 10_000 });
    // A decision shown even for a moment could be confirmed again, under a new key.
    await page.evaluate(() => {
      const seen = window as unknown as { decisions: number };
      seen.decisions = 0;
      new MutationObserver(() => { if (document.querySelector("[data-restore-decision]")) seen.decisions += 1; }).observe(document.body, { childList: true, subtree: true });
    });
    once(backups, "backup.restore", systemRefusal("conflict", 409, "backup_changed"));
    await button(page, "backups.sendAgain").click();
    await expect(progress(page)).toContainText(en("backups.open.refused", { reason: en("backups.reason.changed") }));
    await expect(progress(page)).toContainText(en("backups.restore.missing"), { timeout: 10_000 });
    await expect(progress(page)).toHaveAttribute("data-restore-progress", "open");
    await expect(page.locator("[data-restore-refused]")).toHaveCount(0);
    await button(page, "backups.sendAgain").click();
    await expect(progress(page)).toContainText(en("backups.going.title"));
    const keys = sent(backups, "backup.restore").map(({ idempotencyKey }) => idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(await page.evaluate(() => (window as unknown as { decisions: number }).decisions)).toBe(0);
    expect(errors).toEqual([]);
  });

  test("a restore whose time to be recorded is over may be sent again under its key, or let go", async ({ page }) => {
    const { backups } = await mount(page);
    await openBackups(page);
    await page.evaluate(({ copy, at }) => sessionStorage.setItem("worktree-control-backup-restore", JSON.stringify({ owner: "installation", key: "b".repeat(48), sentAt: at, openedAt: at, patience: 420_000, copyId: copy, copyAt: null })), { copy: id, at: Date.now() - 600_000 });
    await page.reload();
    await expect(line(page, "restore")).toContainText(en("backups.restore.absentHint"), { timeout: 10_000 });
    await line(page, "restore").getByRole("button", { name: en("backups.restore.show") }).click();
    await expect(button(page, "backups.restore.leaveIt")).toBeVisible();
    await button(page, "backups.sendAgain").click();
    await expect(progress(page)).toContainText(en("backups.going.title"));
    expect(sent(backups, "backup.restore").map(({ idempotencyKey }) => idempotencyKey)).toEqual(["b".repeat(48)]);
  });

  test("behind a proxy the stop shows as a gateway error: said as expected, without an alarm and without a claim", async ({ page }) => {
    const { backups, errors } = await mount(page);
    await openBackups(page);
    await restore(page);
    await expect(progress(page)).toContainText(en("backups.going.title"));
    // Caddy answers for a controller that has stopped, without the controller's own error.
    backups.override = () => ({ status: 502, json: {} });
    await expect(progress(page)).toContainText(en("backups.going.gateway"), { timeout: 10_000 });
    await expect(progress(page)).toContainText(en("backups.going.gatewayWhat"));
    await expect(page.locator("[data-restore-notice]")).toHaveAttribute("data-restore-notice", "idle");
    await expect(progress(page)).not.toContainText(en("backups.going.silent"));
    await expect(page.locator("[data-restore-inspect]")).toHaveCount(0);
    await expect(page.locator('[data-restore-stage="stopping"]')).toBeVisible();
    await expect(page.locator('[data-way-step="inspect"]')).toBeVisible();
    // Another view says that a restore is under way, and leaving asks nothing.
    await openView(page, "dashboard.navTests");
    await expect(page.locator("[data-restoring]")).toContainText(en("backups.restoring.title"));
    await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("after acceptance only a missing answer passes for the stop: a denied question leaves the outcome unknown", async ({ page }) => {
    // The questions come ever slower.
    test.setTimeout(75_000);
    const { backups, errors } = await mount(page);
    await openBackups(page);
    await restore(page);
    await expect(progress(page)).toContainText(en("backups.going.title"));
    backups.override = ({ operation }) => (operation === "backup.status" ? systemRefusal("forbidden", 403, "permission_denied", null) : null);
    await expect(progress(page)).toContainText(en("backups.going.unclear"), { timeout: 10_000 });
    await expect(progress(page)).toContainText(en("backups.reason.forbidden"));
    await expect(progress(page)).not.toContainText(en("backups.going.silent"));
    await expect(page.locator("[data-restore-stage]")).toHaveCount(0);
    await expect(page.locator("[data-restore-inspect]")).toContainText(`worktree-control backup status ${backups.restores[0]!.operationId}`);
    await expect(page.locator("[data-restore-inspect]")).toContainText("worktree-control auth fence inspect");
    await expect(page.locator("[data-backup-way]")).toBeVisible();
    // The controller is at work, so it answers that it cannot say, and then it is gone.
    backups.override = ({ operation }) => (operation === "backup.status" ? systemRefusal("unavailable", 503, "release_not_eligible", null, "retry") : null);
    await expect(progress(page)).toContainText(en("backups.going.title"), { timeout: 20_000 });
    backups.override = null;
    backups.gone = true;
    await expect(progress(page)).toContainText(en("backups.going.silent"), { timeout: 30_000 });
    expect(errors).toEqual([]);
  });

  test("a restore confirmed before a reload is found again and reported once", async ({ page }) => {
    const { backups } = await mount(page);
    await openBackups(page);
    await restore(page);
    await expect(progress(page)).toBeVisible();
    backups.restores[0]!.state = "verified";
    page.on("dialog", dialog => void dialog.accept());
    await page.reload();
    await expect(line(page, "restore")).toContainText(en("backups.restore.verified", { date: day(backups.copies[0]!.createdAt!) }));
    await line(page, "restore").getByRole("button", { name: en("backups.dismiss") }).click();
    await page.reload();
    await expect(row(page, id)).toBeVisible();
    await expect(line(page, "restore")).toHaveCount(0);
  });
});

test.describe("off this host", () => {
  test("a failed transfer says why and is tried again under the next generation; a lost answer is settled by the next read", async ({ page }) => {
    const { backups, errors } = await mount(page, state => { state.remote = remoteOf([remoteTransfer(2, { state: "failed", error: "remote_failed", attempts: 3, retryGeneration: 1 })]); });
    await openBackups(page);
    await tab(page, "offHost").click();
    const transfer = page.locator(`[data-backup-transfer="${id}"]`);
    await expect(transfer).toContainText(en("backups.transfer.error.failed"));
    once(backups, "backup.remote_retry", { commit: true, deliver: "abort" });
    await transfer.getByRole("button").click();
    await expect(transfer).toContainText(en("backups.transfer.pending"));
    await expect(transfer.getByRole("alert")).toHaveCount(0);
    expect(sent(backups, "backup.remote_retry")).toMatchObject([{ body: { backupId: id, generation: 2 }, idempotencyKey: expect.any(String) }]);
    expect(errors).toEqual([]);
  });

  test("a retry whose outcome is unknown is repeated under its key; the next failure gets a new one", async ({ page }) => {
    const { backups } = await mount(page, state => { state.remote = remoteOf([remoteTransfer(2, { state: "failed", error: "remote_failed", attempts: 3 })]); });
    await openBackups(page);
    await tab(page, "offHost").click();
    const transfer = page.locator(`[data-backup-transfer="${id}"]`);
    once(backups, "backup.remote_retry", "abort");
    await transfer.getByRole("button").click();
    await expect(transfer.getByRole("alert")).toBeVisible();
    await transfer.getByRole("button").click();
    await expect(transfer).toContainText(en("backups.transfer.pending"));
    Object.assign(backups.remote.transfers[0]!, { state: "failed", error: "remote_failed", attempts: 3, nextAt: null });
    await button(page, "backups.refresh").click();
    await expect(transfer).toContainText(en("backups.transfer.error.failed"));
    await transfer.getByRole("button").click();
    await expect.poll(() => sent(backups, "backup.remote_retry").map(({ body }) => (body as { generation: number }).generation)).toEqual([1, 1, 2]);
    const keys = sent(backups, "backup.remote_retry").map(({ idempotencyKey }) => idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[1]);
  });

  test("a refused repeat of a transfer with an unknown outcome keeps its key and says that nothing is settled", async ({ page }) => {
    const { backups } = await mount(page, state => { state.remote = remoteOf([remoteTransfer(2, { state: "failed", error: "remote_failed", attempts: 3 })]); });
    await openBackups(page);
    await tab(page, "offHost").click();
    const transfer = page.locator(`[data-backup-transfer="${id}"]`);
    once(backups, "backup.remote_retry", "abort");
    await transfer.getByRole("button").click();
    await expect(transfer.getByRole("alert")).toHaveText(en("backups.open"));
    // As long as the transfers cannot be read, nothing tells what became of the first attempt.
    backups.override = ({ operation }) => (operation === "backup.remote_retry" ? systemRefusal("busy", 503, "backup_busy") : operation === "backup.remote_status" ? "abort" : null);
    await transfer.getByRole("button").click();
    await expect(transfer.getByRole("alert")).toHaveText(en("backups.open.refused", { reason: en("backups.reason.busy") }));
    backups.override = null;
    await transfer.getByRole("button").click();
    await expect(transfer).toContainText(en("backups.transfer.pending"));
    const keys = sent(backups, "backup.remote_retry").map(({ idempotencyKey }) => idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
  });

  test("a refused repeat of a re-upload ends with a read of the transfers that does not show it: nothing is asked on leaving", async ({ page }) => {
    const { backups } = await mount(page, state => { state.remote = remoteOf([], { rebindGeneration: 1, archives: [{ destinationId: "a".repeat(64), receipts: 1, pinned: 0, lastConfirmed: null }] }); });
    await openBackups(page);
    await tab(page, "offHost").click();
    const part = page.locator("[data-backup-reupload]");
    const send = part.locator("[data-backup-reupload-send]");
    once(backups, "backup.remote_reupload", "abort");
    await send.click();
    await expect(part.getByRole("alert")).toHaveText(en("backups.open"));
    // The controller has no receipt of the copy and refuses.
    await send.click();
    await expect(part.getByRole("alert")).toHaveText(en("backups.reason.notInFormer"));
    await send.click();
    await expect.poll(() => sent(backups, "backup.remote_reupload").length).toBe(3);
    const keys = sent(backups, "backup.remote_reupload").map(({ idempotencyKey }) => idempotencyKey);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    await expect(part.getByRole("alert")).toHaveText(en("backups.reason.notInFormer"));
    await openView(page, "dashboard.navTests");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(view(page)).toHaveCount(0);
  });

  test("a transfer confirmed by its own attempt has no retry left, whatever became of the one that was asked for", async ({ page }) => {
    const { backups } = await mount(page, state => { state.remote = remoteOf([remoteTransfer(2, { state: "failed", error: "remote_failed", attempts: 3 })]); });
    await openBackups(page);
    await tab(page, "offHost").click();
    const transfer = page.locator(`[data-backup-transfer="${id}"]`);
    once(backups, "backup.remote_retry", "abort");
    await transfer.getByRole("button").click();
    await expect(transfer.getByRole("alert")).toHaveText(en("backups.open"));
    await quiet(page);
    backups.remote = remoteOf([remoteTransfer(2)]);
    once(backups, "backup.remote_retry", systemRefusal("busy", 503, "backup_busy"));
    await transfer.getByRole("button").click();
    await expect(transfer).toContainText(en("backups.transfer.confirmed"));
    await expect(transfer.getByRole("button")).toHaveCount(0);
    await openView(page, "dashboard.navTests");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(view(page)).toHaveCount(0);
  });

  test("after a change of repository an older copy can be sent to the new one", async ({ page }) => {
    const { backups } = await mount(page, state => {
      state.remote = remoteOf([], { rebindGeneration: 1, archives: [{ destinationId: "a".repeat(64), receipts: 1, pinned: 0, lastConfirmed: null }] });
      state.archived = [id];
      state.copies.push(backupCopy(3, { createdAt: ago(9) }));
    });
    await openBackups(page);
    await tab(page, "offHost").click();
    const part = page.locator("[data-backup-reupload]");
    await part.getByRole("combobox").click();
    await page.getByRole("option", { name: day(backups.copies[1]!.createdAt!), exact: true }).click();
    await part.locator("[data-backup-reupload-send]").click();
    await expect(part.getByRole("alert")).toHaveText(en("backups.reason.notInFormer"));
    await part.getByRole("combobox").click();
    await page.getByRole("option", { name: day(backups.copies[0]!.createdAt!), exact: true }).click();
    await part.locator("[data-backup-reupload-send]").click();
    await expect(page.locator(`[data-backup-transfer="${id}"]`)).toContainText(en("backups.transfer.pending"));
  });

  test("a transfer that is off, or could not be read, does not pass for a good state", async ({ page }) => {
    const { backups } = await mount(page);
    await openBackups(page);
    await tab(page, "offHost").click();
    await expect(page.locator("[data-backup-remote-off]")).toContainText("--backup-remote-enabled");
    backups.override = ({ operation }) => (operation === "backup.remote_status" ? systemRefusal("unavailable", 503, "backups_unavailable", null) : null);
    await page.reload();
    await expect(page.locator('[data-backup-layer="offHost"]')).toContainText(en("backups.layer.unread"));
    await expect(page.getByText(en("backups.verdict.unread", { age: "3 hours ago" }))).toBeVisible();
  });

  test("what an earlier read brought is marked as old once the transfers cannot be read, and is no good news any more", async ({ page }) => {
    const { backups } = await mount(page, state => { state.remote = remoteOf([remoteTransfer(2, { dataAt: state.copies[0]!.createdAt! })]); });
    await openBackups(page);
    const layer = page.locator('[data-backup-layer="offHost"]');
    await expect(page.getByText(en("backups.verdict.offHost", { age: "3 hours ago" }))).toBeVisible();
    await expect(layer).toHaveAttribute("data-tone", "good");
    backups.override = ({ operation }) => (operation === "backup.remote_status" ? systemRefusal("unavailable", 503, "backups_unavailable", null) : null);
    await button(page, "backups.refresh").click();
    await expect(page.getByText(en("backups.verdict.unread", { age: "3 hours ago" }))).toBeVisible();
    await expect(page.getByText(en("backups.verdict.offHost", { age: "3 hours ago" }))).toHaveCount(0);
    await expect(layer).toHaveAttribute("data-tone", "idle");
    await expect(layer).toContainText(en("backups.layer.stale"));
    // The next copy is due in hours, but a failure that passes is not left until then.
    backups.override = null;
    await expect(page.getByText(en("backups.verdict.offHost", { age: "3 hours ago" }))).toBeVisible({ timeout: 15_000 });
    await expect(layer).toHaveAttribute("data-tone", "good");
  });
});

for (const locale of ["en", "pl"] as const) test(`every part fits any width in both themes, also with text of twice the size, in ${locale}`, async ({ page }) => {
  test.setTimeout(60_000);
  const { errors } = await mount(page, backups => {
    const failed = backupJob(7, { state: "failed", error: "backup_failed", createdAt: ago(1), finishedAt: ago(1) });
    Object.assign(backups, { jobs: [failed, backupJob(6, { createdAt: ago(3), finishedAt: ago(2.9) })] });
    Object.assign(backups.schedule, { lastOperation: failed });
    backups.remote = remoteOf([remoteTransfer(2, { state: "failed", error: "remote_inventory_changed", attempts: 8 })], { archives: [{ destinationId: "a".repeat(64), receipts: 3, pinned: 0, lastConfirmed: null }] });
  });
  if (locale === "pl") await selectLanguage(page);
  await openBackups(page, locale);
  const fits = async (width: number, what: string, part = view(page)) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `${what} at ${width}`).toBeLessThanOrEqual(width);
    expect(await accessibilityFaults(part), what).toEqual([]);
  };
  for (const [width, height, theme, size] of [[1440, 1000, "dark", 100], [768, 1000, "light", 200], [390, 844, "dark", 100], [390, 844, "light", 200], [320, 480, "light", 100]] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(({ dark, scale }) => { document.documentElement.classList.toggle("dark", dark); document.documentElement.style.fontSize = `${scale}%`; }, { dark: theme === "dark", scale: size });
    for (const name of ["copies", "requests", "offHost", "rules"]) { await tab(page, name).click(); await fits(width, name); }
    await tab(page, "copies").click();
    await row(page, id).locator("[data-backup-open]").click();
    await expect(page.locator('[data-restore-check="passed"]')).toBeVisible();
    await fits(width, "restore");
    await page.locator("[data-restore-back]").click();
  }
  await restore(page);
  await expect(progress(page)).toHaveAttribute("data-restore-progress", "accepted");
  for (const [width, size] of [[1440, 100], [768, 200], [390, 100], [390, 200], [320, 100]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(scale => { document.documentElement.style.fontSize = `${scale}%`; }, size);
    // This page stands in place of the view.
    await fits(width, "restore on its way", progress(page));
  }
  expect(errors).toEqual([]);
});

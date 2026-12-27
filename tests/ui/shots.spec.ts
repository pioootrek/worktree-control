import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { translate, type Locale, type TranslationKey } from "../../src/i18n/messages";
import { storageKey } from "../../src/lib/browser-storage";
import { quiet } from "./event-fixture";
import { systemRefusal } from "./system-fixture";
import { executionId, scheduleId } from "./user-backup-fixture";
import { FAILED_RUN, MEMORY, mountWorld, STOREFRONT, TASK, WEB, type SessionName } from "./shots-world";
import { storedWorker } from "./worker-fixture";

/**
 * Pictures of every view for a person to look at: both kinds of session, a wide and a narrow screen, both themes, and Polish once.
 * Run by `pnpm test:ui:shots` alone. Beside the pictures it checks only that no view is wider than the screen and that
 * the page asked for nothing the fixture refuses.
 */

interface Pass { width: number; theme: "light" | "dark"; locale: Locale; view?: string }
const PASSES: readonly Pass[] = [
  { width: 1440, theme: "light", locale: "en" }, { width: 1440, theme: "dark", locale: "en" }, { width: 320, theme: "light", locale: "en" }, { width: 320, theme: "dark", locale: "en" },
  { width: 1440, theme: "light", locale: "pl" }, { width: 320, theme: "light", locale: "pl" },
  // The usual width of a phone, for the view with the most states.
  { width: 390, theme: "light", locale: "en", view: "exports" }, { width: 390, theme: "dark", locale: "en", view: "exports" },
];
const SESSIONS: readonly SessionName[] = ["installation", "maintainer"];
/** One page of accounts for every session, which says different things to these three. */
const ACCOUNT_SESSIONS: readonly SessionName[] = ["installation", "open", "administrator"];
const ACCOUNT_PASSES: readonly Pass[] = (["en", "pl"] as const).flatMap(locale => [1440, 390].map(width => ({ width, theme: "light" as const, locale, view: "accounts" })));
const SHOTS = [
  ...SESSIONS.flatMap(session => PASSES.map(pass => ({ session, ...pass }))),
  ...ACCOUNT_SESSIONS.flatMap(session => ACCOUNT_PASSES.map(pass => ({ session, ...pass }))),
];

/** Every view in the sidebar's order, by the address that opens it. */
const VIEWS: readonly { name: string; search: string; title: TranslationKey; only?: SessionName; passes?: "own" }[] = [
  { name: "worktrees", search: `?project=${WEB}`, title: "dashboard.navWorktrees" },
  { name: "tests", search: `?view=tests&project=${WEB}`, title: "dashboard.navTests" },
  { name: "analysis", search: `?view=analysis&project=${WEB}`, title: "dashboard.navAnalysis" },
  { name: "resources", search: `?view=resources&project=${WEB}`, title: "dashboard.navResources" },
  { name: "logs", search: `?view=logs&project=${WEB}`, title: "project.logs" },
  { name: "workers", search: `?view=workers&project=${WEB}`, title: "workers.title" },
  { name: "configuration", search: `?view=configuration&project=${WEB}`, title: "dashboard.navConfiguration" },
  { name: "tasks", search: `?view=knowledge&knowledgeProject=${STOREFRONT}&knowledgeTab=backlog`, title: "knowledge.title" },
  { name: "discussions", search: `?view=knowledge&knowledgeProject=${STOREFRONT}&knowledgeTab=discussions`, title: "knowledge.title" },
  { name: "memory", search: `?view=knowledge&knowledgeProject=${STOREFRONT}&knowledgeTab=memory`, title: "knowledge.title" },
  { name: "vault", search: `?view=vault&project=${WEB}`, title: "dashboard.navVault" },
  { name: "exports", search: "?view=exports", title: "dashboard.navExports" },
  { name: "backups", search: "?view=backups", title: "backups.title", only: "installation" },
  { name: "system", search: "?view=system", title: "layout.system" },
  { name: "accounts", search: "?view=accounts", title: "accountAdmin.title", passes: "own" },
  { name: "roles", search: `?view=roles&rolesProject=${STOREFRONT}`, title: "account.tab.roles", only: "maintainer" },
  { name: "security", search: "?view=security", title: "account.tab.security", only: "maintainer" },
];

/** Opens a view by its address, as Back does, and waits until it has read what it shows. */
async function open(page: Page, search: string, title: string) {
  await page.evaluate(to => {
    history.pushState(null, "", `${location.pathname}${to}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, search);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
  await settled(page);
}

async function settled(page: Page) {
  await quiet(page);
  await expect(page.locator("[data-slot=skeleton]")).toHaveCount(0);
}

async function dress(page: Page, theme: "light" | "dark", locale: Locale) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(stored => { for (const [key, value] of stored) localStorage.setItem(key, value); }, [
    [storageKey("theme"), theme], [storageKey("locale"), locale],
  ] as [string, string][]);
}

for (const { session, width, theme, locale, view } of SHOTS) {
  const pass = `${session}-${width}-${theme}-${locale}${view === "accounts" ? "-accounts" : ""}`;
  test(`shows ${pass}`, { tag: "@shots" }, async ({ page }) => {
    const t = (key: TranslationKey) => translate(locale, key);
    let taken = 0;
    const shoot = async (name: string, fullPage = false) => {
      taken += 1;
      await page.screenshot({ path: resolve("test-results/shots", `${pass}-${String(taken).padStart(2, "0")}-${name}.png`), fullPage, animations: "disabled" });
      expect.soft(await page.evaluate(() => document.documentElement.scrollWidth), `${name} fits the width`).toBeLessThanOrEqual(width);
    };
    const close = async () => {
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
    };

    await page.setViewportSize({ width, height: width > 700 ? 1000 : 720 });
    await dress(page, theme, locale);
    const { errors, vault, userBackups } = await mountWorld(page, session);

    for (const { name, search, title, only, passes } of VIEWS) {
      if ((only && only !== session) || (view ? view !== name : passes === "own")) continue;
      await open(page, search, t(title));
      await shoot(name, true);

      if (name === "worktrees") {
        await page.locator("[data-worktree-row]").nth(1).press("Enter");
        await expect(page.getByRole("dialog")).toBeVisible();
        await settled(page);
        await shoot("worktree-details");
        await close();
      }
      if (name === "tests") {
        await page.getByRole("tab", { name: t("testView.history"), exact: true }).click();
        await page.getByRole("tabpanel").locator(`[data-test-result="${FAILED_RUN}"]`).getByRole("button").first().click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await settled(page);
        await shoot("test-run");
        await close();
        await page.getByRole("button", { name: t("tests.run"), exact: true }).first().click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await settled(page);
        await shoot("run-test");
        await close();
      }
      // The installation session has every part of the Vault. A maintainer has the history alone, and its picture is taken above.
      if (name === "vault" && session === "installation") {
        const button = (key: TranslationKey) => page.getByRole("button", { name: t(key), exact: true });
        await page.locator('[data-vault-open="vault-local"]').click();
        await settled(page);
        await shoot("vault-entry", true);
        await button("vault.showAll").click();
        await expect(page.locator("[data-secret-value]").first()).toBeVisible();
        await shoot("vault-values", true);
        await button("vault.edit").click();
        await page.locator('[data-vault-draft-row="DATABASE_URL"]').getByRole("button", { name: translate(locale, "vault.openValue", { variable: "DATABASE_URL" }), exact: true }).click();
        await page.keyboard.type("FAKE_postgres://localhost:5432/storefront_next");
        await page.locator('[data-vault-draft-row="SMTP_URL"]').getByRole("button", { name: translate(locale, "vault.removeVariable", { variable: "SMTP_URL" }), exact: true }).click();
        await button("vault.addVariable").click();
        await page.keyboard.type("1INVALID");
        await shoot("vault-edit", true);
        await page.locator('[data-vault-draft-row="1INVALID"]').getByRole("textbox").first().fill("FEATURE_FLAGS");
        await page.locator('[data-vault-draft-row="FEATURE_FLAGS"]').getByRole("textbox").last().fill("FAKE_checkout");
        await button("vault.review.open").click();
        await shoot("vault-review", true);
        const stored = vault.entries[WEB]!.find(({ entryId }) => entryId === "vault-local")!;
        Object.assign(stored, { revision: 8, values: { ...stored.values, DATABASE_URL: "FAKE_postgres://localhost:5432/other", CACHE_TTL: "60" } });
        await button("vault.review.save").click();
        await expect(page.locator("[data-vault-conflict]")).toBeVisible();
        await settled(page);
        await shoot("vault-conflict", true);
        await button("vault.conflict.apply").click();
        await button("vault.review.back").click();
        await button("common.cancel").click();
        await button("shell.unsaved.discard").click();
        await page.getByRole("button", { name: translate(locale, "vault.more", { entry: "local" }), exact: true }).click();
        await page.getByRole("menuitem", { name: t("vault.compare"), exact: true }).click();
        await page.getByRole("combobox", { name: new RegExp(t("vault.compare.with")) }).click();
        await page.getByRole("option", { name: /^ci/ }).click();
        await settled(page);
        await shoot("vault-compare", true);
        await page.getByRole("button", { name: translate(locale, "vault.compare.back", { entry: "local" }), exact: true }).click();
        await button("vault.back").click();
        await button("vault.new").click();
        await page.getByLabel(t("vault.dotenv.label"), { exact: true }).fill("API_URL=http://localhost:4000\nTOKEN=FAKE_a$b\nTOKEN FAKE\nPORT=3000");
        await button("vault.dotenv.read").click();
        await shoot("vault-new", true);
        await button("common.cancel").click();
        await button("shell.unsaved.discard").click();
        await page.getByRole("tab", { name: t("vault.history.title"), exact: true }).click();
        await button("vault.recovery.title").click();
        await settled(page);
        await shoot("vault-history", true);
      }
      if (name === "exports") {
        const button = (key: TranslationKey) => page.getByRole("button", { name: t(key), exact: true });
        const tab = (key: TranslationKey) => page.getByRole("tab", { name: t(key), exact: true });
        await tab("exports.results").click();
        await settled(page);
        await shoot("exports-results", true);
        await page.locator(`[data-export-result="${executionId(1)}"]`).getByRole("button").first().click();
        await settled(page);
        await page.getByLabel(t("exports.preview.search"), { exact: true }).fill("checkout");
        await expect(page.locator("[data-export-thread]")).toHaveCount(1);
        await shoot("exports-preview");
        await close();
        await tab("exports.schedules").click();
        await page.locator("[data-export-new]").click();
        await page.getByRole("radio", { name: t("exports.every.custom"), exact: true }).check();
        await page.getByLabel(t("exports.custom.every"), { exact: true }).fill("3");
        await shoot("exports-new", true);
        await button("common.cancel").click();
        await button("shell.unsaved.discard").click();
        await page.locator(`[data-export-edit="${scheduleId(1)}"]`).click();
        await page.getByLabel(t("exports.field.retainCount"), { exact: true }).fill("20");
        Object.assign(userBackups.schedules[0]!, { version: 4, retainCount: 5, intervalSeconds: 43_200 });
        await page.locator("[data-export-save]").click();
        await expect(page.locator("[data-export-conflict]")).toBeVisible();
        await settled(page);
        await shoot("exports-conflict", true);
        await button("exports.conflict.discard").click();
        if (session === "installation") {
          await button("exports.recovery.title").click();
          await settled(page);
          await shoot("exports-recovery", true);
          await page.locator("[data-export-file] button").first().click();
          await expect(page.getByRole("alertdialog")).toBeVisible();
          await shoot("exports-recovery-confirm");
          await page.keyboard.press("Escape");
        }
        const { schedules, policy } = userBackups;
        Object.assign(userBackups, { policy: { ...policy, enabled: false } });
        await open(page, "?view=system", t("layout.system"));
        await open(page, search, t(title));
        await shoot("exports-waiting", true);
        Object.assign(userBackups, { policy });
        Object.assign(userBackups, { schedules: [] });
        await open(page, "?view=system", t("layout.system"));
        await open(page, search, t(title));
        await shoot("exports-empty", true);
        Object.assign(userBackups, { policy: { ...policy, enabled: false } });
        await open(page, "?view=system", t("layout.system"));
        await open(page, search, t(title));
        await shoot("exports-off", true);
        Object.assign(userBackups, { schedules, policy });
      }
      if (name === "analysis") {
        const details = page.getByRole("button", { name: t("analysis.details"), exact: true });
        await details.click();
        await expect(page.locator("[data-analysis-phases]")).toBeVisible();
        await shoot("analysis-details", true);
        await details.click();
        const runs = page.locator("[data-analysis-run]").filter({ hasText: "typecheck" });
        for (const index of [0, 1]) await runs.nth(index).getByRole("checkbox").check();
        await page.getByRole("button", { name: t("analysis.compare.action"), exact: true }).click();
        await expect(page.locator("[data-analysis-comparison]")).toBeVisible();
        await settled(page);
        await shoot("comparison", true);
      }
    }
    expect.soft(errors, "requests the fixture refused").toEqual([]);
    if (view) return;

    await open(page, `?view=knowledge&knowledgeProject=${STOREFRONT}&knowledgeTab=memory&record=${MEMORY}`, t("knowledge.title"));
    await page.getByText(t("knowledge.history"), { exact: true }).click();
    await page.getByText(t("knowledge.historyCompare"), { exact: true }).first().click();
    await settled(page);
    await shoot("memory-changes", true);

    await open(page, `?project=${WEB}`, t("dashboard.navWorktrees"));
    await page.keyboard.press("Control+k");
    await expect(page.getByRole("dialog", { name: t("commands.title") })).toBeVisible();
    await shoot("palette");
    await close();
    await page.getByRole("combobox", { name: t("projectSwitcher.label") }).click();
    await shoot("projects");
    await page.getByRole("option", { name: t("projectSwitcher.all") }).click();
    await settled(page);
    await shoot("all-projects", true);
    await open(page, "?view=tests&project=*", t("dashboard.navTests"));
    await shoot("all-tests", true);

    expect.soft(errors, "requests the fixture refused").toEqual([]);
  });
}

/** The installation backups with every state of a restore, for both kinds of session that have them. */
for (const session of ["installation", "manager"] as const) for (const width of [1440, 390]) for (const theme of ["light", "dark"] as const) for (const locale of ["en", "pl"] as const) {
  const pass = `backups-${session}-${width}-${theme}-${locale}`;
  test(`shows ${pass}`, { tag: "@shots" }, async ({ page }) => {
    const t = (key: TranslationKey) => translate(locale, key);
    let taken = 0;
    const shoot = async (name: string) => {
      taken += 1;
      // The header sticks to the top of the window, wherever that is in the picture of the whole page.
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: resolve("test-results/shots", `${pass}-${String(taken).padStart(2, "0")}-${name}.png`), fullPage: true, animations: "disabled" });
      expect.soft(await page.evaluate(() => document.documentElement.scrollWidth), `${name} fits the width`).toBeLessThanOrEqual(width);
    };
    await page.setViewportSize({ width, height: width > 700 ? 1000 : 844 });
    await dress(page, theme, locale);
    const { backups, errors } = await mountWorld(page, session);
    const visit = async (change: () => void = () => {}) => {
      await open(page, `?view=logs&project=${WEB}`, t("project.logs"));
      change();
      await open(page, "?view=backups", t("backups.title"));
    };
    const tab = (name: string) => page.locator(`[data-backup-tab="${name}"]`).click();
    const progress = page.locator("[data-restore-progress]");
    const later = { timeout: 30_000 };
    const agree = async () => {
      await expect(page.locator('[data-restore-check="passed"]')).toBeVisible();
      for (const box of await page.locator("[data-restore-decision]").getByRole("checkbox").all()) await box.check();
    };
    const decide = async () => {
      await page.locator("[data-backup-open]").nth(2).click();
      await agree();
    };
    const failed = backups.remote.transfers[2]!;
    const healthy = { ...failed, state: "confirmed", error: null, confirmedAt: failed.dataAt, snapshotId: "c".repeat(64) } as const;

    await open(page, "?view=backups", t("backups.title"));
    await shoot("attention");
    await tab("requests");
    await shoot("requests");
    await tab("offHost");
    await shoot("off-host");
    await tab("rules");
    await shoot("rules");
    await visit(() => { backups.remote.transfers[2] = { ...healthy }; backups.remote.error = null; });
    await shoot("safe");
    await page.locator("[data-backup-day]").first().click();
    await expect(page.locator("[data-backup-day-clear]")).toBeVisible();
    await shoot("one-day");
    await page.locator("[data-backup-day-clear]").click();
    await page.locator("[data-backup-create]").click();
    await expect(page.locator('[data-backup-line="job"]')).toBeVisible();
    await shoot("creating");
    Object.assign(backups.jobs[0]!, { state: "succeeded", finishedAt: new Date(Date.parse(backups.jobs[0]!.createdAt) + 44_000).toISOString() });
    await expect(page.locator('[data-backup-line="create"]')).toBeVisible(later);
    await shoot("created");

    // A restore: the check, the decision, on its way, accepted, the controller gone, and an end with the controller still running.
    let answer: () => void = () => {};
    const held = (operation: string) => { backups.override = call => (call.operation === operation ? new Promise(resolve => { answer = () => { backups.override = null; resolve(null); }; }) : null); };
    held("backup.preview");
    await page.locator("[data-backup-open]").nth(2).click();
    await expect(page.locator('[data-restore-check="running"]')).toBeVisible();
    await shoot("restore-checking");
    answer();
    await agree();
    await shoot("restore-decision");
    backups.override = ({ operation }) => (operation === "backup.restore" ? systemRefusal("conflict", 409, "backup_changed") : null);
    await page.locator("[data-restore-confirm]").click();
    await expect(page.locator("[data-restore-refused]")).toBeVisible();
    await shoot("restore-refused");
    // The refusal is about the copy: it is checked again, and both points are confirmed anew.
    await page.locator("[data-restore-check] button").click();
    await agree();
    held("backup.restore");
    await page.locator("[data-restore-confirm]").click();
    await expect(progress).toHaveAttribute("data-restore-progress", "sending");
    await shoot("restore-sending");
    answer();
    await expect(progress).toHaveAttribute("data-restore-progress", "accepted");
    await shoot("restore-accepted");
    backups.gone = true;
    await expect(progress).toContainText(t("backups.going.silent"), later);
    await shoot("restore-controller-gone");
    await open(page, `?project=${WEB}`, t("dashboard.navWorktrees"));
    await expect(page.locator("[data-restoring]")).toBeVisible();
    await shoot("restore-other-view");
    backups.gone = false;
    backups.restores[0]!.state = "failed";
    await open(page, "?view=backups", t("backups.title"));
    await expect(page.locator('[data-backup-line="restore"]')).toBeVisible(later);
    await shoot("restore-failed-in-list");
    await page.locator('[data-backup-line="restore"]').getByRole("button", { name: t("backups.dismiss") }).click();

    await decide();
    await page.locator("[data-restore-confirm]").click();
    await expect(progress).toHaveAttribute("data-restore-progress", "accepted");
    backups.restores[0]!.state = "failed";
    await expect(progress).toContainText(t("backups.restore.failedHint"), later);
    await shoot("restore-failed");
    await page.locator("[data-restore-close]").click();

    // The answer is lost and the controller gone; when it comes back it says how the restore ended.
    await decide();
    backups.override = ({ operation }) => { if (operation === "backup.restore") { backups.override = () => "abort"; return { commit: true, deliver: "abort" }; } return null; };
    await page.locator("[data-restore-confirm]").click();
    await expect(progress).toContainText(t("backups.restore.openSilent"), later);
    await shoot("restore-unknown");
    backups.override = null;
    backups.restores[0]!.state = "interrupted";
    await expect(progress).toContainText(t("backups.restore.interruptedHint"), later);
    await shoot("restore-interrupted");
    await page.locator("[data-restore-close]").click();
    // The request is lost, so the controller has no record of it; sent again it is accepted, and then the question about it is denied.
    await decide();
    backups.override = ({ operation }) => (operation === "backup.restore" ? "abort" : null);
    await page.locator("[data-restore-confirm]").click();
    await expect(progress).toContainText(t("backups.restore.missing"), later);
    await shoot("restore-no-record");
    backups.override = ({ operation }) => (operation === "backup.status" ? systemRefusal("forbidden", 403, "permission_denied", null) : null);
    await progress.getByRole("button", { name: t("backups.sendAgain") }).click();
    await expect(progress).toContainText(t("backups.going.unclear"), later);
    await shoot("restore-unclear");
    backups.override = ({ operation }) => (operation === "backup.status" ? { status: 502, json: {} } : null);
    await expect(progress).toContainText(t("backups.going.gateway"), later);
    await shoot("restore-behind-proxy");
    backups.override = null;
    backups.restores[0]!.state = "verified";
    await expect(progress).toContainText(t("backups.restore.verifiedHint"), later);
    await shoot("restore-verified");
    await page.locator("[data-restore-close]").click();

    const { policy, copies, remote } = backups;
    await visit(() => { Object.assign(backups, { policy: { ...policy, networkActions: [], intervalSeconds: null }, remote: { ...remote, enabled: false } }); });
    await shoot("not-allowed");
    await page.locator("[data-backup-open]").first().click();
    await expect(page.locator('[data-restore-check="passed"]')).toBeVisible();
    await shoot("check-only");
    await visit(() => { Object.assign(backups, { policy, copies: [], jobs: [] }); });
    await shoot("empty");
    await visit(() => { Object.assign(backups, { policy: { ...policy, destinations: [] }, copies: [], jobs: [] }); });
    await shoot("setup");
    Object.assign(backups, { policy, copies });
    expect.soft(errors, "requests the fixture refused").toEqual([]);
  });
}

/** The workers of a project from the empty list to the first contact, with every refusal, in both dashboards. */
for (const session of ["installation", "administrator"] as const) for (const width of [1440, 390]) for (const theme of ["light", "dark"] as const) for (const locale of ["en", "pl"] as const) {
  const pass = `workers-${session}-${width}-${theme}-${locale}`;
  test(`shows ${pass}`, { tag: "@shots" }, async ({ page }) => {
    const t = (key: TranslationKey, values?: Record<string, string | number>) => translate(locale, key, values);
    let taken = 0;
    const shoot = async (name: string, fullPage = true) => {
      taken += 1;
      await settled(page);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: resolve("test-results/shots", `${pass}-${String(taken).padStart(2, "0")}-${name}.png`), fullPage, animations: "disabled" });
      expect.soft(await page.evaluate(() => document.documentElement.scrollWidth), `${name} fits the width`).toBeLessThanOrEqual(width);
    };
    await page.setViewportSize({ width, height: width > 700 ? 1000 : 844 });
    await dress(page, theme, locale);
    const { workers, errors, archive } = await mountWorld(page, session);
    const visit = async (change: () => void = () => {}) => {
      await open(page, `?view=logs&project=${WEB}`, t("project.logs"));
      change();
      await open(page, `?view=workers&project=${WEB}`, t("workers.title"));
      await expect(page.locator("[data-workers-view]")).toBeVisible();
    };
    const save = page.locator("[data-worker-save]"), register = page.locator("[data-worker-register]"), guide = page.locator("[data-worker-guide]"), reached = page.locator("[data-worker-contact]");
    const name = page.getByLabel(t("workers.name"), { exact: true });
    const choose = (preset: string) => page.locator("[data-worker-presets]").getByRole("checkbox", { name: preset, exact: true }).check();
    const account = async (accountId: string) => {
      await page.locator("[data-worker-account]").getByRole("combobox").click();
      await page.getByRole("option", { name: new RegExp(`^${accountId}`) }).click();
    };
    const all = workers.stored;

    await visit();
    await shoot("list");
    await visit(() => { workers.stored = []; });
    await shoot("empty");
    await register.click();
    await shoot("form-new");
    await save.click();
    await shoot("form-problems");
    await name.fill(locale === "pl" ? "Komputer w biurze" : "Office computer");
    await choose("node:test");
    await choose("node:lint");
    if (session === "administrator") { await account("agent-trial"); await shoot("form-lacks-role"); await account("agent-ci"); }
    await shoot("form-filled");
    workers.override = () => systemRefusal("conflict", 409, "installation_worker_limit");
    await save.click();
    await expect(page.locator("[data-worker-failure]")).toBeVisible();
    await shoot("form-refused");
    if (session === "administrator") {
      workers.override = () => systemRefusal("login_stale", 403, "fresh_login_required", "not_started", "reauthenticate");
      await save.click();
      await expect(page.locator('[data-worker-failure="freshLogin"]')).toBeVisible();
      await shoot("form-sign-in-again");
    }
    workers.override = () => "abort";
    await save.click();
    await expect(page.locator('[data-worker-failure="unknown"]')).toBeVisible();
    await shoot("form-lost-answer");
    await page.locator("[data-worker-cancel]").click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await shoot("form-leave", false);
    await page.keyboard.press("Escape");
    workers.override = null;
    await save.click();
    await expect(guide).toBeVisible();
    await expect(reached).toHaveAttribute("data-worker-contact", "waiting");
    await shoot("setup-waiting");
    await page.locator("[data-worker-help]").getByRole("button").click();
    await shoot("setup-no-contact");
    workers.stored[0]!.lastContactAt = new Date(Date.now() + 3_600_000).toISOString();
    await expect(reached).toHaveAttribute("data-worker-contact", "working", { timeout: 10_000 });
    await shoot("setup-connected");
    await page.locator("[data-worker-done]").click();
    await shoot("one-worker");
    await page.locator("[data-worker-edit]").click();
    await shoot("edit");
    await choose("node:typecheck");
    await save.click();
    await expect(guide).toBeVisible();
    await shoot("setup-presets");
    await page.locator("[data-worker-every-step]").getByRole("button").first().click();
    await shoot("setup-every-step");
    await page.locator("[data-worker-dependencies]").getByRole("button").first().click();
    await shoot("setup-dependencies");
    await page.locator("[data-worker-done]").click();
    await page.locator("[data-worker-setup]").click();
    await expect(guide).toBeVisible();
    await shoot("setup-known");
    await page.locator("[data-worker-done]").click();

    await visit(() => { workers.stored = all; });
    await page.locator('[data-worker="office-rack"] [data-worker-withdraw]').click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await shoot("withdraw", false);
    workers.override = () => "abort";
    await page.getByRole("button", { name: t("workers.withdraw.confirm"), exact: true }).click();
    await expect(page.locator("[data-worker-withdraw-failure]")).toBeVisible();
    await shoot("withdraw-lost-answer");
    workers.override = null;
    if (session === "installation") {
      await page.locator('[data-worker="old-laptop"] [data-worker-withdraw]').click();
      await expect(page.locator("[data-worker-withdraw-renews]")).toBeVisible();
      await shoot("withdraw-renews", false);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
    }
    if (session === "administrator") {
      await page.locator('[data-worker="office-rack"] [data-worker-edit]').click();
      await account("agent-trial");
      await save.click();
    } else await page.locator('[data-worker="old-laptop"] [data-worker-why]').getByRole("button").click().then(() => save.click());
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await shoot("replace-executor", false);
    await page.getByRole("button", { name: t("workers.replace.confirm"), exact: true }).click();
    await expect(guide).toBeVisible();
    await shoot("setup-executor");
    await page.locator("[data-worker-done]").click();
    // A machine that already works for another project.
    await register.click();
    await name.fill("Render farm");
    await page.getByLabel(t("workers.id"), { exact: true }).fill("render-farm");
    await choose("node:test");
    if (session === "administrator") await account("agent-ci");
    await save.click();
    await expect(guide).toBeVisible();
    await shoot("setup-joined");
    await page.locator("[data-worker-done]").click();
    await shoot("list-of-many");
    // An ID that somebody else's worker has: another one comes first.
    workers.stored.push(storedWorker("build-box", "elsewhere", { name: "Build box", accountId: "agent-other" }));
    await register.click();
    await name.fill("Build box");
    await page.getByLabel(t("workers.id"), { exact: true }).fill("build-box");
    await choose("node:test");
    if (session === "administrator") await account("agent-ci");
    await save.click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await shoot("id-taken", false);
    await page.getByRole("button", { name: t("workers.exists.take"), exact: true }).click();
    await expect(guide).toBeVisible();
    await shoot("setup-taken");
    await page.locator("[data-worker-done]").click();
    archive(STOREFRONT);
    await page.reload();
    await expect(page.locator('[data-standing="archived"]').first()).toBeVisible();
    await shoot("archived");
    expect.soft(errors, "requests the fixture refused").toEqual([]);
  });
}

/** The pictures of README.md and the site, in the names and the size of `.github/assets/`. Copy them from there by hand. */
test("shows the README's pictures", { tag: "@shots" }, async ({ page }) => {
  const t = (key: TranslationKey) => translate("en", key);
  const shoot = async (name: string) => {
    await page.mouse.move(0, 0);
    await page.screenshot({ path: resolve("test-results/shots", `readme-${name}.png`), animations: "disabled" });
  };
  await page.setViewportSize({ width: 1440, height: 900 });
  await dress(page, "dark", "en");
  const { errors } = await mountWorld(page, "installation");
  await open(page, `?project=${WEB}`, t("dashboard.navWorktrees"));
  await shoot("dashboard");
  await open(page, `?view=tests&project=${WEB}`, t("dashboard.navTests"));
  await shoot("tests");
  const knowledge = `?view=knowledge&knowledgeProject=${STOREFRONT}`;
  await open(page, `${knowledge}&knowledgeTab=backlog&record=${TASK}`, t("knowledge.title"));
  await shoot("knowledge");
  await open(page, `${knowledge}&knowledgeTab=memory&record=${MEMORY}`, t("knowledge.title"));
  await page.getByText(t("knowledge.history"), { exact: true }).click();
  await page.getByText(t("knowledge.historyCompare"), { exact: true }).first().click();
  await settled(page);
  await shoot("memory");
  expect(errors, "requests the fixture refused").toEqual([]);
});

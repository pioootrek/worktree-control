import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { translate, type Locale, type TranslationKey } from "../../src/i18n/messages";
import { storageKey } from "../../src/lib/browser-storage";
import { quiet } from "./event-fixture";
import { executionId, scheduleId } from "./user-backup-fixture";
import { FAILED_RUN, MEMORY, mountWorld, STOREFRONT, TASK, WEB, type SessionName } from "./shots-world";

/**
 * Pictures of every view for a person to look at: both kinds of session, a wide and a narrow screen, both themes, and Polish once.
 * Run by `pnpm test:ui:shots` alone. Beside the pictures it checks only that no view is wider than the screen and that
 * the page asked for nothing the fixture refuses.
 */

const PASSES: readonly { width: number; theme: "light" | "dark"; locale: Locale; view?: string }[] = [
  { width: 1440, theme: "light", locale: "en" }, { width: 1440, theme: "dark", locale: "en" }, { width: 320, theme: "light", locale: "en" }, { width: 320, theme: "dark", locale: "en" },
  { width: 1440, theme: "light", locale: "pl" }, { width: 320, theme: "light", locale: "pl" },
  // The usual width of a phone, for the view with the most states.
  { width: 390, theme: "light", locale: "en", view: "exports" }, { width: 390, theme: "dark", locale: "en", view: "exports" },
];
const SESSIONS: readonly SessionName[] = ["installation", "maintainer"];

/** Every view in the sidebar's order, by the address that opens it. */
const VIEWS: readonly { name: string; search: string; title: TranslationKey; only?: SessionName }[] = [
  { name: "worktrees", search: `?project=${WEB}`, title: "dashboard.navWorktrees" },
  { name: "tests", search: `?view=tests&project=${WEB}`, title: "dashboard.navTests" },
  { name: "analysis", search: `?view=analysis&project=${WEB}`, title: "dashboard.navAnalysis" },
  { name: "resources", search: `?view=resources&project=${WEB}`, title: "dashboard.navResources" },
  { name: "logs", search: `?view=logs&project=${WEB}`, title: "project.logs" },
  { name: "configuration", search: `?view=configuration&project=${WEB}`, title: "dashboard.navConfiguration" },
  { name: "tasks", search: `?view=knowledge&knowledgeProject=${STOREFRONT}&knowledgeTab=backlog`, title: "knowledge.title" },
  { name: "discussions", search: `?view=knowledge&knowledgeProject=${STOREFRONT}&knowledgeTab=discussions`, title: "knowledge.title" },
  { name: "memory", search: `?view=knowledge&knowledgeProject=${STOREFRONT}&knowledgeTab=memory`, title: "knowledge.title" },
  { name: "vault", search: `?view=vault&project=${WEB}`, title: "dashboard.navVault" },
  { name: "exports", search: "?view=exports", title: "dashboard.navExports" },
  { name: "system", search: "?view=system", title: "layout.system" },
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

for (const session of SESSIONS) for (const { width, theme, locale, view } of PASSES) {
  const pass = `${session}-${width}-${theme}-${locale}`;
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

    for (const { name, search, title, only } of VIEWS) {
      if ((only && only !== session) || (view && view !== name)) continue;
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

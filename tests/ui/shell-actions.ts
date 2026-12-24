import { expect, type Page } from "@playwright/test";
import { translate, type Locale, type TranslationKey } from "../../src/i18n/messages";

/** The sidebar; a view may have a navigation of its own. */
export const mainNavigation = (page: Page, locale: Locale = "en") => page.getByRole("navigation", { name: translate(locale, "dashboard.navigation"), exact: true });
/** The outcome of the last operation. */
export const shellNotice = (page: Page) => page.locator("[data-shell-notice]");

export async function openView(page: Page, label: TranslationKey, locale: Locale = "en") {
  await mainNavigation(page, locale).getByRole("button", { name: translate(locale, label), exact: true }).click();
}

export async function openPreferences(page: Page, locale: Locale = "en") {
  await page.getByRole("button", { name: translate(locale, "layout.preferences"), exact: true }).click();
}

/** Changes the language and waits until the closed menu gave the focus back, which would otherwise take it from what comes next. */
export async function selectLanguage(page: Page, locale: Locale = "en") {
  await openPreferences(page, locale);
  await page.getByRole("menuitem", { name: translate(locale, "language.label"), exact: true }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("button", { name: translate(locale === "en" ? "pl" : "en", "layout.preferences"), exact: true })).toBeFocused();
}

/** The project shown in Knowledge; the control's own name also says what it chooses. */
export const knowledgeProject = (page: Page) => page.getByLabel(translate("en", "knowledge.project"), { exact: true }).locator("span").last();

/** Project management, from the project list or, without any project, from the empty page. */
export async function openProjectManagement(page: Page, locale: Locale = "en") {
  const manage = page.getByRole("button", { name: translate(locale, "project.manage"), exact: true });
  const switcher = page.getByRole("combobox", { name: translate(locale, "projectSwitcher.label") });
  await expect(switcher.or(manage).first()).toBeVisible();
  if (await switcher.count() > 0) await switcher.click();
  await manage.click();
  return page.getByRole("dialog", { name: translate(locale, "project.manage") });
}

/** The create form of project management. */
export async function openAddProject(page: Page, locale: Locale = "en") {
  const dialog = await openProjectManagement(page, locale);
  await dialog.getByRole("button", { name: translate(locale, "add.trigger"), exact: true }).click();
  await expect(dialog.getByRole("heading", { name: translate(locale, "add.trigger"), exact: true, level: 3 })).toBeFocused();
  return dialog;
}

/**
 * Opens what the System menu once listed, where it is now: project management in its dialog, accounts in their view and
 * the rest in the System view, where only the test queue's limit still opens a dialog.
 */
export async function openSystemDialog(page: Page, label: TranslationKey, locale: Locale = "en") {
  if (label === "project.manage") { await openProjectManagement(page, locale); return; }
  await openView(page, label === "accountAdmin.title" ? label : "layout.system", locale);
  if (label === "tests.openSettings") await page.getByRole("button", { name: translate(locale, label), exact: true }).click();
}

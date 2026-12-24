import { expect, test, type Page } from "@playwright/test";

import { translate, type TranslationKey } from "../../src/i18n/messages";
import { mountDashboard } from "./dashboard-fixture";

const t = (key: TranslationKey) => translate("en", key);
const palette = (page: Page) => page.getByRole("dialog", { name: t("commands.title"), exact: true });
const shortcutList = (page: Page) => page.getByRole("dialog", { name: t("shortcuts.title"), exact: true });
const input = (page: Page) => palette(page).getByRole("combobox");
/** Any control outside the palette, to see where focus returns. */
const origin = (page: Page) => page.getByRole("navigation").locator("a, button").first();

test("the palette opens by key and button, and returns focus when it closes", async ({ page }) => {
  const { errors } = await mountDashboard(page);
  await origin(page).focus();
  await page.keyboard.press("Control+k");
  await expect(input(page)).toBeFocused();
  await page.keyboard.press("Control+k");
  await expect(palette(page)).toBeHidden();
  await expect(origin(page)).toBeFocused();

  const button = page.getByRole("button", { name: t("commands.open"), exact: true });
  await button.click();
  await expect(input(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(palette(page)).toBeHidden();
  await expect(button).toBeFocused();
  expect(errors).toEqual([]);
});

test("a command that opens a dialog replaces the palette, and focus returns to where it was before", async ({ page }) => {
  const { errors } = await mountDashboard(page);
  await origin(page).focus();
  await page.keyboard.press("Control+k");
  await input(page).fill("keyboard");
  await expect(palette(page).getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(shortcutList(page)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(1);

  // The palette does not open over a dialog.
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await expect(shortcutList(page)).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(shortcutList(page)).toBeHidden();
  await expect(origin(page)).toBeFocused();

  // The command is now a recent one and comes first.
  await page.keyboard.press("Control+k");
  await expect(palette(page).getByRole("option").first()).toContainText(t("shortcuts.title"));
  await expect(palette(page).getByText(t("commands.group.recent"), { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test("a dialog opened by a shortcut returns focus as well", async ({ page }) => {
  await mountDashboard(page);
  await origin(page).focus();
  await page.keyboard.press("?");
  await expect(shortcutList(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(origin(page)).toBeFocused();
});

test("the search key focuses the view's search, and keys typed there stay text", async ({ page }) => {
  await mountDashboard(page);
  await origin(page).focus();
  await page.keyboard.press("/");
  const search = page.locator("[data-view-search]:visible").first();
  await expect(search).toBeFocused();
  await page.keyboard.type("?/");
  await expect(search).toHaveValue("?/");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("single-key shortcuts can be switched off, and the palette key stays", async ({ page }) => {
  await mountDashboard(page);
  await origin(page).focus();
  await page.keyboard.press("?");
  await shortcutList(page).getByRole("switch", { name: t("shortcuts.singleKeys") }).click();
  await page.keyboard.press("Escape");
  await expect(origin(page)).toBeFocused();
  await page.keyboard.press("?");
  await page.keyboard.press("Control+k");
  await expect(input(page)).toBeFocused();
  await expect(shortcutList(page)).toHaveCount(0);

  await input(page).fill("keyboard");
  await page.keyboard.press("Enter");
  await expect(shortcutList(page).getByRole("switch", { name: t("shortcuts.singleKeys") })).not.toBeChecked();
});

test("the palette fits a 320 px screen and says when nothing matches", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await mountDashboard(page);
  await page.keyboard.press("Control+k");
  await input(page).fill("zzzz");
  await expect(palette(page).getByRole("status")).toContainText("zzzz");
  const box = await palette(page).boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(320);
});

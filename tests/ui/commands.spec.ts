import { expect, test, type Page } from "@playwright/test";

import { translate, type TranslationKey } from "../../src/i18n/messages";
import { dashboardFixture, fixtureClaimId, fixtureRunId, mountDashboard, testRunFixture } from "./dashboard-fixture";
import { openView } from "./shell-actions";

const t = (key: TranslationKey) => translate("en", key);
const palette = (page: Page) => page.getByRole("dialog", { name: t("commands.title"), exact: true });
const shortcutList = (page: Page) => page.getByRole("dialog", { name: t("shortcuts.title"), exact: true });
const input = (page: Page) => palette(page).getByRole("combobox");
/** Opens the palette and chooses the one command `query` finds. */
async function choose(page: Page, query: string) {
  await page.keyboard.press("Control+k");
  await input(page).fill(query);
  await expect(palette(page).getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Enter");
}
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

/** A running server on a long branch, claimed by this tab, and a second tree. */
function busyProject() {
  const data = dashboardFixture();
  const [snapshot] = data.projects;
  const branch = "feature/checkout-redesign-with-saved-payment-methods";
  snapshot.worktrees[0].branch = branch;
  snapshot.worktrees.push({ ...snapshot.worktrees[0], path: "/fixture/alternate", branch: "feature/alternate" });
  Object.assign(snapshot.runtime, { phase: "running", worktreePath: "/fixture/web", startedAt: "2026-01-01T11:00:00.000Z" });
  const claims = { web: { relation: "own" as const, claimId: fixtureClaimId(5), worktreePath: "/fixture/web", expiresAt: "2099-01-01T12:15:00.000Z" } };
  return { data, branch, registry: { claims } };
}
const worktreeGroup = (page: Page, branch: string) =>
  palette(page).getByRole("group", { name: translate("en", "commands.groupTarget", { group: t("commands.group.worktree"), target: `Fixture Web · ${branch}` }), exact: true });

test("the palette names the current worktree once, and its copy commands need no scrolling at 320 px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const { data, branch, registry } = busyProject();
  const { errors } = await mountDashboard(page, data, { registry });
  await expect(page.locator('[data-registration-strip="web"] [data-claim="own"]')).toBeVisible();
  await page.keyboard.press("Control+k");
  const group = worktreeGroup(page, branch);
  const options = group.getByRole("option");
  const order = ["row.open", "row.restart", "row.stop", "copy.path", "copy.branch", "copy.url", "registration.renew", "project.release"] as const;
  await expect(options).toHaveCount(order.length);
  for (const [index, title] of order.entries()) await expect(options.nth(index)).toContainText(t(title));
  await expect(palette(page).getByText(branch)).toHaveCount(1);
  const list = (await palette(page).getByRole("listbox").boundingBox())!;
  const last = (await group.getByRole("option", { name: new RegExp(`^${t("copy.url")}`) }).boundingBox())!;
  expect(last.y + last.height).toBeLessThanOrEqual(list.y + list.height);
  // The branch still finds the commands that act on it.
  await input(page).fill("checkout-redesign restart");
  await expect(options).toHaveCount(1);
  await expect(options).toContainText(t("row.restart"));
  expect(errors).toEqual([]);
});

test("a command says where the server or the claim is when that is another worktree, and a recent one what it acts on", async ({ page }) => {
  const { data, branch, registry } = busyProject();
  await mountDashboard(page, data, { registry });
  await page.locator("[data-worktree-row]").filter({ hasText: "feature/alternate" }).focus();
  await page.keyboard.press("Control+k");
  const group = worktreeGroup(page, "feature/alternate");
  await expect(group.getByRole("option", { name: new RegExp(`^${t("row.switch")}`) })).toContainText(translate("en", "shell.command.serverOn", { branch }));
  await expect(group.getByRole("option", { name: new RegExp(`^${t("project.reserve")}`) })).toContainText(translate("en", "shell.command.claimOn", { branch }));
  await group.getByRole("option", { name: new RegExp(`^${t("copy.path")}`) }).click();
  await expect(palette(page)).toBeHidden();
  await page.keyboard.press("Control+k");
  const recent = palette(page).getByRole("group", { name: t("commands.group.recent"), exact: true }).getByRole("option", { name: new RegExp(`^${t("copy.path")}`) });
  await expect(recent).toContainText("Fixture Web · feature/alternate");
});

test("in Tests the palette opens the form and a result, and runs the last choice again", async ({ page }) => {
  const data = dashboardFixture();
  data.projects[0].testRuns = [1, 2].map(n => testRunFixture({ runId: fixtureRunId(n), presetId: `node:check-${n}` }));
  let gate: Promise<void> | null = null;
  const { errors, tests } = await mountDashboard(page, data, { operationApi: async (_request, operation) => { if (operation === "test_run.enqueue") await gate; return null; } });
  await openView(page, "dashboard.navTests");
  const enqueued = () => tests.calls.filter(({ operation }) => operation === "test_run.enqueue").map(({ body }) => body);
  const view = palette(page).getByRole("group", { name: t("commands.group.view") });

  // Nothing was queued in this session yet, so there is nothing to run again.
  await origin(page).focus();
  await page.keyboard.press("Control+k");
  await expect(view.getByRole("option")).toHaveText([t("tests.run"), t("tests.command.open")]);
  await view.getByRole("option", { name: t("tests.run"), exact: true }).click();
  const form = page.getByRole("dialog", { name: t("tests.run"), exact: true });
  await form.getByRole("button", { name: t("tests.run"), exact: true }).click();
  await expect(form).toBeHidden();
  await expect(origin(page)).toBeFocused();

  let answer: () => void = () => undefined;
  gate = new Promise<void>(resolve => { answer = resolve; });
  await choose(page, t("tests.runAgain"));
  await expect.poll(() => enqueued().length).toBe(2);
  expect(enqueued()[1]).toEqual(enqueued()[0]);
  // Until that is answered the command says why it does nothing, and queues no second run.
  await choose(page, t("tests.runAgain"));
  await expect(palette(page).getByRole("option")).toContainText(t("tests.command.sending"));
  answer();
  await expect(palette(page).getByRole("option")).not.toContainText(t("tests.command.sending"));
  expect(enqueued()).toHaveLength(2);
  await page.keyboard.press("Escape");
  // The next opening remembers what has the focus, which is given back a moment after the palette is gone.
  await expect(origin(page)).toBeFocused();

  await choose(page, t("tests.command.open").slice(0, -1));
  await palette(page).getByRole("option", { name: /^check-2/ }).click();
  await expect(page.getByRole("dialog", { name: "check-2", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(origin(page)).toBeFocused();
  expect(errors).toEqual([]);
});

test("in Analysis the palette compares the two selected runs", async ({ page }) => {
  const data = dashboardFixture();
  data.projects[0].testRuns = [1, 2].map(n => testRunFixture({ runId: fixtureRunId(n) }));
  const { errors } = await mountDashboard(page, data);
  await openView(page, "dashboard.navAnalysis");
  const runs = page.locator("[data-analysis-run]");
  await expect(runs).toHaveCount(2);

  // Until two are selected the command says what is missing and does nothing.
  await choose(page, t("analysis.palette.compare"));
  await expect(palette(page).getByRole("option")).toContainText(t("analysis.palette.selectTwo"));
  await page.keyboard.press("Escape");
  for (const index of [0, 1]) await runs.nth(index).getByRole("checkbox").check();
  await choose(page, t("analysis.palette.compare"));
  await expect(page.locator("[data-analysis-comparison]")).toBeVisible();
  expect(errors).toEqual([]);
});

test("a view's button and its search field show their keys while single keys work, outside their names", async ({ page }) => {
  await mountDashboard(page);
  const nav = page.getByRole("navigation").getByRole("button", { name: t("dashboard.navTests"), exact: true });
  const field = page.getByRole("searchbox", { name: t("project.searchWorktrees"), exact: true });
  const keys = page.locator("main kbd:visible").filter({ hasText: "/" });
  const tooltip = page.locator('[data-slot="tooltip-content"]');
  await nav.hover();
  await expect(tooltip.locator("kbd").first()).toBeVisible();
  await expect(tooltip.locator("kbd")).toHaveText(["G", "T"]);
  await expect(nav).toHaveAccessibleDescription("Shortcut: G then T");
  await expect(keys).toHaveCount(1);
  // The key gives way to what is typed.
  await field.focus();
  await expect(keys).toHaveCount(0);

  await origin(page).focus();
  await page.keyboard.press("?");
  await shortcutList(page).getByRole("switch", { name: t("shortcuts.singleKeys") }).click();
  await page.keyboard.press("Escape");
  await expect(keys).toHaveCount(0);
  await nav.hover();
  await expect(tooltip).toHaveCount(0);
});

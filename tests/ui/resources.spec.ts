import { expect, test } from "@playwright/test";
import { dashboardFixture, mountDashboard } from "./dashboard-fixture";
import { translate } from "../../src/i18n/messages";
import { selectLanguage } from "./shell-actions";
import { systemRefusal } from "./system-fixture";

function fixture() {
  const data = dashboardFixture();
  const snapshot = data.projects[0];
  const initial = snapshot.worktrees[0];
  snapshot.worktrees = Array.from({ length: 12 }, (_, index) => ({ ...initial, path: `/fixture/worktree-${index}`, branch: `feature-${index}` }));
  snapshot.storage = snapshot.worktrees.slice(0, 11).map((w, index) => ({ worktreePath: w.path, status: "available", totalBytes: (index + 1) * 1024 ** 3, nextBytes: index * 1024 ** 2, nextCacheBytes: 0, nodeModulesBytes: 0, otherBytes: 0, measuredAt: "2026-09-13T12:00:00Z", topDirectories: [{ name: "node_modules", bytes: 1000 }], history: [], error: null }));
  const second = structuredClone(snapshot);
  second.project.id = "api"; second.project.name = "Fixture API";
  second.worktrees = [snapshot.worktrees[0]];
  second.storage = [{ ...snapshot.storage[0], totalBytes: 20 * 1024 ** 3 }];
  data.projects.push(second);
  return data;
}

for (const width of [390, 1440]) {
  test(`resources aggregate, sort, filter and paginate at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const data = fixture();
    const { requests, errors } = await mountDashboard(page, data);
    await page.getByRole("combobox", { name: /Choose project/ }).click();
    await page.getByRole("option", { name: /All projects/ }).click();
    // With "All projects" only Worktrees reads the trees.
    await expect(page.locator("[data-worktree-group]")).toHaveCount(2);
    if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await page.getByRole("navigation").getByRole("button", { name: "Resources", exact: true }).click();
    const screen = page.locator("[data-resources-dashboard]");
    const verdict = screen.locator("[data-resource-metrics]");
    await expect(verdict).toContainText("No server is running. The measured worktrees take 86.0 GiB, of which 55.0 MiB is .next directories.");
    await expect(verdict).toContainText("Measured 12 of 13 worktrees");
    const panel = screen.getByRole("tabpanel");
    await expect(panel.locator("tbody tr")).toHaveCount(10);
    await expect(panel.locator("tbody tr").first()).toContainText("Fixture API");
    await expect(panel.locator("tbody tr").first()).toContainText("20.0 GiB");
    await expect(panel.locator("tbody tr").first().getByRole("button", { name: /Resources:/ })).toBeVisible();
    const pagination = screen.getByRole("navigation", { name: "Resource pages" });
    await pagination.getByRole("button", { name: "Next", exact: true }).click();
    await expect(panel.locator("tbody tr")).toHaveCount(3);
    await screen.getByRole("searchbox", { name: "Search resources" }).fill("worktree-11");
    await expect(panel.locator("tbody tr")).toHaveCount(1);
    await expect(panel).toContainText("Not measured");
    await expect(pagination).toHaveCount(0);
    await screen.getByRole("searchbox").fill("no such worktree");
    await expect(panel).toContainText("No resources match these filters.");
    await panel.getByRole("button", { name: "Clear filters", exact: true }).click();
    await expect(panel.locator("tbody tr")).toHaveCount(10);
    await screen.getByRole("combobox", { name: "Sort by", exact: true }).click();
    await page.getByRole("option", { name: "Largest .next", exact: true }).click();
    await expect(panel.locator("tbody tr").first()).toContainText("feature-10");
    await screen.getByRole("tab", { name: /^Servers/ }).click();
    await expect(panel.locator("tbody tr")).toHaveCount(2);
    await expect(panel).toContainText("Stopped");
    await screen.getByRole("tab", { name: /^Storage/ }).click();
    await expect(screen.getByRole("button", { name: "Start", exact: true })).toHaveCount(0);
    await expect(screen.getByRole("combobox", { name: "Worktree", exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: test.info().outputPath("resources.png"), fullPage: true, animations: "disabled" });
    if (width === 390) {
      await selectLanguage(page);
      await expect(screen.getByRole("tab", { name: /^Dysk/ })).toBeVisible();
      await expect(screen.getByRole("searchbox", { name: "Szukaj zasobów" })).toBeVisible();
    }
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("resource details keep cleanup on the chosen project and block active worktrees", async ({ page }) => {
  const data = fixture();
  data.projects[0].runtime.phase = "running";
  data.projects[0].runtime.worktreePath = "/fixture/worktree-0";
  const { errors, system } = await mountDashboard(page, data);
  system.override = call => call.operation === "storage.refresh" ? systemRefusal("unavailable", 503, "database_unavailable") : null;
  const deletions = () => system.calls.filter(call => call.operation === "storage.cache_delete");
  await page.getByRole("combobox", { name: /Choose project/ }).click();
  await page.getByRole("option", { name: /All projects/ }).click();
  // With "All projects" only Worktrees reads the trees.
  await expect(page.locator("[data-worktree-group]")).toHaveCount(2);
  await page.getByRole("navigation").getByRole("button", { name: "Resources", exact: true }).click();
  const screen = page.locator("[data-resources-dashboard]");
  await screen.getByRole("searchbox").fill("worktree-0");
  await screen.getByRole("button", { name: "Resources: Fixture Web · feature-0", exact: true }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByRole("button", { name: "Delete .next", exact: true })).toBeDisabled();
  await expect(drawer).toContainText("Stop this worktree's server before deleting .next.");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  const target = screen.getByRole("button", { name: "Resources: Fixture API · feature-0", exact: true });
  await target.click();
  await drawer.getByRole("button", { name: "Refresh measurement", exact: true }).click();
  await expect(drawer.getByRole("alert")).toContainText(translate("en", "projectManage.failure.retryable"));
  await drawer.getByRole("button", { name: "Delete .next", exact: true }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.locator("[data-delete-target]")).toHaveText("/fixture/worktree-0/.next");
  await expect(confirm).toContainText("Fixture API");
  // What it wins back and what it costs, before the decision.
  await expect(confirm.locator("[data-delete-effect]")).toContainText("Frees about 0 B");
  await expect(confirm.locator("[data-delete-effect]")).toContainText(translate("en", "storage.deleteCost"));
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(deletions()).toEqual([]);
  await drawer.getByRole("button", { name: "Delete .next", exact: true }).click();
  await confirm.getByRole("button", { name: "Delete .next", exact: true }).click();
  await expect(confirm).toBeHidden();
  expect(deletions().map(({ body }) => body)).toEqual([{ registrationId: "api", expectedMappingVersion: 1, worktreePath: "/fixture/worktree-0", cache: "next" }]);
  await page.screenshot({ path: test.info().outputPath("resource-details.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(target).toBeFocused();
  expect(errors).toEqual([]);
});

test("a single storage sample shows its values and a visible chart point", async ({ page }) => {
  const data = fixture();
  data.projects[0].storage[0].history = [{ measuredAt: "2026-09-13T12:00:00Z", totalBytes: 1024 ** 3, nextBytes: 256 * 1024 ** 2, nextCacheBytes: 0, nodeModulesBytes: 0 }];
  await mountDashboard(page, data);
  await page.getByRole("combobox", { name: /Choose project/ }).click();
  await page.getByRole("option", { name: /Fixture Web/ }).click();
  await page.getByRole("navigation").getByRole("button", { name: "Resources" }).click();
  await page.getByRole("searchbox", { name: "Search resources" }).fill("worktree-0");
  await page.getByRole("button", { name: "Resources: Fixture Web · feature-0" }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer).toContainText("First measurement; the trend will appear after another sample.");
  await expect(drawer.locator("svg[role=img] [data-chart-point]")).toHaveCount(2);
  await expect(drawer.locator(".sr-only li")).toContainText("Total 1.0 GiB, .next 256 MiB");
  // The point keeps its shape although the chart stretches to its box.
  await expect(drawer.locator("svg[role=img] circle")).toHaveCount(0);
  await expect(drawer.locator("[data-chart-point]").first()).toHaveCSS("vector-effect", "non-scaling-stroke");
});

test("a server over its memory threshold is the first thing the page says", async ({ page }) => {
  const data = fixture();
  Object.assign(data.projects[0].runtime, { phase: "running", worktreePath: "/fixture/worktree-0", startedAt: "2026-09-13T12:00:00.000Z" });
  data.projects[0].runtime.resources = {
    status: "available", currentRssBytes: 3 * 1024 ** 3, peakRssBytes: 3 * 1024 ** 3, cpuPercent: 250, processCount: 4,
    sampledAt: "2026-09-13T12:00:00.000Z", sampleAgeSeconds: 2, warningThresholdBytes: 2 * 1024 ** 3, history: [],
  };
  await mountDashboard(page, data);
  await page.getByRole("combobox", { name: /Choose project/ }).click();
  await page.getByRole("option", { name: /Fixture Web/ }).click();
  await page.getByRole("navigation").getByRole("button", { name: "Resources", exact: true }).click();
  const screen = page.locator("[data-resources-dashboard]");
  await expect(screen.locator("[data-resource-metrics]")).toContainText("Fixture Web uses 3.0 GiB of memory, over its 2.0 GiB threshold. Active servers: 1.");
  await screen.getByRole("tab", { name: /^Servers/ }).click();
  await screen.getByRole("button", { name: "Resources: Fixture Web", exact: true }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer).toContainText("RAM usage exceeded the 2.0 GiB warning threshold.");
  await expect(drawer).toContainText("250%");
  await expect(drawer.getByRole("button", { name: "Copy path", exact: true })).toHaveCount(1);
});

test("arrows, j and k move between the rows of storage and servers, and Enter opens the one with the focus", async ({ page }) => {
  const { errors } = await mountDashboard(page, fixture());
  await page.getByRole("combobox", { name: /Choose project/ }).click();
  await page.getByRole("option", { name: /Fixture Web/ }).click();
  await page.getByRole("navigation").getByRole("button", { name: "Resources", exact: true }).click();
  const rows = page.locator("[data-resources-dashboard]").getByRole("tabpanel").locator("tbody").getByRole("button");
  await expect(rows).toHaveCount(10);
  await rows.first().focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("j");
  await expect(rows.nth(2)).toBeFocused();
  await page.keyboard.press("k");
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(rows.nth(1)).toBeFocused();
  expect(errors).toEqual([]);
});

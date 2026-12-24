import { expect, test } from "@playwright/test";
import { dashboardFixture, emitChange, mountDashboard } from "./dashboard-fixture";
import { openSection } from "./detail-focus-support";

for (const width of [390, 1440]) {
  test(`resource details return focus after Escape and a breakpoint change from ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const data = dashboardFixture();
    data.projects[0].storage = [{ worktreePath: "/fixture/web", status: "available", totalBytes: 1024, nextBytes: 0, nextCacheBytes: 0, nodeModulesBytes: 0, otherBytes: 1024, measuredAt: "2026-01-01T12:00:00.000Z", topDirectories: [], history: [], error: null }];
    await mountDashboard(page, data);
    await openSection(page, "Resources", width);
    const screen = page.locator("[data-resources-dashboard]");
    const details = screen.getByRole("button", { name: "Resources: Fixture Web · main", exact: true });
    await details.click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(details).toBeFocused();

    await details.click();
    await expect(drawer).toBeVisible();
    await page.setViewportSize({ width: width === 390 ? 1440 : 390, height: 900 });
    const survivingDetails = screen.getByRole("button", { name: "Resources: Fixture Web · main", exact: true });
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(drawer).toBeHidden();
    await expect(survivingDetails).toBeFocused();
  });
}

test("resource detail falls back to search when a refresh removes its worktree", async ({ page }) => {
  const data = dashboardFixture();
  data.projects[0].storage = [{ worktreePath: "/fixture/web", status: "available", totalBytes: 1024, nextBytes: 0, nextCacheBytes: 0, nodeModulesBytes: 0, otherBytes: 1024, measuredAt: "2026-01-01T12:00:00.000Z", topDirectories: [], history: [], error: null }];
  await page.clock.install();
  await mountDashboard(page, data);
  await openSection(page, "Resources", 1440);
  const screen = page.locator("[data-resources-dashboard]");
  await screen.getByRole("button", { name: "Resources: Fixture Web · main", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  // An event may start one scan of the trees a minute.
  await page.clock.fastForward(60_000);
  data.projects[0].worktrees = [];
  data.projects[0].storage = [];
  await emitChange(page, ["topology"], ["web"]);
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(screen.getByRole("searchbox", { name: "Search resources" })).toBeFocused();
});

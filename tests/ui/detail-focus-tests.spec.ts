import { expect, test } from "@playwright/test";
import { dashboardFixture, emitChange, fixtureRunId, fixtureRunTime, mountDashboard, testRunFixture } from "./dashboard-fixture";
import { openSection } from "./detail-focus-support";

// The sheet focuses its first control on opening: the button that reads the output, which stays enabled while it reads.

test("mobile test details own Escape immediately after receiving focus", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  let escapePressed = false;
  await page.exposeFunction("recordDetailEscape", () => { escapePressed = true; });
  await page.addInitScript(() => {
    const recordEscape = (window as unknown as { recordDetailEscape: () => Promise<void> }).recordDetailEscape;
    const onFocus = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.textContent?.trim() !== "Show output"
        || !target.closest('[role="dialog"][data-slot="sheet-content"]')) return;
      document.removeEventListener("focusin", onFocus, true);
      target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      void recordEscape();
    };
    document.addEventListener("focusin", onFocus, true);
  });
  const data = dashboardFixture();
  data.projects[0].testRuns = [testRunFixture()];
  await mountDashboard(page, data);
  await openSection(page, "Tests", 390);
  const details = page.locator("[data-tests-dashboard]").getByRole("button", { name: "Result: test · main", exact: true });
  await details.focus();
  await page.keyboard.press("Enter");
  // Deliver Escape synchronously at autofocus, before browser/driver latency or
  // visibility polling can hide the navigation/detail layer handoff race.
  await expect.poll(() => escapePressed).toBe(true);
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(details).toBeFocused();
});

for (const width of [390, 1440]) {
  test(`test details return focus after Escape and a breakpoint change from ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const data = dashboardFixture();
    data.projects[0].testRuns = [testRunFixture()];
    await mountDashboard(page, data);
    await openSection(page, "Tests", width);
    const screen = page.locator("[data-tests-dashboard]");
    const details = screen.getByRole("button", { name: "Result: test · main", exact: true });
    if (width === 390) {
      await details.focus();
      await page.keyboard.press("Enter");
    } else {
      await details.click();
    }
    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    if (width === 390) await expect(drawer.getByRole("button", { name: "Show output", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(details).toBeFocused();

    await details.click();
    await expect(drawer).toBeVisible();
    await page.setViewportSize({ width: width === 390 ? 1440 : 390, height: 900 });
    const survivingDetails = screen.getByRole("button", { name: "Result: test · main", exact: true });
    await drawer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(drawer).toBeHidden();
    await expect(survivingDetails).toBeFocused();
  });
}

test("test detail stays when a refresh removes its result, says so, and closes to the search", async ({ page }) => {
  const data = dashboardFixture();
  data.projects[0].testRuns = [testRunFixture()];
  await mountDashboard(page, data);
  await openSection(page, "Tests", 1440);
  const screen = page.locator("[data-tests-dashboard]");
  await screen.getByRole("button", { name: "Result: test · main", exact: true }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  data.projects[0].testRuns = [];
  await emitChange(page, ["tests"], ["web"]);
  await expect(drawer).toContainText("No longer listed");
  await expect(screen.locator("[data-test-result]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(screen.getByRole("searchbox", { name: "Search runs" })).toBeFocused();
});

test("test result actions remain visible with the expanded sidebar at 1366px", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 650 });
  const data = dashboardFixture();
  data.projects[0].project.name = "AUDYT: Portal klienta";
  data.projects[0].testRuns = [testRunFixture({ presetId: "node:test:hold" })];
  await mountDashboard(page, data);
  await page.getByRole("combobox", { name: /Choose project/ }).click();
  await page.getByRole("option", { name: /All projects/ }).click();
  // With "All projects" only Worktrees reads the trees, which name the runs' branches.
  await expect(page.locator("[data-worktree-row]").first()).toBeVisible();
  await openSection(page, "Tests", 1366);
  const screen = page.locator("[data-tests-dashboard]");
  const details = screen.locator("[data-test-result]").getByRole("button", { name: "Result: test:hold · main" });
  await expect(details).toBeVisible();
  const bounds = await details.boundingBox();
  const panelBounds = await screen.boundingBox();
  expect(bounds).not.toBeNull();
  expect(panelBounds).not.toBeNull();
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(panelBounds!.x + panelBounds!.width);
  await details.click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("focus reveals the same test result when its desktop button moves offscreen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 320 });
  const data = dashboardFixture();
  data.projects[0].testRuns = Array.from({ length: 8 }, (_, index) => testRunFixture({
    runId: fixtureRunId(index + 1), presetId: index === 7 ? "node:target" : `node:test-${index}`,
    queuedAt: fixtureRunTime(-index * 60_000),
  }));
  await mountDashboard(page, data);
  await openSection(page, "Tests", 390);
  const screen = page.locator("[data-tests-dashboard]");
  const mobileDetails = screen.getByRole("button", { name: "Result: target · main", exact: true });
  await mobileDetails.focus();
  await page.keyboard.press("Enter");
  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("button", { name: "Show output", exact: true })).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 320 });
  await page.evaluate(() => window.scrollTo(0, 0));
  const backgroundDetails = screen.locator("tbody tr").filter({ hasText: "target" }).locator("button[data-detail-identity]");
  const before = await backgroundDetails.boundingBox();
  expect(before).not.toBeNull();
  expect(before!.y).toBeGreaterThan(320);
  await drawer.getByRole("button", { name: "Close", exact: true }).click();
  await expect(drawer).toBeHidden();
  const desktopDetails = screen.getByRole("button", { name: "Result: target · main", exact: true });
  await expect(desktopDetails).toBeFocused();
  const after = await desktopDetails.boundingBox();
  expect(after).not.toBeNull();
  expect(after!.y).toBeGreaterThanOrEqual(0);
  expect(after!.y + after!.height).toBeLessThanOrEqual(320);
});

test("active run opened from History returns focus to History after a breakpoint change", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const data = dashboardFixture();
  data.projects[0].testRuns = [testRunFixture({ phase: "running", presetId: "node:hold", finishedAt: null, processOutcome: null, exitCode: null, queuePosition: 1 })];
  await mountDashboard(page, data);
  await openSection(page, "Tests", 390);
  const screen = page.locator("[data-tests-dashboard]");
  await screen.getByRole("tab", { name: "History", exact: true }).click();
  const sameRun = screen.getByRole("button", { name: "Result: hold · main", exact: true });
  const historyDetails = screen.getByRole("tabpanel").getByRole("button", { name: "Result: hold · main", exact: true });
  await expect(sameRun).toHaveCount(2);
  await historyDetails.focus();
  await page.keyboard.press("Enter");
  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("button", { name: "Show output", exact: true })).toBeFocused();
  await page.setViewportSize({ width: 1440, height: 900 });
  await drawer.getByRole("button", { name: "Close", exact: true }).click();
  await expect(drawer).toBeHidden();
  await expect(sameRun).toHaveCount(2);
  await expect(historyDetails).toBeFocused();
  await expect(sameRun.first()).not.toBeFocused();
});

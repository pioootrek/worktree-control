import { expect, test } from "@playwright/test";

import { startControllerFixture } from "../support/controller-fixture";
import { openTestQueue, openView, selectDashboardProject, signInToDashboard } from "../support/dashboard-actions";

test("the real dashboard configures, queues, cancels, and retains managed test results", async ({ page }) => {
  const fixture = await startControllerFixture(2);
  try {
    const [a] = fixture.projects;
    await signInToDashboard(page, fixture);
    await (await openTestQueue(page)).click();
    const settings = page.getByRole("dialog");
    await settings.getByLabel("Maximum parallel tests").fill("1");
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await expect(settings).toBeHidden();

    const screen = page.locator("[data-tests-dashboard]");
    const launch = async (preset: string) => {
      await screen.getByRole("button", { name: "Run test", exact: true }).click();
      // An open list of the form is a dialog of its own. A choice's name carries its value: "Worktree main · abcdef1".
      const form = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Run test", exact: true }) });
      await form.getByRole("combobox", { name: /^Worktree/ }).click();
      await page.getByRole("option", { name: /^main ·/ }).click();
      await form.getByRole("combobox", { name: /^Test preset/ }).click();
      await page.getByRole("option", { name: new RegExp(`^${preset} · node`) }).click();
      await form.getByRole("button", { name: "Run test", exact: true }).click();
      await expect(form).toBeHidden();
    };
    const openHistory = () => screen.getByRole("tab", { name: "History", exact: true }).click();
    // The System view is of no project, so its header offers no choice of one.
    await openView(page, "dashboard.navTests");
    await selectDashboardProject(page, "project-a");
    await launch("test:hold");
    await expect(screen.locator("tbody tr").filter({ hasText: "test:hold" }).first()).toContainText("Running");
    await expect(await openTestQueue(page)).toContainText("1/1");
    await openView(page, "dashboard.navTests");

    await selectDashboardProject(page, "project-b");
    await launch("test:hold");
    // The list carries no queue position; the run's live status does.
    await screen.getByRole("button", { name: "Result: test:hold · main", exact: true }).first().click();
    const status = page.locator("[data-test-run-status]");
    await expect(status).toContainText("Queue position1");
    await page.keyboard.press("Escape");
    await expect(status).toHaveCount(0);
    await expect(await openTestQueue(page)).toContainText("+1");
    await openView(page, "dashboard.navTests");
    // The active card and the list may both offer the control for the one queued run.
    const cancel = screen.getByRole("button", { name: "Cancel run: test:hold · main", exact: true });
    await cancel.first().click();
    await expect(cancel).toHaveCount(0);
    await openHistory();
    await expect(screen.getByRole("tabpanel").locator("tbody tr").filter({ hasText: "test:hold" })).toContainText("Cancelled");

    await fixture.releaseTestGate(a!);
    // Another project's results start on the newest of each preset.
    await selectDashboardProject(page, "project-a");
    await openHistory();
    const hold = screen.getByRole("tabpanel").locator("tbody tr").filter({ hasText: "test:hold" });
    await expect(hold).toContainText("Passed", { timeout: 15_000 });
    await hold.getByRole("button", { name: "Result: test:hold · main", exact: true }).click();
    const details = page.getByRole("dialog");
    await details.getByRole("button", { name: "Show output", exact: true }).click();
    await expect(details.locator("[data-test-output]")).toContainText("verification project-a:main hold");
    await expect(details).toContainText("Source matched at observation points");
    await page.keyboard.press("Escape");
    await expect(await openTestQueue(page)).toContainText("0/1");
    await openView(page, "dashboard.navTests");

    await launch("test:fail");
    await openHistory();
    const failed = screen.getByRole("tabpanel").locator("tbody tr").filter({ hasText: "test:fail" });
    await expect(failed).toContainText("Failed");
    await failed.getByRole("button", { name: "Result: test:fail · main", exact: true }).click();
    await expect(status).toContainText("Exit code9");
    await expect(status).toContainText("The run ended with an error; see its output.");
  } finally {
    await page.close();
    await fixture.close();
  }
});

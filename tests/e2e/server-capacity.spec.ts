import { expect, test } from "@playwright/test";
import { endpointIdentity, endpointUnavailable, startControllerFixture } from "../support/controller-fixture";
import { dashboardWorktreeRow, openDashboardSystemDialog, selectDashboardProject } from "../support/dashboard-actions";

test("the real dashboard enforces, reuses, and lowers server capacity", async ({ page }) => {
  const fixture = await startControllerFixture(3);
  const mainRow = (name: string) => dashboardWorktreeRow(page, name, "main");
  const startProject = async (name: string) => {
    await selectDashboardProject(page, name);
    await mainRow(name).getByRole("button", { name: "Start", exact: true }).click();
  };
  try {
    const [a, b, c] = fixture.projects;
    await page.goto(fixture.accessUrl);

    await openDashboardSystemDialog(page, "Open server capacity");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("switch", { name: "Enable limit" }).click();
    await dialog.getByLabel("Maximum servers").fill("2");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();

    await startProject("project-a");
    await startProject("project-b");
    const before = await Promise.all([endpointIdentity(a!), endpointIdentity(b!)]);
    await page.getByRole("button", { name: "System", exact: true }).click();
    await expect(page.getByRole("menuitem").filter({ hasText: "Open server capacity" })).toContainText("2/2");
    await page.keyboard.press("Escape");
    await expect(page.getByText("project-b: start completed.", { exact: true })).toBeVisible();

    // The dashboard's runtime.start on /api/operations (D3-5): no free slot is busy/capacity_exhausted, nothing begun.
    // The answer is copied inside the page: Chromium's DevTools buffer can lose a body the page has already read.
    const rejected = page.evaluate((projectId) => new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const send = window.fetch;
      window.fetch = async (input, init) => {
        const response = await send(input, init);
        if (String(input).endsWith("/api/operations/runtime.start") && String(init?.body ?? "").includes(projectId)) {
          window.fetch = send;
          response.clone().json().then((body: unknown) => resolve({ status: response.status, body }), reject);
        }
        return response;
      };
    }), c!.id);
    await startProject("project-c");
    const refusal = await rejected;
    expect(refusal.status).toBe(503);
    expect(refusal.body).toMatchObject({ error: { category: "busy", reason: "capacity_exhausted" } });
    // The refusal is explained in the dashboard's fixed text for `capacity_exhausted`, not with the controller's own words.
    await expect(page.getByRole("alert").filter({ hasText: "There is no room for another server." })).toBeVisible();
    await endpointUnavailable(c!);
    expect(await Promise.all([endpointIdentity(a!), endpointIdentity(b!)])).toEqual(before);

    await selectDashboardProject(page, "project-a");
    await mainRow("project-a").getByRole("button", { name: "Actions for main in project-a", exact: true }).click();
    // Stopping the dashboard's own server asks for no confirmation (only a forced stop does): the menu item acts at once.
    await page.getByRole("menuitem", { name: "Stop", exact: true }).click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await endpointUnavailable(a!);
    await page.getByRole("button", { name: "System", exact: true }).click();
    await expect(page.getByRole("menuitem").filter({ hasText: "Open server capacity" })).toContainText("1/2");
    await page.keyboard.press("Escape");
    await startProject("project-c");
    await endpointIdentity(c!);

    await openDashboardSystemDialog(page, "Open server capacity");
    await dialog.getByLabel("Maximum servers").fill("1");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("button", { name: "System", exact: true }).click();
    await expect(page.getByRole("menuitem").filter({ hasText: "Open server capacity" })).toContainText("2/1");
    await page.keyboard.press("Escape");
    await selectDashboardProject(page, "project-b");
    await expect(mainRow("project-b").getByRole("button", { name: "Open", exact: true })).toBeVisible();
    await selectDashboardProject(page, "project-c");
    await expect(mainRow("project-c").getByRole("button", { name: "Open", exact: true })).toBeVisible();
    expect(await endpointIdentity(b!)).toEqual(before[1]);
  } finally {
    await page.close();
    await fixture.close();
  }
});

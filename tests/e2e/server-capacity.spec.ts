import { expect, test } from "@playwright/test";
import { endpointIdentity, endpointUnavailable, startControllerFixture } from "../support/controller-fixture";
import { dashboardWorktreeRow, openServerCapacity, openView, selectDashboardProject, signInToDashboard } from "../support/dashboard-actions";

test("the real dashboard enforces, reuses, and lowers server capacity", async ({ page }) => {
  const fixture = await startControllerFixture(3);
  const mainRow = (name: string) => dashboardWorktreeRow(page, name, "main");
  const showProject = async (name: string) => {
    await openView(page, "dashboard.navWorktrees");
    await selectDashboardProject(page, name);
  };
  const startProject = async (name: string) => {
    await showProject(name);
    await mainRow(name).getByRole("button", { name: "Start", exact: true }).click();
  };
  try {
    const [a, b, c] = fixture.projects;
    await signInToDashboard(page, fixture);

    const { capacity, usage } = await openServerCapacity(page);
    await capacity.getByRole("switch", { name: "Enable limit" }).click();
    await capacity.getByLabel("Maximum servers").fill("2");
    await capacity.getByRole("button", { name: "Save", exact: true }).click();
    await expect(usage).toContainText("Slots in use: 0 / 2");

    await startProject("project-a");
    await startProject("project-b");
    const before = await Promise.all([endpointIdentity(a!), endpointIdentity(b!)]);
    await expect(page.getByText("project-b: start completed.", { exact: true })).toBeVisible();
    await expect((await openServerCapacity(page)).usage).toContainText("Slots in use: 2 / 2");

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

    await showProject("project-a");
    await mainRow("project-a").getByRole("button", { name: "Actions for main in project-a", exact: true }).click();
    // Every stop asks first, also of the dashboard's own server.
    await page.getByRole("menuitem", { name: "Stop", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Stop", exact: true }).click();
    await endpointUnavailable(a!);
    await expect((await openServerCapacity(page)).usage).toContainText("Slots in use: 1 / 2");
    await startProject("project-c");
    await endpointIdentity(c!);
    // The start has answered, so its notice cannot replace the one of the saved limit below.
    await expect(page.getByText("project-c: start completed.", { exact: true })).toBeVisible();

    await openServerCapacity(page);
    // The list of holders above the form is complete before the form is used, so nothing moves under the click.
    await expect(usage).toContainText(/Slots in use: 2 \/ 2.*project-c\s*Ready/);
    await capacity.getByLabel("Maximum servers").fill("1");
    await capacity.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Capacity settings saved.", { exact: true })).toBeVisible();
    await expect(usage).toContainText("Slots in use: 2 / 1");
    await showProject("project-b");
    await expect(mainRow("project-b").getByRole("button", { name: "Open", exact: true })).toBeVisible();
    await showProject("project-c");
    await expect(mainRow("project-c").getByRole("button", { name: "Open", exact: true })).toBeVisible();
    expect(await endpointIdentity(b!)).toEqual(before[1]);
  } finally {
    await page.close();
    await fixture.close();
  }
});

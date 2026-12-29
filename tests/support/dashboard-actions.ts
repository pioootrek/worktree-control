import { expect, type Page } from "@playwright/test";
import { openView } from "../ui/shell-actions";
import type { ControllerFixture } from "./controller-fixture";

export { openView };

/** Opens the fixture's dashboard and signs in with its installation token, typed into the form. */
export async function signInToDashboard(page: Page, fixture: Pick<ControllerFixture, "accessUrl" | "installationToken">) {
  await page.goto(fixture.accessUrl);
  const token = page.locator("#access-token");
  await token.fill(fixture.installationToken);
  await token.press("Enter");
  await expect(token).toBeHidden();
}

/** Chooses the project in the header; the open view stays and shows it. */
export async function selectDashboardProject(page: Page, projectName: string) {
  const switcher = page.getByRole("combobox", { name: /^Choose project/ });
  await switcher.click();
  await page.getByPlaceholder("Search…").fill(projectName);
  await page.getByRole("option", { name: new RegExp(`^${projectName}`) }).click();
  await expect(switcher).toContainText(projectName);
}

export function dashboardWorktreeRow(page: Page, projectName: string, branch: string) {
  return page.locator("[data-worktree-row]").filter({
    has: page.getByRole("button", { name: `Actions for ${branch} in ${projectName}`, exact: true }),
  });
}

/** Opens the System view and returns its server limit: the form and the slots in use. */
export async function openServerCapacity(page: Page) {
  await openView(page, "layout.system");
  const capacity = page.locator("[data-system-capacity]");
  return { capacity, usage: capacity.locator("[data-capacity-usage]") };
}

/** Opens the System view and returns the button that shows the test queue's use and opens its limit. */
export async function openTestQueue(page: Page) {
  await openView(page, "layout.system");
  return page.getByRole("button", { name: "Open test queue settings", exact: true });
}

import { expect, type Page } from "@playwright/test";
import { openView } from "../ui/shell-actions";

export { openView };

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

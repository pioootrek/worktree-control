import { expect, test, type Page } from "@playwright/test";
import { storageKey } from "../../src/lib/browser-storage";
import { FIXTURE_PROJECT_ID, fixtureRegistration, mountAccount } from "./account-fixture";
import { chooseRegistration, en, project, refreshList } from "./account-projects-support";
import { signOut } from "./account-support";
import { dashboardFixture, mountDashboard } from "./dashboard-fixture";
import { quiet } from "./event-fixture";
import { mainNavigation, openView } from "./shell-actions";

const switcher = (page: Page) => page.getByRole("combobox", { name: en("projectSwitcher.label") });
const notFound = (page: Page) => page.locator("[data-project-not-found]");
const addressed = (page: Page) => new URL(page.url()).searchParams.get("project");
const stored = (page: Page) => page.evaluate(() => [localStorage.length, sessionStorage.length]);
const SIGN_IN = "Account sign-in";

function twoProjects() {
  const data = dashboardFixture();
  const second = structuredClone(data.projects[0]!);
  Object.assign(second.project, { id: "worker", name: "Fixture Worker", repositoryPath: "/fixture/worker" });
  data.projects.push(second);
  return data;
}

test("the address names the chosen project, and Back and a reload bring it back", async ({ page }) => {
  const { errors } = await mountDashboard(page, twoProjects());
  await expect(switcher(page)).toContainText("Fixture Web");
  expect(addressed(page)).toBeNull();

  await chooseRegistration(page, "Fixture Worker");
  await expect(switcher(page)).toContainText("Fixture Worker");
  expect(addressed(page)).toBe("worker");
  // The first project was never chosen: Back shows it all the same.
  await page.goBack();
  await expect(switcher(page)).toContainText("Fixture Web");
  await page.goForward();
  await expect(switcher(page)).toContainText("Fixture Worker");

  await openView(page, "dashboard.navResources");
  expect(addressed(page)).toBe("worker");
  await chooseRegistration(page, en("projectSwitcher.all"));
  expect(addressed(page)).toBe("*");
  await page.goBack();
  await expect(switcher(page)).toContainText("Fixture Worker");

  // Views that are not about one registration keep their own parameters alone, and lose no choice.
  await openView(page, "layout.system");
  expect(new URL(page.url()).search).toBe("?view=system");
  await openView(page, "project.logs");
  await expect(switcher(page)).toContainText("Fixture Worker");
  await page.reload();
  await expect(switcher(page)).toContainText("Fixture Worker");
  expect(errors).toEqual([]);
});

test("a link opens the project it names and leaves the remembered choice alone", async ({ page }) => {
  const { errors } = await mountDashboard(page, twoProjects());
  await chooseRegistration(page, "Fixture Web");
  await page.goto("http://switcher.test/?view=logs&project=worker");
  await expect(switcher(page)).toContainText("Fixture Worker");
  await expect(mainNavigation(page).getByRole("button", { name: en("project.logs"), exact: true })).toHaveAttribute("aria-current", "page");
  await expect(notFound(page)).toHaveCount(0);
  expect(await page.evaluate(key => localStorage.getItem(key), storageKey("project-selection"))).toBe(JSON.stringify({ version: 1, projectId: "web" }));
  expect(errors).toEqual([]);
});

test("a link to an unknown project shows the remembered one, says so without a name and asks the controller nothing about it", async ({ page }) => {
  const { errors, requests, operations, scans, configuration, tests } = await mountDashboard(page, twoProjects());
  await chooseRegistration(page, "Fixture Worker");
  await page.goto("http://switcher.test/?project=secret-name");
  await expect(switcher(page)).toContainText("Fixture Worker");
  await expect(notFound(page)).toHaveText(en("shell.projectNotFound"));
  expect(JSON.stringify([requests, operations, scans, configuration.calls, tests.calls])).not.toContain("secret-name");
  await expect(page.locator("main")).not.toContainText("secret-name");

  // Choosing the project already on screen corrects the address as well.
  await chooseRegistration(page, "Fixture Worker");
  await expect(notFound(page)).toHaveCount(0);
  await expect(page).toHaveURL(/project=worker/);
  expect(errors).toEqual([]);
});

const accountProjects = () => [project(FIXTURE_PROJECT_ID, "Fixture Web", [
  fixtureRegistration("web", { name: "Fixture Web" }), fixtureRegistration("worker", { name: "Fixture Worker", port: 3100 }),
])];

for (const [name, leave] of [
  ["sign-out", async (page: Page) => { await signOut(page); }],
  ["a lost session", async (page: Page, end: () => void) => { end(); await refreshList(page); }],
] as const) {
  test(`${name} leaves nothing of the chosen project to the next account`, async ({ page }) => {
    // A choice an earlier build stored is removed as well.
    await page.addInitScript(key => {
      if (window.name) return;
      window.name = "seeded";
      localStorage.setItem(key, JSON.stringify({ version: 1, projectId: "worker" }));
    }, storageKey("account-project-selection"));
    const fixture = await mountAccount(page, { preAuthenticated: true, projects: accountProjects() });
    await expect(switcher(page)).toContainText("Fixture Web");
    expect(await page.evaluate(() => localStorage.length)).toBe(0);

    await chooseRegistration(page, "Fixture Worker");
    await expect(switcher(page)).toContainText("Fixture Worker");
    expect(addressed(page)).toBe("worker");
    expect(await page.evaluate(() => localStorage.length)).toBe(0);
    // Within the session a reload keeps the project, by the address alone.
    await page.reload();
    await expect(switcher(page)).toContainText("Fixture Worker");

    // Every read of the reload is answered, so that the lost session is found by the list the user asks for.
    await quiet(page);
    await leave(page, () => { fixture.session = null; });
    await expect(page.getByRole("heading", { name: SIGN_IN })).toBeVisible();
    expect(await stored(page)).toEqual([0, 0]);
    expect(addressed(page)).toBeNull();

    await page.getByLabel("Email address").fill("user@example.com");
    await page.getByLabel("Password", { exact: true }).fill("fixture-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(switcher(page)).toContainText("Fixture Web");
    await expect(notFound(page)).toHaveCount(0);
    expect(fixture.errors).toEqual([]);
  });
}

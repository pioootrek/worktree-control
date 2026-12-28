import { expect, type Page } from "@playwright/test";
import { FIXTURE_PROJECT_ID, mountAccount, type AccountFixtureOptions } from "./account-fixture";
import { accountOperationsFixture, LONG_LABEL, setProjectRoles } from "./account-operations-fixture";
import { chooseRegistration, configuredProjects, PRESETS } from "./account-projects-support";
import { administrator } from "./account-support";
import { dashboardFixture, mountDashboard } from "./dashboard-fixture";
import { mainNavigation, openView } from "./shell-actions";
import type { FixtureWorkers } from "./worker-fixture";
import { translate, type Locale, type TranslationKey, type TranslationValues } from "../../src/i18n/messages";

/** What the tests of the Workers view share: its two dashboards, its places and the way to them. */

export const en = (key: TranslationKey, values?: TranslationValues) => translate("en", key, values);
/** An account has no name of its own; the label of its token stands before the ID. */
export const CI = `${LONG_LABEL} (agent-ci)`;
export const PROJECT = "p-web", OTHER = "p-api";
export const FRESH = { state: "satisfied", validUntil: "2030-01-01T00:00:00.000Z" } as const;
export const KEY = /^[a-f0-9]{48}$/;
export const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

export const view = (page: Page) => page.locator("[data-workers-view]");
export const row = (page: Page, workerId: string) => page.locator(`[data-worker="${workerId}"]`);
export const form = (page: Page) => page.locator("[data-worker-form]");
export const guide = (page: Page) => page.locator("[data-worker-guide]");
export const save = (page: Page) => page.locator("[data-worker-save]");
export const heading = (page: Page) => page.locator("[data-worker-heading]");
export const failure = (page: Page) => page.locator("[data-worker-failure]");
export const reached = (page: Page) => page.locator("[data-worker-contact]");
export const button = (page: Page, key: TranslationKey, values?: TranslationValues) => page.getByRole("button", { name: en(key, values), exact: true });
export const nameField = (page: Page, locale: Locale = "en") => page.getByLabel(translate(locale, "workers.name"), { exact: true });
export const idField = (page: Page, locale: Locale = "en") => page.getByLabel(translate(locale, "workers.id"), { exact: true });
export const preset = (page: Page, id: string) => page.locator("[data-worker-presets]").getByRole("checkbox", { name: id, exact: true });

/** The installation's dashboard with one project, and a second one for a worker that serves both. */
export async function mountInstallation(page: Page, change?: (workers: FixtureWorkers) => void, { status, ...options }: Parameters<typeof mountDashboard>[2] & { status?: "archived" } = {}) {
  const data = dashboardFixture();
  const api = structuredClone(data.projects[0]!);
  Object.assign(api.project, { id: "api", name: "Fixture API", port: 3200, repositoryPath: "/fixture/api" });
  data.projects.push(api);
  const fixture = await mountDashboard(page, data, {
    registry: { projects: [{ projectId: OTHER, name: "Fixture API", registrationIds: ["api"] }, { projectId: PROJECT, name: "Fixture Web", registrationIds: ["web"], ...(status ? { status } : {}) }] }, ...options,
  });
  change?.(fixture.workers);
  // The project list opens on its first entry, the other project.
  await chooseRegistration(page, "Fixture Web");
  return fixture;
}
/** An administrator's dashboard. `agent-ci` is the one executor of the project unless `roles` says otherwise. */
export async function mountAdministrator(page: Page, change?: (workers: FixtureWorkers) => void, options: AccountFixtureOptions & { agents?: Record<string, ["executor"] | []> } = {}) {
  const { agents = { "agent-ci": ["executor"] }, ...rest } = options;
  const accountOperations = accountOperationsFixture();
  for (const [accountId, roles] of Object.entries(agents)) {
    if (!accountOperations.accounts.has(accountId)) accountOperations.accounts.set(accountId, { ...structuredClone(accountOperations.accounts.get("agent-old")!), accountId: accountId as never, status: "active" });
    setProjectRoles(accountOperations, accountId, FIXTURE_PROJECT_ID, roles);
  }
  const fixture = await mountAccount(page, { ...administrator, freshLogin: FRESH, projects: configuredProjects({ presets: PRESETS }), accountOperations, ...rest });
  change?.(fixture.workers);
  return fixture;
}
export async function openWorkers(page: Page, { registration = "Fixture Web", locale = "en" as Locale }: { registration?: string | null; locale?: Locale } = {}) {
  await openView(page, "workers.title", locale);
  if (registration !== null && await view(page).count() === 0 && await page.getByText(en("workers.chooseHint")).count() > 0) await chooseRegistration(page, registration);
  await expect(view(page)).toBeVisible();
}
/** Fills in a new worker with the preset the project has; answers with its ID, the suggested one unless `workerId` is typed in. */
export async function fill(page: Page, name = "Office computer", workerId?: string): Promise<string> {
  await page.locator("[data-worker-register]").click();
  await nameField(page).fill(name);
  if (workerId !== undefined) await idField(page).fill(workerId);
  await preset(page, "node:test").check();
  return idField(page).inputValue();
}
/** The user leaves the tab, or comes back to it. */
export const hide = (page: Page, hidden: boolean) => page.evaluate(value => {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
  document.dispatchEvent(new Event("visibilitychange"));
}, hidden);
/** Signs in again on the page that asks for it. */
export async function signIn(page: Page) {
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await page.getByLabel("Email address").fill("user@example.com");
  await page.locator("#account-password").fill("fixture-password");
  await page.keyboard.press("Enter");
  await expect(mainNavigation(page)).toBeVisible();
}

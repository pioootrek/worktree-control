import { expect, type Page } from "@playwright/test";
import { translate, type Locale, type TranslationKey } from "../../src/i18n/messages";
import type { ProjectPermission } from "../../src/shared/contracts/operations";
import {
  FIXTURE_PROJECT_ID, fixtureConfiguration, fixtureRegistration, type AccountFixture, type FixtureConfiguration, type FixtureProject, type FixtureRegistration,
} from "./account-fixture";
import { mainNavigation, openView } from "./shell-actions";

export const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);

/** The dialog's idempotency key: 24 random bytes in hex. */
export const KEY = /^[0-9a-f]{48}$/;

/** One registration in the Worktrees view, its server and claim in the strip, and one worktree of the list. */
export const card = (page: Page, id = "web") => page.locator(`section[data-project-id="${id}"]`);
export const strip = (page: Page, id = "web") => page.locator(`[data-registration-strip="${id}"]`);
export const tree = (page: Page, path: string, id = "web") => page.locator(`[data-worktree-row=${JSON.stringify(JSON.stringify([id, path]))}]`);
/** An action of the strip; it names the branch once the worktrees were read. */
export const stripAction = (page: Page, action: TranslationKey, branch = "main", id = "web") =>
  strip(page, id).getByRole("button", { name: en("strip.actionFor", { action: en(action), branch }), exact: true });
/** Chooses a registration, or all of them, in the project list. */
export async function chooseRegistration(page: Page, name: string): Promise<void> {
  await page.getByRole("combobox", { name: en("projectSwitcher.label") }).click();
  await page.getByRole("option", { name: new RegExp(`^${name}`) }).click();
  await listClosed(page);
}
/**
 * The project list is gone. Until then it hides the rest of the page from the roles, takes the shortcuts, and gives the
 * focus back to its button when it closes.
 */
export const listClosed = (page: Page): Promise<void> => expect(page.getByRole("listbox")).toHaveCount(0);
/** Asks for the current list from the project list. */
export async function refreshList(page: Page): Promise<void> {
  await page.getByRole("combobox", { name: en("projectSwitcher.label") }).click();
  await page.getByRole("button", { name: en("shell.refreshList"), exact: true }).click();
  await listClosed(page);
}

/** Runs a command of the palette by its name. */
export async function runCommand(page: Page, title: TranslationKey): Promise<void> {
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: en("commands.title"), exact: true });
  await palette.getByRole("combobox").fill(en(title));
  await palette.getByRole("option", { name: new RegExp(`^${en(title)}`) }).first().click();
}

/** Opens a view of the sidebar, which a narrow page keeps behind a button. */
export async function openNarrowView(page: Page, label: TranslationKey, locale: Locale = "en"): Promise<void> {
  await page.getByRole("button", { name: translate(locale, "dashboard.toggleNavigation"), exact: true }).click();
  await openView(page, label, locale);
  await expect(mainNavigation(page, locale)).toHaveCount(0);
}

/** Real time for whatever the page would still send. */
export const settle = (ms = 400) => new Promise(resolve => setTimeout(resolve, ms));

export const project = (projectId: string, name: string, registrations: FixtureProject["registrations"], extra: Partial<FixtureProject> = {}): FixtureProject =>
  ({ projectId, name, status: "active", registrations, ...extra });

export const lifecycle = (fixture: AccountFixture) => fixture.lifecycleCalls.map(call => [call.operation, call.body]);

/** Literals the store holds; none of them may reach the page unless a values read asked for it. */
export const LITERAL = "fixture-literal-7f3a";

export const developmentProfile = (name: string, environment: Record<string, string | null>) => ({ name, environment });
export const PRESETS: FixtureConfiguration["presets"] = { "/fixture/web": [{ id: "node:test", timeoutMs: 900_000, enqueueable: true }] };

/** One project with the `web` registration at revision 3 holding `LITERAL`, plus `extra`; the maintainer role unless given. */
export function configuredProjects(extra: Partial<FixtureConfiguration> = {}, registration: Partial<FixtureRegistration> = {}, permissions?: readonly ProjectPermission[]): FixtureProject[] {
  const configuration = fixtureConfiguration({ revision: 3, environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL })], ...extra });
  return [project(FIXTURE_PROJECT_ID, "Fixture Web", [fixtureRegistration("web", { configuration, ...registration })], permissions ? { permissions } : {})];
}

/** Whether a literal is anywhere on the page: in its markup or in any field's current value. */
export const literalShown = (page: Page, literal: string) => page.evaluate(value => document.documentElement.outerHTML.includes(value)
  || [...document.querySelectorAll("input, textarea")].some(field => (field as HTMLInputElement | HTMLTextAreaElement).value.includes(value)), literal);

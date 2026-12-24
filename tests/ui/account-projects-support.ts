import { expect, type Page } from "@playwright/test";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import type { ProjectPermission } from "../../src/shared/contracts/operations";
import {
  FIXTURE_PROJECT_ID, fixtureConfiguration, fixtureRegistration, type AccountFixture, type FixtureConfiguration, type FixtureProject, type FixtureRegistration,
} from "./account-fixture";

export const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);

/** The dialog's idempotency key: 24 random bytes in hex. */
export const KEY = /^[0-9a-f]{48}$/;

export const tabRegistration = (page: Page, id: string) => page.locator(`[data-project-detail] [data-project-registration="${id}"]`);

/** Real time for whatever the page would still send. */
export const settle = (ms = 400) => new Promise(resolve => setTimeout(resolve, ms));

export const project = (projectId: string, name: string, registrations: FixtureProject["registrations"], extra: Partial<FixtureProject> = {}): FixtureProject =>
  ({ projectId, name, status: "active", registrations, ...extra });

export const showControls = async (page: Page) => {
  await page.locator("[data-account-controls-toggle]").click();
  await expect(tabRegistration(page, "web").locator('[data-registration-controls="web"]')).toBeVisible();
};
export const controlsOf = (page: Page) => tabRegistration(page, "web").locator('[data-registration-controls="web"]');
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

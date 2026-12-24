import { expect, type Page } from "@playwright/test";
import { ADMIN_INSTALLATION_PERMISSIONS, type AccountFixture } from "./account-fixture";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import { COORDINATION_STORAGE_KEY, secretPlacement } from "./coordination-fixture";
import { openPreferences } from "./shell-actions";

/** Signed in as an installation administrator, who has the Accounts view. */
export const administrator = { preAuthenticated: true, installationPermissions: ADMIN_INSTALLATION_PERMISSIONS } as const;

/** The signed-in page: the server of the registration it shows, "web" when the fixture lists only its default one. */
export const workspace = (page: Page, registrationId = "web") => page.locator(`[data-registration-strip="${registrationId}"]`);

export async function chooseUserMenu(page: Page, item: TranslationKey) {
  await openPreferences(page);
  await page.getByRole("menuitem", { name: en(item), exact: true }).click();
}
export const signOut = (page: Page) => chooseUserMenu(page, "access.signOut");
export const openSecurity = (page: Page) => chooseUserMenu(page, "account.tab.security");

/**
 * Signed in with the projects listed: the tab's one live coordination session is the only thing it
 * stores, under the dedicated sessionStorage key, and its secret is nowhere else (no other storage,
 * cookie, address or window name). The cookie stays the sole credential.
 */
export async function expectOnlyTabBinding(page: Page, fixture: AccountFixture): Promise<void> {
  const live = fixture.coordination.sessions.filter(session => session.state === "live");
  expect(live).toHaveLength(1);
  const { state, holders } = await secretPlacement(page, live[0]!.secret);
  expect([Object.keys(state.local), Object.keys(state.session)]).toEqual([[], [COORDINATION_STORAGE_KEY]]);
  expect(holders).toEqual([`session:${COORDINATION_STORAGE_KEY}`]);
}

/** The sign-in notice and its tone: only a confirmed effect is a success. */
export const signInNotice = (page: Page) => page.locator("[data-sign-in-notice]");
export async function expectSignInNotice(page: Page, text: string, tone: "success" | "caution" | "neutral"): Promise<void> {
  await expect(signInNotice(page)).toHaveCount(1);
  await expect(signInNotice(page)).toContainText(text);
  await expect(signInNotice(page)).toHaveAttribute("data-sign-in-notice", tone);
  await expect(signInNotice(page)).toHaveAttribute("role", "alert");
}

export const LIST_READ = "/api/operations/project.list";
export const STATUS_READ = "/api/operations/project.status";
export const WORKTREES_READ = "/api/operations/project.worktrees";
export const unauthenticatedRead = { status: 401, json: { error: { category: "unauthenticated", status: 401, reason: "invalid_credential", retry: "reauthenticate", effect: null } } };

export const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);

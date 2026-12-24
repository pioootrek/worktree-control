import { expect, test } from "@playwright/test";
import { FIXTURE_PROJECT_ID, fixtureClaimId, fixtureConfiguration, fixtureRegistration, mountAccount, rolePermissions } from "./account-fixture";
import { en, KEY, lifecycle, settle, strip, stripAction, tree } from "./account-projects-support";

// ---------------------------------------------------------------------------
// Claims and managed-server control of an account, in the strip and the list of Worktrees (D3-4/D3-5). What is offered
// follows the permissions `session.describe` lists for the project; each action is the shared `claim.*` or `runtime.*`
// operation under the cookie and the tab's binding, with one idempotency key per intent (none for a renewal). A claim
// only reserves: it never starts the server. Stop, restart, switch and a forced release ask first, and a failure shows
// fixed localized text, never the controller's.
// ---------------------------------------------------------------------------

test("Claims and control: opening the page changes nothing, a claim only reserves, and the server runs on its own operations", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(stripAction(page, "project.reserve")).toBeEnabled();
  await expect(strip(page)).toContainText(en("strip.unclaimed"));
  expect(fixture.lifecycleCalls).toEqual([]);

  await stripAction(page, "project.reserve").click();
  await expect(stripAction(page, "registration.renew")).toBeEnabled();
  await expect(strip(page)).toContainText(en("strip.claimOwn"));
  const claimId = fixtureClaimId(101);
  expect(lifecycle(fixture)).toEqual([["claim.acquire", { registrationId: "web", worktreePath: "/fixture/web", expectedMappingVersion: 1 }]]);
  // The claim started nothing: the server is still stopped, and only the user's Start changes that.
  await expect(strip(page)).toContainText(en("phase.stopped"));
  const secrets = new Set(fixture.coordination.sessions.map(session => session.secret));
  const acquire = fixture.lifecycleCalls[0]!;
  expect(acquire).toMatchObject({ authorization: null, productToken: null });
  expect(acquire.idempotencyKey).toMatch(KEY);
  expect(secrets.has(acquire.coordination ?? "")).toBe(true);

  await stripAction(page, "registration.renew").click();
  await expect.poll(() => fixture.lifecycleCalls.length).toBe(2);
  expect(lifecycle(fixture)[1]).toEqual(["claim.renew", { registrationId: "web", claimId }]);
  expect(fixture.lifecycleCalls[1]!.idempotencyKey).toBeNull();

  await stripAction(page, "row.start").click();
  await expect(strip(page)).toContainText(en("phase.running"));
  expect(lifecycle(fixture)[2]).toEqual(["runtime.start", { registrationId: "web", worktreePath: "/fixture/web", expectedMappingVersion: 1 }]);

  // A stop asks first.
  await stripAction(page, "row.stop").click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toContainText(en("accountControls.confirm.stop", { name: "web · main" }));
  await confirmation.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  expect(fixture.lifecycleCalls).toHaveLength(3);
  await stripAction(page, "row.stop").click();
  await confirmation.getByRole("button", { name: en("row.stop"), exact: true }).click();
  await expect(strip(page)).toContainText(en("phase.stopped"));
  expect(lifecycle(fixture)[3]).toEqual(["runtime.stop", { registrationId: "web", expectedMappingVersion: 1 }]);

  await stripAction(page, "project.release").click();
  await expect(stripAction(page, "project.reserve")).toBeEnabled();
  expect(lifecycle(fixture)[4]).toEqual(["claim.release", { registrationId: "web", claimId }]);
  expect(fixture.errors).toEqual([]);
});

test("Claims and control: a reader sees the server, its claim and the worktrees, and is offered nothing that changes them", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [fixtureRegistration("web")], permissions: rolePermissions("reader") }],
  });
  const row = tree(page, "/fixture/web");
  await expect(row).toContainText("main");
  await expect(strip(page)).toContainText(en("phase.stopped"));
  await expect(strip(page)).toContainText(en("strip.unclaimed"));
  for (const action of ["project.reserve", "row.start"] as const) await expect(stripAction(page, action)).toHaveCount(0);
  await expect(row.getByRole("button", { name: en("row.start"), exact: true })).toHaveCount(0);
  await row.getByRole("button").click();
  await expect(page.getByRole("menuitem")).toHaveText([en("row.details"), en("copy.branch"), en("copy.path")].map(name => new RegExp(`^${name}`)));
  await page.keyboard.press("Escape");
  // The keys of the actions do nothing either.
  await row.focus();
  for (const key of ["s", "l"]) await page.keyboard.press(key);
  await settle();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(fixture.lifecycleCalls).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("Claims and control: another session's claim blocks the server and only a confirmed forced release by an administrator frees it", async ({ page }) => {
  const held = fixtureRegistration("web", {
    claim: "other", claimWorktreePath: "/fixture/web", forceReleaseClaimId: fixtureClaimId(7), claimHolder: { kind: "agent", accountId: null },
  });
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [held] }],
  });
  await expect(strip(page)).toContainText(en("strip.claimOther"));
  await expect(stripAction(page, "row.start")).toBeDisabled();
  await expect(strip(page)).toContainText(en("row.reserved"));
  await expect(stripAction(page, "project.reserve")).toHaveCount(0);
  await stripAction(page, "project.forceRelease").click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toContainText(en("registration.holder.agent"));
  await confirmation.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  expect(fixture.lifecycleCalls).toEqual([]);
  await stripAction(page, "project.forceRelease").click();
  await confirmation.getByRole("button", { name: en("project.forceRelease"), exact: true }).click();
  await expect(stripAction(page, "project.reserve")).toBeEnabled();
  expect(lifecycle(fixture)).toEqual([["claim.force_release", { registrationId: "web", claimId: fixtureClaimId(7) }]]);
  expect(fixture.lifecycleCalls[0]!.idempotencyKey).toMatch(KEY);
  expect(fixture.errors).toEqual([]);
});

test("Claims and control: a forced stop of another session's server is a separate confirmed act that keeps its claim", async ({ page }) => {
  const held = fixtureRegistration("web", {
    phase: "running", startedAt: "2030-01-01T00:00:00.000Z", claim: "other", claimWorktreePath: "/fixture/web", forceReleaseClaimId: fixtureClaimId(7),
    claimHolder: { kind: "agent", accountId: null },
  });
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [held] }],
  });
  // The other session's claim blocks the ordinary actions; the two forced acts are offered apart.
  await expect(stripAction(page, "row.stop")).toBeDisabled();
  await expect(stripAction(page, "project.forceRelease")).toBeEnabled();
  await stripAction(page, "registration.forceStop").click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toContainText(en("registration.forceStopConfirm", { name: "web · main" }));
  await expect(confirmation).toContainText(en("registration.holder.agent"));
  await confirmation.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  expect(fixture.lifecycleCalls).toEqual([]);
  await stripAction(page, "registration.forceStop").click();
  await confirmation.getByRole("button", { name: en("registration.forceStop"), exact: true }).click();
  await expect(strip(page)).toContainText(en("phase.stopped"));
  expect(lifecycle(fixture)).toEqual([["runtime.force_stop", { registrationId: "web", expectedMappingVersion: 1 }]]);
  // The claim stays held, so the forced release remains and the server is not offered another forced stop.
  await expect(strip(page)).toContainText(en("strip.claimOther"));
  await expect(stripAction(page, "project.forceRelease")).toBeEnabled();
  await expect(stripAction(page, "registration.forceStop")).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("Claims and control: without runtime:administer neither forced act is offered", async ({ page }) => {
  const held = fixtureRegistration("web", {
    phase: "running", claim: "other", claimWorktreePath: "/fixture/web", claimHolder: { kind: "agent", accountId: null },
  });
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [held], permissions: rolePermissions("operator") }],
  });
  await expect(stripAction(page, "row.stop")).toBeDisabled();
  await expect(stripAction(page, "registration.forceStop")).toHaveCount(0);
  await expect(stripAction(page, "project.forceRelease")).toHaveCount(0);
  expect(fixture.lifecycleCalls).toEqual([]);
});

test("Claims and control: a registration without a managed server offers claims only and says so", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [fixtureRegistration("web", {
      managedServer: false, configuration: fixtureConfiguration({ launchPreset: "none", executable: "", args: [] }),
    })] }],
  });
  await expect(strip(page).getByText(en("project.noServer"), { exact: true })).toBeVisible();
  await expect(tree(page, "/fixture/web").getByText(en("project.noServer"), { exact: true })).toBeVisible();
  await expect(stripAction(page, "row.start")).toHaveCount(0);
  await stripAction(page, "project.reserve").click();
  await expect(stripAction(page, "project.release")).toBeEnabled();
  expect(lifecycle(fixture)).toEqual([["claim.acquire", { registrationId: "web", worktreePath: "/fixture/web", expectedMappingVersion: 1 }]]);
  expect(fixture.errors).toEqual([]);
});

test("Claims and control: an archived project's claim can be released but not locked or extended", async ({ page }) => {
  const own = { claimId: fixtureClaimId(7), worktreePath: "/fixture/web", expiresAt: "2030-01-01T00:15:00.000Z" };
  const held = fixtureRegistration("web", { claim: "own", claimWorktreePath: "/fixture/web", ownClaim: own, claimHolder: { kind: "human", accountId: null } });
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "archived", registrations: [held] }],
  });
  await expect(stripAction(page, "project.release")).toBeEnabled();
  await expect(stripAction(page, "registration.renew")).toHaveCount(0);
  await expect(stripAction(page, "project.reserve")).toHaveCount(0);
  await stripAction(page, "project.release").click();
  await expect.poll(() => lifecycle(fixture)).toEqual([["claim.release", { registrationId: "web", claimId: fixtureClaimId(7) }]]);
  expect(fixture.errors).toEqual([]);
});

test("Claims and control: an own claim is renewed by the user's own actions in the workspace, once, and never by the page itself", async ({ page }) => {
  const own = { claimId: fixtureClaimId(7), worktreePath: "/fixture/web", expiresAt: "2026-01-01T00:15:00.000Z" };
  const held = fixtureRegistration("web", { claim: "own", claimWorktreePath: "/fixture/web", ownClaim: own, claimHolder: { kind: "human", accountId: null } });
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [held] }],
  });
  await expect(stripAction(page, "project.release")).toBeEnabled();
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  });
  await settle();
  expect(fixture.lifecycleCalls).toEqual([]);
  await page.keyboard.press("Shift");
  await expect.poll(() => lifecycle(fixture)).toEqual([["claim.renew", { registrationId: "web", claimId: fixtureClaimId(7) }]]);
  expect(fixture.lifecycleCalls[0]!.idempotencyKey).toBeNull();
  await page.keyboard.press("Shift");
  await settle();
  expect(fixture.lifecycleCalls).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test("Claims and control: a refused start shows fixed localized text, never the controller's words", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(stripAction(page, "row.start")).toBeEnabled();
  fixture.lifecycleOverride = () => ({
    status: 409, json: { error: { category: "conflict", status: 409, reason: "capacity_exhausted", retry: "none", effect: "not_started" } },
  });
  await stripAction(page, "row.start").click();
  await expect(page.getByRole("alert").filter({ hasText: en("dashboard.operationError") })).toContainText(en("registration.reason.capacity"));
  await expect(page.getByText("capacity_exhausted")).toHaveCount(0);
  await expect(strip(page)).toContainText(en("phase.stopped"));
  expect(fixture.errors).toEqual([]);
});

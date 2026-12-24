import { expect, test } from "@playwright/test";
import { FIXTURE_PROJECT_ID, fixtureClaimId, fixtureRegistration, mountAccount, rolePermissions } from "./account-fixture";
import { en, KEY, tabRegistration, showControls, controlsOf, lifecycle } from "./account-projects-support";

// ---------------------------------------------------------------------------
// Claims and managed-server control from the account Projects tab (D3-4/D3-5). The controls are offered only on
// request, which reads `session.describe` for the account's permissions on the project; each action is the shared
// `claim.*` or `runtime.*` operation under the cookie and the tab's binding, with one idempotency key per intent
// (none for a renewal). A claim only reserves: it never starts the server. Stop, restart, switch and a forced
// release ask first, and a failure shows fixed localized text, never the controller's.
// ---------------------------------------------------------------------------

test("Claims and control: nothing is read or offered until asked, then a claim only reserves and the server runs on its own operations", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(tabRegistration(page, "web")).toBeVisible();
  await expect(page.locator("[data-registration-controls]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: en("project.reserve"), exact: true })).toHaveCount(0);
  expect(fixture.lifecycleCalls).toEqual([]);

  await showControls(page);
  const controls = controlsOf(page);
  await expect(controls.getByLabel(en("accountControls.target"), { exact: true })).toHaveValue("/fixture/web");
  await controls.getByRole("button", { name: en("project.reserve"), exact: true }).click();
  await expect(controls.getByRole("button", { name: en("registration.renew"), exact: true })).toBeVisible();
  const claimId = fixtureClaimId(101);
  expect(lifecycle(fixture)).toEqual([["claim.acquire", { registrationId: "web", worktreePath: "/fixture/web", expectedMappingVersion: 1 }]]);
  // The claim started nothing: the server is still stopped, and only the user's Start changes that.
  await expect(tabRegistration(page, "web")).toContainText(en("phase.stopped"));
  const secrets = new Set(fixture.coordination.sessions.map(session => session.secret));
  const acquire = fixture.lifecycleCalls[0]!;
  expect(acquire).toMatchObject({ authorization: null, productToken: null });
  expect(acquire.idempotencyKey).toMatch(KEY);
  expect(secrets.has(acquire.coordination ?? "")).toBe(true);

  await controls.getByRole("button", { name: en("registration.renew"), exact: true }).click();
  await expect.poll(() => fixture.lifecycleCalls.length).toBe(2);
  expect(lifecycle(fixture)[1]).toEqual(["claim.renew", { registrationId: "web", claimId }]);
  expect(fixture.lifecycleCalls[1]!.idempotencyKey).toBeNull();

  await controls.getByRole("button", { name: en("row.start"), exact: true }).click();
  await expect(tabRegistration(page, "web")).toContainText(en("phase.running"));
  expect(lifecycle(fixture)[2]).toEqual(["runtime.start", { registrationId: "web", worktreePath: "/fixture/web", expectedMappingVersion: 1 }]);

  // A stop asks first.
  await controls.getByRole("button", { name: en("row.stop"), exact: true }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toContainText(en("accountControls.confirm.stop", { name: "web" }));
  await confirmation.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  expect(fixture.lifecycleCalls).toHaveLength(3);
  await controls.getByRole("button", { name: en("row.stop"), exact: true }).click();
  await confirmation.getByRole("button", { name: en("row.stop"), exact: true }).click();
  await expect(tabRegistration(page, "web")).toContainText(en("phase.stopped"));
  expect(lifecycle(fixture)[3]).toEqual(["runtime.stop", { registrationId: "web", expectedMappingVersion: 1 }]);

  await controls.getByRole("button", { name: en("project.release"), exact: true }).click();
  await expect(controls.getByRole("button", { name: en("project.reserve"), exact: true })).toBeVisible();
  expect(lifecycle(fixture)[4]).toEqual(["claim.release", { registrationId: "web", claimId }]);
  expect(fixture.errors).toEqual([]);
});

test("Claims and control: a reader's role offers none of it", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [fixtureRegistration("web")], permissions: rolePermissions("reader") }],
  });
  await expect(tabRegistration(page, "web")).toBeVisible();
  // `showControls` waits for the controls themselves, which a reader must lack: ask for them, then see what is offered instead.
  await page.locator("[data-account-controls-toggle]").click();
  await expect(tabRegistration(page, "web").locator('[data-registration-controls="none"]')).toContainText(en("accountControls.readOnly"));
  await expect(controlsOf(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: en("project.reserve"), exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: en("row.start"), exact: true })).toHaveCount(0);
  expect(fixture.lifecycleCalls).toEqual([]);
});

test("Claims and control: another session's claim blocks the server and only a confirmed forced release by an administrator frees it", async ({ page }) => {
  const held = fixtureRegistration("web", {
    claim: "other", claimWorktreePath: "/fixture/web", forceReleaseClaimId: fixtureClaimId(7), claimHolder: { kind: "agent", accountId: null },
  });
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [held] }],
  });
  await expect(tabRegistration(page, "web")).toContainText(en("accountProjects.claim.other"));
  await showControls(page);
  const controls = controlsOf(page);
  await expect(controls.getByRole("button", { name: en("row.start"), exact: true })).toBeDisabled();
  await expect(controls.getByRole("button", { name: en("project.reserve"), exact: true })).toHaveCount(0);
  await controls.getByRole("button", { name: en("project.forceRelease"), exact: true }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toContainText(en("registration.holder.agent"));
  await confirmation.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  expect(fixture.lifecycleCalls).toEqual([]);
  await controls.getByRole("button", { name: en("project.forceRelease"), exact: true }).click();
  await confirmation.getByRole("button", { name: en("project.forceRelease"), exact: true }).click();
  await expect(controls.getByRole("button", { name: en("project.reserve"), exact: true })).toBeVisible();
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
  await showControls(page);
  const controls = controlsOf(page);
  // The other session's claim blocks the ordinary actions; the two forced acts are offered apart.
  await expect(controls.getByRole("button", { name: en("row.stop"), exact: true })).toBeDisabled();
  await expect(controls.getByRole("button", { name: en("project.forceRelease"), exact: true })).toBeVisible();
  await controls.getByRole("button", { name: en("registration.forceStop"), exact: true }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toContainText(en("registration.forceStopConfirm", { name: "web" }));
  await expect(confirmation).toContainText(en("registration.holder.agent"));
  await confirmation.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  expect(fixture.lifecycleCalls).toEqual([]);
  await controls.getByRole("button", { name: en("registration.forceStop"), exact: true }).click();
  await confirmation.getByRole("button", { name: en("registration.forceStop"), exact: true }).click();
  await expect(tabRegistration(page, "web")).toContainText(en("phase.stopped"));
  expect(lifecycle(fixture)).toEqual([["runtime.force_stop", { registrationId: "web", expectedMappingVersion: 1 }]]);
  // The claim stays held, so the forced release remains and the server is not offered another forced stop.
  await expect(tabRegistration(page, "web")).toContainText(en("accountProjects.claim.other"));
  await expect(controls.getByRole("button", { name: en("project.forceRelease"), exact: true })).toBeVisible();
  await expect(controls.getByRole("button", { name: en("registration.forceStop"), exact: true })).toHaveCount(0);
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
  await showControls(page);
  await expect(controlsOf(page).getByRole("button", { name: en("registration.forceStop"), exact: true })).toHaveCount(0);
  await expect(controlsOf(page).getByRole("button", { name: en("project.forceRelease"), exact: true })).toHaveCount(0);
  expect(fixture.lifecycleCalls).toEqual([]);
});

test("Claims and control: a registration without a managed server offers claims only and says so", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [fixtureRegistration("web", { managedServer: false })] }],
  });
  await showControls(page);
  const controls = controlsOf(page);
  await expect(controls.getByText(en("accountControls.noServer"), { exact: true })).toBeVisible();
  await expect(controls.getByRole("button", { name: en("row.start"), exact: true })).toHaveCount(0);
  await controls.getByRole("button", { name: en("project.reserve"), exact: true }).click();
  await expect(controls.getByRole("button", { name: en("project.release"), exact: true })).toBeVisible();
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
  await showControls(page);
  const controls = controlsOf(page);
  await expect(controls.getByRole("button", { name: en("registration.renew"), exact: true })).toHaveCount(0);
  await expect(controls.getByRole("button", { name: en("project.reserve"), exact: true })).toHaveCount(0);
  await controls.getByRole("button", { name: en("project.release"), exact: true }).click();
  await expect.poll(() => lifecycle(fixture)).toEqual([["claim.release", { registrationId: "web", claimId: fixtureClaimId(7) }]]);
  expect(fixture.errors).toEqual([]);
});

test("Claims and control: an own claim is renewed by the user's own actions in the project view, once, and never by the page itself", async ({ page }) => {
  const own = { claimId: fixtureClaimId(7), worktreePath: "/fixture/web", expiresAt: "2026-01-01T00:15:00.000Z" };
  const held = fixtureRegistration("web", { claim: "own", claimWorktreePath: "/fixture/web", ownClaim: own, claimHolder: { kind: "human", accountId: null } });
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [held] }],
  });
  await expect(tabRegistration(page, "web")).toBeVisible();
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  });
  await new Promise(resolve => setTimeout(resolve, 400));
  expect(fixture.lifecycleCalls).toEqual([]);
  await page.keyboard.press("Shift");
  await expect.poll(() => lifecycle(fixture)).toEqual([["claim.renew", { registrationId: "web", claimId: fixtureClaimId(7) }]]);
  expect(fixture.lifecycleCalls[0]!.idempotencyKey).toBeNull();
  await page.keyboard.press("Shift");
  await new Promise(resolve => setTimeout(resolve, 400));
  expect(fixture.lifecycleCalls).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test("Claims and control: a refused start shows fixed localized text, never the controller's words", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await showControls(page);
  fixture.lifecycleOverride = () => ({
    status: 409, json: { error: { category: "conflict", status: 409, reason: "capacity_exhausted", retry: "none", effect: "not_started" } },
  });
  await controlsOf(page).getByRole("button", { name: en("row.start"), exact: true }).click();
  await expect(controlsOf(page).getByRole("alert")).toContainText(en("registration.reason.capacity"));
  await expect(tabRegistration(page, "web")).toContainText(en("phase.stopped"));
  expect(fixture.errors).toEqual([]);
});

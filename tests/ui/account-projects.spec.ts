import { expect, test, type Locator, type Page } from "@playwright/test";

import { translate, type TranslationKey } from "../../src/i18n/messages";
import type { ProjectPermission } from "../../src/shared/contracts/operations";
import {
  ADMIN_INSTALLATION_PERMISSIONS, FIXTURE_PROJECT_ID, configurationOf, fixtureClaimId, fixtureConfiguration, fixtureRegistration,
  isConfigurationMutation, mountAccount, rolePermissions,
  type AccountFixture, type FixtureConfiguration, type FixtureProject, type FixtureRegistration, type MutationOutcome, type ProjectMutationCall,
} from "./account-fixture";
import { fixtureRunId, fixtureRunTime, isTestRunMutation, testRunFixture } from "./test-run-fixture";

// ---------------------------------------------------------------------------
// Project management from the account Projects tab (D3-3b). "Manage projects"
// and each registration's "Detach registration" open the shared management
// dialog, which reads `session.describe`, every `project.list` page and every
// registration of the open project (compact `project.status` pages), and sends
// the six mutations on `/api/operations/<id>` with the session cookie, the
// tab's coordination binding and one idempotency key per intent. The fixture
// decides each mutation over its store as the controller does (visibility,
// permission, revision and mapping version, then the change); the account's
// roles are real role permission sets from the shared contract.
// ---------------------------------------------------------------------------

const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
const OTHER_PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const DOCS_PROJECT_ID = "33333333-3333-4333-8333-333333333333";
/** The dialog's idempotency key: 24 random bytes in hex. */
const KEY = /^[0-9a-f]{48}$/;

const dialog = (page: Page) => page.getByRole("dialog", { name: en("project.manage") });
const manageButton = (page: Page) => page.getByRole("button", { name: en("project.manage"), exact: true });
const viewHeading = (page: Page, name: string) => dialog(page).getByRole("heading", { name, exact: true, level: 3 });
const dialogButton = (page: Page, key: TranslationKey, values?: Record<string, string | number>) =>
  dialog(page).getByRole("button", { name: en(key, values), exact: true });
/** One registration row of the dialog's project view, by its ID. */
const dialogRow = (page: Page, registrationId: string) =>
  dialog(page).getByRole("listitem").filter({ has: page.getByText(registrationId, { exact: true }) });
/** The value the dialog's confirmation shows for one observed fact. */
const fact = (page: Page, key: TranslationKey) => dialog(page).locator("dt").filter({ hasText: new RegExp(`^${en(key)}$`) }).locator("+ dd");
const tabRegistration = (page: Page, id: string) => page.locator(`[data-project-detail] [data-project-registration="${id}"]`);
const tabOptions = (page: Page) => page.locator("#account-project option");
const mutations = (fixture: AccountFixture, operation?: string) =>
  fixture.mutationCalls.filter(call => operation === undefined || call.operation === operation);
const compactReads = (fixture: AccountFixture, projectId: string) =>
  fixture.projectCalls.filter(call => call.operation === "project.status" && call.body.compact === true && call.body.projectId === projectId).map(call => call.body);
/** Real time for whatever the page would still send. */
const settle = (ms = 400) => new Promise(resolve => setTimeout(resolve, ms));

const project = (projectId: string, name: string, registrations: FixtureProject["registrations"], extra: Partial<FixtureProject> = {}): FixtureProject =>
  ({ projectId, name, status: "active", registrations, ...extra });

/** Arms the override for the next mutation only. */
function once(fixture: AccountFixture, outcome: MutationOutcome | ((call: ProjectMutationCall) => Promise<MutationOutcome | null>)) {
  fixture.mutationOverride = call => {
    fixture.mutationOverride = null;
    return typeof outcome === "function" ? outcome(call) : outcome;
  };
}

/** Every mutation carried the cookie alone, a key in the dialog's form and a binding the store issued to this session. */
function expectMutationTransport(fixture: AccountFixture) {
  const secrets = new Set(fixture.coordination.sessions.map(session => session.secret));
  for (const call of fixture.mutationCalls) {
    expect(call).toMatchObject({ authorization: null, productToken: null });
    expect(call.idempotencyKey).toMatch(KEY);
    expect(secrets.has(call.coordination ?? "")).toBe(true);
  }
  expect(fixture.requests.every(request => request.authorization === null)).toBe(true);
  expect(fixture.requests.filter(request => request.path === "/api/knowledge" || request.path.startsWith("/api/projects"))).toEqual([]);
}

async function openManagement(page: Page, heading: string) {
  await manageButton(page).click();
  await expect(dialog(page)).toBeVisible();
  // The view's heading takes focus once its state was read.
  await expect(viewHeading(page, heading)).toBeFocused();
}

async function closeManagement(page: Page) {
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
}

async function chooseDestination(page: Page, name: string) {
  await dialog(page).getByLabel(en("projectManage.destination"), { exact: true }).click();
  await page.getByRole("option", { name, exact: true }).click();
}

const success = (page: Page, key: TranslationKey, values: Record<string, string | number>) =>
  expect(dialog(page).getByRole("status").filter({ hasText: en(key, values) })).toBeVisible();

test("Manage projects: an administrator creates a project with its repository and a bare one, attaches, archives and restores", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, installationPermissions: ADMIN_INSTALLATION_PERMISSIONS });
  await expect(tabRegistration(page, "web")).toBeVisible();
  // The tab reads nothing for the dialog before it opens.
  expect(compactReads(fixture, FIXTURE_PROJECT_ID)).toEqual([]);
  const describes = fixture.projectCalls.filter(call => call.operation === "session.describe").length;

  await openManagement(page, "Fixture Web");
  expect(fixture.projectCalls.filter(call => call.operation === "session.describe")).toHaveLength(describes + 1);
  expect(compactReads(fixture, FIXTURE_PROJECT_ID)).toEqual([{ projectId: FIXTURE_PROJECT_ID, compact: true }]);
  await expect(dialogRow(page, "web")).toContainText(en("projectManage.mappingVersion", { version: 1 }));

  // project.create with its first repository; the controller picks the port.
  await dialogButton(page, "projectManage.back").click();
  await expect(viewHeading(page, en("projectManage.listTitle"))).toBeFocused();
  await dialogButton(page, "add.trigger").click();
  await expect(viewHeading(page, en("add.trigger"))).toBeFocused();
  await dialog(page).getByLabel(en("add.name"), { exact: true }).fill("Fixture Docs");
  await dialog(page).getByLabel(en("add.repositoryPath"), { exact: true }).fill("/fixture/docs");
  await dialogButton(page, "add.submit").click();
  await success(page, "projectManage.done.createdWithRegistration", { name: "Fixture Docs", port: 3001 });
  await expect(viewHeading(page, "Fixture Docs")).toBeVisible();
  const created = fixture.projects.find(item => item.name === "Fixture Docs")!;
  expect(mutations(fixture).map(call => [call.operation, call.body])).toEqual([
    ["project.create", { name: "Fixture Docs", registration: { repositoryPath: "/fixture/docs", launchPreset: "auto" } }],
  ]);
  // The tab re-reads its list after the reported change.
  await expect.poll(async () => (await tabOptions(page).allTextContents()).sort()).toEqual(["Fixture Docs", "Fixture Web"]);

  // registration.attach with an explicit port.
  await dialogButton(page, "projectManage.attach").click();
  await expect(viewHeading(page, en("projectManage.attachTitle", { name: "Fixture Docs" }))).toBeFocused();
  await dialog(page).getByLabel(en("projectManage.registrationName"), { exact: true }).fill("docs-api");
  await dialog(page).getByLabel(en("add.repositoryPath"), { exact: true }).fill("/fixture/docs-api");
  await dialog(page).getByLabel(en("add.port"), { exact: true }).fill("3105");
  await dialogButton(page, "projectManage.attachSubmit").click();
  await success(page, "projectManage.done.attached", { name: "docs-api", port: 3105 });
  await expect(dialog(page).getByRole("heading", { name: en("projectManage.registrationsTitle", { count: 2 }), exact: true })).toBeVisible();
  expect(mutations(fixture, "registration.attach").map(call => call.body)).toEqual([
    { projectId: created.projectId, name: "docs-api", repositoryPath: "/fixture/docs-api", launchPreset: "auto", port: 3105 },
  ]);

  // project.archive at the reviewed revision: the project keeps its registrations and accepts no new repository.
  await dialogButton(page, "projectManage.archive").click();
  await expect(viewHeading(page, en("projectManage.archiveTitle", { name: "Fixture Docs" }))).toBeFocused();
  await expect(fact(page, "projectManage.fact.revision")).toHaveText("1");
  await dialogButton(page, "projectManage.archive").click();
  await success(page, "projectManage.done.archived", { name: "Fixture Docs" });
  await expect(dialogButton(page, "projectManage.restore")).toBeEnabled();
  await expect(dialogButton(page, "projectManage.attach")).toBeDisabled();
  await expect(dialog(page).getByText(en("projectManage.attachArchived"))).toBeVisible();
  await expect(dialog(page).getByRole("heading", { name: en("projectManage.registrationsTitle", { count: 2 }), exact: true })).toBeVisible();

  // project.restore at the revision the archive left.
  await dialogButton(page, "projectManage.restore").click();
  await expect(fact(page, "projectManage.fact.revision")).toHaveText("2");
  await dialogButton(page, "projectManage.restore").click();
  await success(page, "projectManage.done.restored", { name: "Fixture Docs" });
  await expect(dialogButton(page, "projectManage.attach")).toBeEnabled();

  // A bare project.create: the project alone, for Knowledge and roles.
  await dialogButton(page, "projectManage.back").click();
  await dialogButton(page, "add.trigger").click();
  await dialog(page).getByRole("switch", { name: en("projectManage.withRepository") }).click();
  await dialog(page).getByLabel(en("add.name"), { exact: true }).fill("Notes only");
  await dialogButton(page, "add.submit").click();
  await success(page, "projectManage.done.created", { name: "Notes only" });
  await expect(dialog(page).getByText(en("projectManage.noRegistrationsDetail"))).toBeVisible();

  const calls = mutations(fixture);
  expect(calls.map(call => [call.operation, call.body])).toEqual([
    ["project.create", { name: "Fixture Docs", registration: { repositoryPath: "/fixture/docs", launchPreset: "auto" } }],
    ["registration.attach", { projectId: created.projectId, name: "docs-api", repositoryPath: "/fixture/docs-api", launchPreset: "auto", port: 3105 }],
    ["project.archive", { projectId: created.projectId, expectedRevision: 1 }],
    ["project.restore", { projectId: created.projectId, expectedRevision: 2 }],
    ["project.create", { name: "Notes only" }],
  ]);
  // Each intent was sent once under its own key.
  expect(new Set(calls.map(call => call.idempotencyKey)).size).toBe(calls.length);
  expect(fixture.projects.find(item => item.name === "Notes only")?.registrations).toEqual([]);
  expect(created).toMatchObject({ status: "active", revision: 3 });
  expectMutationTransport(fixture);

  await closeManagement(page);
  await expect(manageButton(page)).toBeFocused();
  await expect.poll(async () => (await tabOptions(page).allTextContents()).sort()).toEqual(["Fixture Docs", "Fixture Web", "Notes only"]);
  expect(fixture.errors).toEqual([]);
});

test("Manage projects: a maintainer of both projects moves a registration between them, then detaches one from the tab; the project remains", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [
      project(FIXTURE_PROJECT_ID, "Fixture Web", [fixtureRegistration("web", { mappingVersion: 7 })]),
      project(OTHER_PROJECT_ID, "Fixture API", [fixtureRegistration("api", { port: 3100, mappingVersion: 4 })]),
    ],
  });
  await expect(tabRegistration(page, "web")).toBeVisible();
  await openManagement(page, "Fixture Web");

  // registration.move to the other project, bound to the mapping version the dialog read.
  await dialogRow(page, "web").getByRole("button", { name: en("projectManage.move"), exact: true }).click();
  await expect(viewHeading(page, en("projectManage.moveTitle", { name: "web" }))).toBeFocused();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("7");
  await expect(dialogButton(page, "projectManage.moveSubmit")).toBeDisabled();
  await expect(dialog(page).getByText(en("projectManage.blocker.noDestination"))).toBeVisible();
  await chooseDestination(page, "Fixture API");
  await expect(dialog(page).getByText(en("projectManage.moveSummary", { from: "Fixture Web", to: "Fixture API" }))).toBeVisible();
  await dialogButton(page, "projectManage.moveSubmit").click();
  await success(page, "projectManage.done.moved", { name: "web", destination: "Fixture API" });
  await expect(viewHeading(page, "Fixture API")).toBeVisible();
  // The move stamped a new mapping version above every earlier one.
  await expect(dialogRow(page, "web")).toContainText(en("projectManage.mappingVersion", { version: 8 }));
  expect(mutations(fixture).map(call => [call.operation, call.body])).toEqual([
    ["registration.move", { registrationId: "web", expectedMappingVersion: 7, destinationProjectId: OTHER_PROJECT_ID }],
  ]);
  // The tab's selected project lost its only registration.
  await expect(page.locator("[data-project-no-registrations]")).toBeVisible();
  await closeManagement(page);
  await expect(manageButton(page)).toBeFocused();

  // registration.detach from the registration's own control in the tab.
  await page.locator("#account-project").selectOption(OTHER_PROJECT_ID);
  await expect(tabRegistration(page, "api")).toBeVisible();
  await tabRegistration(page, "api").getByRole("button", { name: en("project.detach"), exact: true }).click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "api" }))).toBeFocused();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("4");
  await expect(fact(page, "projectManage.fact.parent")).toContainText("Fixture API");
  for (const key of ["projectManage.impact.detachRemoves", "projectManage.impact.detachKeeps"] as const) await expect(dialog(page).getByText(en(key))).toBeVisible();
  await dialogButton(page, "project.detach").click();
  await success(page, "projectManage.done.detached", { name: "api" });
  await expect(viewHeading(page, "Fixture API")).toBeVisible();
  await expect(dialogRow(page, "api")).toHaveCount(0);
  await expect(dialogRow(page, "web")).toBeVisible();
  await expect(tabRegistration(page, "api")).toHaveCount(0);
  // The detached control is gone, so focus returns to "Manage projects".
  await closeManagement(page);
  await expect(manageButton(page)).toBeFocused();

  expect(mutations(fixture).map(call => [call.operation, call.body])).toEqual([
    ["registration.move", { registrationId: "web", expectedMappingVersion: 7, destinationProjectId: OTHER_PROJECT_ID }],
    ["registration.detach", { registrationId: "api", expectedMappingVersion: 4 }],
  ]);
  // Only the machine registration went: both projects are still there.
  expect(fixture.projects.map(item => [item.name, item.registrations.map(registration => registration.registrationId)])).toEqual([
    ["Fixture Web", []], ["Fixture API", ["web"]],
  ]);
  await expect.poll(async () => (await tabOptions(page).allTextContents())).toEqual(["Fixture Web", "Fixture API"]);
  expectMutationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Manage projects: operator, reader and maintainer roles enable only what they allow; a permission lost before the send is refused once", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [
      project(FIXTURE_PROJECT_ID, "Fixture Web", [fixtureRegistration("web")], { permissions: rolePermissions("operator") }),
      project(OTHER_PROJECT_ID, "Fixture API", [fixtureRegistration("api", { port: 3100 })], { permissions: rolePermissions("reader") }),
      project(DOCS_PROJECT_ID, "Fixture Docs", [fixtureRegistration("docs", { port: 3200 })]),
    ],
  });
  await expect(tabRegistration(page, "web")).toBeVisible();

  // Operator: no project:manage, so nothing can be changed, and the dialog says why.
  await openManagement(page, "Fixture Web");
  await expect(dialog(page).getByText(en("projectManage.manageDenied"))).toBeVisible();
  for (const key of ["projectManage.attach", "projectManage.archive"] as const) await expect(dialogButton(page, key)).toBeDisabled();
  for (const key of ["projectManage.move", "project.detach"] as const) {
    await expect(dialogRow(page, "web").getByRole("button", { name: en(key), exact: true })).toBeDisabled();
  }

  // No projects:create: creation is disabled with its reason; projects without project:manage are view-only.
  await dialogButton(page, "projectManage.back").click();
  await expect(dialogButton(page, "add.trigger")).toBeDisabled();
  await expect(dialog(page).getByText(en("projectManage.createDenied"))).toBeVisible();
  const listed = (name: string) => dialog(page).getByRole("listitem").filter({ hasText: name });
  for (const name of ["Fixture Web", "Fixture API"]) await expect(listed(name)).toContainText(en("projectManage.viewOnly"));
  await expect(listed("Fixture Docs")).not.toContainText(en("projectManage.viewOnly"));

  // Maintainer of the source only: neither other project may receive the registration.
  await listed("Fixture Docs").getByRole("button").click();
  await expect(viewHeading(page, "Fixture Docs")).toBeFocused();
  await dialogRow(page, "docs").getByRole("button", { name: en("projectManage.move"), exact: true }).click();
  await dialog(page).getByLabel(en("projectManage.destination"), { exact: true }).click();
  for (const name of ["Fixture Web", "Fixture API"]) {
    await expect(page.getByRole("option", { name: en("projectManage.destinationDenied", { name }), exact: true })).toHaveAttribute("aria-disabled", "true");
  }
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeVisible();
  await expect(dialogButton(page, "projectManage.moveSubmit")).toBeDisabled();
  await closeManagement(page);

  // The tab's detach control on the operator's project opens the dialog, which offers no confirmation.
  await tabRegistration(page, "web").getByRole("button", { name: en("project.detach"), exact: true }).click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "web" }))).toBeFocused();
  await expect(dialog(page).getByText(en("projectManage.blocker.denied"))).toBeVisible();
  await expect(dialogButton(page, "project.detach")).toBeDisabled();
  await closeManagement(page);
  expect(fixture.mutationCalls).toEqual([]);

  // Another administrator takes the maintainer role after the dialog read it: the controller refuses the one request.
  await page.locator("#account-project").selectOption(DOCS_PROJECT_ID);
  await expect(tabRegistration(page, "docs")).toBeVisible();
  await openManagement(page, "Fixture Docs");
  await dialogButton(page, "projectManage.archive").click();
  await expect(dialogButton(page, "projectManage.archive")).toBeEnabled();
  fixture.projects[2]!.permissions = rolePermissions("operator");
  await dialogButton(page, "projectManage.archive").click();
  await expect(dialog(page).getByText(en("projectManage.failure.access"))).toBeVisible();
  await expect(dialog(page).getByText(en("projectManage.reasonCode", { reason: "permission_denied" }))).toBeVisible();
  // The dialog read the state again: the current access now denies the confirmation, and nothing was resent.
  await expect(dialog(page).getByText(en("projectManage.blocker.denied"))).toBeVisible();
  await expect(dialogButton(page, "projectManage.archive")).toBeDisabled();
  await settle();
  expect(mutations(fixture).map(call => [call.operation, call.body])).toEqual([["project.archive", { projectId: DOCS_PROJECT_ID, expectedRevision: 1 }]]);
  expect(fixture.projects[2]).toMatchObject({ status: "active" });
  expectMutationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Manage projects: a revision or mapping conflict is refused, refreshed and never resent; a stale view blocks until the user takes the current state", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [
      project(FIXTURE_PROJECT_ID, "Fixture Web", [fixtureRegistration("web")]),
      project(OTHER_PROJECT_ID, "Fixture API", [fixtureRegistration("api", { port: 3100 })]),
    ],
  });
  await expect(tabRegistration(page, "web")).toBeVisible();
  await openManagement(page, "Fixture Web");

  // Another administrator archived and restored the project after the dialog read revision 1.
  await dialogButton(page, "projectManage.archive").click();
  await expect(fact(page, "projectManage.fact.revision")).toHaveText("1");
  fixture.projects[0]!.revision = 3;
  await dialogButton(page, "projectManage.archive").click();
  await expect(dialog(page).getByText(en("projectManage.failure.conflict"))).toBeVisible();
  await expect(dialog(page).getByText(en("projectManage.reason.revisionConflict"))).toBeVisible();
  await expect(dialog(page).getByText(en("projectManage.reasonCode", { reason: "revision_conflict" }))).toBeVisible();
  // The refresh after the conflict shows the change; the confirmation stays bound to what was reviewed.
  await expect(dialog(page).getByText(en("projectManage.blocker.changed"))).toBeVisible();
  await expect(dialogButton(page, "projectManage.archive")).toBeDisabled();
  await settle();
  expect(mutations(fixture)).toHaveLength(1);
  await dialogButton(page, "projectManage.reviewAgain").click();
  await expect(fact(page, "projectManage.fact.revision")).toHaveText("3");
  await dialogButton(page, "projectManage.archive").click();
  await success(page, "projectManage.done.archived", { name: "Fixture Web" });

  // A remap seen by a manual refresh before sending: blocked, nothing sent, until the current mapping is reviewed.
  await dialogButton(page, "projectManage.back").click();
  await dialog(page).getByRole("listitem").filter({ hasText: "Fixture API" }).getByRole("button").click();
  await dialogRow(page, "api").getByRole("button", { name: en("project.detach"), exact: true }).click();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("1");
  fixture.projects[1]!.registrations[0]!.mappingVersion = 5;
  await dialogButton(page, "projectManage.refresh").click();
  await expect(dialog(page).getByText(en("projectManage.blocker.changed"))).toBeVisible();
  await expect(dialogButton(page, "project.detach")).toBeDisabled();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("1");
  await dialogButton(page, "projectManage.reviewAgain").click();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("5");
  await dialogButton(page, "project.detach").click();
  await success(page, "projectManage.done.detached", { name: "api" });

  // A remap the dialog has not seen: the controller refuses the move by its mapping version.
  await dialogButton(page, "projectManage.back").click();
  await dialog(page).getByRole("listitem").filter({ hasText: "Fixture Web" }).getByRole("button").click();
  await dialogRow(page, "web").getByRole("button", { name: en("projectManage.move"), exact: true }).click();
  await chooseDestination(page, "Fixture API");
  fixture.projects[0]!.registrations[0]!.mappingVersion = 9;
  await dialogButton(page, "projectManage.moveSubmit").click();
  await expect(dialog(page).getByText(en("projectManage.reason.mappingConflict"))).toBeVisible();
  await expect(dialog(page).getByText(en("projectManage.blocker.changed"))).toBeVisible();
  await expect(dialogButton(page, "projectManage.moveSubmit")).toBeDisabled();
  await dialogButton(page, "projectManage.reviewAgain").click();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("9");
  await dialogButton(page, "projectManage.moveSubmit").click();
  await success(page, "projectManage.done.moved", { name: "web", destination: "Fixture API" });

  const calls = mutations(fixture);
  expect(calls.map(call => [call.operation, call.body])).toEqual([
    ["project.archive", { projectId: FIXTURE_PROJECT_ID, expectedRevision: 1 }],
    ["project.archive", { projectId: FIXTURE_PROJECT_ID, expectedRevision: 3 }],
    ["registration.detach", { registrationId: "api", expectedMappingVersion: 5 }],
    ["registration.move", { registrationId: "web", expectedMappingVersion: 1, destinationProjectId: OTHER_PROJECT_ID }],
    ["registration.move", { registrationId: "web", expectedMappingVersion: 9, destinationProjectId: OTHER_PROJECT_ID }],
  ]);
  // A refused intent and its corrected successor are two intents with two keys.
  expect(new Set(calls.map(call => call.idempotencyKey)).size).toBe(calls.length);
  expectMutationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Manage projects: a pending change holds the dialog; an unknown outcome is re-read, never resent, and repeating the same change reuses its key", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [project(FIXTURE_PROJECT_ID, "Fixture Web", [fixtureRegistration("web")])],
  });
  await expect(tabRegistration(page, "web")).toBeVisible();
  await openManagement(page, "Fixture Web");

  // While the request is pending the dialog cannot be closed and its actions are disabled.
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  once(fixture, async () => { await gate; return null; });
  await dialogButton(page, "projectManage.archive").click();
  await dialogButton(page, "projectManage.archive").click();
  await expect(dialog(page).getByText(en("projectManage.saving"))).toBeVisible();
  for (const key of ["projectManage.archive", "common.cancel", "projectManage.refresh"] as const) await expect(dialogButton(page, key)).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeVisible();
  expect(mutations(fixture)).toHaveLength(1);
  open();
  await success(page, "projectManage.done.archived", { name: "Fixture Web" });

  // The connection drops before the controller decided: the outcome is unknown to the page.
  await dialogButton(page, "projectManage.restore").click();
  once(fixture, "abort");
  await dialogButton(page, "projectManage.restore").click();
  await expect(dialog(page).getByText(en("projectManage.failure.unknown"))).toBeVisible();
  await expect(dialog(page).getByText(en("projectManage.reasonCode", { reason: "transport_failed" }))).toBeVisible();
  // Re-read, unchanged: the user may decide again, and nothing went out on its own.
  await expect(fact(page, "projectManage.fact.revision")).toHaveText("2");
  await expect(dialogButton(page, "projectManage.restore")).toBeEnabled();
  await settle();
  expect(mutations(fixture, "project.restore")).toHaveLength(1);
  await dialogButton(page, "projectManage.restore").click();
  await success(page, "projectManage.done.restored", { name: "Fixture Web" });
  const [lost, repeated] = mutations(fixture, "project.restore");
  expect(repeated!.body).toEqual(lost!.body);
  expect(repeated!.idempotencyKey).toBe(lost!.idempotencyKey);

  // The controller detached it and the answer was lost: the re-read shows the registration gone, and nothing is resent.
  await dialogRow(page, "web").getByRole("button", { name: en("project.detach"), exact: true }).click();
  once(fixture, { commit: true, deliver: "abort" });
  await dialogButton(page, "project.detach").click();
  await expect(dialog(page).getByText(en("projectManage.failure.unknown"))).toBeVisible();
  await expect(dialog(page).getByText(en("projectManage.blocker.gone"))).toBeVisible();
  await expect(dialogButton(page, "project.detach")).toBeDisabled();
  // The tab re-read after the unknown outcome too.
  await expect(tabRegistration(page, "web")).toHaveCount(0);
  await settle();
  expect(mutations(fixture, "registration.detach")).toHaveLength(1);
  expect([...fixture.committedMutations.values()]).toEqual(["project.archive", "project.restore", "registration.detach"]);
  expectMutationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Manage projects: a session lost under a mutation or a dialog read ends the session; nothing is resent after signing in again", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(tabRegistration(page, "web")).toBeVisible();
  await openManagement(page, "Fixture Web");
  await dialogButton(page, "projectManage.attach").click();
  await dialog(page).getByLabel(en("projectManage.registrationName"), { exact: true }).fill("lost-draft");
  await dialog(page).getByLabel(en("add.repositoryPath"), { exact: true }).fill("/fixture/lost-draft");

  fixture.session = null;
  await dialogButton(page, "projectManage.attachSubmit").click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.locator("[data-sign-in-notice]")).toContainText(en("account.sessionLost"));
  await expect(dialog(page)).toHaveCount(0);
  expect(mutations(fixture).map(call => call.operation)).toEqual(["registration.attach"]);
  expect(fixture.projects[0]!.registrations.map(registration => registration.registrationId)).toEqual(["web"]);

  await page.getByLabel("Email address").fill("user@example.com");
  await page.getByLabel("Password", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(tabRegistration(page, "web")).toBeVisible();
  // A new dialog session: no draft, nothing resent.
  await openManagement(page, "Fixture Web");
  await dialogButton(page, "projectManage.attach").click();
  await expect(dialog(page).getByLabel(en("projectManage.registrationName"), { exact: true })).toHaveValue("");
  expect(await page.evaluate(() => document.documentElement.outerHTML)).not.toContain("/fixture/lost-draft");

  // A 401 on the dialog's own read ends the session as well.
  fixture.session = null;
  await dialogButton(page, "projectManage.refresh").click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.locator("[data-sign-in-notice]")).toContainText(en("account.sessionLost"));
  await settle();
  expect(mutations(fixture)).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test("Manage projects: registrations beyond the first 16 are read page by page and changed from the tab and the dialog; discovery keeps its notice", async ({ page }) => {
  const wide = Array.from({ length: 18 }, (_, index) => fixtureRegistration(`wide-${String(index).padStart(2, "0")}`, { port: 4000 + index, mappingVersion: 10 + index }));
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [project(FIXTURE_PROJECT_ID, "Wide project", wide), project(OTHER_PROJECT_ID, "Fixture API", [fixtureRegistration("api", { port: 3100 })])],
  });
  await expect(page.locator("[data-project-detail] [data-project-registration]")).toHaveCount(18);
  // Discovery covers the first 16 and says so; the 17th and 18th are shown without worktrees.
  await page.getByRole("button", { name: en("accountProjects.loadWorktrees"), exact: true }).click();
  await expect(page.locator("[data-worktree-registrations-truncated]")).toHaveText(en("accountProjects.worktreeRegistrationsTruncated", { count: 16 }));
  await expect(tabRegistration(page, "wide-17").locator("[data-project-worktree]")).toHaveCount(0);

  // The 18th registration's own control: the dialog reads every compact page and binds the detach to its version.
  await tabRegistration(page, "wide-17").getByRole("button", { name: en("project.detach"), exact: true }).click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "wide-17" }))).toBeFocused();
  expect(compactReads(fixture, FIXTURE_PROJECT_ID)).toEqual([
    { projectId: FIXTURE_PROJECT_ID, compact: true }, { projectId: FIXTURE_PROJECT_ID, compact: true, afterRegistrationId: "wide-15" },
  ]);
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("27");
  await expect(fact(page, "project.port")).toHaveText("4017");
  await dialogButton(page, "project.detach").click();
  await success(page, "projectManage.done.detached", { name: "wide-17" });
  await expect(dialog(page).getByRole("heading", { name: en("projectManage.registrationsTitle", { count: 17 }), exact: true })).toBeVisible();

  // The list caps a project at 16 entries and says there are more; the project view shows every one.
  await dialogButton(page, "projectManage.back").click();
  await expect(dialog(page).getByRole("listitem").filter({ hasText: "Wide project" })).toContainText(en("projectManage.registrationCountMore", { count: 16 }));
  await dialog(page).getByRole("listitem").filter({ hasText: "Wide project" }).getByRole("button").click();
  await expect(dialogRow(page, "wide-16")).toBeVisible();
  await dialogRow(page, "wide-16").getByRole("button", { name: en("projectManage.move"), exact: true }).click();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("26");
  await chooseDestination(page, "Fixture API");
  await dialogButton(page, "projectManage.moveSubmit").click();
  await success(page, "projectManage.done.moved", { name: "wide-16", destination: "Fixture API" });
  await expect(dialogRow(page, "wide-16")).toBeVisible();

  expect(mutations(fixture).map(call => [call.operation, call.body])).toEqual([
    ["registration.detach", { registrationId: "wide-17", expectedMappingVersion: 27 }],
    ["registration.move", { registrationId: "wide-16", expectedMappingVersion: 26, destinationProjectId: OTHER_PROJECT_ID }],
  ]);
  await closeManagement(page);
  await expect(page.locator("[data-project-detail] [data-project-registration]")).toHaveCount(16);
  await expect(tabRegistration(page, "wide-16")).toHaveCount(0);
  expectMutationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Manage projects: long names fit the dialog at 320 and 390 px in English and Polish with the confirmation reachable", async ({ page }) => {
  const long = "A project with a remarkably long name that has to wrap inside the management dialog";
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [project(FIXTURE_PROJECT_ID, long, [fixtureRegistration("registration-with-a-long-identifier-for-the-dialog-layout")])],
  });
  await expect(page.locator("[data-project-detail]")).toBeVisible();
  await page.locator('[data-detach-registration="registration-with-a-long-identifier-for-the-dialog-layout"]').click();
  await expect(dialog(page)).toBeVisible();
  for (const locale of ["en", "pl"] as const) {
    if (locale === "pl") {
      await closeManagement(page);
      await page.getByRole("button", { name: translate("en", "language.label"), exact: true }).click();
      await page.locator('[data-detach-registration="registration-with-a-long-identifier-for-the-dialog-layout"]').click();
    }
    const confirm = page.getByRole("dialog").getByRole("button", { name: translate(locale, "project.detach"), exact: true });
    for (const viewport of [{ width: 390, height: 800 }, { width: 320, height: 640 }]) {
      await page.setViewportSize(viewport);
      await expect(confirm).toBeVisible();
      await expect(page.getByRole("dialog").getByRole("heading", { level: 3 })).toContainText("registration-with-a-long-identifier-for-the-dialog-layout");
      // Nothing in the dialog overflows sideways: long names and IDs wrap. Each offender is named, so a failure shows which element and by how much.
      // The close button's visually hidden name is a 1 px clipped box by design, never visible content; it is the only one skipped.
      await expect(page.getByRole("dialog").locator(".sr-only")).toHaveText([translate(locale, "common.close")]);
      expect(await page.getByRole("dialog").evaluate(root => [root, ...root.querySelectorAll("*")]
        .filter(element => !element.matches(".sr-only"))
        .filter(element => element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflowX !== "visible")
        .map(element => {
          const slot = element.getAttribute("data-slot");
          const text = (element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
          const tag = `<${element.tagName.toLowerCase()}${slot ? ` data-slot="${slot}"` : ""} class="${element.getAttribute("class") ?? ""}">`;
          return `${tag} overflow-x ${getComputedStyle(element).overflowX}, scrollWidth ${element.scrollWidth} > clientWidth ${element.clientWidth}: "${text}"`;
        })), `${locale} at ${viewport.width} px`).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      await confirm.scrollIntoViewIfNeeded();
      await expect(confirm).toBeInViewport();
      const box = (await confirm.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    }
  }
  expect(fixture.mutationCalls).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

// ---------------------------------------------------------------------------
// Claims and managed-server control from the account Projects tab (D3-4/D3-5). The controls are offered only on
// request, which reads `session.describe` for the account's permissions on the project; each action is the shared
// `claim.*` or `runtime.*` operation under the cookie and the tab's binding, with one idempotency key per intent
// (none for a renewal). A claim only reserves: it never starts the server. Stop, restart, switch and a forced
// release ask first, and a failure shows fixed localized text, never the controller's.
// ---------------------------------------------------------------------------

const showControls = async (page: Page) => {
  await page.locator("[data-account-controls-toggle]").click();
  await expect(tabRegistration(page, "web").locator('[data-registration-controls="web"]')).toBeVisible();
};
const controlsOf = (page: Page) => tabRegistration(page, "web").locator('[data-registration-controls="web"]');
const lifecycle = (fixture: AccountFixture) => fixture.lifecycleCalls.map(call => [call.operation, call.body]);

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

// ---------------------------------------------------------------------------
// Configuration from the account Projects tab (D3-6). Each registration's "Configuration" toggle, shown with the
// claims and server controls, opens a section that reads `config.read` (names and structure, never a literal) and
// discovers presets (`test_preset.list`) only on its own request. The environment and HTTPS dialogs are the shared
// ones: names and literal values are separate operations, literals are read only on "Show values" and leave with the
// dialog, and nothing restarts the server. An account with `secrets:*` but no `config:read` gets the values alone,
// per row when it may read the project, or by a typed registration ID when it may not. The fixture decides each
// operation over the registration's stored configuration as the controller does.
// ---------------------------------------------------------------------------

/** Literals the store holds; none of them may reach the page unless a values read asked for it. */
const LITERAL = "fixture-literal-7f3a";
const NEXT_LITERAL = "fixture-literal-9c1e";
const STAGING_LITERAL = "https://staging.fixture.invalid";
const configurationToggle = (page: Page) => tabRegistration(page, "web").locator("[data-configuration-toggle]");
const configurationSection = (page: Page) => tabRegistration(page, "web").locator('[data-configuration-section="web"]');
const sectionNotice = (page: Page) => configurationSection(page).locator("[data-configuration-notice]");
/** The value one field of the section shows. */
const sectionField = (page: Page, key: TranslationKey) =>
  configurationSection(page).locator("dt").filter({ hasText: new RegExp(`^${en(key)}$`) }).locator("+ dd");
const environmentDialog = (page: Page) => page.getByRole("dialog", { name: en("environment.title") });
const tlsDialog = (page: Page) => page.getByRole("dialog", { name: en("tls.title") });
const configurationOps = (fixture: AccountFixture) => fixture.configurationCalls.map(call => call.operation);
const configurationReads = (fixture: AccountFixture, operation: string) => fixture.configurationCalls.filter(call => call.operation === operation);
const configurationWrites = (fixture: AccountFixture) =>
  fixture.configurationCalls.filter(call => isConfigurationMutation(call.operation)).map(call => [call.operation, call.body] as const);
const storedConfiguration = (fixture: AccountFixture) => configurationOf(fixture.projects[0]!.registrations[0]!);
const developmentProfile = (name: string, environment: Record<string, string | null>) => ({ name, environment });
const PRESETS: FixtureConfiguration["presets"] = { "/fixture/web": [{ id: "node:test", timeoutMs: 900_000, enqueueable: true }] };

/** One project with the `web` registration at revision 3 holding `LITERAL`, plus `extra`; the maintainer role unless given. */
function configuredProjects(extra: Partial<FixtureConfiguration> = {}, registration: Partial<FixtureRegistration> = {}, permissions?: readonly ProjectPermission[]): FixtureProject[] {
  const configuration = fixtureConfiguration({ revision: 3, environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL })], ...extra });
  return [project(FIXTURE_PROJECT_ID, "Fixture Web", [fixtureRegistration("web", { configuration, ...registration })], permissions ? { permissions } : {})];
}

/** Whether a literal is anywhere on the page: in its markup or in any field's current value. */
const literalShown = (page: Page, literal: string) => page.evaluate(value => document.documentElement.outerHTML.includes(value)
  || [...document.querySelectorAll("input, textarea")].some(field => (field as HTMLInputElement | HTMLTextAreaElement).value.includes(value)), literal);

async function openConfiguration(page: Page) {
  await showControls(page);
  await configurationToggle(page).click();
  await expect(configurationSection(page)).toBeVisible();
}

/** Asks for the controls and waits until the account's configuration offer (or its absence) is shown. */
async function askForControls(page: Page) {
  await page.locator("[data-account-controls-toggle]").click();
  await expect(tabRegistration(page, "web").locator("[data-registration-configuration]")).toBeVisible();
}

async function chooseOption(page: Page, trigger: Locator, name: string) {
  await trigger.click();
  await page.getByRole("option", { name, exact: true }).click();
}

/**
 * Every configuration request carried the cookie alone and a binding the store issued to this session; a write
 * carried a key in the dialog's form and a read none. Nothing reached a retired route.
 */
function expectConfigurationTransport(fixture: AccountFixture) {
  const secrets = new Set(fixture.coordination.sessions.map(session => session.secret));
  for (const call of fixture.configurationCalls) {
    expect(call).toMatchObject({ authorization: null, productToken: null });
    if (isConfigurationMutation(call.operation)) expect(call.idempotencyKey).toMatch(KEY);
    else expect(call.idempotencyKey).toBeNull();
    expect(secrets.has(call.coordination ?? "")).toBe(true);
  }
  expect(fixture.requests.filter(request => request.path.startsWith("/api/runtime/") || request.path.startsWith("/api/projects"))).toEqual([]);
}

test("Configuration: nothing is read until the section opens, which reads names only; presets are discovered on request and their profile and timeout set", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({
      testEnvironmentProfiles: [{ name: "ci", environment: {}, nodeEnv: "test", requiredVariables: [], policy: { mode: "clean", serverProfile: null } }],
      presets: PRESETS,
    }),
  });
  await showControls(page);
  await expect(configurationToggle(page)).toHaveAttribute("aria-expanded", "false");
  await settle();
  expect(fixture.configurationCalls).toEqual([]);

  await configurationToggle(page).click();
  await expect(sectionField(page, "accountConfiguration.launchPreset")).toHaveText(en("preset.node"));
  await expect(sectionField(page, "accountConfiguration.command")).toHaveText("pnpm dev");
  await expect(sectionField(page, "accountConfiguration.profile")).toHaveText("default");
  await expect(sectionField(page, "accountConfiguration.tls")).toHaveText(en("tls.off"));
  expect(fixture.configurationCalls.map(call => [call.operation, call.body])).toEqual([["config.read", { registrationId: "web" }]]);
  expect(await literalShown(page, LITERAL)).toBe(false);
  // Discovery scans the worktrees, so it waits for its own request.
  await settle();
  expect(configurationOps(fixture)).toEqual(["config.read"]);

  await configurationSection(page).locator("[data-discover-presets]").click();
  const preset = configurationSection(page).locator('[data-account-preset="node:test"]');
  await expect(preset).toContainText("test");
  await expect(preset).toContainText("node");
  await expect(preset).toContainText(en("presetTimeout.defaultHint", { seconds: 900 }));
  expect(fixture.configurationCalls.map(call => [call.operation, call.body])).toEqual([
    ["config.read", { registrationId: "web" }], ["test_preset.list", { registrationId: "web" }],
  ]);

  // The test profile: a structure write, shown once the structure was read again.
  const profileSelect = preset.getByLabel(en("testProfile.label"), { exact: true });
  await expect(profileSelect).toHaveText(en("testProfile.automatic"));
  await chooseOption(page, profileSelect, "ci");
  await expect(sectionNotice(page)).toHaveText(en("testProfile.assigned", { profile: "ci" }));
  await expect(profileSelect).toHaveText("ci");
  await expect(preset).toContainText(en("testProfile.clean"));
  expect(configurationWrites(fixture)).toEqual([
    ["test_preset.assign_profile", { registrationId: "web", expectedMappingVersion: 1, presetId: "node:test", name: "ci" }],
  ]);
  expect(storedConfiguration(fixture)).toMatchObject({ revision: 4, testPresetProfiles: { "node:test": "ci" } });

  // The timeout carries the worktree it was discovered in and the revision it was decided on.
  const timeout = preset.getByLabel(en("presetTimeout.label"), { exact: true });
  await timeout.fill("120");
  await preset.getByRole("button", { name: en("common.save"), exact: true }).click();
  await expect(sectionNotice(page)).toHaveText(en("presetTimeout.saved", { seconds: 120 }));
  await expect(preset).toContainText(en("presetTimeout.overrideHint", { seconds: 120 }));
  expect(configurationWrites(fixture)[1]).toEqual(["preset.timeout_set", {
    registrationId: "web", expectedMappingVersion: 1, worktreePath: "/fixture/web", presetId: "node:test", timeoutMs: 120_000, expectedRevision: 4,
  }]);
  await preset.getByRole("button", { name: en("presetTimeout.useDefault"), exact: true }).click();
  await expect(sectionNotice(page)).toHaveText(en("presetTimeout.cleared"));
  await expect(preset).toContainText(en("presetTimeout.defaultHint", { seconds: 900 }));
  expect(configurationWrites(fixture)[2]).toEqual(["preset.timeout_set", {
    registrationId: "web", expectedMappingVersion: 1, worktreePath: "/fixture/web", presetId: "node:test", timeoutMs: null, expectedRevision: 5,
  }]);
  expect(storedConfiguration(fixture)).toMatchObject({ revision: 6, testPresetTimeouts: {} });

  // A write reads the structure again; nothing starts, stops or restarts the server.
  expect(configurationReads(fixture, "config.read").length).toBeGreaterThanOrEqual(2);
  expect(fixture.lifecycleCalls).toEqual([]);
  expect(await literalShown(page, LITERAL)).toBe(false);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: names and values are separate operations; values are read only on request and leave with the dialog", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({}, {}, rolePermissions("maintainer", "secrets")) });
  await openConfiguration(page);
  await configurationSection(page).getByRole("button", { name: en("environment.settings"), exact: true }).click();
  const dialog = environmentDialog(page);
  const names = dialog.getByLabel(en("environment.variables"), { exact: true });
  const showValues = dialog.getByRole("button", { name: en("environment.showValues"), exact: true });
  const saveValues = dialog.getByRole("button", { name: en("environment.saveValues"), exact: true });
  const saveNames = dialog.getByRole("button", { name: en("environment.saveNames"), exact: true });
  const tokenValue = dialog.locator('[data-environment-value="API_TOKEN"] input');
  await expect(names).toHaveValue("API_TOKEN");
  expect(await literalShown(page, LITERAL)).toBe(false);
  expect(configurationOps(fixture)).toEqual(["config.read"]);

  // A literal is read only on request, and leaves with the dialog.
  await showValues.click();
  await expect(tokenValue).toHaveValue(LITERAL);
  expect(fixture.configurationCalls[1]).toMatchObject({ operation: "profile.values_read", body: { registrationId: "web", name: "default" } });
  // The dialog also has its own close control, so it is closed by the keyboard.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(await literalShown(page, LITERAL)).toBe(false);
  await configurationSection(page).getByRole("button", { name: en("environment.settings"), exact: true }).click();
  await expect(showValues).toBeVisible();
  expect(await literalShown(page, LITERAL)).toBe(false);
  expect(configurationReads(fixture, "profile.values_read")).toHaveLength(1);

  // Values: only the changed name is sent.
  await showValues.click();
  await tokenValue.fill(NEXT_LITERAL);
  await saveValues.click();
  await expect(sectionNotice(page)).toHaveText(en("environment.valuesSaved", { name: "web", profile: "default" }));
  expect(configurationWrites(fixture)).toEqual([
    ["profile.values_set", { registrationId: "web", expectedMappingVersion: 1, name: "default", values: { API_TOKEN: NEXT_LITERAL } }],
  ]);

  // Names: the structure save carries no value, keeps the literal of the retained name, and carries the revision
  // the dialog shows, which the values write it made advanced.
  const namesRevision = storedConfiguration(fixture).revision;
  await names.fill("API_TOKEN\nSECOND_NAME");
  await saveNames.click();
  await expect(sectionNotice(page)).toHaveText(en("environment.saved", { name: "web" }));
  expect(configurationWrites(fixture)[1]).toEqual(["profile.structure_save", {
    registrationId: "web", expectedMappingVersion: 1, name: "default", variableNames: ["API_TOKEN", "SECOND_NAME"], expectedRevision: namesRevision,
  }]);
  expect(storedConfiguration(fixture).environmentProfiles).toEqual([developmentProfile("default", { API_TOKEN: NEXT_LITERAL, SECOND_NAME: null })]);

  // Unsetting a literal is its own control and is sent as null.
  await dialog.getByRole("button", { name: en("environment.unsetValue", { variable: "API_TOKEN" }), exact: true }).click();
  await saveValues.click();
  await expect.poll(() => configurationWrites(fixture).length).toBe(3);
  expect(configurationWrites(fixture)[2]).toEqual(["profile.values_set", { registrationId: "web", expectedMappingVersion: 1, name: "default", values: { API_TOKEN: null } }]);
  await expect.poll(() => storedConfiguration(fixture).environmentProfiles[0]!.environment).toEqual({ API_TOKEN: null, SECOND_NAME: null });

  // A new profile is offered for deletion; once active, neither it nor the default is.
  const deleteProfile = dialog.getByRole("button", { name: en("environment.delete"), exact: true });
  const activate = dialog.getByRole("button", { name: en("environment.activate"), exact: true });
  await dialog.getByLabel(en("environment.profileName"), { exact: true }).fill("staging");
  await names.fill("STAGING_URL");
  const stagingRevision = storedConfiguration(fixture).revision;
  await saveNames.click();
  await expect(deleteProfile).toBeVisible();
  expect(configurationWrites(fixture)[3]).toEqual(["profile.structure_save", {
    registrationId: "web", expectedMappingVersion: 1, name: "staging", variableNames: ["STAGING_URL"], expectedRevision: stagingRevision,
  }]);
  const revision = storedConfiguration(fixture).revision;
  await activate.click();
  await expect(sectionNotice(page)).toHaveText(en("environment.selected", { profile: "staging" }));
  expect(configurationWrites(fixture)[4]).toEqual(["profile.select", { registrationId: "web", expectedMappingVersion: 1, name: "staging", expectedRevision: revision }]);
  await expect(deleteProfile).toHaveCount(0);
  await expect(activate).toHaveCount(0);
  await chooseOption(page, dialog.getByLabel(en("environment.profile"), { exact: true }), "default");
  await expect(names).toHaveValue("API_TOKEN\nSECOND_NAME");
  await expect(deleteProfile).toHaveCount(0);
  await expect(activate).toBeVisible();
  await expect(sectionField(page, "accountConfiguration.profile")).toHaveText("staging");

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(await literalShown(page, NEXT_LITERAL)).toBe(false);
  expect(fixture.lifecycleCalls).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: a running server holds the active profile, activation and HTTPS until the user stops it; nothing restarts it", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({
      environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { STAGING_URL: null })],
    }, { phase: "running", startedAt: "2030-01-01T00:00:00.000Z" }),
  });
  await openConfiguration(page);
  await configurationSection(page).getByRole("button", { name: en("environment.settings"), exact: true }).click();
  const dialog = environmentDialog(page);
  const saveNames = dialog.getByRole("button", { name: en("environment.saveNames"), exact: true });
  await expect(dialog.getByText(en("environment.restartHint"), { exact: true })).toBeVisible();
  await expect(saveNames).toBeDisabled();
  await chooseOption(page, dialog.getByLabel(en("environment.profile"), { exact: true }), "staging");
  await expect(dialog.getByText(en("environment.stopBeforeActivate"), { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: en("environment.activate"), exact: true })).toBeDisabled();
  // Another profile's names may change while the server runs.
  await dialog.getByLabel(en("environment.variables"), { exact: true }).fill("STAGING_URL\nSTAGING_KEY");
  await expect(saveNames).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  const tlsButton = configurationSection(page).getByRole("button", { name: en("tls.settings"), exact: true });
  const tlsSave = tlsDialog(page).getByRole("button", { name: en("common.save"), exact: true });
  await tlsButton.click();
  await expect(tlsDialog(page).getByText(en("tls.stopBeforeSave"), { exact: true })).toBeVisible();
  await expect(tlsSave).toBeDisabled();
  await tlsDialog(page).getByRole("button", { name: en("common.cancel"), exact: true }).click();
  expect(configurationWrites(fixture)).toEqual([]);

  // Only the user's own stop changes the server.
  await controlsOf(page).getByRole("button", { name: en("row.stop"), exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: en("row.stop"), exact: true }).click();
  await expect(tabRegistration(page, "web")).toContainText(en("phase.stopped"));

  await tlsButton.click();
  await expect(tlsDialog(page).getByText(en("tls.stopBeforeSave"), { exact: true })).toHaveCount(0);
  await chooseOption(page, tlsDialog(page).getByLabel(en("tls.mode"), { exact: true }), en("tls.custom"));
  // No file picker on the account dashboard: the paths are typed.
  await expect(tlsDialog(page).getByText(en("tls.typedPathsHint"), { exact: true })).toBeVisible();
  await tlsDialog(page).getByLabel(en("tls.privateKey"), { exact: true }).fill("/fixture/certs/dev-key.pem");
  await tlsDialog(page).getByLabel(en("tls.certificate"), { exact: true }).fill("/fixture/certs/dev-cert.pem");
  await tlsSave.click();
  await expect(sectionNotice(page)).toHaveText(en("tls.saved", { name: "web" }));
  await expect(tlsDialog(page)).toHaveCount(0);
  await expect(sectionField(page, "accountConfiguration.tls")).toHaveText(en("tls.custom"));
  expect(configurationWrites(fixture)).toEqual([["config.tls_set", {
    registrationId: "web", expectedMappingVersion: 1, mode: "custom", keyPath: "/fixture/certs/dev-key.pem", certPath: "/fixture/certs/dev-cert.pem", caPath: null,
  }]]);
  await settle();
  expect(lifecycle(fixture)).toEqual([["runtime.stop", { registrationId: "web", expectedMappingVersion: 1 }]]);
  await expect(tabRegistration(page, "web")).toContainText(en("phase.stopped"));
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: another session's claim refuses a write with fixed localized text in the open dialog, and the structure is read again", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({}, {
      claim: "other", claimWorktreePath: "/fixture/web", forceReleaseClaimId: fixtureClaimId(7), claimHolder: { kind: "agent", accountId: null },
    }),
  });
  await openConfiguration(page);
  await configurationSection(page).getByRole("button", { name: en("tls.settings"), exact: true }).click();
  await chooseOption(page, tlsDialog(page).getByLabel(en("tls.mode"), { exact: true }), en("tls.generated"));
  await tlsDialog(page).getByRole("button", { name: en("common.save"), exact: true }).click();
  await expect(tlsDialog(page).locator("[data-dialog-failure]"))
    .toHaveText(`${en("projectManage.failure.conflict")} ${en("registration.reason.claimHeld")}`);
  await expect(tlsDialog(page)).toBeVisible();
  await expect.poll(() => configurationReads(fixture, "config.read").length).toBe(2);
  expect(configurationWrites(fixture)).toEqual([["config.tls_set", { registrationId: "web", expectedMappingVersion: 1, mode: "generated", keyPath: null, certPath: null, caPath: null }]]);
  expect(storedConfiguration(fixture)).toMatchObject({ revision: 3, tlsMode: "off" });
  await settle();
  expect(configurationWrites(fixture)).toHaveLength(1);
  expect(fixture.lifecycleCalls).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: an activation decided on an older revision is refused, the dialog offers the new state, and the next decision carries it", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({ environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { STAGING_URL: null })] }),
  });
  await openConfiguration(page);
  await configurationSection(page).getByRole("button", { name: en("environment.settings"), exact: true }).click();
  const dialog = environmentDialog(page);
  const activate = dialog.getByRole("button", { name: en("environment.activate"), exact: true });
  await chooseOption(page, dialog.getByLabel(en("environment.profile"), { exact: true }), "staging");
  // Another session changes the configuration meanwhile.
  Object.assign(storedConfiguration(fixture), { revision: 7, args: ["dev", "--turbo"] });
  await activate.click();
  await expect(dialog.locator("[data-dialog-failure]"))
    .toHaveText(`${en("projectManage.failure.conflict")} ${en("configuration.reason.revisionConflict")}`);
  await expect(sectionField(page, "accountConfiguration.command")).toHaveText("pnpm dev --turbo");
  await expect(dialog.locator("[data-configuration-changed]")).toContainText(en("environment.changedElsewhere"));
  expect(storedConfiguration(fixture).selectedEnvironmentProfile).toBe("default");

  await dialog.getByRole("button", { name: en("environment.reload"), exact: true }).click();
  await expect(dialog.locator("[data-configuration-changed]")).toHaveCount(0);
  await chooseOption(page, dialog.getByLabel(en("environment.profile"), { exact: true }), "staging");
  await activate.click();
  await expect(sectionNotice(page)).toHaveText(en("environment.selected", { profile: "staging" }));
  expect(configurationWrites(fixture)).toEqual([
    ["profile.select", { registrationId: "web", expectedMappingVersion: 1, name: "staging", expectedRevision: 3 }],
    ["profile.select", { registrationId: "web", expectedMappingVersion: 1, name: "staging", expectedRevision: 7 }],
  ]);
  // A refused decision is a new intent once decided again: its key is not reused.
  const [refusedKey, acceptedKey] = fixture.configurationCalls.filter(call => call.operation === "profile.select").map(call => call.idempotencyKey);
  expect(acceptedKey).not.toBe(refusedKey);
  expect(storedConfiguration(fixture)).toMatchObject({ revision: 8, selectedEnvironmentProfile: "staging" });
  expect(fixture.lifecycleCalls).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: a reader sees names and presets but is offered no change and no literal", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, {}, rolePermissions("reader")) });
  await askForControls(page);
  await configurationToggle(page).click();
  await expect(sectionField(page, "accountConfiguration.profile")).toHaveText("default");

  await configurationSection(page).getByRole("button", { name: en("environment.settings"), exact: true }).click();
  const dialog = environmentDialog(page);
  await expect(dialog.getByLabel(en("environment.variables"), { exact: true })).toHaveValue("API_TOKEN");
  await expect(dialog.getByLabel(en("environment.variables"), { exact: true })).toHaveAttribute("readonly", "");
  await expect(dialog.locator('[data-configuration-denied="structure"]')).toHaveText(en("environment.structureDenied"));
  await expect(dialog.locator('[data-configuration-denied="values-read"]')).toHaveText(en("environment.valuesReadDenied"));
  await expect(dialog.getByRole("button", { name: en("environment.saveNames"), exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: en("environment.showValues"), exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await configurationSection(page).getByRole("button", { name: en("tls.settings"), exact: true }).click();
  await expect(tlsDialog(page).locator('[data-configuration-denied="tls"]')).toHaveText(en("configuration.writeDenied"));
  await expect(tlsDialog(page).getByRole("button", { name: en("common.save"), exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");

  // A reader holds `tests:read`, so presets are discovered, but their settings are read-only.
  await configurationSection(page).locator("[data-discover-presets]").click();
  const preset = configurationSection(page).locator('[data-account-preset="node:test"]');
  await expect(preset.locator('[data-configuration-denied="preset"]')).toHaveText(en("configuration.writeDenied"));
  await expect(preset.getByLabel(en("testProfile.label"), { exact: true })).toBeDisabled();
  await expect(preset.getByLabel(en("presetTimeout.label"), { exact: true })).toHaveAttribute("readonly", "");
  await expect(preset.getByRole("button", { name: en("common.save"), exact: true })).toHaveCount(0);

  expect(configurationOps(fixture)).toEqual(["config.read", "test_preset.list"]);
  expect(await literalShown(page, LITERAL)).toBe(false);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: without config:read or secrets the registration says so and nothing is read", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({}, {}, ["project:read", "claims:manage", "runtime:control"]) });
  await askForControls(page);
  await expect(tabRegistration(page, "web").locator('[data-registration-configuration="none"]')).toHaveText(en("accountConfiguration.denied"));
  await expect(configurationToggle(page)).toHaveCount(0);
  await settle();
  expect(fixture.configurationCalls).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: with secrets but no config:read a row offers the values alone, never the structure", async ({ page }) => {
  // A permission set no single role gives: it isolates the values-only path of a readable project.
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({
      environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { STAGING_URL: STAGING_LITERAL })],
    }, {}, ["project:read", "secrets:read", "secrets:write"]),
  });
  await askForControls(page);
  await configurationToggle(page).click();
  const section = configurationSection(page);
  await expect(section).toHaveAttribute("data-values-only");
  const values = section.locator('[data-account-profile-values="web"]');
  await expect(values).toContainText(en("accountConfiguration.valuesOnlyHint"));
  await settle();
  expect(fixture.configurationCalls).toEqual([]);

  // An empty profile name is the active profile.
  await values.locator("[data-read-values]").click();
  const token = values.locator('[data-account-value="API_TOKEN"] input');
  await expect(token).toHaveValue(LITERAL);
  await token.fill(NEXT_LITERAL);
  await values.locator("[data-save-values]").click();
  await expect(section.locator("[data-configuration-notice]")).toHaveText(en("accountConfiguration.valuesSavedActive"));

  // A named profile: the shown values go as soon as the name changes.
  await values.getByLabel(en("accountConfiguration.valuesProfile"), { exact: true }).fill("staging");
  await expect.poll(() => literalShown(page, NEXT_LITERAL)).toBe(false);
  await values.locator("[data-read-values]").click();
  await expect(values.locator('[data-account-value="STAGING_URL"] input')).toHaveValue(STAGING_LITERAL);

  // A name the profile does not declare is refused by the controller, in fixed text.
  await values.getByLabel(en("accountConfiguration.addVariable"), { exact: true }).fill("UNDECLARED");
  await values.getByRole("button", { name: en("accountConfiguration.addVariableAction"), exact: true }).click();
  await values.locator('[data-account-value="UNDECLARED"] input').fill("x");
  await values.locator("[data-save-values]").click();
  await expect(values.locator("[data-values-error]")).toHaveText(`${en("projectManage.failure.invalid")} ${en("configuration.reason.unknownVariable")}`);

  expect(fixture.configurationCalls.map(call => [call.operation, call.body])).toEqual([
    ["config.environment_values_read", { registrationId: "web" }],
    // The active profile's write carries the revision its values were read at.
    ["config.environment_values_set", { registrationId: "web", expectedMappingVersion: 1, values: { API_TOKEN: NEXT_LITERAL }, expectedRevision: 3 }],
    ["profile.values_read", { registrationId: "web", name: "staging" }],
    ["profile.values_set", { registrationId: "web", expectedMappingVersion: 1, name: "staging", values: { UNDECLARED: "x" } }],
  ]);
  expect(storedConfiguration(fixture).environmentProfiles).toEqual([
    developmentProfile("default", { API_TOKEN: NEXT_LITERAL }), developmentProfile("staging", { STAGING_URL: STAGING_LITERAL }),
  ]);
  // Closing the section drops every literal.
  await configurationToggle(page).click();
  await expect(section).toHaveCount(0);
  await expect.poll(() => literalShown(page, STAGING_LITERAL)).toBe(false);
  expect(fixture.lifecycleCalls).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: an account with secrets alone lists no project and edits values by a typed registration ID, with nothing else read", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({
      environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { STAGING_URL: null })],
    }, {}, rolePermissions("secrets")),
  });
  // `project.list` releases nothing without `project:read`.
  await expect(page.getByText(en("account.noProjects"), { exact: true })).toBeVisible();
  await expect(page.locator("[data-project-detail]")).toHaveCount(0);
  const entry = page.locator("section[data-account-registration-values]");
  const toggle = entry.locator("[data-registration-values-toggle]");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await settle();
  expect(fixture.configurationCalls).toEqual([]);
  const projectReads = fixture.projectCalls.length;

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const id = entry.locator("[data-registration-values-id]");
  const open = entry.locator("[data-registration-values-open]");
  await expect(open).toBeDisabled();
  // An ID outside the contract's grammar is refused locally.
  await id.fill("not a registration!");
  await open.click();
  await expect(entry.locator("[data-registration-values-invalid]")).toBeVisible();
  await expect(id).toHaveAttribute("aria-invalid", "true");
  await settle();
  expect(fixture.configurationCalls).toEqual([]);

  await id.fill("web");
  await open.click();
  const target = entry.locator('[data-registration-values-target="web"]');
  const values = target.locator('[data-account-profile-values="web"]');
  // The controller decides: both reading and writing without a read are offered, and the phase is unknown.
  await expect(values.locator("[data-read-values]")).toBeVisible();
  await expect(values.locator("[data-write-values]")).toBeVisible();
  await expect(values.locator("[data-values-phase-unknown]")).toBeVisible();
  await values.locator("[data-read-values]").click();
  const token = values.locator('[data-account-value="API_TOKEN"] input');
  await expect(token).toHaveValue(LITERAL);
  await token.fill(NEXT_LITERAL);
  await values.locator("[data-save-values]").click();
  await expect(target.locator("[data-registration-values-notice]")).toBeVisible();

  // Writing without a read: only the typed names are sent.
  await values.getByLabel(en("accountConfiguration.valuesProfile"), { exact: true }).fill("staging");
  await values.locator("[data-write-values]").click();
  await values.getByLabel(en("accountConfiguration.addVariable"), { exact: true }).fill("STAGING_URL");
  await values.getByRole("button", { name: en("accountConfiguration.addVariableAction"), exact: true }).click();
  await values.locator('[data-account-value="STAGING_URL"] input').fill(STAGING_LITERAL);
  await values.locator("[data-save-values]").click();
  await expect.poll(() => configurationWrites(fixture).length).toBe(2);

  // The mapping is unknown, so no write carries an expectation of it.
  expect(fixture.configurationCalls.map(call => [call.operation, call.body])).toEqual([
    ["config.environment_values_read", { registrationId: "web" }],
    ["config.environment_values_set", { registrationId: "web", values: { API_TOKEN: NEXT_LITERAL }, expectedRevision: 3 }],
    ["profile.values_set", { registrationId: "web", name: "staging", values: { STAGING_URL: STAGING_LITERAL } }],
  ]);
  expect(storedConfiguration(fixture).environmentProfiles).toEqual([
    developmentProfile("default", { API_TOKEN: NEXT_LITERAL }), developmentProfile("staging", { STAGING_URL: STAGING_LITERAL }),
  ]);

  // Editing the ID closes the editor and drops what it showed; an unknown registration is refused in fixed text.
  await id.fill("missing");
  await expect(target).toHaveCount(0);
  await expect.poll(() => literalShown(page, STAGING_LITERAL)).toBe(false);
  await open.click();
  const missing = entry.locator('[data-registration-values-target="missing"] [data-account-profile-values="missing"]');
  await missing.locator("[data-read-values]").click();
  await expect(missing.locator("[data-values-error]")).toHaveText(en("configuration.read.access"));

  // Closing the entry unmounts everything; the typed target never caused a project or structure read.
  await toggle.click();
  await expect(entry.locator("[data-registration-values-form]")).toHaveCount(0);
  // The list keeps its own poll; nothing else was read.
  expect(fixture.projectCalls.slice(projectReads).filter(call => call.operation !== "project.list")).toEqual([]);
  expect(configurationOps(fixture).filter(operation => !["config.environment_values_read", "config.environment_values_set", "profile.values_read", "profile.values_set"].includes(operation))).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: the active profile's values write carries the revision read, so another session's activation in between edits no other profile", async ({ page }) => {
  const THIRD_LITERAL = "fixture-literal-4d2b";
  // Both profiles declare the same name: without the revision, a write meant for `default` would land in `staging`.
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({
      environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { API_TOKEN: STAGING_LITERAL })],
    }, {}, rolePermissions("secrets")),
  });
  const entry = page.locator("section[data-account-registration-values]");
  await entry.locator("[data-registration-values-toggle]").click();
  await entry.locator("[data-registration-values-id]").fill("web");
  await entry.locator("[data-registration-values-open]").click();
  const target = entry.locator('[data-registration-values-target="web"]');
  const values = target.locator('[data-account-profile-values="web"]');
  const token = values.locator('[data-account-value="API_TOKEN"] input');
  const save = values.locator("[data-save-values]");
  const error = values.locator("[data-values-error]");
  // Nothing on this path reads the state again by itself, so the refusal says how to: hide the values and show them.
  const conflict = en("accountConfiguration.valuesConflict");
  const stored = () => storedConfiguration(fixture).environmentProfiles;
  const writes = () => configurationWrites(fixture);

  // The active profile (no name) is `default`, read at revision 3.
  await values.locator("[data-read-values]").click();
  await expect(token).toHaveValue(LITERAL);
  // Another session selects `staging`; nothing tells this page.
  storedConfiguration(fixture).selectedEnvironmentProfile = "staging";
  storedConfiguration(fixture).revision += 1;

  // The write still names the revision read: it is refused, and neither profile changes.
  await token.fill(NEXT_LITERAL);
  await save.click();
  await expect(error).toHaveText(conflict);
  // Saving again resends the same revision; nothing binds the draft to the newer one.
  await save.click();
  await expect.poll(() => writes().length).toBe(2);
  await expect(error).toHaveText(conflict);
  expect(writes()).toEqual([
    ["config.environment_values_set", { registrationId: "web", values: { API_TOKEN: NEXT_LITERAL }, expectedRevision: 3 }],
    ["config.environment_values_set", { registrationId: "web", values: { API_TOKEN: NEXT_LITERAL }, expectedRevision: 3 }],
  ]);
  expect(stored()).toEqual([developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { API_TOKEN: STAGING_LITERAL })]);
  // The refusal read nothing by itself: the values shown are still the ones read before.
  await settle();
  expect(configurationReads(fixture, "config.environment_values_read")).toHaveLength(1);
  await expect(token).toHaveValue(NEXT_LITERAL);

  // Reading again shows what the active profile now holds, and the write carries that revision.
  await values.locator("[data-hide-values]").click();
  await expect.poll(() => literalShown(page, NEXT_LITERAL)).toBe(false);
  await values.locator("[data-read-values]").click();
  await expect(token).toHaveValue(STAGING_LITERAL);
  await expect(error).toHaveCount(0);
  await token.fill(THIRD_LITERAL);
  await save.click();
  await expect.poll(() => writes().length).toBe(3);
  await expect(target.locator("[data-registration-values-notice]")).toBeVisible();
  expect(writes()[2]).toEqual(["config.environment_values_set", { registrationId: "web", values: { API_TOKEN: THIRD_LITERAL }, expectedRevision: 4 }]);
  expect(stored()).toEqual([developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { API_TOKEN: THIRD_LITERAL })]);
  // The write's own receipt is the revision of what is shown now: the next change carries it.
  await values.getByRole("button", { name: en("environment.unsetValue", { variable: "API_TOKEN" }), exact: true }).click();
  await save.click();
  await expect.poll(() => writes().length).toBe(4);
  expect(writes()[3]).toEqual(["config.environment_values_set", { registrationId: "web", values: { API_TOKEN: null }, expectedRevision: 5 }]);
  await expect.poll(stored).toEqual([developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { API_TOKEN: null })]);

  // Writing without reading stays possible on purpose, and carries no revision: nothing was read to guard.
  await values.locator("[data-hide-values]").click();
  await values.locator("[data-write-values]").click();
  await values.getByLabel(en("accountConfiguration.addVariable"), { exact: true }).fill("API_TOKEN");
  await values.getByRole("button", { name: en("accountConfiguration.addVariableAction"), exact: true }).click();
  await token.fill(NEXT_LITERAL);
  await save.click();
  await expect.poll(() => writes().length).toBe(5);
  expect(writes()[4]).toEqual(["config.environment_values_set", { registrationId: "web", values: { API_TOKEN: NEXT_LITERAL } }]);
  await expect.poll(stored).toEqual([developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { API_TOKEN: NEXT_LITERAL })]);

  // Only values reads and writes of the active profile were sent; no key was reused across the decisions.
  expect([...new Set(configurationOps(fixture))].sort()).toEqual(["config.environment_values_read", "config.environment_values_set"]);
  const keys = fixture.configurationCalls.filter(call => isConfigurationMutation(call.operation)).map(call => call.idempotencyKey);
  expect(new Set(keys.slice(2)).size).toBe(3);
  expect(fixture.lifecycleCalls).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: its refresh reads the structure alone, hiding it drops what it read, and a refused session ends the session", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }) });
  await openConfiguration(page);
  await configurationSection(page).locator("[data-discover-presets]").click();
  await expect(configurationSection(page).locator('[data-account-preset="node:test"]')).toBeVisible();

  // Another session's change shows only after the section's own refresh, which discovers nothing again.
  storedConfiguration(fixture).args = ["dev", "--turbo"];
  await configurationSection(page).locator("[data-configuration-refresh]").click();
  await expect(sectionField(page, "accountConfiguration.command")).toHaveText("pnpm dev --turbo");
  await settle();
  expect(configurationOps(fixture)).toEqual(["config.read", "test_preset.list", "config.read"]);

  // Hiding the section drops it; opening it again reads the structure once and asks again before discovering.
  await configurationToggle(page).click();
  await expect(configurationSection(page)).toHaveCount(0);
  await configurationToggle(page).click();
  await expect(sectionField(page, "accountConfiguration.command")).toHaveText("pnpm dev --turbo");
  await expect(configurationSection(page).locator("[data-account-preset]")).toHaveCount(0);
  await settle();
  expect(configurationOps(fixture)).toEqual(["config.read", "test_preset.list", "config.read", "config.read"]);

  // A 401 on its read ends the session.
  fixture.session = null;
  await configurationSection(page).locator("[data-configuration-refresh]").click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.locator("[data-sign-in-notice]")).toContainText(en("account.sessionLost"));
  expect(configurationWrites(fixture)).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

// ---------------------------------------------------------------------------
// Test runs of one registration on the account Projects tab (D3-7): the `test_run.*` operations under the cookie and
// the tab's binding. Nothing is read before the section opens; presets are discovered, and a run's output is read,
// only on request. The session that enqueued a run alone may cancel it.
// ---------------------------------------------------------------------------

const testsToggle = (page: Page) => tabRegistration(page, "web").locator("[data-tests-toggle]");
const testsSection = (page: Page) => tabRegistration(page, "web").locator('[data-tests-section="web"]');
const accountRun = (page: Page, runId: string) => testsSection(page).locator(`[data-account-test-run="${runId}"]`);
const testRunOps = (fixture: AccountFixture) => fixture.testRunCalls.map(call => call.operation);
const testRunWrites = (fixture: AccountFixture) =>
  fixture.testRunCalls.filter(call => isTestRunMutation(call.operation)).map(call => [call.operation, call.body] as const);
const OUTPUT = "fixture-output-5b2d";

async function openTests(page: Page) {
  await page.locator("[data-account-controls-toggle]").click();
  await testsToggle(page).click();
  await expect(testsSection(page)).toBeVisible();
}

/** Every request carried the cookie alone and a binding the store issued; a write carried a key and a read none. */
function expectTestRunTransport(fixture: AccountFixture) {
  const secrets = new Set(fixture.coordination.sessions.map(session => session.secret));
  for (const call of fixture.testRunCalls) {
    expect(call).toMatchObject({ authorization: null, productToken: null });
    if (isTestRunMutation(call.operation)) expect(call.idempotencyKey).toMatch(KEY);
    else expect(call.idempotencyKey).toBeNull();
    expect(secrets.has(call.coordination ?? "")).toBe(true);
  }
  expect(fixture.requests.filter(request => request.path.startsWith("/api/projects") || request.path.startsWith("/api/runtime/"))).toEqual([]);
}

test("Tests: nothing is read until the section opens; a run is queued with one key and cancelled, and its output is read only on request", async ({ page }) => {
  const earlier = testRunFixture({ runId: fixtureRunId(1), logs: [OUTPUT] });
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [earlier] }) });
  await page.locator("[data-account-controls-toggle]").click();
  await expect(testsToggle(page)).toHaveAttribute("aria-expanded", "false");
  await settle();
  expect(fixture.testRunCalls).toEqual([]);

  await testsToggle(page).click();
  await expect(accountRun(page, earlier.runId)).toContainText(en("testPhase.passed"));
  await settle();
  expect(testRunOps(fixture)).toEqual(["test_run.history_list"]);
  expect(fixture.configurationCalls).toEqual([]);

  // The detail reads the status; the output waits for its own request.
  const branch = "web", name = "test";
  await accountRun(page, earlier.runId).getByRole("button", { name: en("testView.detailsFor", { name, branch }), exact: true }).click();
  const detail = page.getByRole("dialog");
  await expect(detail.locator("[data-test-run-status]")).toBeVisible();
  await settle();
  expect(testRunOps(fixture)).toEqual(["test_run.history_list", "test_run.read"]);
  expect(await literalShown(page, OUTPUT)).toBe(false);
  await detail.getByRole("button", { name: en("tests.output.load"), exact: true }).click();
  await expect(detail.locator("[data-test-output]")).toContainText(OUTPUT);
  expect(testRunOps(fixture).slice(2)).toEqual(["test_run.logs"]);
  await page.keyboard.press("Escape");
  await expect(detail).toHaveCount(0);

  // Presets are discovered on request; the enqueue carries the mapping version and no reservation.
  await testsSection(page).locator("[data-tests-discover]").click();
  await testsSection(page).locator("button[data-account-test-run]").click();
  await expect(testsSection(page).locator("[data-tests-notice]")).toHaveText(en("tests.queuedNotice"));
  const queued = fixtureRunId(101);
  await expect(accountRun(page, queued)).toContainText(en("testPhase.queued"));
  expect(testRunWrites(fixture)).toEqual([
    ["test_run.enqueue", { registrationId: "web", worktreePath: "/fixture/web", presetId: "node:test", expectedMappingVersion: 1 }],
  ]);

  // This tab enqueued it, so this tab may cancel it.
  await accountRun(page, queued).getByRole("button", { name: en("tests.cancelFor", { name, branch }), exact: true }).click();
  await expect(testsSection(page).locator("[data-tests-notice]")).toHaveText(en("tests.cancelRequested"));
  await expect(accountRun(page, queued)).toContainText(en("testPhase.cancelled"));
  expect(testRunWrites(fixture)[1]).toEqual(["test_run.cancel", { runId: queued }]);
  // A test run claims nothing and starts no server.
  expect(fixture.lifecycleCalls).toEqual([]);
  expectTestRunTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Tests: another session's run refuses cancellation and another session's claim refuses a run, both in fixed localized text", async ({ page }) => {
  const foreign = testRunFixture({ runId: fixtureRunId(2), phase: "running", processOutcome: null, finishedAt: null, exitCode: null, attribution: "pending", sourceReasonCodes: [] });
  const fixture = await mountAccount(page, {
    preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, {
      testRuns: [foreign], claim: "other", claimWorktreePath: "/fixture/web", claimHolder: { kind: "agent", accountId: null },
    }),
  });
  await openTests(page);
  await accountRun(page, foreign.runId).getByRole("button", { name: en("tests.cancelFor", { name: "test", branch: "web" }), exact: true }).click();
  const refusal = testsSection(page).locator("[data-tests-error]");
  await expect(refusal).toContainText(en("tests.reason.notOriginatingSession"));
  await expect(accountRun(page, foreign.runId)).toContainText(en("testPhase.running"));

  await testsSection(page).locator("[data-tests-discover]").click();
  await testsSection(page).locator("button[data-account-test-run]").click();
  await expect(refusal).not.toContainText(en("tests.reason.notOriginatingSession"));
  await expect(refusal).not.toContainText("claim_held");
  expect(testRunWrites(fixture).map(([operation]) => operation)).toEqual(["test_run.cancel", "test_run.enqueue"]);
  expect(fixture.projects[0]!.registrations[0]!.testRuns).toHaveLength(1);
  expectTestRunTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

for (const [role, administer] of [["operator", false], ["maintainer", true]] as const) {
  test(`Tests: the administrative stop of a running run is offered ${administer ? "with" : "only with"} runtime:administer (${role})`, async ({ page }) => {
    const run = testRunFixture({ runId: fixtureRunId(3), phase: "running", processOutcome: null, finishedAt: null, exitCode: null, attribution: "pending", sourceReasonCodes: [] });
    const fixture = await mountAccount(page, {
      preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [run] }, rolePermissions(role)),
    });
    await openTests(page);
    await accountRun(page, run.runId).getByRole("button", { name: en("testView.detailsFor", { name: "test", branch: "web" }), exact: true }).click();
    const detail = page.locator("[data-test-run-live]");
    await expect(detail.locator("[data-test-run-status]")).toContainText(en("testPhase.running"));
    // The ordinary cancellation stays offered either way; the controller decides whose run it is.
    await expect(detail.getByRole("button", { name: en("tests.cancel"), exact: true })).toBeVisible();
    await expect(detail.getByRole("button", { name: en("tests.adminStop.action"), exact: true })).toHaveCount(administer ? 1 : 0);
    await expect(detail).toContainText(en("tests.cancelHint"));
    if (!administer) await expect(detail).not.toContainText(en("tests.adminStop.hint"));
    expect(testRunOps(fixture)).not.toContain("test_run.admin_stop");
    expect(fixture.errors).toEqual([]);
  });
}

test("Tests: a reader sees runs but is offered no way to start one", async ({ page }) => {
  const run = testRunFixture({ runId: fixtureRunId(1) });
  const fixture = await mountAccount(page, {
    preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [run] }, rolePermissions("reader")),
  });
  await openTests(page);
  await expect(accountRun(page, run.runId)).toBeVisible();
  await expect(testsSection(page).locator("[data-account-test-run-form]")).toHaveCount(0);
  expect(testRunOps(fixture)).toEqual(["test_run.history_list"]);
  expect(fixture.errors).toEqual([]);
});

test("Tests: without tests:read the registration says so and nothing is read", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true, projects: configuredProjects({}, { testRuns: [testRunFixture()] }, ["project:read", "claims:manage", "runtime:control"]),
  });
  await page.locator("[data-account-controls-toggle]").click();
  await expect(tabRegistration(page, "web").locator('[data-registration-tests="none"]')).toHaveText(en("accountTests.denied"));
  await expect(testsToggle(page)).toHaveCount(0);
  await settle();
  expect(fixture.testRunCalls).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("Tests: a refusal of access closes the run's detail and the analysis, drops the output, and the focus returns to the section", async ({ page }) => {
  const run = testRunFixture({ runId: fixtureRunId(1), logs: [OUTPUT] });
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [run] }) });
  await openTests(page);
  await testsSection(page).locator("[data-tests-analysis-toggle]").click();
  await expect(testsSection(page).locator("[data-analysis-runs]")).toBeVisible();
  await accountRun(page, run.runId).getByRole("button", { name: en("testView.detailsFor", { name: "test", branch: "web" }), exact: true }).click();
  const detail = page.getByRole("dialog");
  await detail.getByRole("button", { name: en("tests.output.load"), exact: true }).click();
  await expect(detail.locator("[data-test-output]")).toContainText(OUTPUT);

  // The account loses tests:read: the run's next read is refused, so is the list read it asks for.
  fixture.projects[0]!.permissions = ["project:read"];
  await detail.getByRole("button", { name: en("tests.status.refresh"), exact: true }).click();
  await expect(detail).toHaveCount(0);
  await expect(testsSection(page).locator("[data-tests-failure]")).toHaveText(en("tests.read.access"));
  await expect(accountRun(page, run.runId)).toHaveCount(0);
  await expect(testsSection(page).locator("[data-analysis-dashboard]")).toHaveCount(0);
  expect(await literalShown(page, OUTPUT)).toBe(false);
  await expect(testsSection(page).getByRole("heading", { name: en("accountTests.title"), exact: true })).toBeFocused();
  expect(testRunOps(fixture).slice(-2)).toEqual(["test_run.read", "test_run.history_list"]);
  expect(fixture.errors).toEqual([]);
});

test("Tests: a run that is still active behind a full page of newer runs stays listed and can be cancelled", async ({ page }) => {
  const old = testRunFixture({ runId: fixtureRunId(900), queuedAt: fixtureRunTime(-600_000), phase: "queued", startedAt: null, finishedAt: null, processOutcome: null, attribution: "pending", exitCode: null });
  const newer = Array.from({ length: 51 }, (_, index) => testRunFixture({ runId: fixtureRunId(index + 1), queuedAt: fixtureRunTime(-index * 1_000) }));
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [...newer, old] }) });
  await openTests(page);
  await expect(accountRun(page, old.runId)).toContainText(en("testPhase.queued"));
  await expect(accountRun(page, newer[50]!.runId)).toHaveCount(0);
  await expect(testsSection(page).locator("[data-tests-truncated]")).toBeVisible();
  await accountRun(page, old.runId).getByRole("button", { name: en("tests.cancelFor", { name: "test", branch: "web" }), exact: true }).click();
  await expect.poll(() => testRunWrites(fixture)).toEqual([["test_run.cancel", { runId: old.runId }]]);
  expect(fixture.errors).toEqual([]);
});

test("Tests: the section, its run form and a comparison of two runs fit 320 px in Polish", async ({ page }) => {
  const runs = [1, 2].map(n => testRunFixture({ runId: fixtureRunId(n), queuedAt: fixtureRunTime(-n * 60_000) }));
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: runs }) });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.getByRole("button", { name: en("language.label"), exact: true }).click();
  const pl = (key: TranslationKey) => translate("pl", key);
  await openTests(page);
  await testsSection(page).locator("[data-tests-discover]").click();
  await expect(testsSection(page).locator("button[data-account-test-run]")).toBeEnabled();
  await testsSection(page).locator("[data-tests-analysis-toggle]").click();
  const analysis = testsSection(page).locator("[data-analysis-dashboard]");
  await expect(analysis.locator("[data-analysis-run]")).toHaveCount(2);
  // A comparison reads both runs; the account may read each of them.
  for (const index of [0, 1]) await analysis.locator("[data-analysis-run]").nth(index).getByRole("checkbox").check();
  await analysis.getByRole("button", { name: pl("analysis.compare.action"), exact: true }).click();
  const comparison = analysis.locator("[data-analysis-comparison]");
  await expect(comparison.locator("table")).toBeVisible();
  await expect(comparison.getByRole("alert")).toHaveCount(0);
  expect(fixture.testRunCalls.find(call => call.operation === "test_run.compare")?.body).toEqual({ leftRunId: runs[1]!.runId, rightRunId: runs[0]!.runId });
  // Nested in the registration (h3) and its tests section (h4), the analysis' headings are h5.
  await expect(analysis.getByRole("heading", { name: pl("analysis.runs"), exact: true, level: 5 })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  expect(fixture.errors).toEqual([]);
});

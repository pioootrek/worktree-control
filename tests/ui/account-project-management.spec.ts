import { expect, test, type Page } from "@playwright/test";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import {
  ADMIN_INSTALLATION_PERMISSIONS, FIXTURE_PROJECT_ID, fixtureRegistration, mountAccount, rolePermissions, type AccountFixture, type MutationOutcome, type ProjectMutationCall,
} from "./account-fixture";
import { chooseRegistration, en, KEY, settle, project, strip, tree } from "./account-projects-support";
import { openAddProject, openProjectManagement, openView, selectLanguage } from "./shell-actions";

// ---------------------------------------------------------------------------
// Project management of an account (D3-3b). "Manage projects" of the project
// list and "Detach registration" of the Configuration view open the shared
// management dialog, which reads `session.describe`, every `project.list` page and every
// registration of the open project (compact `project.status` pages), and sends
// the six mutations on `/api/operations/<id>` with the session cookie, the
// tab's coordination binding and one idempotency key per intent. The fixture
// decides each mutation over its store as the controller does (visibility,
// permission, revision and mapping version, then the change); the account's
// roles are real role permission sets from the shared contract.
// ---------------------------------------------------------------------------

const OTHER_PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const DOCS_PROJECT_ID = "33333333-3333-4333-8333-333333333333";

const dialog = (page: Page) => page.getByRole("dialog", { name: en("project.manage") });
const switcher = (page: Page) => page.getByRole("combobox", { name: en("projectSwitcher.label") });
const detachButton = (page: Page) => page.locator("[data-configuration-view]").getByRole("button", { name: en("project.detach"), exact: true });
const viewHeading = (page: Page, name: string) => dialog(page).getByRole("heading", { name, exact: true, level: 3 });
const dialogButton = (page: Page, key: TranslationKey, values?: Record<string, string | number>) =>
  dialog(page).getByRole("button", { name: en(key, values), exact: true });
/** One registration row of the dialog's project view, by its ID. */
const dialogRow = (page: Page, registrationId: string) =>
  dialog(page).getByRole("listitem").filter({ has: page.getByText(registrationId, { exact: true }) });
/** The value the dialog's confirmation shows for one observed fact. */
const fact = (page: Page, key: TranslationKey) => dialog(page).locator("dt").filter({ hasText: new RegExp(`^${en(key)}$`) }).locator("+ dd");

/** The project list says exactly these projects, each with its registrations by name. */
async function expectListed(page: Page, projects: Record<string, string[]>) {
  await switcher(page).click();
  const list = page.getByRole("dialog", { name: en("projectSwitcher.label"), exact: true });
  for (const [name, registrations] of Object.entries(projects)) {
    if (registrations.length === 0) await expect(list.getByText(name, { exact: true })).toBeVisible();
    else await expect(list.getByRole("group", { name, exact: true }).getByRole("option")).toHaveText([...registrations].sort((a, b) => a.localeCompare(b)).map(id => new RegExp(`^${id}`)));
  }
  await expect(list.getByRole("option")).toHaveCount(1 + Object.values(projects).flat().length);
  await expect(list.getByText(en("shell.projectWithoutRegistration"), { exact: true })).toHaveCount(Object.values(projects).filter(ids => ids.length === 0).length);
  await page.keyboard.press("Escape");
}
const mutations = (fixture: AccountFixture, operation?: string) =>
  fixture.mutationCalls.filter(call => operation === undefined || call.operation === operation);
const compactReads = (fixture: AccountFixture, projectId: string) =>
  fixture.projectCalls.filter(call => call.operation === "project.status" && call.body.compact === true && call.body.projectId === projectId).map(call => call.body);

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

/** Opens a project in the dialog; each view's heading takes focus once its state was read. */
async function openManagement(page: Page, name: string) {
  await openProjectManagement(page);
  await expect(viewHeading(page, en("projectManage.listTitle"))).toBeFocused();
  await dialog(page).getByRole("listitem").filter({ hasText: name }).getByRole("button").first().click();
  await expect(viewHeading(page, name)).toBeFocused();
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
  await expect(strip(page)).toBeVisible();
  // Nothing is read for the dialog before it opens.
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

  // The page read its list again after each reported change.
  await closeManagement(page);
  await expect(switcher(page)).toBeFocused();
  await expectListed(page, { "Fixture Web": ["web"], "Fixture Docs": created.registrations.map(registration => registration.name), "Notes only": [] });

  // An account that may create is offered the form again.
  await openAddProject(page);
  await closeManagement(page);
  expect(fixture.errors).toEqual([]);
});

test("Manage projects: a maintainer of both projects moves a registration between them, then detaches one from Configuration; the project remains", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [
      project(FIXTURE_PROJECT_ID, "Fixture Web", [fixtureRegistration("web", { mappingVersion: 7 })]),
      project(OTHER_PROJECT_ID, "Fixture API", [fixtureRegistration("api", { port: 3100, mappingVersion: 4 })]),
    ],
  });
  await chooseRegistration(page, "web");
  await expect(strip(page)).toBeVisible();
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
  await closeManagement(page);
  await expect(switcher(page)).toBeFocused();
  // The first project lost its only registration and is still listed.
  await expectListed(page, { "Fixture Web": [], "Fixture API": ["api", "web"] });

  // registration.detach from the registration's own page.
  await chooseRegistration(page, "api");
  await openView(page, "dashboard.navConfiguration");
  await detachButton(page).click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "api" }))).toBeFocused();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("4");
  await expect(fact(page, "projectManage.fact.parent")).toContainText("Fixture API");
  for (const key of ["projectManage.impact.detachRemoves", "projectManage.impact.detachKeeps"] as const) await expect(dialog(page).getByText(en(key))).toBeVisible();
  await dialogButton(page, "project.detach").click();
  await success(page, "projectManage.done.detached", { name: "api" });
  await expect(viewHeading(page, "Fixture API")).toBeVisible();
  await expect(dialogRow(page, "api")).toHaveCount(0);
  await expect(dialogRow(page, "web")).toBeVisible();
  await expect(page.locator('[data-configuration-view="api"]')).toHaveCount(0);
  // The detached registration took its control, so focus returns to the project list.
  await closeManagement(page);
  await expect(switcher(page)).toBeFocused();

  expect(mutations(fixture).map(call => [call.operation, call.body])).toEqual([
    ["registration.move", { registrationId: "web", expectedMappingVersion: 7, destinationProjectId: OTHER_PROJECT_ID }],
    ["registration.detach", { registrationId: "api", expectedMappingVersion: 4 }],
  ]);
  // Only the machine registration went: both projects are still there.
  expect(fixture.projects.map(item => [item.name, item.registrations.map(registration => registration.registrationId)])).toEqual([
    ["Fixture Web", []], ["Fixture API", ["web"]],
  ]);
  await expectListed(page, { "Fixture Web": [], "Fixture API": ["web"] });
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
  await chooseRegistration(page, "web");
  await expect(strip(page)).toBeVisible();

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

  // The configuration of a registration offers its detach to a maintainer alone.
  await openView(page, "dashboard.navConfiguration");
  await expect(page.locator('[data-configuration-view="web"]')).toBeVisible();
  await expect(detachButton(page)).toHaveCount(0);
  await chooseRegistration(page, "docs");
  await expect(page.locator('[data-configuration-view="docs"]')).toBeVisible();
  await expect(detachButton(page)).toBeEnabled();
  // Without `projects:create` neither the palette nor the list offers a new project.
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: en("commands.title"), exact: true });
  await palette.getByRole("combobox").fill(en("add.trigger"));
  await expect(palette.getByRole("option", { name: en("add.trigger"), exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  expect(fixture.mutationCalls).toEqual([]);

  // Another administrator takes the maintainer role after the dialog read it: the controller refuses the one request.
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
  await chooseRegistration(page, "web");
  await expect(strip(page)).toBeVisible();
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
  await expect(strip(page)).toBeVisible();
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
  // The page read its list again after the unknown outcome too: the project is left without a registration.
  await expect(strip(page)).toHaveCount(0);
  await expect(page.getByText(en("shell.noRegistrations"), { exact: true })).toBeVisible();
  await settle();
  expect(mutations(fixture, "registration.detach")).toHaveLength(1);
  expect([...fixture.committedMutations.values()]).toEqual(["project.archive", "project.restore", "registration.detach"]);
  // The project list is gone with the last registration; project management stays in reach, to attach one again.
  await closeManagement(page);
  const manage = page.getByRole("button", { name: en("project.manage"), exact: true });
  await expect(manage).toBeFocused();
  await openManagement(page, "Fixture Web");
  await expect(dialogButton(page, "projectManage.attach")).toBeEnabled();
  expectMutationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Manage projects: a session lost under a mutation or a dialog read ends the session; nothing is resent after signing in again", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(strip(page)).toBeVisible();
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
  await expect(strip(page)).toBeVisible();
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

test("Manage projects: registrations beyond the first 16 are listed, discovered and changed from Configuration and the dialog", async ({ page }) => {
  const wide = Array.from({ length: 18 }, (_, index) => fixtureRegistration(`wide-${String(index).padStart(2, "0")}`, { port: 4000 + index, mappingVersion: 10 + index }));
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [project(FIXTURE_PROJECT_ID, "Wide project", wide), project(OTHER_PROJECT_ID, "Fixture API", [fixtureRegistration("api", { port: 3100 })])],
  });
  await expectListed(page, { "Wide project": wide.map(({ registrationId }) => registrationId), "Fixture API": ["api"] });
  // The 18th registration's worktrees are discovered like any other's.
  await chooseRegistration(page, "wide-17");
  await expect(tree(page, "/fixture/wide-17", "wide-17")).toBeVisible();

  // Its own control: the dialog reads every compact page and binds the detach to its version.
  await openView(page, "dashboard.navConfiguration");
  await detachButton(page).click();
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
  await expectListed(page, { "Wide project": wide.slice(0, 16).map(({ registrationId }) => registrationId), "Fixture API": ["api", "wide-16"] });
  expectMutationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Manage projects: long names fit the dialog at 320 and 390 px in English and Polish with the confirmation reachable", async ({ page }) => {
  const long = "A project with a remarkably long name that has to wrap inside the management dialog";
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [project(FIXTURE_PROJECT_ID, long, [fixtureRegistration("registration-with-a-long-identifier-for-the-dialog-layout")])],
  });
  await openView(page, "dashboard.navConfiguration");
  await detachButton(page).click();
  await expect(dialog(page)).toBeVisible();
  for (const locale of ["en", "pl"] as const) {
    if (locale === "pl") {
      await closeManagement(page);
      await selectLanguage(page);
      await page.locator("[data-configuration-view]").getByRole("button", { name: translate("pl", "project.detach"), exact: true }).click();
    }
    const confirm = page.getByRole("dialog").getByRole("button", { name: translate(locale, "project.detach"), exact: true });
    for (const viewport of [{ width: 390, height: 800 }, { width: 320, height: 640 }]) {
      await page.setViewportSize(viewport);
      await expect(confirm).toBeVisible();
      await expect(page.getByRole("dialog").getByRole("heading", { level: 3 })).toContainText("registration-with-a-long-identifier-for-the-dialog-layout");
      // Nothing in the dialog overflows sideways: long names and IDs wrap. Each offender is named, so a failure shows which element and by how much.
      // The close button's visually hidden name is a 1 px clipped box by design, never visible content; it is the only text skipped.
      await expect(page.getByRole("dialog").locator(".sr-only").filter({ hasText: /\S/ })).toHaveText([translate(locale, "common.close")]);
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

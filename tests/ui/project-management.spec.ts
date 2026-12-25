import { expect, test, type Page } from "@playwright/test";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import type { CoordinationFixture } from "./coordination-fixture";
import {
  dashboardFixture, FIXTURE_INSTALLATION_TOKEN, isProjectMutation, mountDashboard, mutationRefusal, type FixtureMutations, type FixtureOperationCall, type FixtureRegistry, type MutationOutcome,
} from "./dashboard-fixture";
import { openAddProject, openProjectManagement, openView } from "./shell-actions";
import { en, KEY, settle, refusal, extraSnapshot } from "./dashboard-support";

// Project management (D3-3b): the shared dialog the installation dashboard opens from the project list's and the empty
// state's "Manage projects" and from the Configuration view's detach. It reads `session.describe`, every
// `project.list` page and every compact registration page of an open project, and sends the six mutations on
// `/api/operations/<id>` with the installation bearer, the tab's binding and one idempotency key per intent.
const manageDialog = (page: Page) => page.getByRole("dialog", { name: en("project.manage") });
const viewHeading = (page: Page, name: string) => manageDialog(page).getByRole("heading", { name, exact: true, level: 3 });
const dialogButton = (page: Page, key: TranslationKey, values?: Record<string, string | number>) =>
  manageDialog(page).getByRole("button", { name: en(key, values), exact: true });
/** One registration row of the dialog, by the registration ID it shows. */
const dialogRow = (page: Page, registrationId: string) =>
  manageDialog(page).getByRole("listitem").filter({ has: page.getByText(registrationId, { exact: true }) });
/** One project entry of the dialog's list, by name. */
const listedProject = (page: Page, name: string) => manageDialog(page).getByRole("listitem").filter({ hasText: name }).getByRole("button");
/** The value a confirmation shows for one observed fact. */
const fact = (page: Page, key: TranslationKey) => manageDialog(page).locator("dt").filter({ hasText: new RegExp(`^${en(key)}$`) }).locator("+ dd");
const expectDone = (page: Page, key: TranslationKey, values: Record<string, string | number>) =>
  expect(manageDialog(page).getByRole("status").filter({ hasText: en(key, values) })).toBeVisible();
const mutationCalls = (operations: FixtureOperationCall[], operation?: string) =>
  operations.filter(call => isProjectMutation(call.operation) && (operation === undefined || call.operation === operation));
const mutationBodies = (operations: FixtureOperationCall[]) => mutationCalls(operations).map(call => [call.operation, call.body]);

/** The view that offers the detach, once it shows the registration's configuration. */
async function openConfiguration(page: Page, registrationId: string) {
  await openView(page, "dashboard.navConfiguration");
  const view = page.locator(`[data-configuration-view="${registrationId}"]`);
  await expect(view.locator('[data-configuration-part="overview"]')).toBeVisible();
  return view;
}

async function chooseDestination(page: Page, name: string) {
  await manageDialog(page).getByLabel(en("projectManage.destination"), { exact: true }).click();
  await page.getByRole("option", { name, exact: true }).click();
}

/** Every request the page sends to the retired project add and remove routes. */
function recordRetiredProjectRoutes(page: Page) {
  const retired: string[] = [];
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if ((pathname === "/api/projects" && request.method() === "POST") || (request.method() === "DELETE" && pathname.startsWith("/api/projects/"))) {
      retired.push(`${request.method()} ${pathname}`);
    }
  });
  return retired;
}

/** Every mutation carried the installation bearer alone, a key in the dialog's form and a binding the store issued. */
function expectMutationTransport(operations: FixtureOperationCall[], coordination: CoordinationFixture, token = FIXTURE_INSTALLATION_TOKEN) {
  const secrets = new Set(coordination.sessions.map(session => session.secret));
  const calls = mutationCalls(operations);
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    expect(call).toMatchObject({ method: "POST", authorization: `Bearer ${token}`, productToken: null, cookie: null, contentType: "application/json" });
    expect(call.idempotencyKey).toMatch(KEY);
    expect(secrets.has(call.coordination ?? "")).toBe(true);
  }
}

/** Arms the override for the next mutation only. */
function once(mutations: FixtureMutations, outcome: MutationOutcome | ((call: FixtureOperationCall) => Promise<MutationOutcome | null>)) {
  mutations.override = call => {
    mutations.override = null;
    return typeof outcome === "function" ? outcome(call) : outcome;
  };
}

test("a failed refresh after a detach does not leave the stale registration disabled", async ({ page }) => {
  let failing = false;
  const { requests, operations, errors } = await mountDashboard(page, dashboardFixture(), {
    operationApi: (_request, operation) => operation === "project.list" && failing ? "abort" : null,
  });

  const view = await openConfiguration(page, "web");
  const detach = view.getByRole("button", { name: translate("en", "project.detach"), exact: true });
  await detach.click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "Fixture Web" }))).toBeFocused();
  failing = true;
  await dialogButton(page, "project.detach").click();
  await expectDone(page, "projectManage.done.detached", { name: "Fixture Web" });

  // The registration stays from the last successful read and is reported as possibly out of date, in fixed text only.
  const failure = page.locator('[data-refresh-failure="stale"]');
  await expect(failure).toContainText(translate("en", "dashboard.refresh.staleTitle"));
  await expect(failure).toContainText(translate("en", "dashboard.refresh.stale"));
  // Focus returns to the control that asked, which the stale view still shows, enabled.
  await page.keyboard.press("Escape");
  await expect(manageDialog(page)).toHaveCount(0);
  await expect(detach).toBeFocused();
  await expect(detach).toBeEnabled();
  expect(mutationBodies(operations)).toEqual([["registration.detach", { registrationId: "web", expectedMappingVersion: 1 }]]);
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});

// Project management from the installation dashboard (D3-3b) ----------------------------------------------------

test("Add project creates a project with or without its repository; Manage projects attaches, archives and restores", async ({ page }) => {
  const data = dashboardFixture();
  const registry: FixtureRegistry = { projects: [{ projectId: "k-web", name: "Web knowledge", registrationIds: ["web"] }] };
  const retired = recordRetiredProjectRoutes(page);
  const { operations, requests, coordination, errors } = await mountDashboard(page, data, { registry });
  const switcher = page.getByRole("combobox", { name: en("projectSwitcher.label") });
  await expect(switcher).toContainText("Fixture Web");
  // The dashboard's own reads: nothing is read for project management before it opens.
  expect(operations.map(call => call.operation)).toEqual(Array(2).fill(["session.describe", "project.list", "project.status"]).flat());

  // project.create with its first repository; the controller picks the port.
  await openAddProject(page);
  await manageDialog(page).getByLabel(en("add.name"), { exact: true }).fill("Fixture Docs");
  await manageDialog(page).getByLabel(en("add.repositoryPath"), { exact: true }).fill("/fixture/docs");
  await dialogButton(page, "add.submit").click();
  await expectDone(page, "projectManage.done.createdWithRegistration", { name: "Fixture Docs", port: 3001 });
  await expect(viewHeading(page, "Fixture Docs")).toBeVisible();

  // A bare project.create: the project alone, for Knowledge and roles.
  await dialogButton(page, "projectManage.back").click();
  await dialogButton(page, "add.trigger").click();
  await manageDialog(page).getByRole("switch", { name: en("projectManage.withRepository") }).click();
  await manageDialog(page).getByLabel(en("add.name"), { exact: true }).fill("Notes only");
  await dialogButton(page, "add.submit").click();
  await expectDone(page, "projectManage.done.created", { name: "Notes only" });
  await expect(manageDialog(page).getByText(en("projectManage.noRegistrationsDetail"))).toBeVisible();

  // Opened from the switcher: focus returns to it.
  await page.keyboard.press("Escape");
  await expect(manageDialog(page)).toHaveCount(0);
  await expect(switcher).toBeFocused();
  // The dashboard re-read its session: the new registration is a runtime entry, the bare project is not.
  await switcher.click();
  const options = page.getByRole("listbox").getByRole("option");
  await expect(options.filter({ hasText: "Fixture Docs" })).toHaveCount(1);
  await expect(options.filter({ hasText: "Notes only" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Manage projects: registration.attach with an explicit port, then archive and restore.
  await openProjectManagement(page);
  await expect(viewHeading(page, en("projectManage.listTitle"))).toBeFocused();
  await listedProject(page, "Web knowledge").click();
  await expect(viewHeading(page, "Web knowledge")).toBeFocused();
  await dialogButton(page, "projectManage.attach").click();
  await expect(viewHeading(page, en("projectManage.attachTitle", { name: "Web knowledge" }))).toBeFocused();
  await manageDialog(page).getByLabel(en("projectManage.registrationName"), { exact: true }).fill("web-api");
  await manageDialog(page).getByLabel(en("add.repositoryPath"), { exact: true }).fill("/fixture/web-api");
  await manageDialog(page).getByLabel(en("add.port"), { exact: true }).fill("3105");
  await dialogButton(page, "projectManage.attachSubmit").click();
  await expectDone(page, "projectManage.done.attached", { name: "web-api", port: 3105 });
  await expect(manageDialog(page).getByRole("heading", { name: en("projectManage.registrationsTitle", { count: 2 }), exact: true })).toBeVisible();

  await dialogButton(page, "projectManage.archive").click();
  await expect(viewHeading(page, en("projectManage.archiveTitle", { name: "Web knowledge" }))).toBeFocused();
  await expect(fact(page, "projectManage.fact.revision")).toHaveText("1");
  await dialogButton(page, "projectManage.archive").click();
  await expectDone(page, "projectManage.done.archived", { name: "Web knowledge" });
  await expect(dialogButton(page, "projectManage.attach")).toBeDisabled();
  await expect(manageDialog(page).getByText(en("projectManage.attachArchived"))).toBeVisible();
  await dialogButton(page, "projectManage.restore").click();
  await expect(fact(page, "projectManage.fact.revision")).toHaveText("2");
  await dialogButton(page, "projectManage.restore").click();
  await expectDone(page, "projectManage.done.restored", { name: "Web knowledge" });
  await expect(dialogButton(page, "projectManage.attach")).toBeEnabled();

  await page.keyboard.press("Escape");
  await expect(manageDialog(page)).toHaveCount(0);
  await expect(switcher).toBeFocused();

  const created = registry.projects!.find(project => project.name === "Fixture Docs")!;
  const calls = mutationCalls(operations);
  expect(calls.map(call => [call.operation, call.body])).toEqual([
    ["project.create", { name: "Fixture Docs", registration: { repositoryPath: "/fixture/docs", launchPreset: "auto" } }],
    ["project.create", { name: "Notes only" }],
    ["registration.attach", { projectId: "k-web", name: "web-api", repositoryPath: "/fixture/web-api", launchPreset: "auto", port: 3105 }],
    ["project.archive", { projectId: "k-web", expectedRevision: 1 }],
    ["project.restore", { projectId: "k-web", expectedRevision: 2 }],
  ]);
  // Each intent was sent once under its own key.
  expect(new Set(calls.map(call => call.idempotencyKey)).size).toBe(calls.length);
  expect(created.registrationIds).toHaveLength(1);
  expect(registry.projects!.find(project => project.name === "Notes only")?.registrationIds).toEqual([]);
  expect(registry.projects![0]).toMatchObject({ status: "active", revision: 3, registrationIds: ["web", expect.any(String)] });
  expectMutationTransport(operations, coordination);
  await switcher.click();
  await expect(options.filter({ hasText: "web-api" })).toHaveCount(1);
  expect(requests).toEqual([]);
  expect(retired).toEqual([]);
  expect(errors).toEqual([]);
});

// A change succeeded but the read after it failed before reaching the project the change landed on. That project is
// not left loading: the success stays shown, the failure is stated beside a refresh, nothing is sent again on its own,
// and the user's refresh reads everything and shows the project.
for (const failing of ["session.describe", "project.list"] as const) {
  test(`a create whose following ${failing} fails keeps its success and recovers the new project on the user's refresh`, async ({ page }) => {
    const registry: FixtureRegistry = { projects: [{ projectId: "k-web", name: "Web knowledge", registrationIds: ["web"] }] };
    const { operations, coordination, errors } = await mountDashboard(page, dashboardFixture(), { registry });
    const switcher = page.getByRole("combobox", { name: en("projectSwitcher.label") });
    await expect(switcher).toContainText("Fixture Web");
    await openAddProject(page);
    await manageDialog(page).getByRole("switch", { name: en("projectManage.withRepository") }).click();
    await manageDialog(page).getByLabel(en("add.name"), { exact: true }).fill("Notes only");

    // From the create on, every read of this operation fails, the dialog's and the dashboard's alike.
    const failingRoute = `**/api/operations/${failing}`;
    await page.route(failingRoute, route => route.fulfill(refusal("unavailable", 503, "temporarily_unavailable", "retry")));
    await dialogButton(page, "add.submit").click();
    await expectDone(page, "projectManage.done.created", { name: "Notes only" });
    const created = registry.projects!.find(project => project.name === "Notes only")!;
    // The stale list does not know the new project, so its view is named by its ID until a read reaches it.
    const project = manageDialog(page).getByRole("region", { name: created.projectId, exact: true });
    await expect(viewHeading(page, created.projectId)).toBeVisible();
    await expect(project.getByText(en("projectManage.read.unavailable"), { exact: true })).toBeVisible();
    await expect(project.getByText(en("projectManage.loadingProject"))).toHaveCount(0);
    const refresh = project.getByRole("button", { name: en("projectManage.refresh"), exact: true });
    await expect(refresh).toBeEnabled();
    expect(mutationBodies(operations)).toEqual([["project.create", { name: "Notes only" }]]);

    // The controller answers again; the user's refresh shows the project, and the success it followed is still shown.
    await page.unroute(failingRoute);
    await refresh.click();
    await expect(viewHeading(page, "Notes only")).toBeFocused();
    await expect(manageDialog(page).getByText(en("projectManage.noRegistrationsDetail"))).toBeVisible();
    await expect(manageDialog(page).getByText(en("projectManage.stale"))).toHaveCount(0);
    await expect(project).toHaveCount(0);
    await expectDone(page, "projectManage.done.created", { name: "Notes only" });

    // The create was sent once; neither the failed read nor the refresh repeated it.
    expect(mutationBodies(operations)).toEqual([["project.create", { name: "Notes only" }]]);
    expect(created.registrationIds).toEqual([]);
    expectMutationTransport(operations, coordination);
    expect(errors).toEqual([]);
  });
}

test("Manage projects moves a parentless registration and detaches one beyond the first 16 and another parentless one", async ({ page }) => {
  const data = dashboardFixture();
  const wide = Array.from({ length: 18 }, (_, index) => extraSnapshot(data, `wide-${String(index).padStart(2, "0")}`, `Wide ${index}`, 3100 + index));
  data.projects.push(extraSnapshot(data, "solo", "Fixture Solo", 3001), extraSnapshot(data, "api", "Fixture API", 3002), ...wide);
  const registry: FixtureRegistry = {
    projects: [
      { projectId: "k-api", name: "API knowledge", registrationIds: ["api"] },
      { projectId: "k-wide", name: "Wide knowledge", registrationIds: wide.map(snapshot => snapshot.project.id) },
    ],
    mappingVersions: Object.fromEntries(wide.map((snapshot, index) => [snapshot.project.id, 10 + index])),
  };
  const retired = recordRetiredProjectRoutes(page);
  const { operations, requests, coordination, errors } = await mountDashboard(page, data, { registry });
  const switcher = page.getByRole("combobox", { name: en("projectSwitcher.label") });
  await expect(switcher).toBeVisible();
  // The bootstrap completed the truncated project, so the 17th and 18th registrations are runtime entries too.
  await switcher.click();
  for (const name of ["Wide 16", "Wide 17", "Fixture Web", "Fixture Solo"]) await expect(page.getByRole("listbox").getByRole("option").filter({ hasText: name })).toHaveCount(1);
  await page.keyboard.press("Escape");

  await openProjectManagement(page);
  await expect(viewHeading(page, en("projectManage.listTitle"))).toBeFocused();
  // The list caps a project at 16 entries and says there are more; parentless registrations are shown to full authority.
  await expect(manageDialog(page).getByRole("listitem").filter({ hasText: "Wide knowledge" })).toContainText(en("projectManage.registrationCountMore", { count: 16 }));
  await expect(manageDialog(page).getByRole("heading", { name: en("projectManage.parentlessTitle"), exact: true })).toBeVisible();

  // registration.move of a parentless registration into a project, bound to the mapping version the list showed.
  await dialogRow(page, "web").getByRole("button", { name: en("projectManage.moveToProject"), exact: true }).click();
  await expect(viewHeading(page, en("projectManage.moveTitle", { name: "Fixture Web" }))).toBeFocused();
  await expect(fact(page, "projectManage.fact.parent")).toHaveText(en("projectManage.noParent"));
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("1");
  await expect(dialogButton(page, "projectManage.moveSubmit")).toBeDisabled();
  await chooseDestination(page, "API knowledge");
  await expect(manageDialog(page).getByText(en("projectManage.moveSummary", { from: en("projectManage.noParent"), to: "API knowledge" }))).toBeVisible();
  await dialogButton(page, "projectManage.moveSubmit").click();
  await expectDone(page, "projectManage.done.moved", { name: "Fixture Web", destination: "API knowledge" });
  await expect(viewHeading(page, "API knowledge")).toBeVisible();
  // The move stamped a mapping version above every earlier one.
  await expect(dialogRow(page, "web")).toContainText(en("projectManage.mappingVersion", { version: 28 }));

  // registration.detach of the 18th registration: the project view reads every compact page.
  const widePages = () => operations.map(call => call.body as { projectId?: string; compact?: boolean }).filter(body => body.projectId === "k-wide" && body.compact === true);
  const before = widePages().length;
  await dialogButton(page, "projectManage.back").click();
  await listedProject(page, "Wide knowledge").click();
  await expect(viewHeading(page, "Wide knowledge")).toBeFocused();
  await expect(dialogRow(page, "wide-17")).toBeVisible();
  await expect(dialogRow(page, "wide-17").getByRole("button", { name: en("project.detach"), exact: true })).toHaveAccessibleDescription("Wide 17");
  for (const key of ["copy.port", "copy.id"] as const) await expect(dialogRow(page, "wide-17").getByRole("button", { name: en(key), exact: true })).toBeVisible();
  const pages = widePages().slice(before);
  expect(pages).toContainEqual({ projectId: "k-wide", compact: true, afterRegistrationId: "wide-15" });
  for (const body of pages) expect([{ projectId: "k-wide", compact: true }, { projectId: "k-wide", compact: true, afterRegistrationId: "wide-15" }]).toContainEqual(body);
  await dialogRow(page, "wide-17").getByRole("button", { name: en("project.detach"), exact: true }).click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "Wide 17" }))).toBeFocused();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("27");
  await expect(fact(page, "project.port")).toHaveText("3117");
  await expect(fact(page, "projectManage.fact.parent")).toContainText("Wide knowledge");
  for (const key of ["projectManage.impact.detachRemoves", "projectManage.impact.detachKeeps"] as const) await expect(manageDialog(page).getByText(en(key))).toBeVisible();
  await dialogButton(page, "project.detach").click();
  await expectDone(page, "projectManage.done.detached", { name: "Wide 17" });
  await expect(manageDialog(page).getByRole("heading", { name: en("projectManage.registrationsTitle", { count: 17 }), exact: true })).toBeVisible();
  await expect(dialogRow(page, "wide-17")).toHaveCount(0);

  // registration.detach of the remaining parentless registration, from the list.
  await dialogButton(page, "projectManage.back").click();
  await dialogRow(page, "solo").getByRole("button", { name: en("project.detach"), exact: true }).click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "Fixture Solo" }))).toBeFocused();
  await expect(fact(page, "projectManage.fact.parent")).toHaveText(en("projectManage.noParent"));
  await dialogButton(page, "project.detach").click();
  await expectDone(page, "projectManage.done.detached", { name: "Fixture Solo" });
  await expect(viewHeading(page, en("projectManage.listTitle"))).toBeVisible();
  await expect(manageDialog(page).getByRole("heading", { name: en("projectManage.parentlessTitle"), exact: true })).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(switcher).toBeFocused();
  const calls = mutationCalls(operations);
  expect(calls.map(call => [call.operation, call.body])).toEqual([
    ["registration.move", { registrationId: "web", expectedMappingVersion: 1, destinationProjectId: "k-api" }],
    ["registration.detach", { registrationId: "wide-17", expectedMappingVersion: 27 }],
    ["registration.detach", { registrationId: "solo", expectedMappingVersion: 1 }],
  ]);
  expect(new Set(calls.map(call => call.idempotencyKey)).size).toBe(calls.length);
  // Only the machine registrations went: both projects remain, the moved one under its new parent.
  expect(registry.projects!.map(project => [project.projectId, project.registrationIds.length])).toEqual([["k-api", 2], ["k-wide", 17]]);
  expect(registry.projects![0]!.registrationIds).toEqual(["api", "web"]);
  // The dashboard re-read its session after each change.
  await switcher.click();
  for (const name of ["Wide 17", "Fixture Solo"]) await expect(page.getByRole("listbox").getByRole("option").filter({ hasText: name })).toHaveCount(0);
  for (const name of ["Wide 16", "Fixture Web"]) await expect(page.getByRole("listbox").getByRole("option").filter({ hasText: name })).toHaveCount(1);
  expectMutationTransport(operations, coordination);
  expect(requests).toEqual([]);
  expect(retired).toEqual([]);
  expect(errors).toEqual([]);
});

// `project.list` releases at most 16 registrations per project, so the Configuration view's detach cannot be located in the list
// alone. The dashboard passes the parent its expanded registry read showed, as the account dashboard does, and the
// dialog reads that project's every registration again and confirms only what that read shows.
test("the Configuration view's detach reaches a registration beyond the first 16 of its project", async ({ page }) => {
  const data = dashboardFixture();
  const wide = Array.from({ length: 18 }, (_, index) => extraSnapshot(data, `wide-${String(index).padStart(2, "0")}`, `Wide ${index}`, 3100 + index));
  data.projects = wide;
  const registry: FixtureRegistry = {
    projects: [{ projectId: "k-wide", name: "Wide knowledge", registrationIds: wide.map(snapshot => snapshot.project.id) }],
    mappingVersions: Object.fromEntries(wide.map((snapshot, index) => [snapshot.project.id, 10 + index])),
  };
  const { operations, errors } = await mountDashboard(page, data, { registry });
  const switcher = page.getByRole("combobox", { name: en("projectSwitcher.label") });
  await switcher.click();
  await page.getByRole("listbox").getByRole("option").filter({ hasText: "Wide 16" }).click();
  const view = await openConfiguration(page, "wide-16");
  await view.getByRole("button", { name: en("project.detach"), exact: true }).click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "Wide 16" }))).toBeFocused();
  await expect(fact(page, "projectManage.fact.parent")).toContainText("Wide knowledge");
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("26");
  // Nothing is sent before the user confirms what the fresh read showed.
  expect(mutationCalls(operations)).toEqual([]);
  await dialogButton(page, "project.detach").click();
  await expectDone(page, "projectManage.done.detached", { name: "Wide 16" });
  expect(mutationBodies(operations)).toEqual([["registration.detach", { registrationId: "wide-16", expectedMappingVersion: 26 }]]);
  expect(errors).toEqual([]);
});

test("a detach whose parent changed since the dashboard read is blocked, and a parentless registration's detach confirms it parentless", async ({ page }) => {
  const data = dashboardFixture();
  const wide = Array.from({ length: 18 }, (_, index) => extraSnapshot(data, `wide-${String(index).padStart(2, "0")}`, `Wide ${index}`, 3100 + index));
  data.projects = [...wide, extraSnapshot(data, "solo", "Fixture Solo", 3200)];
  const registry: FixtureRegistry = {
    projects: [
      { projectId: "k-other", name: "Other knowledge", registrationIds: [] },
      { projectId: "k-wide", name: "Wide knowledge", registrationIds: wide.map(snapshot => snapshot.project.id) },
    ],
    mappingVersions: Object.fromEntries(wide.map((snapshot, index) => [snapshot.project.id, 10 + index])),
  };
  const { operations, errors } = await mountDashboard(page, data, { registry });
  const switcher = page.getByRole("combobox", { name: en("projectSwitcher.label") });
  await switcher.click();
  await page.getByRole("listbox").getByRole("option").filter({ hasText: "Wide 17" }).click();
  const wideView = await openConfiguration(page, "wide-17");

  // Another client moved the registration to another project after the dashboard read it under Wide knowledge.
  registry.projects![1]!.registrationIds = registry.projects![1]!.registrationIds.filter(id => id !== "wide-17");
  registry.projects![0]!.registrationIds.push("wide-17");
  registry.mappingVersions!["wide-17"] = 40;
  const readBefore = operations.length;
  await wideView.getByRole("button", { name: en("project.detach"), exact: true }).click();
  // The dialog read the dashboard's parent again: it no longer shows the registration, so nothing can be confirmed.
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "wide-17" }))).toBeFocused();
  await expect(manageDialog(page).getByText(en("projectManage.blocker.gone"))).toBeVisible();
  await expect(dialogButton(page, "project.detach")).toBeDisabled();
  // The project it read is the dashboard's parent, not one guessed from the list.
  const statusReads = operations.slice(readBefore).filter(call => call.operation === "project.status");
  expect([...new Set(statusReads.map(call => (call.body as { projectId?: unknown } | null)?.projectId))]).toEqual(["k-wide"]);
  expect(mutationCalls(operations)).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(manageDialog(page)).toHaveCount(0);

  // A registration the dashboard read parentless: the dialog finds it among the list's parentless items and shows no parent.
  await switcher.click();
  await page.getByRole("listbox").getByRole("option").filter({ hasText: "Fixture Solo" }).click();
  await page.locator('[data-configuration-view="solo"]').getByRole("button", { name: en("project.detach"), exact: true }).click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "Fixture Solo" }))).toBeFocused();
  await expect(fact(page, "projectManage.fact.parent")).toHaveText(en("projectManage.noParent"));
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("1");
  expect(mutationCalls(operations)).toEqual([]);
  await dialogButton(page, "project.detach").click();
  await expectDone(page, "projectManage.done.detached", { name: "Fixture Solo" });
  expect(mutationBodies(operations)).toEqual([["registration.detach", { registrationId: "solo", expectedMappingVersion: 1 }]]);
  expect(errors).toEqual([]);
});

test("a stale mapping is refused or seen by a refresh, read again before the user retries, and never resent on its own", async ({ page }) => {
  const data = dashboardFixture();
  data.projects.push(extraSnapshot(data, "api", "Fixture API", 3001));
  const registry: FixtureRegistry = {
    projects: [{ projectId: "k-web", name: "Web knowledge", registrationIds: ["web"] }, { projectId: "k-api", name: "API knowledge", registrationIds: ["api"] }],
  };
  const retired = recordRetiredProjectRoutes(page);
  const { operations, coordination, errors } = await mountDashboard(page, data, { registry });
  await expect(page.locator('[data-project-id="api"]')).toBeVisible();
  await openProjectManagement(page);
  await listedProject(page, "Web knowledge").click();

  // Another client moved the registration away and back after the dialog read mapping version 1.
  await dialogRow(page, "web").getByRole("button", { name: en("projectManage.move"), exact: true }).click();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("1");
  await chooseDestination(page, "API knowledge");
  registry.mappingVersions = { web: 9 };
  await dialogButton(page, "projectManage.moveSubmit").click();
  await expect(manageDialog(page).getByText(en("projectManage.failure.conflict"))).toBeVisible();
  await expect(manageDialog(page).getByText(en("projectManage.reason.mappingConflict"))).toBeVisible();
  await expect(manageDialog(page).getByText(en("projectManage.reasonCode", { reason: "mapping_version_conflict" }))).toBeVisible();
  // The refresh after the conflict shows the change; the confirmation stays bound to what was reviewed.
  await expect(manageDialog(page).getByText(en("projectManage.blocker.changed"))).toBeVisible();
  await expect(dialogButton(page, "projectManage.moveSubmit")).toBeDisabled();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("1");
  await settle();
  expect(mutationCalls(operations)).toHaveLength(1);
  // The user takes the current mapping as a new decision and retries it.
  await dialogButton(page, "projectManage.reviewAgain").click();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("9");
  await dialogButton(page, "projectManage.moveSubmit").click();
  await expectDone(page, "projectManage.done.moved", { name: "Fixture Web", destination: "API knowledge" });

  // A remap seen by a manual refresh before sending: blocked, nothing sent, until the current mapping is reviewed.
  await expect(viewHeading(page, "API knowledge")).toBeVisible();
  await dialogRow(page, "api").getByRole("button", { name: en("project.detach"), exact: true }).click();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("1");
  registry.mappingVersions!.api = 15;
  await dialogButton(page, "projectManage.refresh").click();
  await expect(manageDialog(page).getByText(en("projectManage.blocker.changed"))).toBeVisible();
  await expect(dialogButton(page, "project.detach")).toBeDisabled();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("1");
  await settle();
  expect(mutationCalls(operations, "registration.detach")).toEqual([]);
  await dialogButton(page, "projectManage.reviewAgain").click();
  await expect(fact(page, "projectManage.fact.mappingVersion")).toHaveText("15");
  await dialogButton(page, "project.detach").click();
  await expectDone(page, "projectManage.done.detached", { name: "Fixture API" });

  const calls = mutationCalls(operations);
  expect(calls.map(call => [call.operation, call.body])).toEqual([
    ["registration.move", { registrationId: "web", expectedMappingVersion: 1, destinationProjectId: "k-api" }],
    ["registration.move", { registrationId: "web", expectedMappingVersion: 9, destinationProjectId: "k-api" }],
    ["registration.detach", { registrationId: "api", expectedMappingVersion: 15 }],
  ]);
  // A refused intent and its corrected successor are two intents with two keys.
  expect(new Set(calls.map(call => call.idempotencyKey)).size).toBe(calls.length);
  expectMutationTransport(operations, coordination);
  expect(retired).toEqual([]);
  expect(errors).toEqual([]);
});

test("a running registration's detach is refused as busy and not resent; once it stopped, the user detaches it", async ({ page }) => {
  const data = dashboardFixture();
  Object.assign(data.projects[0]!.runtime, { phase: "running", worktreePath: "/fixture/web", startedAt: "2026-01-01T12:00:00.000Z" });
  const retired = recordRetiredProjectRoutes(page);
  const { operations, coordination, errors } = await mountDashboard(page, data);
  const view = await openConfiguration(page, "web");
  await view.getByRole("button", { name: en("project.detach"), exact: true }).click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "Fixture Web" }))).toBeFocused();
  // The dialog warns before the decision; the controller still decides.
  await expect(manageDialog(page).getByText(en("projectManage.warning.running", { phase: en("projectManage.phase.running") }))).toBeVisible();
  await dialogButton(page, "project.detach").click();
  await expect(manageDialog(page).getByText(en("projectManage.failure.conflict"))).toBeVisible();
  await expect(manageDialog(page).getByText(en("projectManage.reason.registrationBusy"))).toBeVisible();
  await expect(manageDialog(page).getByText(en("projectManage.reasonCode", { reason: "registration_busy" }))).toBeVisible();
  await settle();
  // Nothing changed and nothing was resent: the registration stays.
  expect(mutationCalls(operations)).toHaveLength(1);
  expect(data.projects.map(snapshot => snapshot.project.id)).toEqual(["web"]);
  await expect(view).toHaveCount(1);

  // The server stops elsewhere; a refresh shows the change, which the user reviews before deciding again.
  data.projects[0]!.runtime.phase = "stopped";
  await dialogButton(page, "projectManage.refresh").click();
  await expect(manageDialog(page).getByText(en("projectManage.blocker.changed"))).toBeVisible();
  await expect(dialogButton(page, "project.detach")).toBeDisabled();
  await dialogButton(page, "projectManage.reviewAgain").click();
  await expect(manageDialog(page).getByText(en("projectManage.warning.running", { phase: en("projectManage.phase.running") }))).toHaveCount(0);
  await dialogButton(page, "project.detach").click();
  await expectDone(page, "projectManage.done.detached", { name: "Fixture Web" });
  await expect(view).toHaveCount(0);

  // The detached registration's control is gone, so focus returns to the empty installation's Add repository.
  await page.keyboard.press("Escape");
  await expect(manageDialog(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: en("empty.action"), exact: true })).toBeFocused();
  const calls = mutationCalls(operations);
  expect(calls.map(call => call.body)).toEqual([{ registrationId: "web", expectedMappingVersion: 1 }, { registrationId: "web", expectedMappingVersion: 1 }]);
  // The definite refusal dropped its key: the later decision is a new attempt.
  expect(calls[0]!.idempotencyKey).not.toBe(calls[1]!.idempotencyKey);
  expectMutationTransport(operations, coordination);
  expect(retired).toEqual([]);
  expect(errors).toEqual([]);
});

test("an unconfirmed create keeps its key through a request in progress and a busy controller; a manual retry creates one project", async ({ page }) => {
  const registry: FixtureRegistry = {};
  const retired = recordRetiredProjectRoutes(page);
  const { operations, mutations, coordination, errors } = await mountDashboard(page, dashboardFixture(), { registry });
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await openProjectManagement(page);
  await dialogButton(page, "add.trigger").click();
  await expect(viewHeading(page, en("add.trigger"))).toBeFocused();
  await manageDialog(page).getByLabel(en("add.name"), { exact: true }).fill("Fixture Docs");
  await manageDialog(page).getByLabel(en("add.repositoryPath"), { exact: true }).fill("/fixture/docs");
  const creates = () => mutationCalls(operations, "project.create");
  /** One manual attempt of the same create, answered by `outcome`; settled once the form is ready again. */
  const attempt = async (outcome: MutationOutcome | null, reason: string, kind: TranslationKey = "projectManage.failure.unknown") => {
    const sent = creates().length;
    if (outcome !== null) once(mutations, outcome);
    await dialogButton(page, "add.submit").click();
    await expect.poll(() => creates().length).toBe(sent + 1);
    await expect(manageDialog(page).getByText(en(kind))).toBeVisible();
    await expect(manageDialog(page).getByText(en("projectManage.reasonCode", { reason }))).toBeVisible();
    await expect(dialogButton(page, "add.submit")).toBeEnabled();
  };

  // The connection drops: the page cannot tell whether the controller created the project.
  await attempt("abort", "transport_failed");
  // The first attempt still runs under its key: the runner refuses the same key as in progress, which confirms nothing.
  await attempt(mutationRefusal("conflict", 409, "request_in_progress"), "request_in_progress");
  // Admission refuses before any lookup; the earlier attempt is still unconfirmed, so this is no "nothing changed".
  await attempt(mutationRefusal("busy", 503, "busy", "retry"), "busy");
  await expect(manageDialog(page).getByText(en("projectManage.failure.retryable"))).toHaveCount(0);
  // The controller applies the change and the answer is lost again.
  await attempt({ commit: true, deliver: "abort" }, "transport_failed");
  expect(registry.projects!.filter(project => project.name === "Fixture Docs")).toHaveLength(1);
  // Nothing went out on its own; the user retries exactly the same change, which the controller recognizes by its key.
  expect(creates()).toHaveLength(4);
  await dialogButton(page, "add.submit").click();
  await expectDone(page, "projectManage.done.createdWithRegistration", { name: "Fixture Docs", port: 3001 });
  await expect(viewHeading(page, "Fixture Docs")).toBeVisible();

  const calls = creates();
  expect(calls.map(call => call.body)).toEqual(Array.from({ length: 5 }, () => ({ name: "Fixture Docs", registration: { repositoryPath: "/fixture/docs", launchPreset: "auto" } })));
  expect(new Set(calls.map(call => call.idempotencyKey)).size).toBe(1);
  expect([...mutations.committed.entries()]).toEqual([[calls[0]!.idempotencyKey, "project.create"]]);
  expect(registry.projects!.filter(project => project.name === "Fixture Docs")).toHaveLength(1);

  // A refusal after the change was saved keeps the key too: the identical retry replays the creation, never repeats it.
  await dialogButton(page, "projectManage.back").click();
  await dialogButton(page, "add.trigger").click();
  await manageDialog(page).getByRole("switch", { name: en("projectManage.withRepository") }).click();
  await manageDialog(page).getByLabel(en("add.name"), { exact: true }).fill("Notes only");
  await attempt({ commit: true, deliver: mutationRefusal("unavailable", 503, "coordination_lost", "none", "committed") }, "coordination_lost",
    "projectManage.failure.committed");
  await dialogButton(page, "add.submit").click();
  await expectDone(page, "projectManage.done.created", { name: "Notes only" });
  const notes = creates().slice(5);
  expect(notes.map(call => call.body)).toEqual([{ name: "Notes only" }, { name: "Notes only" }]);
  expect(notes[1]!.idempotencyKey).toBe(notes[0]!.idempotencyKey);
  expect(registry.projects!.filter(project => project.name === "Notes only")).toHaveLength(1);

  // A confirmed success ended both intents; another input is another intent under its own key.
  await dialogButton(page, "projectManage.back").click();
  await dialogButton(page, "add.trigger").click();
  await manageDialog(page).getByRole("switch", { name: en("projectManage.withRepository") }).click();
  await manageDialog(page).getByLabel(en("add.name"), { exact: true }).fill("Notes two");
  await dialogButton(page, "add.submit").click();
  await expectDone(page, "projectManage.done.created", { name: "Notes two" });
  const keys = creates().map(call => call.idempotencyKey);
  expect(keys).toHaveLength(8);
  expect(new Set(keys).size).toBe(3);
  expect(mutations.committed.size).toBe(3);
  expectMutationTransport(operations, coordination);
  expect(retired).toEqual([]);
  expect(errors).toEqual([]);
});

test("project management can be left as soon as a change succeeded, while the state is still being read again", async ({ page }) => {
  let read = () => {};
  let gate: Promise<void> | null = null;
  const { operations, errors } = await mountDashboard(page, dashboardFixture(), {
    operationApi: async (_request, operation) => { if (operation === "project.list" && gate) await gate; return null; },
  });
  const detach = (await openConfiguration(page, "web")).getByRole("button", { name: en("project.detach"), exact: true });
  await detach.click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "Fixture Web" }))).toBeFocused();
  gate = new Promise<void>(resolve => { read = resolve; });
  await dialogButton(page, "project.detach").click();
  await expectDone(page, "projectManage.done.detached", { name: "Fixture Web" });
  // Nothing else can be sent until the new state is read.
  for (const key of ["add.trigger", "projectManage.refresh"] as const) await expect(dialogButton(page, key)).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(manageDialog(page)).toHaveCount(0);
  await expect(detach).toBeFocused();

  read();
  await expect(page.getByRole("button", { name: en("empty.action"), exact: true })).toBeVisible();
  expect(mutationCalls(operations)).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("project management holds while a change is pending and returns focus to the asking control or a stable trigger", async ({ page }) => {
  const retired = recordRetiredProjectRoutes(page);
  const { operations, mutations, errors } = await mountDashboard(page);
  const view = await openConfiguration(page, "web");
  const detach = view.getByRole("button", { name: en("project.detach"), exact: true });

  // Dismissed without a change: focus returns to the view's own control.
  await detach.click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "Fixture Web" }))).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(manageDialog(page)).toHaveCount(0);
  await expect(detach).toBeFocused();

  // While the request is pending the dialog cannot be closed and its actions are disabled.
  await detach.click();
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  once(mutations, async () => { await gate; return null; });
  await dialogButton(page, "project.detach").click();
  await expect(manageDialog(page).getByText(en("projectManage.saving"))).toBeVisible();
  for (const key of ["project.detach", "common.cancel", "projectManage.refresh"] as const) await expect(dialogButton(page, key)).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(manageDialog(page)).toBeVisible();
  expect(mutationCalls(operations)).toHaveLength(1);
  open();
  await expectDone(page, "projectManage.done.detached", { name: "Fixture Web" });
  await expect(view).toHaveCount(0);

  // The asking control left with the change: focus goes to the empty installation's stable trigger.
  await page.keyboard.press("Escape");
  await expect(manageDialog(page)).toHaveCount(0);
  const add = page.getByRole("button", { name: en("empty.action"), exact: true });
  await expect(add).toBeFocused();

  // The empty state offers both entries; each returns focus to itself.
  const manage = page.getByRole("button", { name: en("project.manage"), exact: true });
  await manage.click();
  await expect(viewHeading(page, en("projectManage.listTitle"))).toBeFocused();
  await expect(manageDialog(page).getByText(en("projectManage.noProjects"))).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(manage).toBeFocused();
  await add.click();
  await expect(viewHeading(page, en("add.trigger"))).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(add).toBeFocused();

  expect(mutationBodies(operations)).toEqual([["registration.detach", { registrationId: "web", expectedMappingVersion: 1 }]]);
  expect([...mutations.committed.values()]).toEqual(["registration.detach"]);
  expect(retired).toEqual([]);
  expect(errors).toEqual([]);
});

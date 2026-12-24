import { expect, test, type Page, type Route } from "@playwright/test";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import type { CoordinationFixture } from "./coordination-fixture";
import {
  dashboardFixture, FIXTURE_INSTALLATION_TOKEN, fixtureClaimId, isClaimOperation, isConfigurationOperation, isProjectMutation, isRuntimeMutation, mountDashboard, mutationRefusal,
  fixtureRunId, releasedDashboard, testRunFixture,
  type FixtureMutations, type FixtureOperationCall, type FixtureRegistry, type MutationOutcome,
} from "./dashboard-fixture";
import { openPreferences, openSystemDialog, selectLanguage } from "./shell-actions";

/** A finished run whose source matched at every observation point, at `head` and clean. */
const matchedRun = (head: string) => testRunFixture({ attribution: "observed_match", sourceReasonCodes: [], sourceIdentity: { head, statusDigest: "clean", dirty: false } });

// Project management (D3-3b): the shared dialog the installation dashboard opens from Add project, the System
// menu's and the empty state's "Manage projects" and a card's detach. It reads `session.describe`, every
// `project.list` page and every compact registration page of an open project, and sends the six mutations on
// `/api/operations/<id>` with the installation bearer, the tab's binding and one idempotency key per intent.
const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
/** The dialog's idempotency key: 24 random bytes in hex. */
const KEY = /^[0-9a-f]{48}$/;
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
/** The claim and runtime mutations the dashboard sent (D3-4/D3-5), with the body each carried. */
const lifecycleCalls = (operations: FixtureOperationCall[]) =>
  operations.filter(call => isClaimOperation(call.operation) || isRuntimeMutation(call.operation)).map(call => [call.operation, call.body]);
/** Real time for whatever the page would still send on its own. */
const settle = (ms = 400) => new Promise(resolve => setTimeout(resolve, ms));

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

test("overview metrics lead to combined filters and persistent size sorting", async ({ page }) => {
  const data = dashboardFixture();
  const snapshot = data.projects[0];
  const initial = snapshot.worktrees[0];
  snapshot.worktrees = ["main", "done", "working"].map((branch) => ({ ...initial, branch, path: `/fixture/${branch}`, isDefaultBranch: branch === "main", merged: branch === "done", mergedInto: "main", lastCommitAt: "2020-01-01T00:00:00Z" }));
  snapshot.lastLaunchedAt = { "/fixture/done": "2020-01-01T00:00:00Z", "/fixture/working": new Date().toISOString() };
  snapshot.storage = snapshot.worktrees.slice(0, 2).map((w, index) => ({ worktreePath: w.path, status: "available", totalBytes: (index + 1) * 1024, nextBytes: 0, nextCacheBytes: 0, nodeModulesBytes: 0, otherBytes: 0, measuredAt: "2026-01-01T00:00:00Z", topDirectories: [], history: [], error: null }));
  const { requests, errors } = await mountDashboard(page, data);
  const overview = page.locator("[data-worktree-overview]");
  await expect(overview.getByText("No server is running", { exact: true })).toBeVisible();
  await overview.locator("details").last().locator("summary").click();
  await expect(overview.getByText("Measured 2 of 3 worktrees", { exact: true })).toBeVisible();
  await overview.getByRole("button", { name: /Disk usage/ }).click();
  await expect(page.locator("tbody tr").first()).toContainText("done");
  await expect(page.locator("tbody tr").last()).toContainText("working");
  await page.getByRole("combobox", { name: "Show", exact: true }).click();
  await page.getByRole("option", { name: "Inactive and merged", exact: true }).click();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("tbody tr")).toContainText("done");
  await page.screenshot({ path: test.info().outputPath("overview-filtered.png"), animations: "disabled", fullPage: true });
  await page.reload();
  await expect(page.getByRole("combobox", { name: "Sort by", exact: true })).toContainText("Largest first");
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});

for (const width of [390, 1440]) {
  test(`worktree search and pagination retain row actions at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const data = dashboardFixture();
    const initial = data.projects[0].worktrees[0];
    data.projects[0].worktrees = Array.from({ length: 25 }, (_, i) => ({
      ...initial, path: `/fixture/checkout-${i}`, branch: `feature-${i}`, head: `${i.toString(16).padStart(8, "0")}abcdef`, shortHead: i.toString(16).padStart(8, "0"),
    }));
    data.projects[0].project.selectedWorktreePath = data.projects[0].worktrees[0].path;
    const { requests, errors } = await mountDashboard(page, data);
    const rows = page.locator("tbody tr");
    const pagination = page.getByRole("navigation", { name: "Worktree list pages" });
    const previous = pagination.getByRole("button", { name: "Previous", exact: true });
    const next = pagination.getByRole("button", { name: "Next", exact: true });
    await expect(rows).toHaveCount(10);
    await expect(previous).toBeDisabled();
    await next.click();
    await expect(rows.first()).toContainText("feature-10");
    await next.click();
    await expect(rows).toHaveCount(5);
    await expect(next).toBeDisabled();
    await expect(rows.last().getByRole("button", { name: "Start", exact: true })).toBeEnabled();
    const search = page.getByRole("searchbox", { name: "Search worktrees" });
    await search.fill("FEATURE-1");
    await expect(rows).toHaveCount(10);
    await expect(previous).toBeDisabled();
    await expect(pagination).toContainText("1 / 2");
    await search.fill("checkout-7");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("feature-7");
    await search.fill("00000018");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("feature-24");
    await search.fill("no-such-worktree");
    await expect(page.getByText("No matching worktrees.", { exact: true })).toBeVisible();
    await expect(previous).toBeDisabled();
    await expect(next).toBeDisabled();
    await expect(page.locator("#worktree-web")).toHaveCount(0);
    await search.fill("");
    await expect(rows).toHaveCount(10);
    await expect(page.locator("#worktree-web")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: test.info().outputPath("worktree-pagination.png"), animations: "disabled", fullPage: true });
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("sidebar scopes the test dashboard and follows the project picker", async ({ page }) => {
  const data = dashboardFixture();
  const initial = data.projects[0].worktrees[0];
  data.projects[0].worktrees.push({ ...initial, path: "/fixture/alternate", branch: "feature/alternate" });
  const second = structuredClone(data.projects[0]);
  second.project.id = "api";
  second.project.name = "Fixture API";
  second.runtime.logs = ["api-only-log-entry"];
  data.projects.push(second);
  const { requests, errors } = await mountDashboard(page, data);
  const nav = page.getByRole("navigation");
  await expect(nav.getByRole("button", { name: "Projects", exact: true })).toHaveCount(0);
  await nav.getByRole("button", { name: "Tests", exact: true }).click();
  await expect(nav.getByRole("button", { name: "Tests", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.locator("[data-tests-dashboard]")).toBeVisible();
  await expect(page.locator("#worktree-web")).toHaveCount(0);
  await page.getByRole("button", { name: "Run test", exact: true }).click();
  await page.getByRole("dialog").getByRole("combobox", { name: "Worktree", exact: true }).click();
  await page.getByRole("option", { name: /feature\/alternate/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await nav.getByRole("button", { name: "Resources", exact: true }).click();
  await expect(page.locator("[data-resources-dashboard]")).toBeVisible();
  await expect(page.getByRole("tabpanel").locator("tbody tr")).toHaveCount(2);
  await nav.getByRole("button", { name: "Worktrees", exact: true }).click();
  await expect(page.getByRole("button", { name: "Select worktree feature/alternate", exact: true })).toHaveCount(0);
  await nav.getByRole("button", { name: "Logs", exact: true }).click();
  await page.getByRole("combobox", { name: /Choose project/ }).click();
  await page.getByRole("option", { name: /Fixture API/ }).click();
  await expect(nav.getByRole("button", { name: "Logs", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("api-only-log-entry", { exact: true })).toBeVisible();
  await expect(page.locator('[data-project-id="web"]')).toHaveCount(0);
  expect(requests).toEqual([]);
  await expect.poll(() => page.evaluate(() => (window as unknown as { fixtureEvents: { active: number } }).fixtureEvents.active)).toBe(1);
  expect(errors).toEqual([]);
});

test("mobile sidebar supports keyboard dismissal, focus return and section selection", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { errors } = await mountDashboard(page);
  const trigger = page.getByRole("button", { name: "Toggle navigation", exact: true });
  await trigger.click();
  const sheet = page.getByRole("dialog", { name: translate("en", "dashboard.navigation") });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Worktrees", exact: true })).toBeFocused();
  await page.screenshot({ path: test.info().outputPath("sidebar-mobile.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.press("Enter");
  await sheet.getByRole("button", { name: "Tests", exact: true }).click();
  await expect(sheet).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(page.getByRole("heading", { name: "Tests", exact: true })).toBeVisible();
  await expect(page.locator("[data-tests-dashboard]")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await trigger.click();
  await expect(sheet.getByRole("button", { name: "Tests", exact: true })).toHaveAttribute("aria-current", "page");
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect(trigger).toBeFocused();
  expect(errors).toEqual([]);
});

for (const locale of ["en", "pl"] as const) {
  test(`dashboard modules preserve actions and accessible dialogs (${locale})`, async ({ page }) => {
    const { requests, errors, operations, configuration, tests, system } = await mountDashboard(page);
    const testCall = (operation: string) => tests.calls.filter(call => call.operation === operation).at(-1);
    const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
    await expect(page.locator('[data-project-id="web"]').getByText("Fixture Web", { exact: true })).toBeVisible();
    if (locale === "pl") await selectLanguage(page);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect.poll(() => page.evaluate(() => (window as unknown as { fixtureEvents: { active: number } }).fixtureEvents.active)).toBe(1);
    await expect.poll(() => page.evaluate(() => {
      const events = (window as unknown as { fixtureEvents: { lastUrl: string; lastToken: string } }).fixtureEvents;
      return { url: events.lastUrl, token: events.lastToken };
    })).toEqual({ url: "/api/events", token: FIXTURE_INSTALLATION_TOKEN });
    await expect(page).toHaveURL("http://switcher.test/");

    await page.getByRole("button", { name: t("metadata.refresh"), exact: true }).click();
    expect(requests.at(-1)).toEqual({ path: "/api/projects/web/metadata/refresh", method: "POST", body: {} });
    const notice = page.getByRole("status");
    await expect(notice).toContainText(translate(locale, "metadata.refreshed", { name: "Fixture Web" }));
    await expect(notice).toBeInViewport();
    await notice.getByRole("button", { name: t("common.close"), exact: true }).click();
    await expect(notice).toBeEmpty();
    await page.getByRole("button", { name: t("metadata.refresh"), exact: true }).click();
    await expect(notice).toContainText(translate(locale, "metadata.refreshed", { name: "Fixture Web" }));
    await expect(page.getByRole("button", { name: t("row.start"), exact: true })).toBeVisible();

    await openSystemDialog(page, "capacity.openSettings", locale);
    let dialog = page.getByRole("dialog");
    await dialog.getByRole("switch", { name: t("capacity.enabled"), exact: true }).click();
    await dialog.getByLabel(t("capacity.limit"), { exact: true }).fill("3");
    await dialog.getByRole("button", { name: t("common.save"), exact: true }).click();
    await expect(dialog).toBeHidden();
    // The server limit (D3-8a) is an absolute setting: one `capacity.set`, without an idempotency key.
    expect(system.calls).toMatchObject([{ operation: "capacity.set", body: { enabled: true, limit: 3 }, idempotencyKey: null }]);

    // The queue limit (D3-7) is `test_queue.set`, sent without an idempotency key; the dialog showed `test_queue.read`.
    expect(testCall("test_queue.read")).toBeDefined();
    await openSystemDialog(page, "tests.openSettings", locale);
    await dialog.getByLabel(t("tests.limit"), { exact: true }).fill("2");
    await dialog.getByRole("button", { name: t("common.save"), exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(testCall("test_queue.set")).toMatchObject({ body: { limit: 2 }, idempotencyKey: null });

    // Configuration (D3-6) goes through the registration's operations: names alone, never a value, then TLS.
    await page.getByText(t("worktreeLayout.projectSettings"), { exact: true }).click();
    await page.getByRole("button", { name: t("environment.settings"), exact: true }).click();
    await dialog.getByLabel(t("environment.variables"), { exact: true }).fill("APP_FEATURE");
    await dialog.getByRole("button", { name: t("environment.saveNames"), exact: true }).click();
    const writes = () => configuration.calls.filter(call => call.idempotencyKey !== null).map(call => [call.operation, call.body]);
    await expect.poll(writes).toEqual([["profile.structure_save", { registrationId: "web", expectedMappingVersion: 1, name: "default", variableNames: ["APP_FEATURE"], expectedRevision: 1 }]]);
    // Saved: the names match the profile again, and the dialog stays open on it.
    await expect(dialog.getByRole("button", { name: t("environment.saveNames"), exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("status")).toContainText(translate(locale, "environment.saved", { name: "Fixture Web" }));

    await page.getByRole("button", { name: t("tls.settings"), exact: true }).click();
    await dialog.getByRole("combobox", { name: t("tls.mode"), exact: true }).click();
    await page.getByRole("option", { name: t("tls.generated"), exact: true }).click();
    await dialog.getByRole("button", { name: t("common.save"), exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(writes().at(-1)).toEqual(["config.tls_set", { registrationId: "web", expectedMappingVersion: 1, mode: "generated", keyPath: null, certPath: null, caPath: null }]);
    // No literal was read or written, and no configuration write restarted or started anything.
    expect(configuration.calls.some(call => /values_(read|set)$/.test(call.operation))).toBe(false);
    expect(lifecycleCalls(operations)).toEqual([]);

    await page.getByRole("button", { name: t("row.start"), exact: true }).click();
    await expect(page.getByRole("button", { name: t("row.open"), exact: true })).toBeVisible();
    expect(lifecycleCalls(operations).at(-1)).toEqual(["runtime.start", { registrationId: "web", worktreePath: "/fixture/web", expectedMappingVersion: 1 }]);
    await page.getByRole("button", { name: t("tls.settings"), exact: true }).click();
    await expect(dialog.getByRole("button", { name: t("common.save"), exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: t("tls.settings"), exact: true })).toBeFocused();
    await page.getByRole("button", { name: translate(locale, "worktreeLayout.moreForProject", { branch: "main", project: "Fixture Web" }), exact: true }).click();
    await page.getByRole("menuitem", { name: t("row.stop"), exact: true }).click();
    await expect(page.getByRole("button", { name: t("row.start"), exact: true })).toBeVisible();

    await page.getByRole("navigation").getByRole("button", { name: t("dashboard.navTests"), exact: true }).click();
    await page.getByRole("button", { name: t("tests.run"), exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: t("tests.run"), exact: true }).click();
    // The enqueue (D3-7) is bound to the tab's session with one key; no claim, so no reservation. The queued run
    // appears from the next history read, not from the enqueue's answer alone.
    await expect(page.getByRole("button", { name: translate(locale, "tests.cancelFor", { name: "test", branch: "main" }), exact: true })).toBeVisible();
    const enqueue = testCall("test_run.enqueue")!;
    expect(enqueue.body).toMatchObject({ registrationId: "web", worktreePath: "/fixture/web", presetId: "node:test" });
    expect(enqueue.body).not.toHaveProperty("reservationId");
    expect(enqueue.idempotencyKey).not.toBeNull();
    expect(enqueue.coordination).not.toBeNull();
    // The page read the history again after the enqueue: its answer alone does not change the list.
    expect(tests.calls.findLastIndex(call => call.operation === "test_run.history_list")).toBeGreaterThan(tests.calls.indexOf(enqueue));
    await page.getByRole("button", { name: translate(locale, "testView.detailsFor", { name: "test", branch: "main" }), exact: true }).click();
    const drawer = page.getByRole("dialog");
    // The status is read alone and carries no output; the output is read only on request.
    await expect.poll(() => testCall("test_run.read")?.body).toMatchObject({ runId: fixtureRunId(101) });
    expect(testCall("test_run.logs")).toBeUndefined();
    await expect(drawer.getByText("fixture test output", { exact: true })).toHaveCount(0);
    await drawer.getByRole("button", { name: t("tests.output.load"), exact: true }).click();
    await expect(drawer.getByRole("region", { name: t("tests.output.title"), exact: true })).toContainText("fixture test output");
    expect(testCall("test_run.logs")?.body).toEqual({ runId: fixtureRunId(101), limit: 200 });
    await drawer.getByRole("button", { name: t("tests.cancel"), exact: true }).click();
    await expect(drawer.getByRole("button", { name: t("tests.cancel"), exact: true })).toBeHidden();
    const cancel = testCall("test_run.cancel")!;
    expect(cancel.body).toEqual({ runId: fixtureRunId(101) });
    expect(cancel.idempotencyKey).not.toBeNull();
    expect(cancel.coordination).toBe(enqueue.coordination);
    await page.keyboard.press("Escape");

    await openSystemDialog(page, "mcp.openStatus", locale);
    await expect(dialog.getByRole("heading", { name: t("mcp.title") })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.getByRole("navigation").getByRole("button", { name: t("dashboard.navWorktrees"), exact: true }).click();
    await page.screenshot({ path: test.info().outputPath("dashboard-desktop.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    const switcher = page.getByRole("combobox", { name: t("projectSwitcher.label") });
    await switcher.click();
    await page.getByRole("button", { name: t("add.trigger"), exact: true }).click();
    // Add project opens project management on its create form (D3-3b).
    dialog = page.getByRole("dialog", { name: t("project.manage") });
    await expect(dialog.getByRole("heading", { name: t("add.trigger"), exact: true, level: 3 })).toBeFocused();
    await expect(dialog.getByLabel(t("add.name"), { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(switcher).toBeFocused();
    await expect.poll(() => page.evaluate(() => (window as unknown as { fixtureEvents: { active: number } }).fixtureEvents.active)).toBe(1);
    await page.screenshot({ path: test.info().outputPath("dashboard-mobile.png"), fullPage: true });

    // The card's detach opens project management on its registration; the retired project DELETE is never sent.
    await page.getByText(t("worktreeLayout.projectSettings"), { exact: true }).click();
    await page.getByRole("button", { name: t("project.detach"), exact: true }).click();
    await expect(dialog.getByRole("heading", { name: translate(locale, "projectManage.detachTitle", { name: "Fixture Web" }), exact: true, level: 3 })).toBeFocused();
    await dialog.getByRole("button", { name: t("project.detach"), exact: true }).click();
    await expect(dialog.getByRole("status").filter({ hasText: translate(locale, "projectManage.done.detached", { name: "Fixture Web" }) })).toBeVisible();
    await expect(page.locator('[data-project-id="web"]')).toBeHidden();
    expect(operations.filter(call => isProjectMutation(call.operation)).map(call => [call.operation, call.body])).toEqual([
      ["registration.detach", { registrationId: "web", expectedMappingVersion: 1 }],
    ]);
    expect(requests.filter(request => request.method === "DELETE" || request.path === "/api/projects")).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("the global project switcher filters projects and persists the selection", async ({ page }) => {
  const data = dashboardFixture();
  const second = structuredClone(data.projects[0]);
  second.project.id = "api";
  second.project.name = "Fixture API";
  second.project.repositoryPath = "/fixture/api";
  data.projects.push(second);
  await mountDashboard(page, data);

  const switcher = page.getByRole("combobox", { name: translate("en", "projectSwitcher.label") });
  await expect(switcher).toContainText("Fixture Web");
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await expect(page.locator('[data-project-id="api"]')).toBeHidden();

  await switcher.click();
  const search = page.getByRole("textbox", { name: translate("en", "projectSwitcher.search") });
  await search.fill("api");
  await expect(page.getByRole("option", { name: /Fixture Web/ })).toBeHidden();
  await search.press("ArrowDown");
  const apiOption = page.getByRole("option", { name: /Fixture API/ });
  await expect(apiOption).toBeFocused();
  await page.screenshot({ path: test.info().outputPath("project-switcher-filtered.png") });
  await apiOption.press("Enter");
  await expect(switcher).toContainText("Fixture API");
  await expect(page.locator('[data-project-id="api"]')).toBeVisible();
  await expect(page.locator('[data-project-id="web"]')).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.localStorage.getItem("worktree-control-project-selection"))).toBe(
    JSON.stringify({ version: 1, projectId: "api" }),
  );

  await page.reload();
  await expect(switcher).toContainText("Fixture API");
  await expect(page.locator('[data-project-id="api"]')).toBeVisible();
});

test("preferences saved under pre-rename storage keys are read once and moved", async ({ page }) => {
  const data = dashboardFixture();
  const second = structuredClone(data.projects[0]);
  second.project.id = "api";
  second.project.name = "Fixture API";
  second.project.repositoryPath = "/fixture/api";
  data.projects.push(second);
  await page.addInitScript(() => {
    if (window.localStorage.getItem("worktree-control-project-selection")) return;
    window.localStorage.setItem("worktree-switcher-project-selection", JSON.stringify({ version: 1, projectId: "api" }));
    window.localStorage.setItem("worktree-switcher-theme", "light");
  });
  await mountDashboard(page, data);

  await expect(page.getByRole("combobox", { name: translate("en", "projectSwitcher.label") })).toContainText("Fixture API");
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  await expect.poll(() => page.evaluate(() => [
    window.localStorage.getItem("worktree-control-project-selection"),
    window.localStorage.getItem("worktree-control-theme"),
    window.localStorage.getItem("worktree-switcher-project-selection"),
    window.localStorage.getItem("worktree-switcher-theme"),
  ])).toEqual([JSON.stringify({ version: 1, projectId: "api" }), "light", null, null]);
});

test("a failed refresh after a detach does not leave the stale card disabled", async ({ page }) => {
  const { requests, operations, errors } = await mountDashboard(page, dashboardFixture(), {
    failDashboardRefreshAfterDetach: true,
  });

  await page.getByText(translate("en", "worktreeLayout.projectSettings"), { exact: true }).click();
  const detach = page.getByRole("button", { name: translate("en", "project.detach"), exact: true });
  await detach.click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "Fixture Web" }))).toBeFocused();
  await dialogButton(page, "project.detach").click();
  await expectDone(page, "projectManage.done.detached", { name: "Fixture Web" });

  // The card stays from the last successful read and is reported as possibly out of date, in fixed text only.
  const failure = page.locator('[data-refresh-failure="stale"]');
  await expect(failure).toContainText(translate("en", "dashboard.refresh.staleTitle"));
  await expect(failure).toContainText(translate("en", "dashboard.refresh.stale"));
  await expect(failure).not.toContainText("Fixture dashboard refresh failed");
  // Focus returns to the control that asked, which the stale card still shows, enabled.
  await page.keyboard.press("Escape");
  await expect(manageDialog(page)).toHaveCount(0);
  await expect(detach).toBeFocused();
  await expect(detach).toBeEnabled();
  expect(mutationBodies(operations)).toEqual([["registration.detach", { registrationId: "web", expectedMappingVersion: 1 }]]);
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});

test("a stale persisted project id falls back to an available project", async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("worktree-control-project-selection", JSON.stringify({ version: 1, projectId: "removed-project" }));
  });
  await mountDashboard(page);

  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await expect(page.getByRole("combobox", { name: /Choose project/ })).toContainText("Fixture Web");
});

test("rapid typed changes keep one live request in flight and one coalesced follow-up", async ({ page }) => {
  await mountDashboard(page);
  await expect(page.locator('[data-project-id="web"]').getByText("Fixture Web", { exact: true })).toBeVisible();
  const pending: Route[] = [];
  let active = 0;
  let maximumActive = 0;
  await page.route("**/api/dashboard/live?*", (route) => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    pending.push(route);
  });
  const change = {
    epoch: "fixture", revision: 1, kinds: ["runtime"], projectIds: ["web"], allProjects: false,
    at: "2026-01-01T12:00:01.000Z",
  };
  await page.evaluate((event) => {
    const fixture = (window as unknown as { fixtureEvents: { emit(type: string, data: unknown): void } }).fixtureEvents;
    fixture.emit("changed", event);
    fixture.emit("changed", { ...event, revision: 2 });
  }, change);
  await expect.poll(() => pending.length).toBe(1);
  const runtime = dashboardFixture().projects[0].runtime;
  await pending[0].fulfill({ json: { projects: [{ projectId: "web", runtime }] } });
  active -= 1;
  await expect.poll(() => pending.length).toBe(2);
  await pending[1].fulfill({ json: { projects: [{ projectId: "web", runtime }] } });
  active -= 1;
  expect(maximumActive).toBe(1);
});

test("row actions target the clicked worktree and confirm switching the running server", async ({ page }) => {
  const data = dashboardFixture();
  const initial = data.projects[0].worktrees[0];
  data.projects[0].worktrees.push({ ...initial, path: "/fixture/alternate", branch: "feature/alternate" });
  const { errors, operations } = await mountDashboard(page, data);
  const alternate = page.locator("tbody tr").filter({ hasText: "feature/alternate" });
  const main = page.locator("[data-worktree-row]").filter({ has: page.getByRole("button", { name: "Actions for main in Fixture Web", exact: true }) });
  await expect(page.locator("[data-operation-target]")).toHaveCount(0);
  await expect(alternate.getByRole("button", { name: "Start", exact: true })).toHaveAccessibleDescription("Project Fixture Web, worktree feature/alternate");
  await alternate.getByRole("button", { name: "Start", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations).at(-1)).toEqual(["runtime.start", { registrationId: "web", worktreePath: "/fixture/alternate", expectedMappingVersion: 1 }]);
  await expect(alternate.getByRole("button", { name: "Open", exact: true })).toBeVisible();
  await page.evaluate(() => { window.open = (...args) => { (window as unknown as { opened: unknown }).opened = args; return null; }; });
  await alternate.getByRole("button", { name: "Open", exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { opened: unknown }).opened)).toEqual(["http://switcher.test:3000/", "_blank", "noopener,noreferrer"]);
  await main.getByRole("button", { name: "Switch here", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("feature/alternate");
  await expect(dialog).toContainText("main");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(main.getByRole("button", { name: "Switch here", exact: true })).toBeFocused();
  expect(lifecycleCalls(operations)).toHaveLength(1);
  await main.getByRole("button", { name: "Switch here", exact: true }).click();
  await dialog.getByRole("button", { name: "Switch here", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations).at(-1)).toEqual(["runtime.switch", { registrationId: "web", worktreePath: "/fixture/web", expectedMappingVersion: 1 }]);
  await expect(main.locator(":focus")).toHaveCount(1);
  await main.getByRole("button", { name: "Actions for main in Fixture Web", exact: true }).click();
  await page.getByRole("menuitem", { name: "Restart", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations).at(-1)).toEqual(["runtime.restart", { registrationId: "web", expectedMappingVersion: 1 }]);
  await main.getByRole("button", { name: "Actions for main in Fixture Web", exact: true }).click();
  await page.getByRole("menuitem", { name: "Stop", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations).at(-1)).toEqual(["runtime.stop", { registrationId: "web", expectedMappingVersion: 1 }]);
  await expect(main.getByRole("button", { name: "Start", exact: true })).toBeEnabled();
  const alternateMenu = alternate.getByRole("button", { name: "Actions for feature/alternate in Fixture Web", exact: true });
  await alternateMenu.click();
  await page.getByRole("menuitem", { name: "Details", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("/fixture/alternate");
  await page.keyboard.press("Escape");
  await expect(alternateMenu).toBeFocused();
  expect(errors).toEqual([]);
});

for (const state of ["reserved", "starting", "prunable"] as const) {
  test(`row actions respect ${state} state`, async ({ page }) => {
    const data = dashboardFixture();
    const snapshot = data.projects[0];
    if (state === "starting") { snapshot.runtime.phase = "starting"; snapshot.runtime.worktreePath = "/fixture/web"; }
    if (state === "prunable") snapshot.worktrees[0].prunable = true;
    // Another session's claim, as the registry releases it: the relation, the pin and (parentless) the force target.
    const claims: FixtureRegistry["claims"] = state === "reserved"
      ? { web: { relation: "other", claimId: fixtureClaimId(1), worktreePath: "/fixture/web", expiresAt: "2026-01-01T12:15:00.000Z", holder: "agent" } }
      : {};
    const { requests, errors, operations } = await mountDashboard(page, data, { registry: { claims } });
    const row = page.locator("tbody tr");
    await expect(row.getByRole("button", { name: state === "starting" ? "In progress" : "Start", exact: true })).toBeDisabled();
    const rowMenu = row.getByRole("button", { name: "Actions for main in Fixture Web", exact: true });
    await rowMenu.click();
    await expect(page.getByRole("menuitem", { name: "Restart", exact: true })).toHaveCount(0);
    await page.getByRole("menuitem", { name: "Details", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("/fixture/web");
    await page.keyboard.press("Escape");
    await expect(rowMenu).toBeFocused();
    if (state === "reserved") {
      await rowMenu.click();
      await page.getByRole("menuitem", { name: "Force release", exact: true }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(rowMenu).toBeFocused();
    }
    expect(requests).toEqual([]);
    // Nothing was sent: the claim blocks the server's actions, and the forced release was not confirmed.
    expect(lifecycleCalls(operations)).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("a row locks, extends and releases a claim as the shared operations, and a claim never starts the server", async ({ page }) => {
  const { requests, errors, operations } = await mountDashboard(page);
  const row = page.locator("tbody tr");
  const menu = row.getByRole("button", { name: "Actions for main in Fixture Web", exact: true });
  await menu.click();
  await page.getByRole("menuitem", { name: "Lock", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations)).toEqual([["claim.acquire", { registrationId: "web", worktreePath: "/fixture/web", expectedMappingVersion: 1 }]]);
  // One key for the intent, the tab's binding, the installation bearer alone; the server stays stopped.
  const acquire = operations.find(call => call.operation === "claim.acquire")!;
  expect(acquire.idempotencyKey).toMatch(KEY);
  expect(acquire.coordination).not.toBeNull();
  expect(acquire.authorization).toBe(`Bearer ${FIXTURE_INSTALLATION_TOKEN}`);
  await expect(row).toContainText("Stopped");
  await expect(row.getByRole("button", { name: "Start", exact: true })).toBeEnabled();

  await menu.click();
  await page.getByRole("menuitem", { name: "Extend", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations).at(-1)).toEqual(["claim.renew", { registrationId: "web", claimId: fixtureClaimId(101) }]);
  expect(operations.filter(call => call.operation === "claim.renew").every(call => call.idempotencyKey === null)).toBe(true);

  await menu.click();
  await page.getByRole("menuitem", { name: "Release", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations).at(-1)).toEqual(["claim.release", { registrationId: "web", claimId: fixtureClaimId(101) }]);
  await menu.click();
  await expect(page.getByRole("menuitem", { name: "Lock", exact: true })).toBeEnabled();
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});

test("a forced release of another session's claim is confirmed and keyed once per intent", async ({ page }) => {
  const claims: FixtureRegistry["claims"] = { web: { relation: "other", claimId: fixtureClaimId(5), worktreePath: "/fixture/web", expiresAt: "2026-01-01T12:15:00.000Z", holder: "operator" } };
  // The holder's kind comes from the project's detail, read when the confirmation opens.
  const { errors, operations } = await mountDashboard(page, undefined, { registry: { claims, projects: [WEB_PROJECT] } });
  const row = page.locator("tbody tr");
  const menu = row.getByRole("button", { name: "Actions for main in Fixture Web", exact: true });
  await menu.click();
  await page.getByRole("menuitem", { name: "Force release", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toContainText("an operator");
  await expect(page.getByRole("alertdialog")).toContainText("The server is not stopped");
  await page.getByRole("alertdialog").getByRole("button", { name: "Force release", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations)).toEqual([["claim.force_release", { registrationId: "web", claimId: fixtureClaimId(5) }]]);
  expect(operations.find(call => call.operation === "claim.force_release")!.idempotencyKey).toMatch(KEY);
  await expect(row.getByRole("button", { name: "Start", exact: true })).toBeEnabled();
  expect(errors).toEqual([]);
});

const WEB_PROJECT = { projectId: "p-web", name: "Web project", registrationIds: ["web"] };
const OTHER_CLAIM = (holder: "operator" | "agent" = "operator"): NonNullable<FixtureRegistry["claims"]> =>
  ({ web: { relation: "other", claimId: fixtureClaimId(5), worktreePath: "/fixture/web", expiresAt: "2026-01-01T12:15:00.000Z", holder } });
const runningFixture = () => {
  const data = dashboardFixture();
  data.projects[0].runtime.phase = "running";
  data.projects[0].runtime.worktreePath = "/fixture/web";
  return data;
};

test("a forced stop of another session's server is its own confirmed act: the server stops and the claim stays", async ({ page }) => {
  const claims = OTHER_CLAIM();
  const { errors, operations } = await mountDashboard(page, runningFixture(), { registry: { claims, projects: [WEB_PROJECT] } });
  const row = page.locator("tbody tr");
  const menu = row.getByRole("button", { name: "Actions for main in Fixture Web", exact: true });
  // A running server reads "Ready" in its row (with its Open button), and the other session's claim marks it reserved.
  await expect(row).toContainText("Ready");
  await expect(row).toContainText("Reserved");
  await expect(row.getByRole("button", { name: "Open", exact: true })).toBeVisible();
  await menu.click();
  // Both acts are offered, apart, and the other session's claim blocks the ordinary ones.
  await expect(page.getByRole("menuitem", { name: "Force release", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Restart", exact: true })).toBeDisabled();
  await expect(page.getByRole("menuitem", { name: "Stop", exact: true })).toBeDisabled();
  await page.getByRole("menuitem", { name: "Force stop", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Force stop the server?");
  await expect(dialog).toContainText("The claim stays");
  await expect(dialog).toContainText("an operator");
  await expect(dialog).not.toContainText("The server is not stopped");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(lifecycleCalls(operations)).toEqual([]);
  await expect(menu).toBeFocused();
  await menu.click();
  await page.getByRole("menuitem", { name: "Force stop", exact: true }).click();
  await dialog.getByRole("button", { name: "Force stop", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations)).toEqual([["runtime.force_stop", { registrationId: "web", expectedMappingVersion: 1 }]]);
  expect(operations.find(call => call.operation === "runtime.force_stop")!.idempotencyKey).toMatch(KEY);
  // The server stopped and nothing else changed: the row is stopped and no longer opens a server, and the claim still marks it.
  await expect(row).toContainText("Stopped");
  await expect(row).not.toContainText("Ready");
  await expect(row.getByRole("button", { name: "Open", exact: true })).toHaveCount(0);
  await expect(row).toContainText("Reserved");
  // The claim was not released: the forced release is still the way to free it.
  await menu.click();
  await expect(page.getByRole("menuitem", { name: "Force release", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Force stop", exact: true })).toHaveCount(0);
  expect(lifecycleCalls(operations).some(([operation]) => operation === "claim.force_release")).toBe(false);
  expect(errors).toEqual([]);
});

test("a forced release of the claim leaves the other session's server running", async ({ page }) => {
  const { errors, operations } = await mountDashboard(page, runningFixture(), { registry: { claims: OTHER_CLAIM("agent"), projects: [WEB_PROJECT] } });
  const row = page.locator("tbody tr");
  const menu = row.getByRole("button", { name: "Actions for main in Fixture Web", exact: true });
  await expect(row).toContainText("Ready");
  await expect(row).toContainText("Reserved");
  await menu.click();
  await page.getByRole("menuitem", { name: "Force release", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("The server is not stopped");
  await expect(dialog).toContainText("an agent");
  await dialog.getByRole("button", { name: "Force release", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations)).toEqual([["claim.force_release", { registrationId: "web", claimId: fixtureClaimId(5) }]]);
  // The claim is gone from the row and the server it protected is still the running one.
  await expect(row).not.toContainText("Reserved");
  await expect(row).toContainText("Ready");
  await expect(row.getByRole("button", { name: "Open", exact: true })).toBeVisible();
  await menu.click();
  await expect(page.getByRole("menuitem", { name: "Stop", exact: true })).toBeEnabled();
  await expect(page.getByRole("menuitem", { name: "Force stop", exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a claim on a project without a managed server offers no server action and says so", async ({ page }) => {
  const data = dashboardFixture();
  data.projects[0].project.launchPreset = "none";
  const { errors, operations } = await mountDashboard(page, data, { registry: { claims: OTHER_CLAIM(), projects: [WEB_PROJECT] } });
  await expect(page.getByText("Reserved by another session", { exact: true })).toBeVisible();
  await expect(page.getByText("Project reserved · server operations are blocked")).toHaveCount(0);
  const menu = page.locator("tbody tr").getByRole("button", { name: "Actions for main in Fixture Web", exact: true });
  await menu.click();
  await expect(page.getByRole("menuitem", { name: "Force release", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Force stop", exact: true })).toHaveCount(0);
  expect(lifecycleCalls(operations)).toEqual([]);
  expect(errors).toEqual([]);
});

test("an archived project's claim can be released but never locked or extended", async ({ page }) => {
  const claims: FixtureRegistry["claims"] = { web: { relation: "own", claimId: fixtureClaimId(5), worktreePath: "/fixture/web", expiresAt: "2026-01-01T12:15:00.000Z" } };
  const { errors, operations } = await mountDashboard(page, undefined, { registry: { claims, projects: [{ ...WEB_PROJECT, status: "archived" }] } });
  const menu = page.locator("tbody tr").getByRole("button", { name: "Actions for main in Fixture Web", exact: true });
  await menu.click();
  await expect(page.getByRole("menuitem", { name: "Extend", exact: true })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Lock", exact: true })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Release", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations)).toEqual([["claim.release", { registrationId: "web", claimId: fixtureClaimId(5) }]]);
  expect(errors).toEqual([]);
});

test("an own claim is renewed only by the user's own actions, once, and never by the page itself", async ({ page }) => {
  const claims: FixtureRegistry["claims"] = { web: { relation: "own", claimId: fixtureClaimId(5), worktreePath: "/fixture/web", expiresAt: "2026-01-01T12:15:00.000Z" } };
  const { errors, operations } = await mountDashboard(page, undefined, { registry: { claims } });
  await expect(page.locator("tbody tr")).toContainText("Stopped");
  // Neither a quiet page nor events the page dispatches itself are work.
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  });
  await settle();
  expect(lifecycleCalls(operations)).toEqual([]);
  // A key press by the user is.
  await page.keyboard.press("Shift");
  await expect.poll(() => lifecycleCalls(operations)).toEqual([["claim.renew", { registrationId: "web", claimId: fixtureClaimId(5) }]]);
  expect(operations.find(call => call.operation === "claim.renew")!.idempotencyKey).toBeNull();
  // The granted lifetime is long: more work renews nothing, and the answer to the renewal is no work.
  await page.keyboard.press("Shift");
  await page.keyboard.press("Shift");
  await settle();
  expect(lifecycleCalls(operations)).toHaveLength(1);
  expect(errors).toEqual([]);
});

/** Asks the page to read the registry again, the way a returning user's focus does. */
const refreshRegistry = (page: Page, operations: FixtureOperationCall[]) => {
  const before = operations.filter(call => call.operation === "project.list").length;
  return page.evaluate(() => window.dispatchEvent(new Event("focus")))
    .then(() => expect.poll(() => operations.filter(call => call.operation === "project.list").length).toBeGreaterThan(before));
};
const statusReads = (operations: FixtureOperationCall[]) => operations.filter(call => call.operation === "project.status").length;

test("a forced release waits for the claim to be read, sends exactly that claim, and reads nothing more on confirm", async ({ page }) => {
  const claims = OTHER_CLAIM();
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let gated = true;
  const { errors, operations } = await mountDashboard(page, undefined, {
    registry: { claims, projects: [WEB_PROJECT] },
    operationApi: async (_request, operation) => { if (operation === "project.status" && gated) await gate; return null; },
  });
  const menu = page.locator("tbody tr").getByRole("button", { name: "Actions for main in Fixture Web", exact: true });
  await menu.click();
  await page.getByRole("menuitem", { name: "Force release", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  // The read is still on its way: the claim is not known, so there is nothing to confirm.
  await expect(dialog.getByText("Reading the claim that will be released…")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Force release", exact: true })).toBeDisabled();
  gated = false;
  release();
  await expect(dialog.getByText("Reading the claim that will be released…")).toHaveCount(0);
  await expect(dialog).toContainText("an operator");
  const reads = statusReads(operations);
  await dialog.getByRole("button", { name: "Force release", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations)).toEqual([["claim.force_release", { registrationId: "web", claimId: fixtureClaimId(5) }]]);
  // Confirming read nothing again: the claim sent is the claim that was shown.
  expect(statusReads(operations)).toBe(reads);
  expect(errors).toEqual([]);
});

test("a forced release whose claim could not be read says so, sends nothing, and goes on after a new read", async ({ page }) => {
  const claims = OTHER_CLAIM();
  let failing = true;
  const { errors, operations } = await mountDashboard(page, undefined, {
    registry: { claims, projects: [WEB_PROJECT] },
    operationApi: (_request, operation) => (operation === "project.status" && failing ? { status: 200, json: { unexpected: true } } : null),
  });
  const menu = page.locator("tbody tr").getByRole("button", { name: "Actions for main in Fixture Web", exact: true });
  await menu.click();
  await page.getByRole("menuitem", { name: "Force release", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByText("The claim to release could not be read. Nothing was sent.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Force release", exact: true })).toBeDisabled();
  expect(lifecycleCalls(operations)).toEqual([]);
  failing = false;
  await dialog.getByRole("button", { name: "Read again", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Force release", exact: true })).toBeEnabled();
  await dialog.getByRole("button", { name: "Force release", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations)).toEqual([["claim.force_release", { registrationId: "web", claimId: fixtureClaimId(5) }]]);
  expect(errors).toEqual([]);
});

test("a claim replaced by a successor while the confirmation is open is never sent, until the human reads and confirms again", async ({ page }) => {
  // A registration of no project carries its force target in the list, so the page sees the successor when it refreshes.
  const claims = OTHER_CLAIM();
  const { errors, operations } = await mountDashboard(page, undefined, { registry: { claims } });
  const menu = page.locator("tbody tr").getByRole("button", { name: "Actions for main in Fixture Web", exact: true });
  await menu.click();
  await page.getByRole("menuitem", { name: "Force release", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByRole("button", { name: "Force release", exact: true })).toBeEnabled();
  // Another session lets go and a third takes the claim: the same relation, another claim.
  claims.web = { ...claims.web!, claimId: fixtureClaimId(6), holder: "agent" };
  await refreshRegistry(page, operations);
  await expect(dialog.getByText("The claim changed after it was read. Read it again and confirm once more.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Force release", exact: true })).toBeDisabled();
  expect(lifecycleCalls(operations)).toEqual([]);
  await dialog.getByRole("button", { name: "Read again", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Force release", exact: true })).toBeEnabled();
  expect(lifecycleCalls(operations)).toEqual([]);
  await dialog.getByRole("button", { name: "Force release", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations)).toEqual([["claim.force_release", { registrationId: "web", claimId: fixtureClaimId(6) }]]);
  expect(errors).toEqual([]);
});

test("a claim whose pin moved while the confirmation is open is not sent either", async ({ page }) => {
  const claims = OTHER_CLAIM();
  const { errors, operations } = await mountDashboard(page, undefined, { registry: { claims, projects: [WEB_PROJECT] } });
  const menu = page.locator("tbody tr").getByRole("button", { name: "Actions for main in Fixture Web", exact: true });
  await menu.click();
  await page.getByRole("menuitem", { name: "Force release", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByRole("button", { name: "Force release", exact: true })).toBeEnabled();
  claims.web = { ...claims.web!, worktreePath: "/fixture/elsewhere" };
  await refreshRegistry(page, operations);
  await expect(dialog.getByRole("button", { name: "Force release", exact: true })).toBeDisabled();
  await expect(dialog.getByText("The claim changed after it was read. Read it again and confirm once more.")).toBeVisible();
  expect(lifecycleCalls(operations)).toEqual([]);
  expect(errors).toEqual([]);
});

test("a successor claim that the page could not see is still refused by the exact claim sent, and nothing else is released", async ({ page }) => {
  const claims = OTHER_CLAIM();
  const { operations } = await mountDashboard(page, undefined, { registry: { claims, projects: [WEB_PROJECT] } });
  const menu = page.locator("tbody tr").getByRole("button", { name: "Actions for main in Fixture Web", exact: true });
  await menu.click();
  await page.getByRole("menuitem", { name: "Force release", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByRole("button", { name: "Force release", exact: true })).toBeEnabled();
  // The parented list carries no claim ID, so nothing on the page can tell: the controller's exact-claim check must.
  claims.web = { ...claims.web!, claimId: fixtureClaimId(6) };
  await dialog.getByRole("button", { name: "Force release", exact: true }).click();
  await expect.poll(() => lifecycleCalls(operations)).toEqual([["claim.force_release", { registrationId: "web", claimId: fixtureClaimId(5) }]]);
  expect(claims.web?.claimId).toBe(fixtureClaimId(6));
});

test("a failed runtime reports its location without claiming it is running", async ({ page }) => {
  const data = dashboardFixture();
  const snapshot = data.projects[0];
  snapshot.runtime.phase = "failed";
  snapshot.runtime.worktreePath = snapshot.worktrees[0].path;
  snapshot.runtime.error = "fixture failure";
  await mountDashboard(page, data);

  const card = page.locator('[data-project-id="web"]');
  await expect(card.getByText("Failed", { exact: true })).toHaveCount(1);
  await expect(card.getByText("Running", { exact: true })).toHaveCount(0);
  await expect(card.getByText("No server is running", { exact: true })).toBeVisible();
});

test("an SSE ready event after reconnect reconciles a quiet dashboard", async ({ page }) => {
  await mountDashboard(page);
  await expect(page.locator('[data-project-id="web"]').getByText("Fixture Web", { exact: true })).toBeVisible();
  let bootstraps = 0;
  await page.route("**/api/dashboard", async (route) => {
    bootstraps += 1;
    await route.fulfill({ json: releasedDashboard(dashboardFixture()) });
  });
  await page.evaluate(() => {
    (window as unknown as { fixtureEvents: { disconnect(): void } }).fixtureEvents.disconnect();
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as { fixtureEvents: { active: number } }).fixtureEvents.active)).toBe(1);
  await expect.poll(() => bootstraps).toBe(1);
});

test("stale metadata waits for an explicit refresh", async ({ page }) => {
  const { requests } = await mountDashboard(page);
  await expect(page.locator('[data-project-id="web"]').getByText("Fixture Web", { exact: true })).toBeVisible();
  const stale = dashboardFixture();
  stale.projects[0].metadata = {
    status: "stale",
    lastSuccessfulAt: "2026-01-01T11:59:00.000Z",
    lastAttemptAt: "2026-01-01T11:59:00.000Z",
    retryAt: null,
    error: null,
  };
  let bootstraps = 0;
  await page.route("**/api/dashboard", async (route) => {
    bootstraps += 1;
    await route.fulfill({ json: releasedDashboard(stale) });
  });
  await page.evaluate(() => {
    (window as unknown as { fixtureEvents: { emit(type: string, data: unknown): void } }).fixtureEvents.emit(
      "changed",
      { epoch: "fixture", revision: 3, kinds: ["metadata"], projectIds: ["web"], allProjects: false },
    );
  });
  await expect.poll(() => bootstraps).toBe(1);
  await expect(page.getByText(translate("en", "metadata.stale"), { exact: true })).toHaveCount(0);
  await page.locator("[data-worktree-overview] details summary").click();
  await expect(page.getByText(/^Last successful read:/)).toBeVisible();
  expect(requests.filter(({ path }) => path === "/api/projects/web/metadata/refresh")).toEqual([]);
});

for (const kind of ["bootstrap", "live"] as const) {
  test(`a ${kind} refresh preserves an operation error through connection recovery`, async ({ page }) => {
    const { errors } = await mountDashboard(page);
    await expect(page.locator('[data-project-id="web"]').getByText("Fixture Web", { exact: true })).toBeVisible();
    const operationPath = "**/api/operations/runtime.start";
    // The refusal's reason shows as fixed localized text, never as anything the controller wrote.
    const message = translate("en", "registration.reason.capacity");
    // Raw failure text that no localized message contains, so its absence proves the cause is not shown.
    const rawRefreshFailure = "fixture-raw-refresh-failure-5356ebee";
    await page.route(operationPath, route => route.fulfill({
      status: 409, json: { error: { category: "conflict", status: 409, reason: "capacity_exhausted", retry: "none", effect: "not_started" } },
    }));
    await page.getByRole("button", { name: "Start", exact: true }).click();
    const operationError = page.getByRole("alert").filter({ hasText: message });
    await expect(operationError).toBeVisible();

    let limit = 3;
    let status = 200;
    await page.route(kind === "bootstrap" ? "**/api/dashboard" : "**/api/dashboard/live?*", route => {
      const data = dashboardFixture();
      const capacity = { ...data.capacity, enabled: true, limit, available: limit };
      return route.fulfill({ status, json: status === 200
        ? kind === "bootstrap" ? { ...data, capacity } : { projects: [], capacity }
        : { error: rawRefreshFailure } });
    });
    let revision = 0;
    const refresh = () => page.evaluate(({ kind, revision }) => {
      (window as unknown as { fixtureEvents: { emit(type: string, data: unknown): void } }).fixtureEvents.emit(
        "changed", { epoch: "fixture", revision, kinds: [kind === "bootstrap" ? "topology" : "controller"], projectIds: [], allProjects: true },
      );
    }, { kind, revision: ++revision });
    const expectCapacity = async (usage: string) => {
      await page.getByRole("button", { name: "System", exact: true }).click();
      await expect(page.getByRole("menuitem").filter({ hasText: "Open server capacity" })).toContainText(usage);
      await page.keyboard.press("Escape");
    };
    await refresh();
    // The capacity change confirms that React applied the refresh response.
    await expectCapacity("0/3");
    await expect(operationError).toBeVisible();

    status = 503;
    await refresh();
    const refreshError = page.locator('[data-refresh-failure="stale"]');
    await expect(refreshError).toContainText(translate("en", "dashboard.refresh.stale"));
    await expect(refreshError).not.toContainText(rawRefreshFailure);
    status = 200; limit = 4;
    await refresh();
    await expectCapacity("0/4");
    await expect(refreshError).toBeHidden();
    await expect(operationError).toBeVisible();

    await page.unroute(operationPath);
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect(operationError).toBeHidden();
    expect(errors).toEqual([]);
  });
}

for (const status of ["stale", "unavailable"] as const) {
  test(`metadata ${status} with a read error remains a warning`, async ({ page }) => {
    const data = dashboardFixture();
    data.projects[0].metadata = {
      status, error: "Git read failed", retryAt: null,
      lastAttemptAt: "2026-01-01T12:00:00.000Z",
      lastSuccessfulAt: status === "unavailable" ? null : "2026-01-01T11:59:00.000Z",
    };
    await mountDashboard(page, data);
    await expect(page.getByRole("alert").filter({ hasText: translate("en", `metadata.${status}`) })).toBeVisible();
  });
}

for (const width of [390, 768, 1440]) {
  test(`long worktree names fit at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const data = dashboardFixture();
    data.projects[0].worktrees[0].branch = "feat-dual-region-production-stacks-with-a-very-long-branch-name";
    data.projects[0].worktrees[0].dirty = true;
    data.projects[0].project.repositoryPath = "/home/example/development/a-very-long-repository-directory-name";
    const { errors } = await mountDashboard(page, data);
    await expect(page.locator('[data-project-id="web"]').getByText("Fixture Web", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const menu = page.getByRole("button", { name: /Actions for/ });
    await menu.scrollIntoViewIfNeeded();
    await menu.click();
    await page.getByRole("menuitem", { name: "Details", exact: true }).click();
    await expect(page.getByRole("dialog").locator("dt").filter({ hasText: /^Preset$/ }).locator("+ dd")).toHaveText(translate("en", "preset.node"));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(menu).toBeFocused();
    await page.getByText("Project settings", { exact: true }).click();
    const path = page.getByText("Project directory: /home/example/development/a-very-long-repository-directory-name", { exact: true });
    await expect(path).toBeVisible();
    const pathBox = await path.boundingBox();
    expect(pathBox!.x + pathBox!.width).toBeLessThanOrEqual(width - 16);
    await selectLanguage(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "pl");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: `test-results/dashboard-${width}.png`, fullPage: true });
    expect(errors).toEqual([]);
  });
}

for (const { width, count } of [{ width: 390, count: 12 }, { width: 1440, count: 12 }, { width: 390, count: 50 }, { width: 1440, count: 50 }]) {
  test(`worktree menu shows multiple rows and selects the last of ${count} worktrees at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const data = dashboardFixture();
    const initial = data.projects[0].worktrees[0];
    data.projects[0].worktrees = Array.from({ length: count }, (_, index) => ({
      ...initial, path: `${initial.path}-${index}`, branch: `feature-${index}-with-a-long-worktree-name`,
    }));
    data.projects[0].project.selectedWorktreePath = data.projects[0].worktrees[0].path;
    await mountDashboard(page, data);
    if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await page.getByRole("navigation").getByRole("button", { name: "Tests", exact: true }).click();
    await page.getByRole("button", { name: "Run test", exact: true }).click();
    const trigger = page.getByRole("dialog").getByRole("combobox", { name: "Worktree", exact: true });
    await trigger.click();
    const options = page.getByRole("option");
    await expect(options).toHaveCount(count);
    const viewport = page.locator("[data-radix-select-viewport]");
    const firstBox = await options.first().boundingBox();
    const viewportBox = await viewport.boundingBox();
    expect(viewportBox!.height).toBeGreaterThanOrEqual(firstBox!.height * 3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await expect(options.first()).toBeFocused();
    await page.keyboard.press("End");
    await expect(options.last()).toBeFocused();
    await expect(options.last()).toBeInViewport();
    await page.keyboard.press("Enter");
    await expect(trigger).toContainText(`feature-${count - 1}-with-a-long-worktree-name`);
    await expect(trigger).toBeFocused();
  });
}

for (const width of [390, 1440]) {
  test(`all projects aggregates metrics and routes row actions at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const data = dashboardFixture();
    const first = data.projects[0];
    first.storage = [{ worktreePath: "/fixture/web", status: "available", totalBytes: 1024, nextBytes: 0, nextCacheBytes: 0, nodeModulesBytes: 0, otherBytes: 0, measuredAt: "2026-01-01T00:00:00Z", topDirectories: [], history: [], error: null }];
    const second = structuredClone(first);
    second.project.id = "api";
    second.project.name = "Fixture API";
    second.project.port = 3002;
    second.storage[0].totalBytes = 2048;
    second.runtime.phase = "running";
    second.runtime.worktreePath = "/fixture/web";
    // Shared path and branch deliberately exercise project-qualified identity and actions.
    data.projects.push(second);
    const { requests, errors, operations } = await mountDashboard(page, data);
    const picker = page.locator('header [role="combobox"]');
    await picker.click();
    await page.getByRole("textbox", { name: "Filter projects" }).press("ArrowDown");
    await expect(page.getByRole("option", { name: /All projects/ })).toBeFocused();
    await page.keyboard.press("Enter");
    const overview = page.locator("[data-all-projects]");
    await expect(picker).toContainText("All projects");
    await expect(overview.getByRole("button", { name: /Disk usage/ })).toContainText("3.0 KiB");
    await expect(overview.getByRole("button", { name: /^Worktrees/ })).toContainText("2");
    await expect(overview.getByRole("button", { name: /^Servers/ })).toContainText("1");
    await expect(overview.locator("tbody tr")).toHaveCount(2);
    const apiRow = overview.locator("tbody tr").filter({ hasText: "Fixture API" });
    await apiRow.getByRole("button", { name: "Actions for main in Fixture API", exact: true }).click();
    await page.getByRole("menuitem", { name: "Restart", exact: true }).click();
    await expect.poll(() => lifecycleCalls(operations)).toEqual([["runtime.restart", { registrationId: "api", expectedMappingVersion: 1 }]]);
    expect(requests).toEqual([]);
    const search = page.getByRole("searchbox", { name: "Search worktrees" });
    await search.fill("Fixture API");
    await expect(overview.locator("tbody tr")).toHaveCount(1);
    await expect(overview.locator("tbody tr")).toContainText("Fixture API");
    await search.fill("");
    await overview.getByRole("button", { name: /^Disk usage/ }).click();
    await expect(overview.locator("tbody tr").first()).toContainText("Fixture API");
    await page.reload();
    await expect(picker).toContainText("All projects");
    await expect(overview.locator("tbody tr")).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: test.info().outputPath("all-projects.png"), fullPage: true });
    if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await page.getByRole("navigation").getByRole("button", { name: "Tests", exact: true }).click();
    await expect(page.locator("[data-tests-dashboard]")).toBeVisible();
    if (width < 768) await page.locator("[data-tests-dashboard]").getByRole("button", { name: "Filters", exact: true }).click();
    await expect(page.locator("[data-tests-dashboard]").getByRole("combobox", { name: "Project", exact: true })).toBeVisible();
    await picker.click();
    await page.getByRole("option", { name: /Fixture API/ }).click();
    await expect(page.locator("[data-tests-dashboard]")).toBeVisible();
    await expect(page.locator("[data-tests-dashboard]").getByRole("combobox", { name: "Project", exact: true })).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

for (const width of [390, 1440]) {
  test(`tests dashboard separates outcomes, filters history and opens details at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const data = dashboardFixture();
    // Each run failed on the queue's source check while its command passed: the command's own result is shown.
    data.projects[0].testRuns = Array.from({ length: 24 }, (_, i) => testRunFixture({ runId: fixtureRunId(i + 1), presetId: `node:test-${i}`, phase: "failed", queuedAt: new Date(Date.now() - i * 60000).toISOString() }));
    const active = testRunFixture({ runId: fixtureRunId(99), presetId: "node:hold", phase: "running", finishedAt: null, processOutcome: null, exitCode: null });
    data.projects[0].testRuns.push(active);
    const { requests, errors, tests } = await mountDashboard(page, data);
    if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await page.getByRole("navigation").getByRole("button", { name: "Tests", exact: true }).click();
    const screen = page.locator("[data-tests-dashboard]");
    await expect(screen).toContainText("Shows at most the 50 newest runs of the last 30 days per registration.");
    // The runs come from one bounded history read of the registration: summaries, no output.
    expect(tests.calls.filter(call => call.operation === "test_run.history_list").map(call => call.body)).toContainEqual(expect.objectContaining({ registrationId: "web", limit: 50 }));
    await expect(screen.getByRole("button", { name: /^Failed results/ })).toContainText("0");
    await expect(screen.getByRole("button", { name: /^Running\s/ })).toContainText("1");
    await expect(screen.locator('[data-slot="badge"]').filter({ hasText: /^Failed$/ })).toHaveCount(0);
    await expect(screen.locator("[data-operation-target]")).toHaveCount(0);
    await expect(screen.getByRole("button", { name: "Start", exact: true })).toHaveCount(0);
    await screen.getByRole("tab", { name: "History", exact: true }).click();
    const panel = screen.getByRole("tabpanel");
    await expect(panel.locator("tbody tr")).toHaveCount(10);
    const pages = screen.getByRole("navigation", { name: "Test result pages" });
    await pages.getByRole("button", { name: "Next", exact: true }).click();
    await expect(pages).toContainText("2 / 3");
    await screen.getByRole("searchbox", { name: "Search runs", exact: true }).fill("test-11");
    await expect(panel.locator("tbody tr")).toHaveCount(1);
    await expect(pages).toContainText("1 / 1");
    const details = panel.getByRole("button", { name: "Result: test-11 · main", exact: true });
    await details.click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toContainText("Passed");
    await expect(drawer).toContainText("Source unverified");
    await expect(drawer).toContainText("At execution:");
    await expect(drawer).toContainText("Now: Unknown");
    await expect(drawer).not.toContainText("fixture result output");
    await drawer.getByRole("button", { name: "Show output", exact: true }).click();
    await expect(drawer.getByRole("region", { name: "Command output", exact: true })).toContainText("fixture result output");
    await page.screenshot({ path: test.info().outputPath("test-details.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(details).toBeFocused();
    await screen.getByRole("searchbox", { name: "Search runs", exact: true }).fill("");
    if (width < 768) await screen.getByRole("button", { name: /^Filters/ }).click();
    await screen.getByRole("combobox", { name: "Command result", exact: true }).click();
    await page.getByRole("option", { name: "Failed", exact: true }).click();
    await expect(panel).toContainText("No runs match these filters.");
    await screen.getByRole("combobox", { name: "Command result", exact: true }).click();
    await page.getByRole("option", { name: "All", exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: test.info().outputPath("tests-dashboard.png"), fullPage: true, animations: "disabled" });
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

for (const width of [390, 1440]) {
  test(`tests dashboard names known current local changes without treating a run as current at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const data = dashboardFixture();
    const snapshot = data.projects[0];
    const run = matchedRun(snapshot.worktrees[0].head);
    snapshot.worktrees[0].dirty = true;
    snapshot.testRuns = [run];
    const { requests, errors } = await mountDashboard(page, data);
    if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await page.getByRole("navigation").getByRole("button", { name: "Tests", exact: true }).click();
    const screen = page.locator("[data-tests-dashboard]");
    const entry = width < 1280 ? screen.locator("[data-test-result]") : screen.getByRole("tabpanel").locator("tbody tr");
    await expect(entry.getByText("At execution: Source matched at observation points", { exact: true })).toBeVisible();
    await expect(entry).toContainText("Now: Local changes");
    await expect(entry).toContainText("Local changes at last read");
    await expect(screen.getByRole("button", { name: /Possibly outdated/ })).toContainText("1");
    await screen.getByRole("button", { name: "Result: test · main" }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toContainText("Now: Local changes");
    await expect(drawer).toContainText("The last read found local changes. The result does not confirm their contents");
    await expect(drawer).not.toContainText("Now: Matches current commit");
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

for (const [metadataState, width] of [["stale", 390], ["missing", 1440]] as const) {
  test(`dirty worktree with ${metadataState} Git metadata keeps last-read relevance at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const data = dashboardFixture();
    const snapshot = data.projects[0];
    const run = matchedRun(snapshot.worktrees[0].head);
    snapshot.testRuns = [run];
    snapshot.worktrees[0].dirty = true;
    if (metadataState === "stale") snapshot.metadata!.status = "stale";
    else delete snapshot.metadata;
    const { requests, errors } = await mountDashboard(page, data);
    if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await page.getByRole("navigation").getByRole("button", { name: "Tests", exact: true }).click();
    const screen = page.locator("[data-tests-dashboard]");
    const entry = width < 1280 ? screen.locator("[data-test-result]") : screen.getByRole("tabpanel").locator("tbody tr");
    await expect(entry).toContainText("At execution: Source matched at observation points");
    await expect(entry.getByText(/^Now: Local changes at last read(?: · |$)/)).toBeVisible();
    await expect(entry).toContainText(metadataState === "stale" ? "Git data is stale" : "Current Git data missing");
    await screen.getByRole("button", { name: "Result: test · main" }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByText(/^Now: Local changes at last read$/)).toBeVisible();
    await expect(drawer).toContainText(metadataState === "stale"
      ? "Project Git metadata is stale. Refresh it to compare this result with the current worktree."
      : "Current project Git metadata is missing. Refresh it to reassess this result.");
    await expect(drawer).not.toContainText("Now: Matches current commit");
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("refreshing a dirty worktree keeps relevance unknown until Git reports it clean", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const data = dashboardFixture();
  const snapshot = data.projects[0];
  const run = matchedRun(snapshot.worktrees[0].head);
  snapshot.testRuns = [run];
  snapshot.worktrees[0].dirty = true;
  const { requests, errors } = await mountDashboard(page, data);
  await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
  await page.getByRole("navigation").getByRole("button", { name: "Tests", exact: true }).click();
  const screen = page.locator("[data-tests-dashboard]");
  await screen.getByRole("button", { name: "Result: test · main" }).click();
  const drawer = page.getByRole("dialog");
  const refresh = drawer.getByRole("button", { name: "Refresh worktree metadata" });
  await expect(refresh).toBeVisible();
  await refresh.click();
  await expect(drawer).toContainText("Now: Local changes");
  await expect(drawer).not.toContainText("Now: Matches current commit");
  await expect(refresh).toBeEnabled();
  snapshot.worktrees[0].dirty = false;
  await refresh.click();
  await expect(drawer).toContainText("Now: Matches current commit");
  await expect(refresh).toHaveCount(0);
  expect(requests.filter((request) => request.path === "/api/projects/web/metadata/refresh")).toHaveLength(2);
  expect(errors).toEqual([]);
});

for (const [width, locale] of [[320, "en"], [1440, "pl"]] as const) {
  test(`stale Git metadata explains an observed source match and refreshes in ${locale} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 600 : 900 });
    const data = dashboardFixture();
    const snapshot = data.projects[0];
    const run = matchedRun(snapshot.worktrees[0].head);
    snapshot.testRuns = [run];
    snapshot.metadata!.status = "stale";
    const { requests, errors } = await mountDashboard(page, data, { metadataRefreshFailures: 1 });
    if (locale === "pl") await selectLanguage(page, "en");
    if (width < 768) await page.getByRole("button", { name: translate(locale, "dashboard.toggleNavigation") }).click();
    await page.getByRole("navigation").getByRole("button", { name: translate(locale, "dashboard.navTests"), exact: true }).click();
    const screen = page.locator("[data-tests-dashboard]");
    const entry = width < 1280 ? screen.locator("[data-test-result]") : screen.getByRole("tabpanel").locator("tbody tr");
    await expect(entry).toContainText(translate(locale, "testSource.observed_match"));
    await expect(entry).toContainText(translate(locale, "testView.reason.metadata_stale"));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await screen.getByRole("button", { name: translate(locale, "testView.detailsFor", { name: "test", branch: "main" }) }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toContainText(translate(locale, "testView.reasonDetail.metadata_stale"));
    // The summary names the observed HEAD; the status read alone names the HEADs at queueing and before the start.
    await expect(drawer).toContainText(`${translate(locale, "testView.observedRevision")}: ${run.sourceIdentity.head}`);
    const status = drawer.locator("[data-test-run-status]");
    await expect(status).toContainText(translate(locale, "testView.queuedRevision"));
    await expect(status).toContainText(translate(locale, "testView.preflightRevision"));
    await expect(status).toContainText(run.sourceIdentity.head!);
    await drawer.getByRole("button", { name: translate(locale, "tests.output.load") }).click();
    await expect(drawer.getByRole("region", { name: translate(locale, "tests.output.title") })).toBeFocused();
    await drawer.getByRole("button", { name: translate(locale, "metadata.refresh") }).click();
    await expect(drawer.getByRole("alert")).toContainText("Fixture Git refresh failed");
    await drawer.getByRole("button", { name: translate(locale, "metadata.refresh") }).click();
    await expect(drawer.getByRole("alert")).toHaveCount(0);
    await expect(drawer).toContainText(translate(locale, "testView.source.current"));
    await page.keyboard.press("Escape");
    await expect(screen.getByRole("button", { name: translate(locale, "testView.detailsFor", { name: "test", branch: "main" }) })).toBeFocused();
    expect(requests.filter((request) => request.path === "/api/projects/web/metadata/refresh")).toHaveLength(2);
    expect(errors).toEqual([]);
  });
}

test("a cancelled queued run says the command never started, with a localized close control", async ({ page }) => {
  const data = dashboardFixture();
  const run = testRunFixture({ phase: "cancelled", startedAt: null, exitCode: null, attribution: "pending", processOutcome: "cancelled", sourceReasonCodes: [] });
  data.projects[0].testRuns = [run];
  await mountDashboard(page, data);
  await selectLanguage(page, "en");
  await page.getByRole("navigation").getByRole("button", { name: "Testy", exact: true }).click();
  await page.getByRole("tab", { name: "Historia", exact: true }).click();
  await page.locator("[data-tests-dashboard]").getByRole("button", { name: "Wynik: test · main" }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer).toContainText("Nie uruchomiono polecenia");
  await expect(drawer).not.toContainText("Oczekuje na sprawdzenie źródła");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Uruchom test", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Zamknij", exact: true })).toBeVisible();
});

for (const aggregate of [false, true]) {
  test(`server failure logs open the exact project and worktree from ${aggregate ? "all projects" : "one project"}`, async ({ page }) => {
    const width = aggregate ? 390 : 1440;
    await page.setViewportSize({ width, height: 844 });
    const data = dashboardFixture();
    const api = structuredClone(data.projects[0]);
    api.project.id = "api";
    api.project.name = "Fixture API";
    api.worktrees = [{ ...api.worktrees[0], path: "/fixture/api", branch: "failed-main" },
      { ...api.worktrees[0], path: "/fixture/api-other", branch: "healthy-other" }];
    const failureLog = aggregate ? "api served requests, then exited with code 7" : "api startup exit 7";
    api.runtime = { ...api.runtime, phase: "failed", worktreePath: "/fixture/api",
      startedAt: aggregate ? "2026-01-01T12:00:00.000Z" : null,
      failure: aggregate ? { code: "process_exit", title: "Process exited", message: "Server exited after serving requests",
        suggestion: "Inspect logs", technicalDetails: "exit_code=7" } : null,
      error: "Server failed", logs: [failureLog] };
    data.projects.push(api);
    const { requests, errors } = await mountDashboard(page, data);
    const picker = page.locator('header [role="combobox"]');
    await picker.click();
    await page.getByRole("option", { name: aggregate ? /All projects/ : /Fixture API/ }).click();
    const overview = page.locator("[data-worktree-overview]");
    const failedRow = overview.locator("tbody tr").filter({ hasText: "failed-main" });
    const otherRow = overview.locator("tbody tr").filter({ hasText: "healthy-other" });
    await expect(failedRow.getByRole("button", { name: "Server failure logs: Fixture API · failed-main" })).toBeVisible();
    await expect(otherRow.getByRole("button", { name: /Server failure logs/ })).toHaveCount(0);
    if (aggregate) await expect(overview.locator("tbody tr").filter({ hasText: "Fixture Web" }).getByRole("button", { name: /Server failure logs/ })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await failedRow.getByRole("button", { name: "Server failure logs: Fixture API · failed-main" }).click();
    await expect(picker).toContainText("Fixture API");
    await expect(page).toHaveURL(/view=logs/);
    const console = page.locator('[data-log-console][data-project-id="api"]');
    await expect(console.getByRole("heading", { name: "Fixture API" })).toBeFocused();
    await expect(console).toContainText("Server failure logs");
    await expect(console).toContainText(failureLog);
    await expect(page.locator('[data-log-console][data-project-id="web"]')).toHaveCount(0);
    if (aggregate) await page.getByRole("button", { name: "Toggle navigation" }).click();
    await expect(page.getByRole("navigation").getByRole("button", { name: "Logs", exact: true })).toHaveAttribute("aria-current", "page");
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("test launch dialog follows the chosen worktree and resets its preset", async ({ page }) => {
  const data = dashboardFixture();
  const snapshot = data.projects[0];
  snapshot.worktrees.push({ ...snapshot.worktrees[0], path: "/fixture/alt", branch: "feature/alt" });
  snapshot.testPresets.push({ worktreePath: "/fixture/alt", presets: [{ ...snapshot.testPresets[0].presets[0], id: "node:check", name: "check" }], error: null });
  const { requests, errors, tests } = await mountDashboard(page, data);
  await page.getByRole("navigation").getByRole("button", { name: "Tests", exact: true }).click();
  await page.getByRole("button", { name: "Run test", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "Worktree", exact: true }).click();
  await page.getByRole("option", { name: /feature\/alt/ }).click();
  await expect(dialog.getByRole("combobox", { name: "Test preset", exact: true })).toContainText("check");
  await dialog.getByRole("button", { name: "Run test", exact: true }).click();
  await expect(dialog).toBeHidden();
  const enqueued = tests.calls.filter(call => call.operation === "test_run.enqueue").map(call => call.body);
  expect(enqueued).toEqual([expect.objectContaining({ registrationId: "web", worktreePath: "/fixture/alt", presetId: "node:check" })]);
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});


test("dashboard history restores each section without duplicate entries", async ({ page }) => {
  await mountDashboard(page);
  const nav = (name: string) => page.getByRole("button", { name, exact: true });
  await nav("Tests").click();
  await expect(page).toHaveURL(/view=tests/);
  await nav("Resources").click();
  await nav("Logs").click();
  const historyLength = await page.evaluate(() => window.history.length);
  await nav("Logs").click();
  expect(await page.evaluate(() => window.history.length)).toBe(historyLength);
  await page.goBack(); await expect(nav("Resources")).toHaveAttribute("aria-current", "page");
  await page.goBack(); await expect(nav("Tests")).toHaveAttribute("aria-current", "page");
  await page.goForward(); await expect(nav("Resources")).toHaveAttribute("aria-current", "page");
  await nav("Knowledge").click();
  await page.goBack(); await expect(nav("Resources")).toHaveAttribute("aria-current", "page");
  await page.reload(); await expect(nav("Resources")).toHaveAttribute("aria-current", "page");
});

// Installation session and project registry (D3-1e). The fixture answers the
// shared operations with the acceptance table's credential rules.

const SECOND_INSTALLATION_TOKEN = `wsi_22222222-2222-4222-8222-222222222222_${"b".repeat(64)}`;
const refusal = (category: string, status: number, reason: string, retry = "none") => ({ status, json: { error: { category, status, reason, retry, effect: null } } });
const emitChange = (page: Page, kinds: string[], revision: number) => page.evaluate(({ kinds, revision }) => {
  (window as unknown as { fixtureEvents: { emit(type: string, data: unknown): void } }).fixtureEvents.emit(
    "changed", { epoch: "fixture", revision, kinds, projectIds: ["web"], allProjects: false, at: "2026-01-01T12:00:01.000Z" },
  );
}, { kinds, revision });
const extraSnapshot = (base: ReturnType<typeof dashboardFixture>, id: string, name: string, port: number) => {
  const snapshot = structuredClone(base.projects[0]);
  snapshot.project.id = id;
  snapshot.project.name = name;
  snapshot.project.port = port;
  snapshot.project.repositoryPath = `/fixture/${id}`;
  return snapshot;
};

test("a token session describes and lists with the installation bearer only, and refreshes add no discovery", async ({ page }) => {
  const aggregateReads: Array<{ token: string | null; authorization: string | null }> = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/dashboard") aggregateReads.push({ token: request.headers()["x-worktree-control-token"] ?? null, authorization: request.headers().authorization ?? null });
  });
  const { operations, requests, errors, coordination, configuration, tests } = await mountDashboard(page);
  await expect(page.locator('[data-project-id="web"]').getByText("Fixture Web", { exact: true })).toBeVisible();
  expect(operations.map(call => [call.operation, call.body])).toEqual([["session.describe", {}], ["project.list", { limit: 100 }]]);
  // Each bootstrap reads the registration's structure (D3-6); presets are discovered once the cards show.
  const configurationReads = () => configuration.calls.map(call => [call.operation, call.body]);
  const structure = ["config.read", { registrationId: "web" }], discovery = ["test_preset.list", { registrationId: "web" }];
  await expect.poll(configurationReads).toEqual([structure, discovery]);

  // A regained focus reads the structure again and never repeats a discovery; a runtime event reads neither.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => operations.length).toBe(4);
  await expect.poll(configurationReads).toEqual([structure, discovery, structure]);
  const live = page.waitForRequest(request => new URL(request.url()).pathname === "/api/dashboard/live");
  await emitChange(page, ["runtime"], 1);
  await live;
  expect(configurationReads()).toEqual([structure, discovery, structure]);
  // A topology change may change the worktrees: their presets are discovered again.
  await emitChange(page, ["topology"], 2);
  await expect.poll(() => operations.length).toBe(6);
  await expect.poll(() => aggregateReads.length).toBe(3);
  await expect.poll(configurationReads).toEqual([structure, discovery, structure, structure, discovery]);

  // Only the session and the registry: no project.status or project.worktrees, so no Git discovery and no metadata refresh.
  expect(operations.map(call => call.operation)).toEqual(["session.describe", "project.list", "session.describe", "project.list", "session.describe", "project.list"]);
  for (const call of operations) {
    expect(call).toMatchObject({
      method: "POST", authorization: `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, productToken: null, cookie: null, contentType: "application/json", accept: "application/json",
    });
  }
  // The deferred aggregate keeps its own header; it never receives the bearer.
  expect(aggregateReads).toEqual(Array(3).fill({ token: FIXTURE_INSTALLATION_TOKEN, authorization: null }));
  // One tab binding, opened with the bearer alone and never closed; every list presents it, any renewal
  // presents it with the same bearer, and the identity probe stays unbound.
  expect(coordination.lifecycle("coordination.open").map(call => [call.authorization, call.productToken, call.cookie, call.session, call.body, call.status])).toEqual([
    [`Bearer ${FIXTURE_INSTALLATION_TOKEN}`, null, null, null, {}, 200],
  ]);
  const [binding] = coordination.sessions;
  expect(coordination.lifecycle("coordination.close")).toEqual([]);
  for (const call of coordination.lifecycle("coordination.renew")) {
    expect([call.authorization, call.productToken, call.cookie, call.session, call.idempotencyKey, call.body, call.status]).toEqual([
      `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, null, null, binding!.secret, null, {}, 200,
    ]);
  }
  const testReads = ["test_run.history_list", "test_queue.read"];
  expect(coordination.reads.filter(read => !isConfigurationOperation(read.operation) && !testReads.includes(read.operation)).map(read => [read.operation, read.session, read.outcome])).toEqual([
    ["session.describe", null, "unbound"], ["project.list", binding!.secret, "bound"],
    ["session.describe", null, "unbound"], ["project.list", binding!.secret, "bound"],
    ["session.describe", null, "unbound"], ["project.list", binding!.secret, "bound"],
  ]);
  // Every configuration read carried the bearer and the binding, and no idempotency key.
  for (const call of configuration.calls) {
    expect([call.authorization, call.productToken, call.cookie, call.coordination, call.idempotencyKey]).toEqual([`Bearer ${FIXTURE_INSTALLATION_TOKEN}`, null, null, binding!.secret, null]);
  }
  // The runs and the queue (D3-7) are read the same way, and nothing else of theirs.
  expect(new Set(tests.calls.map(call => call.operation))).toEqual(new Set(testReads));
  for (const call of tests.calls) {
    expect([call.authorization, call.productToken, call.cookie, call.coordination, call.idempotencyKey]).toEqual([`Bearer ${FIXTURE_INSTALLATION_TOKEN}`, null, null, binding!.secret, null]);
  }
  expect(coordination.reads.filter(read => testReads.includes(read.operation)).every(read => read.session === binding!.secret && read.outcome === "bound")).toBe(true);
  expect(coordination.reads.filter(read => isConfigurationOperation(read.operation)).every(read => read.session === binding!.secret && read.outcome === "bound")).toBe(true);
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});

test("open mode describes and lists without any credential and keeps the listen address banner", async ({ page }) => {
  const data = dashboardFixture();
  data.authentication = { mode: "open", listen: "0.0.0.0:47831" };
  const { operations, errors, coordination } = await mountDashboard(page, data, { openMode: true, openWithToken: false });
  await expect(page.getByText("Open mode — no authentication (0.0.0.0:47831)")).toBeVisible();
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  // The probe's description authenticates the first bootstrap; nothing is described twice.
  expect(operations.map(call => call.operation)).toEqual(["session.describe", "project.list"]);
  for (const call of operations) expect(call).toMatchObject({ authorization: null, productToken: null, cookie: null });
  expect(JSON.stringify(operations)).not.toContain("open-mode");
  // The open installation's tab binding is opened without any credential, the open-mode marker included.
  expect(coordination.lifecycle("coordination.open").map(call => [call.identity, call.authorization, call.productToken, call.cookie, call.session, call.status])).toEqual([
    ["open", null, null, null, null, 200],
  ]);
  expect(coordination.calls.every(call => call.identity === "open" && call.authorization === null && call.productToken === null && call.cookie === null)).toBe(true);
  expect(coordination.reads.filter(read => read.operation === "project.list").map(read => [read.session, read.outcome])).toEqual([[coordination.sessions[0]!.secret, "bound"]]);
  expect(errors).toEqual([]);
});

test("a token refused because the installation is open is discarded before an open session starts", async ({ page }) => {
  const data = dashboardFixture();
  data.authentication = { mode: "open", listen: "127.0.0.1:47831" };
  const { operations, errors } = await mountDashboard(page, data, { openMode: true });
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  expect(operations.map(call => [call.operation, call.authorization])).toEqual([
    ["session.describe", `Bearer ${FIXTURE_INSTALLATION_TOKEN}`], ["session.describe", null], ["project.list", null],
  ]);
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
  await openPreferences(page);
  await expect(page.getByRole("menuitem", { name: "Sign out", exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const [label, token] of [
  ["a pairing token", "ui-fixture-token"],
  ["the open-mode marker", "open-mode"],
  ["an agent token", `wts_00000000-0000-4000-8000-000000000001_${"a".repeat(64)}`],
  ["an overlong installation token", `${FIXTURE_INSTALLATION_TOKEN}0`],
] as const) {
  test(`${label} is refused locally and never sent`, async ({ page }) => {
    const sent: string[] = [];
    page.on("request", request => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/") && pathname !== "/api/auth/status") sent.push(pathname);
    });
    const { operations, errors } = await mountDashboard(page, undefined, { accessToken: token, acceptedTokens: [FIXTURE_INSTALLATION_TOKEN] });
    await expect(page.getByText("The token is invalid or has been rotated.", { exact: false })).toBeVisible();
    expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
    expect(await page.evaluate(() => (window as unknown as { fixtureEvents: { opened: number } }).fixtureEvents.opened)).toBe(0);
    expect(operations).toEqual([]);
    expect(sent).toEqual([]);
    await page.getByLabel("Access token", { exact: true }).fill(FIXTURE_INSTALLATION_TOKEN);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.locator('[data-project-id="web"]')).toBeVisible();
    expect(operations.map(call => call.authorization)).toEqual([`Bearer ${FIXTURE_INSTALLATION_TOKEN}`, `Bearer ${FIXTURE_INSTALLATION_TOKEN}`]);
    expect(errors).toEqual([]);
  });
}

test("a stored open-mode marker is refused locally like a linked one", async ({ page }) => {
  await page.addInitScript(() => { if (!sessionStorage.getItem("fixture-seeded")) { sessionStorage.setItem("fixture-seeded", "1"); sessionStorage.setItem("worktree-control-token", "open-mode"); } });
  const { operations, errors } = await mountDashboard(page, undefined, { openWithToken: false });
  await expect(page.getByText("The token is invalid or has been rotated.", { exact: false })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
  expect(operations).toEqual([]);
  expect(errors).toEqual([]);
});

test("a credential refused by a live refresh ends the session without keeping its projects", async ({ page }) => {
  const { errors } = await mountDashboard(page);
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await page.route("**/api/dashboard/live?*", route => route.fulfill({ status: 401, json: { error: "Missing fixture session" } }));
  await emitChange(page, ["runtime"], 1);
  await expect(page.getByText("The token is invalid or has been rotated.", { exact: false })).toBeVisible();
  await expect(page.locator('[data-project-id="web"]')).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
  expect(errors).toEqual([]);
});

test("a credential refused during a refresh ends the session without keeping its projects", async ({ page }) => {
  const { errors } = await mountDashboard(page);
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await page.route("**/api/operations/session.describe", route => route.fulfill(refusal("unauthenticated", 401, "invalid_credential", "reauthenticate")));
  await emitChange(page, ["topology"], 1);
  await expect(page.getByText("The token is invalid or has been rotated.", { exact: false })).toBeVisible();
  await expect(page.locator('[data-project-id="web"]')).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Choose project" })).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
  expect(errors).toEqual([]);
});

test("a registry refusal hides the aggregate's projects and is not shown as an empty installation", async ({ page }) => {
  const { errors } = await mountDashboard(page);
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  let refuse = true;
  await page.route("**/api/operations/project.list", route => refuse ? route.fulfill(refusal("forbidden", 403, "forbidden")) : route.fallback());
  await emitChange(page, ["topology"], 1);
  const failure = page.locator("[data-refresh-failure]");
  await expect(failure).toHaveAttribute("data-refresh-failure", "refused");
  await expect(failure).toContainText(translate("en", "dashboard.refresh.refused"));
  await expect(card).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add repository", exact: true })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Choose project" })).toHaveCount(0);
  refuse = false;
  await emitChange(page, ["topology"], 2);
  await expect(card).toBeVisible();
  await expect(failure).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a database outage hides holder names across live updates until the registry returns", async ({ page }) => {
  const data = dashboardFixture();
  data.capacity = { enabled: true, limit: 3, used: 1, available: 2, holders: [
    { projectId: "web", projectName: "Fixture Web", phase: "running" },
  ] };
  const { errors } = await mountDashboard(page, data);
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  let unavailable = true;
  await page.route("**/api/operations/project.list", route => unavailable
    ? route.fulfill(refusal("unavailable", 503, "database_unavailable", "none")) : route.fallback());
  await emitChange(page, ["topology"], 1);
  const failure = page.locator("[data-refresh-failure]");
  await expect(failure).toHaveAttribute("data-refresh-failure", "unavailable");
  await expect(failure).toContainText(translate("en", "dashboard.refresh.unavailable"));
  await expect(card).toHaveCount(0);
  await openSystemDialog(page, "capacity.openSettings");
  const dialog = page.getByRole("dialog");
  data.capacity.limit = 4;
  data.capacity.available = 3;
  await emitChange(page, ["controller"], 2);
  await expect(dialog).toContainText(translate("en", "capacity.usage", { used: 1, limit: 4 }));
  await expect(dialog).not.toContainText("Fixture Web");
  unavailable = false;
  await emitChange(page, ["topology"], 3);
  await expect(dialog).toContainText("Fixture Web");
  await expect(failure).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("an aggregate describing another mode than the session is not shown", async ({ page }) => {
  const data = dashboardFixture();
  data.authentication = { mode: "open", listen: "127.0.0.1:47831" };
  const { errors } = await mountDashboard(page, data);
  const failure = page.locator("[data-refresh-failure]");
  await expect(failure).toHaveAttribute("data-refresh-failure", "untrusted");
  await expect(failure).toContainText(translate("en", "dashboard.refresh.untrusted"));
  await expect(failure).not.toContainText(/mismatched|Project read failed/);
  await expect(page.locator('[data-project-id="web"]')).toHaveCount(0);
  await expect(page.getByText(/Open mode — no authentication/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add repository", exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("the registry joins snapshots by registration ID across parented, parentless and empty projects", async ({ page }) => {
  const data = dashboardFixture();
  data.projects.push(extraSnapshot(data, "api", "Fixture API", 3001), extraSnapshot(data, "solo", "Fixture Solo", 3002),
    extraSnapshot(data, "ghost", "Fixture Ghost", 3003), extraSnapshot(data, "late", "Fixture Late", 3004));
  const { operations, errors } = await mountDashboard(page, data, { registry: {
    projects: [{ projectId: "k-web", name: "Web knowledge", registrationIds: ["web", "api"] }, { projectId: "k-empty", name: "Empty knowledge", registrationIds: [] }],
    names: { web: "Registry Web" }, ports: { web: 3100 }, unlisted: ["ghost"], withoutSnapshot: ["late"],
  } });
  const switcher = page.getByRole("combobox", { name: "Choose project" });
  await expect(switcher).toContainText("Registry Web");
  await switcher.click();
  const options = page.getByRole("listbox").getByRole("option");
  for (const name of ["Registry Web", "Fixture API", "Fixture Solo"]) await expect(options.filter({ hasText: name })).toHaveCount(1);
  // Not listed, not described, or a Knowledge project name: never a runtime entry.
  for (const name of ["Fixture Web", "Fixture Ghost", "Fixture Late", "Web knowledge", "Empty knowledge"]) await expect(options.filter({ hasText: name })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-projects-incomplete]")).toContainText("Fixture Late");

  // The registry's port is the one the row actions use.
  await page.evaluate(() => { window.open = (...args) => { (window as unknown as { opened: unknown }).opened = args; return null; }; });
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await page.getByRole("button", { name: "Open", exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { opened: unknown }).opened)).toEqual(["http://switcher.test:3100/", "_blank", "noopener,noreferrer"]);
  // The registry reads, and the one start the user asked for: a runtime operation, for the registration the row belongs to.
  expect(new Set(operations.map(call => call.operation))).toEqual(new Set(["session.describe", "project.list", "runtime.start"]));
  expect(lifecycleCalls(operations).map(([operation, body]) => [operation, (body as { registrationId: string }).registrationId])).toEqual([["runtime.start", "web"]]);
  expect(errors).toEqual([]);
});

test("a registry page refused as too large is asked again smaller and every page is followed", async ({ page }) => {
  const data = dashboardFixture();
  data.projects.push(extraSnapshot(data, "api", "Fixture API", 3001), extraSnapshot(data, "more", "Fixture More", 3002), extraSnapshot(data, "solo", "Fixture Solo", 3003));
  const { operations, errors } = await mountDashboard(page, data, { registry: { maxPageItems: 3 } });
  await expect(page.getByRole("combobox", { name: "Choose project" })).toBeVisible();
  expect(operations.filter(call => call.operation === "project.list").map(call => call.body)).toEqual([
    { limit: 100 }, { limit: 50 }, { limit: 25 }, { limit: 12 }, { limit: 6 }, { limit: 3 }, { limit: 3, cursor: "after:r:solo" },
  ]);
  await page.getByRole("combobox", { name: "Choose project" }).click();
  for (const name of ["Fixture Web", "Fixture API", "Fixture More", "Fixture Solo"]) await expect(page.getByRole("listbox").getByRole("option").filter({ hasText: name })).toHaveCount(1);
  expect(errors).toEqual([]);
});

test("registrations beyond the first 16 of a registry project are read page by page with the session's binding", async ({ page }) => {
  const data = dashboardFixture();
  data.projects = Array.from({ length: 17 }, (_, index) => extraSnapshot(data, `reg-${String(index).padStart(2, "0")}`, `Registration ${index}`, 3000 + index));
  const ids = data.projects.map(snapshot => snapshot.project.id);
  const { operations, coordination, errors } = await mountDashboard(page, data, { registry: { projects: [{ projectId: "k-many", name: "Many knowledge", registrationIds: ids }] } });
  await page.getByRole("combobox", { name: "Choose project" }).click();
  await expect(page.getByRole("listbox").getByRole("option").filter({ hasText: /^Registration 15/ })).toHaveCount(1);
  await expect(page.getByRole("listbox").getByRole("option").filter({ hasText: /^Registration 16/ })).toHaveCount(1);
  await expect(page.locator("[data-projects-incomplete]")).toHaveCount(0);
  // Only the truncated project is completed: compact pages on the exclusive keyset after the list's 16th entry.
  const status = operations.filter(call => call.operation === "project.status");
  expect(status.map(call => call.body)).toEqual([{ projectId: "k-many", compact: true }, { projectId: "k-many", compact: true, afterRegistrationId: "reg-15" }]);
  const [binding] = coordination.sessions;
  for (const call of status) expect(call).toMatchObject({ authorization: `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, productToken: null, cookie: null, coordination: binding!.secret });
  expect(errors).toEqual([]);
});

test("a truncated registry project whose expansion fails is reported, not guessed from the aggregate", async ({ page }) => {
  const data = dashboardFixture();
  data.projects = Array.from({ length: 17 }, (_, index) => extraSnapshot(data, `reg-${String(index).padStart(2, "0")}`, `Registration ${index}`, 3000 + index));
  const ids = data.projects.map(snapshot => snapshot.project.id);
  const { errors } = await mountDashboard(page, data, {
    registry: { projects: [{ projectId: "k-many", name: "Many knowledge", registrationIds: ids }] },
    operationApi: (_request, operation) => operation === "project.status" ? refusal("unavailable", 503, "temporarily_unavailable", "retry") : null,
  });
  await expect(page.locator("[data-projects-incomplete]")).toContainText("Many knowledge");
  await page.getByRole("combobox", { name: "Choose project" }).click();
  await expect(page.getByRole("listbox").getByRole("option").filter({ hasText: /^Registration 15/ })).toHaveCount(1);
  await expect(page.getByRole("listbox").getByRole("option").filter({ hasText: /^Registration 16/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a listed registration the aggregate does not describe is reported and never offered as an empty installation", async ({ page }) => {
  const { errors } = await mountDashboard(page, dashboardFixture(), { registry: { withoutSnapshot: ["web"] } });
  const notice = page.locator("[data-projects-incomplete]");
  await expect(notice).toContainText(translate("en", "dashboard.incomplete.title"));
  await expect(notice).toContainText(translate("en", "dashboard.incomplete.description", { projects: "Fixture Web" }));
  // A complete answer with missing parts is not a failed refresh.
  await expect(notice).not.toContainText(translate("en", "aggregate.refreshFailed", { projects: "Fixture Web" }));
  await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
  await expect(page.locator('[data-project-id="web"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add repository", exact: true })).toHaveCount(0);
  await selectLanguage(page);
  await expect(notice).toContainText(translate("pl", "dashboard.incomplete.title"));
  await expect(notice).toContainText(translate("pl", "dashboard.incomplete.description", { projects: "Fixture Web" }));
  expect(errors).toEqual([]);
});

test("a registry answer for a signed-out session never reaches the next session", async ({ page }) => {
  const { errors } = await mountDashboard(page, undefined, { acceptedTokens: [FIXTURE_INSTALLATION_TOKEN, SECOND_INSTALLATION_TOKEN] });
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  const held: Route[] = [];
  await page.route("**/api/operations/project.list", route => {
    if (route.request().headers().authorization === `Bearer ${FIXTURE_INSTALLATION_TOKEN}`) { held.push(route); return; }
    return route.fulfill(refusal("forbidden", 403, "forbidden"));
  });
  await emitChange(page, ["topology"], 1);
  await expect.poll(() => held.length).toBe(1);
  await openPreferences(page);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(card).toHaveCount(0);
  await page.getByLabel("Access token", { exact: true }).fill(SECOND_INSTALLATION_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const failure = page.locator("[data-refresh-failure]");
  await expect(failure).toHaveAttribute("data-refresh-failure", "refused");
  // The first session's registry answer arrives late; it is neither applied nor shown.
  await held[0].fallback().catch(() => undefined);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(failure).toHaveAttribute("data-refresh-failure", "refused");
  await expect(card).toHaveCount(0);
  expect(errors).toEqual([]);
});

// Refresh failures show fixed, localized text per kind: whether projects are hidden or
// the last successful read stays, and how to retry. No reason code, status or cause message.
const RAW_FAILURE = /Project read failed|forbidden|registry_unavailable|malformed|mismatched|transport_failed|Failed to fetch|\b40[13]\b|\b503\b/;

for (const [kind, answer] of [
  ["refused", refusal("forbidden", 403, "forbidden")],
  ["unavailable", refusal("unavailable", 503, "registry_unavailable", "retry")],
  ["untrusted", { status: 200, json: { unexpected: true } }],
] as const) {
  for (const locale of ["en", "pl"] as const) {
    test(`a ${kind} registry answer hides projects with guidance that follows the language (${locale})`, async ({ page }) => {
      const { errors } = await mountDashboard(page);
      const card = page.locator('[data-project-id="web"]');
      await expect(card).toBeVisible();
      await page.route("**/api/operations/project.list", route => route.fulfill(answer));
      await emitChange(page, ["topology"], 1);
      const failure = page.locator("[data-refresh-failure]");
      await expect(failure).toHaveAttribute("data-refresh-failure", kind);
      await expect(failure).toContainText(translate("en", "dashboard.refresh.hiddenTitle"));
      await expect(failure).toContainText(translate("en", `dashboard.refresh.${kind}`));
      await expect(card).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Add repository", exact: true })).toHaveCount(0);
      // A live update neither restores the hidden projects nor clears their explanation.
      const live = page.waitForResponse(response => new URL(response.url()).pathname === "/api/dashboard/live");
      await emitChange(page, ["runtime"], 2);
      await live;
      await expect(failure).toHaveAttribute("data-refresh-failure", kind);
      await expect(card).toHaveCount(0);
      if (locale === "pl") {
        await selectLanguage(page);
        await expect(page.locator("html")).toHaveAttribute("lang", "pl");
        await expect(failure).toContainText(translate("pl", "dashboard.refresh.hiddenTitle"));
        await expect(failure).toContainText(translate("pl", `dashboard.refresh.${kind}`));
      }
      await expect(failure).not.toContainText(RAW_FAILURE);
      expect(errors).toEqual([]);
    });
  }
}

test("a transport failure keeps the last read as stale, a session without any read shows none, and no message outlives its credential", async ({ page }) => {
  const { errors } = await mountDashboard(page, undefined, { acceptedTokens: [FIXTURE_INSTALLATION_TOKEN, SECOND_INSTALLATION_TOKEN] });
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  await page.route("**/api/operations/project.list", route => route.abort("failed"));
  await emitChange(page, ["topology"], 1);
  const failure = page.locator("[data-refresh-failure]");
  await expect(failure).toHaveAttribute("data-refresh-failure", "stale");
  await expect(failure).toContainText(translate("en", "dashboard.refresh.staleTitle"));
  await expect(failure).toContainText(translate("en", "dashboard.refresh.stale"));
  await expect(card).toBeVisible();
  await expect(failure).not.toContainText(RAW_FAILURE);

  await openPreferences(page);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(page.getByLabel("Access token", { exact: true })).toBeVisible();
  await expect(failure).toHaveCount(0);

  await page.getByLabel("Access token", { exact: true }).fill(SECOND_INSTALLATION_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  // Nothing of the new session was read: no project is shown, and not as an empty installation.
  await expect(failure).toHaveAttribute("data-refresh-failure", "notLoaded");
  await expect(failure).toContainText(translate("en", "dashboard.refresh.hiddenTitle"));
  await expect(failure).toContainText(translate("en", "dashboard.refresh.notLoaded"));
  await expect(card).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add repository", exact: true })).toHaveCount(0);
  await selectLanguage(page);
  await expect(failure).toContainText(translate("pl", "dashboard.refresh.notLoaded"));
  await expect(failure).not.toContainText(RAW_FAILURE);

  await page.unroute("**/api/operations/project.list");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(card).toBeVisible();
  await expect(failure).toHaveCount(0);
  expect(errors).toEqual([]);
});

// An action of one session can settle after a sign-out and the next sign-in. Its result stays what the server
// answered, but it shows no notice or error and reads nothing for the next session, even one with the same token.
const STALE_ACTION_FAILURE = "fixture-stale-action-refusal-sentinel";

for (const outcome of ["success", "refusal"] as const) {
  for (const next of ["the same token", "another token"] as const) {
    test(`a held action's late ${outcome} after signing in again with ${next} reaches nothing of the new session`, async ({ page }) => {
      const nextToken = next === "the same token" ? FIXTURE_INSTALLATION_TOKEN : SECOND_INSTALLATION_TOKEN;
      const oldBearer = `Bearer ${FIXTURE_INSTALLATION_TOKEN}`;
      const sent: Array<{ path: string; credentials: string[] }> = [];
      page.on("request", request => {
        const { pathname } = new URL(request.url());
        const headers = request.headers();
        if (pathname.startsWith("/api/")) sent.push({ path: pathname, credentials: [headers["x-worktree-control-token"], headers.authorization].filter((value): value is string => typeof value === "string") });
      });
      // A late success is an accepted start whose answer is late: the request reaches the controller while the session
      // lives, the store applies it, and only the response is held back. A late refusal is held as a request, then refused.
      let releaseAnswer: () => void = () => undefined;
      const answerGate = new Promise<void>(resolve => { releaseAnswer = resolve; });
      let decidedStatus: number | null = null;
      const { operations, requests, errors } = await mountDashboard(page, undefined, {
        acceptedTokens: [FIXTURE_INSTALLATION_TOKEN, SECOND_INSTALLATION_TOKEN],
        holdLifecycleAnswer: async (call, decided) => {
          if (outcome !== "success" || call.operation !== "runtime.start") return;
          decidedStatus = decided.status;
          await answerGate;
        },
      });
      const card = page.locator('[data-project-id="web"]');
      await expect(card).toBeVisible();
      const held: Route[] = [];
      if (outcome === "refusal") {
        await page.route("**/api/operations/runtime.start", route => {
          if (held.length > 0) return route.fallback();
          held.push(route);
        });
      }
      const startCalls = () => operations.filter(call => call.operation === "runtime.start");
      await page.getByRole("button", { name: "Start", exact: true }).click();
      if (outcome === "success") {
        // The controller received, admitted and applied the start under the live session, and has not answered.
        await expect.poll(() => decidedStatus).toBe(200);
        expect(startCalls().map(call => call.authorization)).toEqual([oldBearer]);
      } else {
        await expect.poll(() => held.length).toBe(1);
        expect(held[0].request().headers().authorization).toBe(oldBearer);
      }

      await openPreferences(page);
      await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
      await expect(card).toHaveCount(0);
      const signedOut = { operations: operations.length, sent: sent.length };
      // The request of the old session was counted before it ended, and it is the only start there will be.
      expect(startCalls()).toHaveLength(outcome === "success" ? 1 : 0);
      await page.getByLabel("Access token", { exact: true }).fill(nextToken);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(card).toBeVisible();

      // The old session's answer arrives only now: the controller's 200 for the start it applied, or its refusal.
      const answered = page.waitForResponse(response => new URL(response.url()).pathname === "/api/operations/runtime.start");
      if (outcome === "success") releaseAnswer();
      else await held[0].fulfill({ status: 409, json: { error: { category: "conflict", status: 409, reason: "capacity_exhausted", retry: "none", effect: "not_started", detail: STALE_ACTION_FAILURE } } });
      expect((await answered).status()).toBe(outcome === "success" ? 200 : 409);
      // A refresh of the new session that starts after the old answer arrived; whatever that answer caused precedes it.
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const after = () => operations.slice(signedOut.operations);
      await expect.poll(() => after().length).toBe(4);

      // Only the new session's bootstrap and its focus refresh: the late answer made no read and sent nothing, with either token.
      const bearer = `Bearer ${nextToken}`;
      expect(after().map(call => [call.operation, call.authorization])).toEqual([
        ["session.describe", bearer], ["project.list", bearer], ["session.describe", bearer], ["project.list", bearer],
      ]);
      // No second start, and none under the new session; the old session's binding is not one the new session presents.
      expect(startCalls()).toHaveLength(outcome === "success" ? 1 : 0);
      if (outcome === "success") {
        const early = startCalls()[0]!;
        expect(operations.indexOf(early)).toBeLessThan(signedOut.operations);
        expect(early.coordination).not.toBeNull();
        expect(after().map(call => call.coordination)).not.toContain(early.coordination);
        expect(after().every(call => call.coordination !== early.coordination)).toBe(true);
      }
      if (nextToken !== FIXTURE_INSTALLATION_TOKEN) {
        expect(sent.slice(signedOut.sent).filter(request => request.credentials.some(value => value.includes(FIXTURE_INSTALLATION_TOKEN)))).toEqual([]);
      }
      // Neither the old success notice nor the old refusal is shown to the new session.
      await expect(page.getByRole("status")).toBeEmpty();
      await expect(page.getByText(STALE_ACTION_FAILURE)).toHaveCount(0);
      await expect(page.getByText(translate("en", "dashboard.operationError"), { exact: true })).toHaveCount(0);
      await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
      // The server's own outcome stands: the new session reads the server the accepted start began, and only then.
      await expect(page.getByRole("button", { name: outcome === "success" ? "Open" : "Start", exact: true })).toBeVisible();
      if (outcome === "success") await expect(page.getByRole("button", { name: "Start", exact: true })).toHaveCount(0);

      // The new session acts and reports with its own credential.
      await page.getByRole("button", { name: translate("en", "metadata.refresh"), exact: true }).click();
      await expect(page.getByRole("status")).toContainText(translate("en", "metadata.refreshed", { name: "Fixture Web" }));
      expect(requests.at(-1)).toEqual({ path: "/api/projects/web/metadata/refresh", method: "POST", body: {} });
      expect(sent.filter(request => request.path === "/api/projects/web/metadata/refresh").map(request => request.credentials)).toEqual([[nextToken]]);
      expect(errors).toEqual([]);
    });
  }
}

// Project management from the installation dashboard (D3-3b) ----------------------------------------------------

test("Add project creates a project with or without its repository; Manage projects attaches, archives and restores", async ({ page }) => {
  const data = dashboardFixture();
  const registry: FixtureRegistry = { projects: [{ projectId: "k-web", name: "Web knowledge", registrationIds: ["web"] }] };
  const retired = recordRetiredProjectRoutes(page);
  const { operations, requests, coordination, errors } = await mountDashboard(page, data, { registry });
  const switcher = page.getByRole("combobox", { name: en("projectSwitcher.label") });
  await expect(switcher).toContainText("Fixture Web");
  // Nothing is read for project management before it opens.
  expect(operations.map(call => call.operation)).toEqual(["session.describe", "project.list"]);

  // project.create with its first repository, from the switcher's Add project; the controller picks the port.
  await switcher.click();
  await page.getByRole("button", { name: en("add.trigger"), exact: true }).click();
  await expect(viewHeading(page, en("add.trigger"))).toBeFocused();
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

  // Opened from the switcher without a control of its own: focus returns to the switcher.
  await page.keyboard.press("Escape");
  await expect(manageDialog(page)).toHaveCount(0);
  await expect(switcher).toBeFocused();
  // The dashboard re-read its session: the new registration is a runtime entry, the bare project is not.
  await switcher.click();
  const options = page.getByRole("listbox").getByRole("option");
  await expect(options.filter({ hasText: "Fixture Docs" })).toHaveCount(1);
  await expect(options.filter({ hasText: "Notes only" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Manage projects from the System menu: registration.attach with an explicit port, then archive and restore.
  await openSystemDialog(page, "project.manage");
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

  // Opened from the System menu: focus returns to it.
  await page.keyboard.press("Escape");
  await expect(manageDialog(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: en("layout.system"), exact: true })).toBeFocused();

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
    await switcher.click();
    await page.getByRole("button", { name: en("add.trigger"), exact: true }).click();
    await expect(viewHeading(page, en("add.trigger"))).toBeFocused();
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

  await openSystemDialog(page, "project.manage");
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
  const before = operations.filter(call => call.operation === "project.status" && (call.body as { projectId: string }).projectId === "k-wide").length;
  await dialogButton(page, "projectManage.back").click();
  await listedProject(page, "Wide knowledge").click();
  await expect(viewHeading(page, "Wide knowledge")).toBeFocused();
  await expect(dialogRow(page, "wide-17")).toBeVisible();
  // The dashboard's own refresh after the move reads the same pages, so only their form is fixed here.
  const pages = operations.filter(call => call.operation === "project.status" && (call.body as { projectId: string }).projectId === "k-wide").slice(before).map(call => call.body);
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
  await expect(page.getByRole("button", { name: en("layout.system"), exact: true })).toBeFocused();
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

// `project.list` releases at most 16 registrations per project, so a card's detach cannot be located in the list
// alone. The dashboard passes the parent its expanded registry read showed, as the account dashboard does, and the
// dialog reads that project's every registration again and confirms only what that read shows.
test("a card's detach reaches a registration beyond the first 16 of its project", async ({ page }) => {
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
  await page.getByText(en("worktreeLayout.projectSettings"), { exact: true }).click();
  await page.getByRole("button", { name: en("project.detach"), exact: true }).click();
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

test("a card's detach whose parent changed since the dashboard read is blocked, and a parentless card's detach confirms it parentless", async ({ page }) => {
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
  await page.getByText(en("worktreeLayout.projectSettings"), { exact: true }).click();

  // Another client moved the registration to another project after the dashboard read it under Wide knowledge.
  registry.projects![1]!.registrationIds = registry.projects![1]!.registrationIds.filter(id => id !== "wide-17");
  registry.projects![0]!.registrationIds.push("wide-17");
  registry.mappingVersions!["wide-17"] = 40;
  const readBefore = operations.length;
  await page.getByRole("button", { name: en("project.detach"), exact: true }).click();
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

  // A card the dashboard read parentless: the dialog finds it among the list's parentless items and shows no parent.
  await switcher.click();
  await page.getByRole("listbox").getByRole("option").filter({ hasText: "Fixture Solo" }).click();
  await page.getByText(en("worktreeLayout.projectSettings"), { exact: true }).click();
  await page.getByRole("button", { name: en("project.detach"), exact: true }).click();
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
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await openSystemDialog(page, "project.manage");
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
  Object.assign(data.projects[0]!.runtime, { phase: "running", pid: 4321, worktreePath: "/fixture/web", startedAt: "2026-01-01T12:00:00.000Z" });
  const retired = recordRetiredProjectRoutes(page);
  const { operations, coordination, errors } = await mountDashboard(page, data);
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  await page.getByText(en("worktreeLayout.projectSettings"), { exact: true }).click();
  await page.getByRole("button", { name: en("project.detach"), exact: true }).click();
  await expect(viewHeading(page, en("projectManage.detachTitle", { name: "Fixture Web" }))).toBeFocused();
  // The dialog warns before the decision; the controller still decides.
  await expect(manageDialog(page).getByText(en("projectManage.warning.running", { phase: en("projectManage.phase.running") }))).toBeVisible();
  await dialogButton(page, "project.detach").click();
  await expect(manageDialog(page).getByText(en("projectManage.failure.conflict"))).toBeVisible();
  await expect(manageDialog(page).getByText(en("projectManage.reason.registrationBusy"))).toBeVisible();
  await expect(manageDialog(page).getByText(en("projectManage.reasonCode", { reason: "registration_busy" }))).toBeVisible();
  await settle();
  // Nothing changed and nothing was resent: the registration and its card stay.
  expect(mutationCalls(operations)).toHaveLength(1);
  expect(data.projects.map(snapshot => snapshot.project.id)).toEqual(["web"]);
  await expect(card).toHaveCount(1);

  // The server stops elsewhere; a refresh shows the change, which the user reviews before deciding again.
  data.projects[0]!.runtime.phase = "stopped";
  await dialogButton(page, "projectManage.refresh").click();
  await expect(manageDialog(page).getByText(en("projectManage.blocker.changed"))).toBeVisible();
  await expect(dialogButton(page, "project.detach")).toBeDisabled();
  await dialogButton(page, "projectManage.reviewAgain").click();
  await expect(manageDialog(page).getByText(en("projectManage.warning.running", { phase: en("projectManage.phase.running") }))).toHaveCount(0);
  await dialogButton(page, "project.detach").click();
  await expectDone(page, "projectManage.done.detached", { name: "Fixture Web" });
  await expect(card).toHaveCount(0);

  // The detached card's control is gone, so focus returns to the empty installation's Add repository.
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
  await openSystemDialog(page, "project.manage");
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

test("project management holds while a change is pending and returns focus to the asking control or a stable trigger", async ({ page }) => {
  const retired = recordRetiredProjectRoutes(page);
  const { operations, mutations, errors } = await mountDashboard(page);
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  await page.getByText(en("worktreeLayout.projectSettings"), { exact: true }).click();
  const detach = page.getByRole("button", { name: en("project.detach"), exact: true });

  // Dismissed without a change: focus returns to the card's own control.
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
  await expect(card).toHaveCount(0);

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

import { expect, test } from "@playwright/test";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import { dashboardFixture, FIXTURE_INSTALLATION_TOKEN, isProjectMutation, mountDashboard, fixtureRunId, openStreams } from "./dashboard-fixture";
import { mainNavigation, openAddProject, openSystemDialog, openView, selectLanguage, shellNotice } from "./shell-actions";
import { lifecycleCalls } from "./dashboard-support";

test("sidebar scopes the test dashboard and follows the project picker", async ({ page }) => {
  const data = dashboardFixture();
  const initial = data.projects[0].worktrees[0];
  data.projects[0].worktrees.push({ ...initial, path: "/fixture/alternate", branch: "feature/alternate" });
  const second = structuredClone(data.projects[0]);
  second.project.id = "worker";
  second.project.name = "Fixture Worker";
  second.runtime.logs = ["worker-only-log-entry"];
  // Lines are asked for only where a server ran.
  second.lastLaunchedAt = { [initial.path]: "2026-01-01T09:00:00.000Z" };
  data.projects.push(second);
  const { requests, errors } = await mountDashboard(page, data);
  const nav = page.getByRole("navigation");
  await expect(nav.getByRole("button", { name: "Projects", exact: true })).toHaveCount(0);
  await nav.getByRole("button", { name: "Tests", exact: true }).click();
  await expect(nav.getByRole("button", { name: "Tests", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.locator("[data-tests-dashboard]")).toBeVisible();
  await expect(page.locator("#worktree-web")).toHaveCount(0);
  await page.getByRole("button", { name: "Run test", exact: true }).click();
  await page.getByRole("dialog").getByRole("combobox", { name: /^Worktree/ }).click();
  await page.getByRole("option", { name: /feature\/alternate/ }).click();
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await nav.getByRole("button", { name: "Resources", exact: true }).click();
  await expect(page.locator("[data-resources-dashboard]")).toBeVisible();
  await expect(page.getByRole("tabpanel").locator("tbody tr")).toHaveCount(2);
  await nav.getByRole("button", { name: "Worktrees", exact: true }).click();
  await expect(page.getByRole("button", { name: "Select worktree feature/alternate", exact: true })).toHaveCount(0);
  await nav.getByRole("button", { name: "Logs", exact: true }).click();
  await page.getByRole("combobox", { name: /Choose project/ }).click();
  await page.getByRole("option", { name: /Fixture Worker/ }).click();
  await expect(nav.getByRole("button", { name: "Logs", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("worker-only-log-entry", { exact: true })).toBeVisible();
  await expect(page.locator('[data-project-id="web"]')).toHaveCount(0);
  expect(requests).toEqual([]);
  await expect.poll(() => openStreams(page)).toBe(1);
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
    const { requests, errors, operations, scans, configuration, tests, system, events } = await mountDashboard(page);
    const testCall = (operation: string) => tests.calls.filter(call => call.operation === operation).at(-1);
    const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
    await expect(page.locator('[data-project-id="web"]').getByText("Fixture Web", { exact: true })).toBeVisible();
    if (locale === "pl") await selectLanguage(page);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect.poll(() => openStreams(page)).toBe(1);
    // One subscription, with the session's own credential alone and no input.
    expect(events.calls).toHaveLength(1);
    expect(events.calls[0]).toMatchObject({
      method: "POST", body: {}, authorization: `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, productToken: null, cookie: null, coordination: null,
    });
    await expect(page).toHaveURL("http://switcher.test/");

    // The user's refresh is one more discovery of this registration, and nothing else.
    const discover = page.getByRole("button", { name: t("discovery.refresh"), exact: true });
    await expect(discover).toBeEnabled();
    const reads = operations.length;
    await discover.click();
    await expect.poll(() => scans.map(call => call.body)).toEqual(Array(2).fill({ registrationId: "web", insights: true }));
    await expect(discover).toBeEnabled();
    expect(operations).toHaveLength(reads);
    await expect(page.getByRole("button", { name: t("row.start"), exact: true })).toBeVisible();

    await openView(page, "layout.system", locale);
    const capacity = page.locator("[data-system-capacity]");
    await capacity.getByRole("switch", { name: t("capacity.enabled"), exact: true }).click();
    await capacity.getByLabel(t("capacity.limit"), { exact: true }).fill("3");
    await capacity.getByRole("button", { name: t("common.save"), exact: true }).click();
    // The server limit (D3-8a) is an absolute setting: one `capacity.set`, without an idempotency key.
    await expect.poll(() => system.calls.filter(call => call.operation === "capacity.set")).toMatchObject([{ body: { enabled: true, limit: 3 }, idempotencyKey: null }]);
    const notice = shellNotice(page);
    await expect(notice).toContainText(t("capacity.saved"));
    await expect(notice).toBeInViewport();
    await notice.getByRole("button", { name: t("common.close"), exact: true }).click();
    await expect(notice).toBeEmpty();

    // The queue limit (D3-7) is `test_queue.set`, sent without an idempotency key; the dialog showed `test_queue.read`.
    expect(testCall("test_queue.read")).toBeDefined();
    await openSystemDialog(page, "tests.openSettings", locale);
    let dialog = page.getByRole("dialog");
    await dialog.getByLabel(t("tests.limit"), { exact: true }).fill("2");
    await dialog.getByRole("button", { name: t("common.save"), exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(testCall("test_queue.set")).toMatchObject({ body: { limit: 2 }, idempotencyKey: null });
    await expect(page.locator("[data-system-mcp]")).toContainText(t("accountSystem.mcpPhase"));

    // Configuration (D3-6) goes through the registration's operations: names alone, never a value, then TLS.
    await openView(page, "dashboard.navConfiguration", locale);
    const profiles = page.locator('[data-configuration-part="profiles"]');
    const https = page.locator('[data-configuration-part="https"]');
    await profiles.getByRole("tab", { name: t("environment.view.text"), exact: true }).click();
    await profiles.getByLabel(t("environment.variables"), { exact: true }).fill("APP_FEATURE");
    await profiles.getByRole("button", { name: t("environment.saveNames"), exact: true }).click();
    const writes = () => configuration.calls.filter(call => call.idempotencyKey !== null).map(call => [call.operation, call.body]);
    await expect.poll(writes).toEqual([["profile.structure_save", { registrationId: "web", expectedMappingVersion: 1, name: "default", variableNames: ["APP_FEATURE"], expectedRevision: 1 }]]);
    // Saved: the names match the profile again.
    await expect(profiles.getByRole("button", { name: t("environment.saveNames"), exact: true })).toBeDisabled();
    await expect(notice).toContainText(translate(locale, "environment.saved", { name: "Fixture Web" }));

    await https.getByRole("combobox", { name: t("tls.mode"), exact: true }).click();
    await page.getByRole("option", { name: t("tls.generated"), exact: true }).click();
    await https.getByRole("button", { name: t("common.save"), exact: true }).click();
    await expect.poll(() => writes().at(-1)).toEqual(["config.tls_set", { registrationId: "web", expectedMappingVersion: 1, mode: "generated", keyPath: null, certPath: null, caPath: null }]);
    // No literal was read or written, and no configuration write restarted or started anything.
    expect(configuration.calls.some(call => /values_(read|set)$/.test(call.operation))).toBe(false);
    expect(lifecycleCalls(operations)).toEqual([]);

    await openView(page, "dashboard.navWorktrees", locale);
    await page.getByRole("button", { name: t("row.start"), exact: true }).click();
    await expect(page.getByRole("button", { name: t("row.open"), exact: true })).toBeVisible();
    expect(lifecycleCalls(operations).at(-1)).toEqual(["runtime.start", { registrationId: "web", worktreePath: "/fixture/web", expectedMappingVersion: 1 }]);
    // HTTPS is changed only while the server is stopped.
    await openView(page, "dashboard.navConfiguration", locale);
    await https.getByRole("combobox", { name: t("tls.mode"), exact: true }).click();
    await page.getByRole("option", { name: t("tls.off"), exact: true }).click();
    await expect(https.getByRole("button", { name: t("common.save"), exact: true })).toBeDisabled();
    await openView(page, "dashboard.navWorktrees", locale);
    await page.getByRole("button", { name: translate(locale, "worktreeLayout.moreForProject", { branch: "main", project: "Fixture Web" }), exact: true }).click();
    await page.getByRole("menuitem", { name: t("row.stop"), exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: t("row.stop"), exact: true }).click();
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
    // The status is read alone and carries no output; the output of a queued run is read only on request.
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

    await page.getByRole("navigation").getByRole("button", { name: t("dashboard.navWorktrees"), exact: true }).click();
    await page.screenshot({ path: test.info().outputPath("dashboard-desktop.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    const switcher = page.getByRole("combobox", { name: t("projectSwitcher.label") });
    dialog = await openAddProject(page, locale);
    await expect(dialog.getByLabel(t("add.name"), { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(switcher).toBeFocused();
    await expect.poll(() => openStreams(page)).toBe(1);
    await page.screenshot({ path: test.info().outputPath("dashboard-mobile.png"), fullPage: true });

    // The detach of the Configuration view opens project management on its registration; the retired project DELETE is never sent.
    await page.setViewportSize({ width: 1280, height: 720 });
    await openView(page, "dashboard.navConfiguration", locale);
    await page.getByRole("button", { name: t("project.detach"), exact: true }).click();
    await expect(dialog.getByRole("heading", { name: translate(locale, "projectManage.detachTitle", { name: "Fixture Web" }), exact: true, level: 3 })).toBeFocused();
    await dialog.getByRole("button", { name: t("project.detach"), exact: true }).click();
    await expect(dialog.getByRole("status").filter({ hasText: translate(locale, "projectManage.done.detached", { name: "Fixture Web" }) })).toBeVisible();
    await expect(page.locator("[data-configuration-view]")).toHaveCount(0);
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
  second.project.id = "worker";
  second.project.name = "Fixture Worker";
  second.project.repositoryPath = "/fixture/worker";
  data.projects.push(second);
  await mountDashboard(page, data);

  const switcher = page.getByRole("combobox", { name: translate("en", "projectSwitcher.label") });
  await expect(switcher).toContainText("Fixture Web");
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await expect(page.locator('[data-project-id="worker"]')).toBeHidden();

  await switcher.click();
  const search = page.getByPlaceholder(translate("en", "commands.choice.search"));
  await search.fill("worker");
  await expect(page.getByRole("option", { name: /Fixture Web/ })).toBeHidden();
  const workerOption = page.getByRole("option", { name: /Fixture Worker/ });
  await expect(workerOption).toHaveAttribute("aria-selected", "true");
  await page.screenshot({ path: test.info().outputPath("project-switcher-filtered.png") });
  await search.press("Enter");
  await expect(switcher).toContainText("Fixture Worker");
  await expect(page.locator('[data-project-id="worker"]')).toBeVisible();
  await expect(page.locator('[data-project-id="web"]')).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.localStorage.getItem("worktree-control-project-selection"))).toBe(
    JSON.stringify({ version: 1, projectId: "worker" }),
  );

  await page.reload();
  await expect(switcher).toContainText("Fixture Worker");
  await expect(page.locator('[data-project-id="worker"]')).toBeVisible();
});

test("preferences saved under pre-rename storage keys are read once and moved", async ({ page }) => {
  const data = dashboardFixture();
  const second = structuredClone(data.projects[0]);
  second.project.id = "worker";
  second.project.name = "Fixture Worker";
  second.project.repositoryPath = "/fixture/worker";
  data.projects.push(second);
  await page.addInitScript(() => {
    if (window.localStorage.getItem("worktree-control-project-selection")) return;
    window.localStorage.setItem("worktree-switcher-project-selection", JSON.stringify({ version: 1, projectId: "worker" }));
    window.localStorage.setItem("worktree-switcher-theme", "light");
  });
  await mountDashboard(page, data);

  await expect(page.getByRole("combobox", { name: translate("en", "projectSwitcher.label") })).toContainText("Fixture Worker");
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  await expect.poll(() => page.evaluate(() => [
    window.localStorage.getItem("worktree-control-project-selection"),
    window.localStorage.getItem("worktree-control-theme"),
    window.localStorage.getItem("worktree-switcher-project-selection"),
    window.localStorage.getItem("worktree-switcher-theme"),
  ])).toEqual([JSON.stringify({ version: 1, projectId: "worker" }), "light", null, null]);
});

test("a stale persisted project id falls back to an available project", async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("worktree-control-project-selection", JSON.stringify({ version: 1, projectId: "removed-project" }));
  });
  await mountDashboard(page);

  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await expect(page.getByRole("combobox", { name: /Choose project/ })).toContainText("Fixture Web");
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

const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
/** One registration whose server runs on `main`, beside a second worktree. */
function runningFixture() {
  const data = dashboardFixture();
  const [snapshot] = data.projects;
  Object.assign(snapshot!.runtime, { phase: "running", worktreePath: "/fixture/web", startedAt: "2026-01-01T11:00:00.000Z" });
  snapshot!.worktrees.push({ ...snapshot!.worktrees[0]!, path: "/fixture/alternate", branch: "feature/alternate" });
  return data;
}

test("every view opens from the sidebar, by its shortcut and by its address", async ({ page }) => {
  const { errors } = await mountDashboard(page);
  const nav = mainNavigation(page);
  const views = [
    ["t", "tests", "dashboard.navTests"], ["a", "analysis", "dashboard.navAnalysis"], ["r", "resources", "dashboard.navResources"], ["l", "logs", "project.logs"], ["m", "workers", "workers.title"],
    ["c", "configuration", "dashboard.navConfiguration"], ["k", "knowledge", "knowledge.title"], ["v", "vault", "dashboard.navVault"], ["e", "exports", "dashboard.navExports"], ["b", "backups", "backups.title"], ["s", "system", "layout.system"],
    ["u", "accounts", "accountAdmin.title"], ["w", null, "dashboard.navWorktrees"],
  ] as const;
  await expect(nav.getByRole("button")).toHaveCount(views.length);
  for (const [key, view, label] of views) {
    await nav.getByRole("button").first().focus();
    await page.keyboard.press("g");
    await page.keyboard.press(key);
    await expect(nav.getByRole("button", { name: en(label), exact: true })).toHaveAttribute("aria-current", "page");
    expect(new URL(page.url()).searchParams.get("view")).toBe(view);
    await expect(page.locator("main > header").getByRole("heading", { level: 1 })).toHaveText(en(label));
  }
  await openView(page, "dashboard.navConfiguration");
  await page.reload();
  await expect(page.locator('[data-configuration-view="web"]')).toBeVisible();
  await expect.poll(() => openStreams(page)).toBe(1);
  expect(errors).toEqual([]);
});

test("the collapsed sidebar is remembered and keeps the names of its views", async ({ page }) => {
  await mountDashboard(page);
  const sidebar = page.locator('[data-slot="sidebar"][data-state]');
  await expect(sidebar).toHaveAttribute("data-state", "expanded");
  await page.locator("main > header").getByRole("button", { name: en("dashboard.toggleNavigation"), exact: true }).click();
  await expect(sidebar).toHaveAttribute("data-state", "collapsed");
  await page.reload();
  await expect(sidebar).toHaveAttribute("data-state", "collapsed");
  await openView(page, "dashboard.navTests");
  await expect(page.locator("[data-tests-dashboard]")).toBeVisible();
});

test("the strip says what runs and who holds the claim, and confirms a stop with focus returned", async ({ page }) => {
  const { operations, errors } = await mountDashboard(page, runningFixture());
  const strip = page.locator('[data-registration-strip="web"]');
  await expect(strip.locator("[data-strip-server]")).toContainText("http://switcher.test:3000/");
  await expect(strip.getByText(en("strip.unclaimed"), { exact: true })).toBeVisible();

  const stop = strip.getByRole("button", { name: en("strip.actionFor", { action: en("row.stop"), branch: "main" }), exact: true });
  await stop.focus();
  await page.keyboard.press("Enter");
  const confirmation = page.getByRole("alertdialog");
  // A stop needs a second deliberate step.
  await expect(confirmation.getByRole("button", { name: en("common.cancel"), exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(stop).toBeFocused();
  expect(lifecycleCalls(operations)).toEqual([]);

  await stop.click();
  await confirmation.getByRole("button", { name: en("row.stop"), exact: true }).click();
  await expect(strip.getByRole("button", { name: en("strip.actionFor", { action: en("row.start"), branch: "main" }), exact: true })).toBeEnabled();
  expect(lifecycleCalls(operations).map(([operation]) => operation)).toEqual(["runtime.stop"]);
  // The button is gone; focus stays in the strip it stood in.
  await expect.poll(() => strip.evaluate(element => element.contains(document.activeElement))).toBe(true);

  // A claim is made and released in the same place.
  await strip.getByRole("button", { name: en("strip.actionFor", { action: en("project.reserve"), branch: "main" }), exact: true }).click();
  await expect(strip.locator('[data-claim="own"]')).toContainText(en("strip.claimOwn"));
  await strip.getByRole("button", { name: en("strip.actionFor", { action: en("project.release"), branch: "main" }), exact: true }).click();
  await expect(strip.getByText(en("strip.unclaimed"), { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test("a palette action asks in the same confirmation and returns focus to where the user was", async ({ page }) => {
  const { operations, scans, errors } = await mountDashboard(page, runningFixture());
  await expect(page.locator('[data-registration-strip="web"]')).toBeVisible();
  const origin = mainNavigation(page).getByRole("button", { name: en("dashboard.navWorktrees"), exact: true });
  const palette = page.getByRole("dialog", { name: en("commands.title"), exact: true });
  const read = scans.length;
  await origin.focus();
  await page.keyboard.press("Control+k");
  await palette.getByRole("combobox").fill(en("row.restart"));
  await palette.getByRole("option", { name: new RegExp(`^${en("row.restart")}`) }).first().click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toContainText("Fixture Web · main");
  // Enter confirms a restart.
  await expect(confirmation.getByRole("button", { name: en("row.restart"), exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirmation).toHaveCount(0);
  await expect(origin).toBeFocused();
  // The shell returns focus one frame and one task after the dialog left the page; a focus set before that would be taken back.
  await page.evaluate(() => new Promise<void>(resolve => { requestAnimationFrame(() => { setTimeout(resolve); }); }));
  // With a row focused, the palette acts on its worktree.
  await page.locator("[data-worktree-row]").filter({ hasText: "feature/alternate" }).focus();
  await page.keyboard.press("Control+k");
  await palette.getByRole("combobox").fill(en("row.switch"));
  await palette.getByRole("option", { name: new RegExp(`^${en("row.switch")}`) }).first().click();
  await expect(confirmation).toContainText(en("row.switchTitle", { branch: "feature/alternate" }));
  await page.keyboard.press("Escape");
  // The palette read nothing for its commands, and nothing was sent.
  expect(scans).toHaveLength(read);
  expect(lifecycleCalls(operations)).toEqual([]);
  expect(errors).toEqual([]);
});

test("every view fits a 320 px screen with the sidebar in a sheet", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await mountDashboard(page, runningFixture());
  const trigger = page.getByRole("button", { name: en("dashboard.toggleNavigation"), exact: true });
  const sheet = page.getByRole("dialog", { name: en("dashboard.navigation") });
  for (const label of ["dashboard.navWorktrees", "dashboard.navConfiguration", "layout.system", "accountAdmin.title"] as const) {
    await trigger.click();
    await sheet.getByRole("button", { name: en(label), exact: true }).click();
    await expect(sheet).toBeHidden();
    await expect(page.locator("main > header").getByRole("heading", { level: 1 })).toHaveText(en(label));
    expect(await page.evaluate(() => document.documentElement.scrollWidth), label).toBeLessThanOrEqual(320);
  }
});

test("a view whose code the controller no longer serves says so and offers to reload the page", async ({ page }) => {
  await mountDashboard(page);
  // As after an update, while the page of the earlier version is still open.
  await page.route("**/_next/static/**", route => route.fulfill({ status: 404, body: "" }));
  await openView(page, "dashboard.navAnalysis");
  const failure = page.getByRole("main").getByRole("alert").filter({ hasText: en("shell.partUnavailable") });
  await expect(failure).toBeVisible();
  await openView(page, "dashboard.navTests");
  await expect(page.locator("[data-tests-dashboard]")).toBeVisible();

  await page.unroute("**/_next/static/**");
  await openView(page, "dashboard.navAnalysis");
  await failure.getByRole("button", { name: en("viewState.retry"), exact: true }).click();
  await expect(page.locator("[data-analysis-dashboard]")).toBeVisible();
});

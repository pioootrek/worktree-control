import { expect, test } from "@playwright/test";
import { translate } from "../../src/i18n/messages";
import { dashboardFixture, FIXTURE_INSTALLATION_TOKEN, isProjectMutation, mountDashboard, fixtureRunId, openStreams } from "./dashboard-fixture";
import { openSystemDialog, selectLanguage } from "./shell-actions";
import { lifecycleCalls } from "./dashboard-support";

test("sidebar scopes the test dashboard and follows the project picker", async ({ page }) => {
  const data = dashboardFixture();
  const initial = data.projects[0].worktrees[0];
  data.projects[0].worktrees.push({ ...initial, path: "/fixture/alternate", branch: "feature/alternate" });
  const second = structuredClone(data.projects[0]);
  second.project.id = "worker";
  second.project.name = "Fixture Worker";
  second.runtime.logs = ["worker-only-log-entry"];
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
    expect(events.calls).toEqual([{
      method: "POST", body: {}, authorization: `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, productToken: null, cookie: null, coordination: null,
    }]);
    await expect(page).toHaveURL("http://switcher.test/");

    // The user's refresh is one more discovery of this registration, and nothing else.
    const discover = page.getByRole("button", { name: t("discovery.refresh"), exact: true });
    await expect(discover).toBeEnabled();
    const reads = operations.length;
    await discover.click();
    await expect.poll(() => scans.map(call => call.body)).toEqual(Array(3).fill({ registrationId: "web", insights: true }));
    await expect(discover).toBeEnabled();
    expect(operations).toHaveLength(reads);
    await expect(page.getByRole("button", { name: t("row.start"), exact: true })).toBeVisible();

    await openSystemDialog(page, "capacity.openSettings", locale);
    let dialog = page.getByRole("dialog");
    await dialog.getByRole("switch", { name: t("capacity.enabled"), exact: true }).click();
    await dialog.getByLabel(t("capacity.limit"), { exact: true }).fill("3");
    await dialog.getByRole("button", { name: t("common.save"), exact: true }).click();
    await expect(dialog).toBeHidden();
    // The server limit (D3-8a) is an absolute setting: one `capacity.set`, without an idempotency key.
    expect(system.calls.filter(call => call.operation === "capacity.set")).toMatchObject([{ body: { enabled: true, limit: 3 }, idempotencyKey: null }]);
    const notice = page.getByRole("status");
    await expect(notice).toContainText(t("capacity.saved"));
    await expect(notice).toBeInViewport();
    await notice.getByRole("button", { name: t("common.close"), exact: true }).click();
    await expect(notice).toBeEmpty();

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
    await expect.poll(() => openStreams(page)).toBe(1);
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
  const search = page.getByRole("textbox", { name: translate("en", "projectSwitcher.search") });
  await search.fill("worker");
  await expect(page.getByRole("option", { name: /Fixture Web/ })).toBeHidden();
  await search.press("ArrowDown");
  const workerOption = page.getByRole("option", { name: /Fixture Worker/ });
  await expect(workerOption).toBeFocused();
  await page.screenshot({ path: test.info().outputPath("project-switcher-filtered.png") });
  await workerOption.press("Enter");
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

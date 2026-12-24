import { expect, test, type Page } from "@playwright/test";
import { DEFAULT_GODOT_WEB_CONFIG } from "../../src/shared/contracts/godot-web";
import { systemMutationIds } from "../../src/shared/contracts/system-operations";
import { dashboardFixture, emitChange, FIXTURE_INSTALLATION_TOKEN, mountDashboard } from "./dashboard-fixture";
import { storageMeasurement, systemRefusal, type FixtureSystem } from "./system-fixture";
import { en, KEY, MIB, WORKTREE, settle, refusedThenUncertainDeletion } from "./system-support";

// ---------------------------------------------------------------------------
// The system operations (D3-8a) in both dashboards: storage, server limit,
// runtime logs, Godot Web and MCP diagnostics on `/api/operations/<id>`.
// Storage is measured only when asked for, a refusal shows fixed localized
// text, a write whose answer was lost keeps its idempotency key, and fields
// behind a second permission are shown as hidden, never as empty.
// ---------------------------------------------------------------------------

const writes = (system: FixtureSystem) => system.calls.filter(call => (systemMutationIds as readonly string[]).includes(call.operation));

// Installation dashboard -----------------------------------------------------

async function openWorktreeStorage(page: Page) {
  await page.getByRole("navigation").getByRole("button", { name: en("dashboard.navResources"), exact: true }).click();
  await page.getByRole("button", { name: en("resourceView.detailsFor", { name: "Fixture Web · main" }), exact: true }).click();
  return page.getByRole("dialog").locator("[data-storage-panel]");
}

test("Installation: an unmeasured worktree says so and is measured only on request", async ({ page }) => {
  const data = dashboardFixture();
  const { requests, errors, system } = await mountDashboard(page, data);
  const panel = await openWorktreeStorage(page);
  await expect(panel).toHaveAttribute("data-storage-panel", "unmeasured");
  await expect(panel).toContainText(en("storage.unmeasured"));
  await settle();
  expect(writes(system)).toEqual([]);

  await panel.getByRole("button", { name: en("storage.measure"), exact: true }).click();
  await expect(panel).toHaveAttribute("data-storage-panel", "pending");
  await expect(panel.getByRole("button", { name: en("storage.deleteNext"), exact: true })).toBeDisabled();
  data.projects[0]!.storage = [storageMeasurement(WORKTREE, 5 * MIB)];
  await emitChange(page, ["storage"], ["web"]);
  await expect(panel).toHaveAttribute("data-storage-panel", "available");
  await expect(panel.getByRole("button", { name: en("storage.refresh"), exact: true })).toBeEnabled();
  await settle();
  expect(writes(system)).toMatchObject([{
    operation: "storage.refresh", body: { registrationId: "web", expectedMappingVersion: 1, worktreePath: WORKTREE },
    idempotencyKey: expect.stringMatching(KEY), authorization: `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, productToken: null, coordination: expect.any(String),
  }]);
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});

test("Installation: a cache deletion shows its refusal, and an uncertain one repeats with the same key", async ({ page }) => {
  const data = dashboardFixture();
  data.projects[0]!.storage = [storageMeasurement(WORKTREE, 5 * MIB)];
  const { errors, system } = await mountDashboard(page, data);
  await openWorktreeStorage(page);
  await refusedThenUncertainDeletion(page, system, "Fixture Web");
  expect(errors).toEqual([]);
});

test("Installation: a failed log read keeps the lines read before it and says they are old", async ({ page }) => {
  const data = dashboardFixture();
  Object.assign(data.projects[0]!.runtime, { phase: "running", worktreePath: WORKTREE, startedAt: "2026-01-01T11:00:00.000Z" });
  const { errors, system } = await mountDashboard(page, data);
  await page.getByRole("navigation").getByRole("button", { name: en("project.logs"), exact: true }).click();
  const viewer = page.locator("[data-log-console]");
  await expect(viewer.locator("[data-log-lines]")).toContainText("fixture ready");
  system.override = () => systemRefusal("unavailable", 503, "database_unavailable", null, "retry");
  await emitChange(page, ["runtime"], ["web"]);
  await expect(viewer.locator("[data-log-failure]")).toContainText(en("system.read.unavailable"));
  await expect(viewer.locator("[data-log-failure]")).toContainText(en("logsView.stale"));
  await expect(viewer.locator("[data-log-lines]")).toContainText("fixture ready");
  expect(errors).toEqual([]);
});

test("Installation: a server limit that was never read is not offered for saving", async ({ page }) => {
  let readable = false;
  const { system, errors } = await mountDashboard(page, dashboardFixture(), {
    systemOverride: ({ operation }) => (operation === "capacity.detail_read" && !readable ? systemRefusal("unavailable", 503, "database_unavailable", null, "retry") : null),
  });
  await page.getByRole("button", { name: en("layout.system"), exact: true }).click();
  await page.getByRole("menuitem").filter({ hasText: en("capacity.openSettings") }).click();
  const dialog = page.getByRole("dialog", { name: en("capacity.title") });
  await expect(dialog.locator("[data-capacity-unread]")).toHaveText(en("capacity.unread"));
  await expect(dialog.getByRole("button", { name: en("common.save"), exact: true })).toHaveCount(0);
  readable = true;
  await emitChange(page, ["controller"]);
  await expect(dialog.getByRole("button", { name: en("common.save"), exact: true })).toBeEnabled();
  expect(writes(system)).toEqual([]);
  expect(errors).toEqual([]);
});

test("Installation: the server limit says who holds the slots and follows the controller until the user changes it", async ({ page }) => {
  const data = dashboardFixture();
  data.capacity = { enabled: true, limit: 3, used: 2, available: 1, holders: [{ projectId: "web", projectName: "Fixture Web", phase: "running" }] };
  const { system, errors } = await mountDashboard(page, data);
  await page.getByRole("button", { name: en("layout.system"), exact: true }).click();
  await page.getByRole("menuitem").filter({ hasText: en("capacity.openSettings") }).click();
  const dialog = page.getByRole("dialog", { name: en("capacity.title") });
  const limit = dialog.getByLabel(en("capacity.limit"), { exact: true });
  await expect(dialog.locator("[data-capacity-usage]")).toContainText("Fixture Web");
  await expect(dialog.locator("[data-capacity-usage]")).toContainText(en("capacity.unnamedHolders", { count: 1 }));
  Object.assign(data.capacity, { limit: 5, available: 3 });
  await emitChange(page, ["controller"]);
  await expect(limit).toHaveValue("5");
  await limit.fill("7");
  Object.assign(data.capacity, { limit: 6, available: 4 });
  await emitChange(page, ["controller"]);
  await expect(dialog.locator("[data-capacity-usage]")).toContainText(en("capacity.usage", { used: 2, limit: 6 }));
  await expect(limit).toHaveValue("7");
  expect(writes(system)).toEqual([]);
  expect(errors).toEqual([]);
});

test("Installation: Godot Web settings wait for the saved configuration", async ({ page }) => {
  const data = dashboardFixture();
  Object.assign(data.projects[0]!.project, { launchPreset: "godot-web", godotWeb: DEFAULT_GODOT_WEB_CONFIG });
  let readable = false;
  const { system, errors } = await mountDashboard(page, data, {
    systemOverride: ({ operation }) => (operation === "godot_web.status" && !readable ? systemRefusal("unavailable", 503, "database_unavailable", null, "retry") : null),
  });
  const card = page.locator('[data-project-id="web"]');
  await expect(card.locator("[data-godot-web-failure]")).toBeVisible();
  await expect(card.locator("[data-web-export]")).toHaveCount(0);
  await card.getByText(en("worktreeLayout.projectSettings"), { exact: true }).click();
  await expect(page.getByRole("button", { name: en("godotWeb.settings"), exact: true })).toHaveCount(0);
  readable = true;
  await emitChange(page, ["runtime"], ["web"]);
  await expect(card.locator("[data-web-export]")).toBeVisible();
  await expect(page.getByRole("button", { name: en("godotWeb.settings"), exact: true })).toHaveCount(1);
  expect(writes(system)).toEqual([]);
  expect(errors).toEqual([]);
});

test("Installation: a refused directory says why and never looks like an empty one", async ({ page }) => {
  const { system } = await mountDashboard(page, dashboardFixture());
  system.override = call => call.operation === "directory.browse" && (call.body as { path?: string }).path === "/outside"
    ? systemRefusal("forbidden", 403, "directory_not_allowed", null) : null;
  await page.getByRole("combobox", { name: "Choose project" }).click();
  await page.getByRole("button", { name: en("add.trigger"), exact: true }).click();
  const dialog = page.getByRole("dialog", { name: en("project.manage") });
  const path = dialog.getByLabel(en("add.repositoryPath"), { exact: true });
  await path.fill("/outside");
  await dialog.getByRole("button", { name: en("common.browse"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText(en("system.read.directoryNotAllowed"));
  await expect(dialog.getByText(en("picker.noDirectories"), { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: en("picker.selectDirectory"), exact: true })).toBeDisabled();
  await dialog.getByRole("button", { name: en("common.close"), exact: true }).first().click();
  await expect(path).toBeFocused();
});

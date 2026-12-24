import { expect, test, type Page } from "@playwright/test";
import { translate } from "../../src/i18n/messages";
import { DEFAULT_GODOT_WEB_CONFIG, type WebExportStatus } from "../../src/shared/contracts/godot-web";
import type { ProjectPermission } from "../../src/shared/contracts/operations";
import {
  ADMIN_INSTALLATION_PERMISSIONS, FIXTURE_PROJECT_ID, fixtureConfiguration, fixtureRegistration, mountAccount,
  type AccountFixture, type AccountFixtureOptions, type FixtureRegistration, type FixtureRegistrationSystem,
} from "./account-fixture";
import { card, openNarrowView, refreshList } from "./account-projects-support";
import { emitChange, endStreams } from "./event-fixture";
import { mcpDiagnosticsFixture } from "./mcp-sessions-fixture";
import { mainNavigation, openView, selectLanguage, shellNotice } from "./shell-actions";
import { storageMeasurement, systemRefusal } from "./system-fixture";
import { en, KEY, MIB, WORKTREE, settle, sent, refusedThenUncertainDeletion } from "./system-support";

// ---------------------------------------------------------------------------
// The system operations (D3-8a) of an account, in Resources, Logs, Worktrees, Configuration and System: under the
// cookie and the tab's binding, each only with its permission. Storage is measured only when asked for, and what an
// account may not read or change is left out or named, never sent.
// ---------------------------------------------------------------------------

async function mountRegistration(page: Page, options: {
  permissions?: ProjectPermission[]; system?: Partial<FixtureRegistrationSystem>; registration?: Partial<FixtureRegistration>; account?: AccountFixtureOptions;
} = {}) {
  return mountAccount(page, {
    preAuthenticated: true, ...options.account,
    projects: [{
      projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", ...(options.permissions ? { permissions: options.permissions } : {}),
      registrations: [fixtureRegistration("web", { system: { storage: [], logs: [], godotWeb: null, ...options.system }, ...options.registration })],
    }],
  });
}
const RUNNING = { phase: "running", startedAt: "2026-01-01T11:00:00.000Z" } as const;
const worktreeSize = { name: en("resourceView.detailsFor", { name: "web · main" }), exact: true };
/** The size of the only worktree, in its sheet. */
async function openStorage(page: Page) {
  await openView(page, "dashboard.navResources");
  await page.getByRole("button", worktreeSize).click();
  return page.getByRole("dialog").locator("[data-storage-panel]");
}

/** Every request carried the cookie alone and the tab's binding, and nothing left the contract. */
function expectAccountTransport(fixture: AccountFixture) {
  const secrets = new Set(fixture.coordination.sessions.map(session => session.secret));
  for (const call of fixture.system.calls) {
    expect(call).toMatchObject({ authorization: null, productToken: null });
    expect(secrets.has(call.coordination ?? "")).toBe(true);
  }
  expect(fixture.errors).toEqual([]);
}

test("Account: a reader without storage:manage sees the stored state and is offered neither a scan nor a deletion", async ({ page }) => {
  const fixture = await mountRegistration(page, { permissions: ["project:read", "storage:read"] });
  // Logs need `logs:read`, which this account lacks: the view is not listed.
  await expect(mainNavigation(page).getByRole("button", { name: en("project.logs"), exact: true })).toHaveCount(0);
  const panel = await openStorage(page);
  await expect(panel).toHaveAttribute("data-storage-panel", "unmeasured");
  await expect(panel).toContainText(en("storage.unmeasured"));
  for (const action of ["storage.measure", "storage.refresh", "storage.deleteNext"] as const) {
    await expect(panel.getByRole("button", { name: en(action), exact: true })).toHaveCount(0);
  }
  await settle();
  const reads = sent(fixture.system, "storage.read");
  expect(reads.length).toBeGreaterThan(0);
  for (const read of reads) expect(read).toMatchObject({ body: { registrationId: "web", worktreePaths: [WORKTREE] }, idempotencyKey: null });
  expect(fixture.system.calls.filter(call => !["storage.read", "capacity.read"].includes(call.operation))).toEqual([]);

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", worktreeSize)).toBeFocused();
  expectAccountTransport(fixture);
});

test("Account: without storage:read no size is asked for or shown, and a lost one leaves the page", async ({ page }) => {
  const fixture = await mountRegistration(page, {
    permissions: ["project:read", "storage:read", "storage:manage"], system: { storage: [storageMeasurement(WORKTREE, 5 * MIB)] },
  });
  const panel = await openStorage(page);
  await expect(panel).toHaveAttribute("data-storage-panel", "available");
  await expect(panel.getByRole("heading", { name: en("storage.largestDirectories"), exact: true, level: 3 })).toBeVisible();
  await page.keyboard.press("Escape");

  fixture.projects[0]!.permissions = ["project:read", "storage:manage"];
  await refreshList(page);
  await expect(page.getByRole("button", worktreeSize)).toHaveCount(0);
  const reads = sent(fixture.system, "storage.read").length;
  await emitChange(page, ["storage"], ["web"]);
  await settle();
  expect(sent(fixture.system, "storage.read")).toHaveLength(reads);
  expectAccountTransport(fixture);
});

test("Account: a requested scan is shown when it ends, and nothing polls for it", async ({ page }) => {
  const fixture = await mountRegistration(page, { account: { clock: true } });
  const panel = await openStorage(page);
  await panel.getByRole("button", { name: en("storage.measure"), exact: true }).click();
  await expect(shellNotice(page)).toContainText(en("storage.refreshQueued"));
  await expect(panel).toHaveAttribute("data-storage-panel", "pending");
  fixture.projects[0]!.registrations[0]!.system!.storage = [storageMeasurement(WORKTREE, 5 * MIB)];
  await emitChange(page, ["storage"], ["web"]);
  await expect(panel).toHaveAttribute("data-storage-panel", "available");
  await settle();
  const reads = sent(fixture.system, "storage.read").length;
  await page.clock.runFor(30_000);
  await settle();
  expect(sent(fixture.system, "storage.read")).toHaveLength(reads);
  expect(sent(fixture.system, "storage.refresh")).toHaveLength(1);
  expectAccountTransport(fixture);
});

test("Account: a cache deletion shows its refusal, and an uncertain one repeats with the same key", async ({ page }) => {
  const fixture = await mountRegistration(page, { system: { storage: [storageMeasurement(WORKTREE, 5 * MIB)] } });
  await openStorage(page);
  // The registration is remapped and the page has read that before the decision is repeated.
  await refusedThenUncertainDeletion(page, fixture.system, "web", async () => {
    fixture.projects[0]!.registrations[0]!.mappingVersion = 2;
    const read = page.waitForResponse(response => new URL(response.url()).pathname === "/api/operations/project.status");
    await emitChange(page, ["topology"], ["web"]);
    await read;
    await settle();
  });
  expectAccountTransport(fixture);
});

test("Account: logs are read when the view opens and when the server writes, and a refusal drops them", async ({ page }) => {
  const fixture = await mountRegistration(page, { registration: RUNNING, system: { logs: ["account log line"] } });
  expect(sent(fixture.system, "runtime_logs.read")).toEqual([]);
  await openView(page, "project.logs");
  const logs = page.locator('[data-log-console][data-project-id="web"]');
  await expect(logs.locator("[data-log-lines]")).toContainText("account log line");
  await settle();
  expect(sent(fixture.system, "runtime_logs.read")).toHaveLength(1);

  // The permission is lost after the page read it: the controller decides, and the old lines leave the page.
  fixture.projects[0]!.permissions = ["project:read"];
  await emitChange(page, ["logs"], ["web"]);
  await expect(logs.locator("[data-log-failure]")).toContainText(en("system.read.access"));
  await expect(page.getByText("account log line")).toHaveCount(0);
  // The next description leaves the view out and names what it needs.
  await refreshList(page);
  await expect(page.getByRole("main")).toContainText(en("shell.viewDenied", { view: en("project.logs"), permission: "logs:read" }));
  await expect(mainNavigation(page).getByRole("button", { name: en("project.logs"), exact: true })).toHaveCount(0);
  expect(sent(fixture.system, "runtime_logs.read")).toHaveLength(2);
  expectAccountTransport(fixture);
});

test("Account: open logs say that the event stream is lost, and its return reads what was written meanwhile", async ({ page }) => {
  const fixture = await mountRegistration(page, { account: { clock: true }, registration: RUNNING, system: { logs: ["first line"] } });
  await openView(page, "project.logs");
  const lines = page.locator("[data-log-lines]");
  await expect(lines).toContainText("first line");
  fixture.events.refusal = systemRefusal("unavailable", 503, "database_unavailable", null, "retry") as { status: number; json: unknown };
  await endStreams(page, true);
  const lost = page.locator('[data-refresh-failure="connectionLost"]');
  await expect(lost).toContainText(en("dashboard.connectionLost"));
  await expect(lines).toContainText("first line");
  fixture.projects[0]!.registrations[0]!.system!.logs = ["first line", "written without a stream"];
  fixture.events.refusal = null;
  await expect(async () => {
    await page.clock.runFor(30_000);
    await expect(lines).toContainText("written without a stream", { timeout: 500 });
  }).toPass();
  await expect(lost).toHaveCount(0);
  expectAccountTransport(fixture);
});

const EXPORT_MESSAGE = "fixture-export-message-7c1e";
const failedExport: WebExportStatus = {
  state: "failed", watcher: "watching", worktreePath: WORKTREE, current: null, currentStale: false, activeRunId: null, pendingRebuild: false, lastRunId: null, lastChangeAt: null,
  lastFailure: { code: "export_failed", message: EXPORT_MESSAGE, runId: null, at: "2026-01-01T11:31:00.000Z" },
};
const GODOT = { configuration: fixtureConfiguration({ launchPreset: "godot-web", executable: "", args: [] }) };

test("Account: Godot Web says which text a permission hides, and a rebuild under another session's claim is refused", async ({ page }) => {
  const fixture = await mountRegistration(page, {
    permissions: ["project:read", "config:read", "runtime:control"], system: { godotWeb: DEFAULT_GODOT_WEB_CONFIG, webExport: failedExport },
    registration: { ...GODOT, ...RUNNING, claim: "other", claimWorktreePath: WORKTREE },
  });
  const godot = card(page).locator("[data-web-export]");
  await expect(godot).toContainText(en("webExport.failure.export_failed"));
  await expect(godot).toContainText(en("webExport.messageHidden"));
  await expect(page.getByText(EXPORT_MESSAGE)).toHaveCount(0);

  await godot.getByRole("button", { name: en("webExport.rebuild"), exact: true }).click();
  await expect(godot.locator("[data-web-export-error]")).toContainText(en("registration.reason.claimHeld"));
  expect(sent(fixture.system, "godot_web.rebuild")).toMatchObject([{ body: { registrationId: "web", expectedMappingVersion: 1 }, idempotencyKey: expect.stringMatching(KEY) }]);

  // Granted, the next description reads the text; lost again, it leaves the page at once.
  fixture.projects[0]!.permissions = ["project:read", "config:read", "runtime:control", "logs:read"];
  await refreshList(page);
  await expect(godot).toContainText(EXPORT_MESSAGE);
  fixture.projects[0]!.permissions = ["project:read", "config:read"];
  await refreshList(page);
  await expect(godot).toContainText(en("webExport.messageHidden"));
  await expect(page.getByText(EXPORT_MESSAGE)).toHaveCount(0);
  await expect(godot.getByRole("button", { name: en("webExport.rebuild"), exact: true })).toHaveCount(0);
  expectAccountTransport(fixture);
});

test("Account: Configuration shows the Godot Web settings to config:read and changes them only with config:write", async ({ page }) => {
  const fixture = await mountRegistration(page, { permissions: ["project:read", "config:read"], system: { godotWeb: DEFAULT_GODOT_WEB_CONFIG }, registration: GODOT });
  await openView(page, "dashboard.navConfiguration");
  const section = page.locator("[data-godot-web-section]");
  await expect(section.getByLabel(en("godotWeb.presetName"), { exact: true })).toHaveValue("Web");
  await expect(section.locator('[data-configuration-denied="godot"]')).toBeVisible();
  await expect(section.getByRole("button", { name: en("godotWeb.disable"), exact: true })).toHaveCount(0);

  fixture.projects[0]!.permissions = ["project:read", "config:read", "config:write"];
  await refreshList(page);
  await section.getByRole("button", { name: en("godotWeb.disable"), exact: true }).click();
  await expect(shellNotice(page)).toContainText(en("godotWeb.disabled", { name: "web" }));
  expect(sent(fixture.system, "godot_web.configure")).toMatchObject([{ body: { registrationId: "web", expectedMappingVersion: 1, config: null }, idempotencyKey: expect.stringMatching(KEY) }]);
  expectAccountTransport(fixture);
});

test("Account: the System view shows the counts without installation permissions and asks for nothing else", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=system" });
  const capacity = page.locator("[data-system-capacity]");
  await expect(capacity.locator("[data-capacity-usage]")).toContainText(en("capacity.usage", { used: 0, limit: "∞" }));
  await expect(capacity).toContainText(en("capacity.readOnly"));
  await expect(capacity.getByRole("button", { name: en("common.save"), exact: true })).toHaveCount(0);
  await expect(page.locator("[data-system-mcp]")).toContainText(en("accountSystem.diagnosticsDenied"));
  // The queue is named, its limit is not offered, and backups are the installation's.
  await expect(page.locator("[data-test-queue-usage]")).toHaveText(en("tests.queueUsageAvailable", { running: 0, queued: 0, available: 1 }));
  await expect(page.getByRole("button", { name: en("tests.openSettings"), exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: en("backups.title"), exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: en("userBackups.title"), exact: true })).toHaveCount(0);
  await settle();
  expect([...new Set(fixture.system.calls.map(call => call.operation))]).toEqual(["capacity.read"]);
  expectAccountTransport(fixture);
});

test("Account: an administrator saves the server limit and reads the MCP diagnostics in the System view", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, installationPermissions: ADMIN_INSTALLATION_PERMISSIONS });
  fixture.system.diagnostics = mcpDiagnosticsFixture;
  await openView(page, "layout.system");
  await expect(page).toHaveURL(/\?view=system$/);
  const capacity = page.locator("[data-system-capacity]");
  await capacity.getByRole("switch", { name: en("capacity.enabled"), exact: true }).click();
  await capacity.getByLabel(en("capacity.limit"), { exact: true }).fill("4");
  await capacity.getByRole("button", { name: en("common.save"), exact: true }).click();
  await expect(shellNotice(page)).toContainText(en("capacity.saved"));
  await expect(capacity.locator("[data-capacity-usage]")).toContainText(en("capacity.usage", { used: 0, limit: 4 }));
  expect(sent(fixture.system, "capacity.set")).toMatchObject([{ body: { enabled: true, limit: 4 }, idempotencyKey: null }]);
  expect(sent(fixture.system, "capacity.read")).toEqual([]);
  const mcp = page.locator("[data-system-mcp]");
  await expect(mcp).toContainText("5 / 128");
  await mcp.getByRole("button", { name: en("accountSystem.mcpPhase"), exact: true }).click();
  await expect(mcp).toContainText("127.0.0.1:47831");
  expectAccountTransport(fixture);
});

test("Account: the size of a worktree, the logs, a failed export and the System view fit 320 px in Polish", async ({ page }) => {
  const fixture = await mountRegistration(page, {
    system: { storage: [storageMeasurement(WORKTREE, 5 * MIB)], logs: [`long ${"x".repeat(600)}`], godotWeb: DEFAULT_GODOT_WEB_CONFIG, webExport: failedExport },
    registration: { ...GODOT, ...RUNNING }, account: { installationPermissions: ADMIN_INSTALLATION_PERMISSIONS },
  });
  fixture.system.diagnostics = mcpDiagnosticsFixture;
  await selectLanguage(page);
  await page.setViewportSize({ width: 320, height: 800 });
  const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await expect(card(page).locator("[data-web-export]")).toContainText(EXPORT_MESSAGE);
  await fits();
  await openNarrowView(page, "dashboard.navResources", "pl");
  await page.getByRole("button", { name: translate("pl", "resourceView.detailsFor", { name: "web · main" }), exact: true }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.locator("[data-storage-panel]")).toContainText(translate("pl", "storage.stopBeforeDelete"));
  expect(await sheet.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await openNarrowView(page, "project.logs", "pl");
  await expect(page.locator("[data-log-lines]")).toContainText("long x");
  await fits();
  await openNarrowView(page, "layout.system", "pl");
  await expect(page.locator("[data-system-mcp]")).toContainText("5 / 128");
  await fits();
  expectAccountTransport(fixture);
});

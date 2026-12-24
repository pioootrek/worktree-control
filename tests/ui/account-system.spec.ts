import { expect, test, type Page } from "@playwright/test";
import { translate } from "../../src/i18n/messages";
import { DEFAULT_GODOT_WEB_CONFIG, type WebExportStatus } from "../../src/shared/contracts/godot-web";
import type { ProjectPermission } from "../../src/shared/contracts/operations";
import {
  ADMIN_INSTALLATION_PERMISSIONS, FIXTURE_PROJECT_ID, fixtureRegistration, mountAccount, type AccountFixture, type AccountFixtureOptions, type FixtureRegistration, type FixtureRegistrationSystem,
} from "./account-fixture";
import { emitChange, endStreams, openStreams } from "./dashboard-fixture";
import { mcpDiagnosticsFixture } from "./mcp-sessions-fixture";
import { storageMeasurement, systemRefusal } from "./system-fixture";
import { en, KEY, MIB, WORKTREE, settle, sent, refusedThenUncertainDeletion } from "./system-support";

// Account dashboard ----------------------------------------------------------

const registration = (page: Page) => page.locator('[data-project-detail] [data-project-registration="web"]');
const toggle = (page: Page, section: string) => registration(page).locator(`[data-system-toggle="${section}"]`);
const section = (page: Page, name: string) => registration(page).locator(`[data-system-section="${name}"]`);

async function mountRegistration(page: Page, options: {
  permissions?: ProjectPermission[]; system?: Partial<FixtureRegistrationSystem>; registration?: Partial<FixtureRegistration>; account?: AccountFixtureOptions;
} = {}) {
  const fixture = await mountAccount(page, {
    preAuthenticated: true, ...options.account,
    projects: [{
      projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", ...(options.permissions ? { permissions: options.permissions } : {}),
      registrations: [fixtureRegistration("web", { system: { storage: [], logs: [], godotWeb: null, ...options.system }, ...options.registration })],
    }],
  });
  await page.locator("[data-account-controls-toggle]").click();
  await expect(registration(page).locator("[data-registration-system]")).toBeVisible();
  return fixture;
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
  // Logs need `logs:read`, which this account lacks: the section is not offered.
  await expect(toggle(page, "logs")).toHaveCount(0);
  await expect(toggle(page, "storage")).toHaveAttribute("aria-expanded", "false");
  await settle();
  expect(fixture.system.calls).toEqual([]);

  await toggle(page, "storage").click();
  const storage = section(page, "storage");
  await expect(storage.locator("[data-storage-panel]")).toHaveAttribute("data-storage-panel", "unmeasured");
  await expect(storage).toContainText(en("storage.unmeasured"));
  await expect(storage.locator("[data-storage-read-only]")).toHaveText(en("accountSystem.storageReadOnly"));
  await expect(storage.getByRole("button", { name: en("storage.measure"), exact: true })).toHaveCount(0);
  await expect(storage.getByRole("button", { name: en("storage.deleteNext"), exact: true })).toHaveCount(0);
  await settle();
  expect(fixture.system.calls).toMatchObject([{ operation: "storage.read", body: { registrationId: "web", worktreePaths: [WORKTREE] }, idempotencyKey: null }]);

  // Closing the section drops what it read, and the focus stays on its button.
  await toggle(page, "storage").focus();
  await page.keyboard.press("Enter");
  await expect(storage).toHaveCount(0);
  await expect(toggle(page, "storage")).toBeFocused();
  expectAccountTransport(fixture);
});

test("Account: a lost storage:read hides the measurement while storage:manage keeps the section", async ({ page }) => {
  const fixture = await mountRegistration(page, {
    permissions: ["project:read", "storage:read", "storage:manage"], system: { storage: [storageMeasurement(WORKTREE, 5 * MIB)] },
  });
  await toggle(page, "storage").click();
  const storage = section(page, "storage");
  await expect(storage.locator("[data-storage-panel]")).toHaveAttribute("data-storage-panel", "available");
  await expect(storage.getByRole("heading", { name: en("storage.largestDirectories"), exact: true, level: 5 })).toBeVisible();

  fixture.projects[0]!.permissions = ["project:read", "storage:manage"];
  // The projects' own button; the storage section has one of the same name.
  await page.getByRole("button", { name: en("accountProjects.refresh"), exact: true }).and(page.locator(":not([data-system-refresh])")).click();
  await expect(storage.locator("[data-storage-unreadable]")).toBeVisible();
  await expect(storage.locator("[data-storage-panel]")).toHaveAttribute("data-storage-panel", "unread");
  await expect(storage.getByRole("heading", { name: en("storage.largestDirectories"), exact: true })).toHaveCount(0);
  expectAccountTransport(fixture);
});

test("Account: a requested scan is followed until it ends, then nothing polls", async ({ page }) => {
  const fixture = await mountRegistration(page, { account: { clock: true } });
  await toggle(page, "storage").click();
  const panel = section(page, "storage").locator("[data-storage-panel]");
  await panel.getByRole("button", { name: en("storage.measure"), exact: true }).click();
  await expect(registration(page).locator("[data-system-notice]")).toHaveText(en("storage.refreshQueued"));
  await expect(panel).toHaveAttribute("data-storage-panel", "pending");
  fixture.projects[0]!.registrations[0]!.system!.storage = [storageMeasurement(WORKTREE, 5 * MIB)];
  await page.clock.runFor(3_000);
  await expect(panel).toHaveAttribute("data-storage-panel", "available");
  const reads = sent(fixture.system, "storage.read").length;
  await page.clock.runFor(30_000);
  await settle();
  expect(sent(fixture.system, "storage.read")).toHaveLength(reads);
  expect(sent(fixture.system, "storage.refresh")).toHaveLength(1);
  expectAccountTransport(fixture);
});

test("Account: a cache deletion shows its refusal, and an uncertain one repeats with the same key", async ({ page }) => {
  const fixture = await mountRegistration(page, { account: { clock: true }, system: { storage: [storageMeasurement(WORKTREE, 5 * MIB)] } });
  await toggle(page, "storage").click();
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

test("Account: logs are read when opened and on request, and a refusal drops them", async ({ page }) => {
  const fixture = await mountRegistration(page, { system: { logs: ["account log line"] } });
  await settle();
  expect(fixture.system.calls).toEqual([]);
  await toggle(page, "logs").click();
  const logs = section(page, "logs");
  await expect(logs.locator("[data-log-lines]")).toContainText("account log line");
  await settle();
  expect(sent(fixture.system, "runtime_logs.read")).toHaveLength(1);

  // The permission is lost after the page read it: the controller decides, and the old lines leave the page.
  fixture.projects[0]!.permissions = ["project:read"];
  await logs.locator("[data-system-refresh]").click();
  await expect(logs.locator("[data-log-failure]")).toContainText(en("system.read.access"));
  await expect(page.getByText("account log line")).toHaveCount(0);
  expectAccountTransport(fixture);
});

test("Account: open logs keep following the server while the event stream is lost", async ({ page }) => {
  const fixture = await mountRegistration(page, { account: { clock: true }, system: { logs: ["first line"] } });
  await toggle(page, "logs").click();
  const lines = section(page, "logs").locator("[data-log-lines]");
  await expect(lines).toContainText("first line");
  fixture.events.refusal = systemRefusal("unavailable", 503, "database_unavailable", null, "retry") as { status: number; json: unknown };
  await endStreams(page, true);
  expect(await openStreams(page)).toBe(0);
  fixture.projects[0]!.registrations[0]!.system!.logs = ["first line", "written without a stream"];
  await page.clock.runFor(30_000);
  await expect(lines).toContainText("written without a stream");
  expectAccountTransport(fixture);
});

const EXPORT_MESSAGE = "fixture-export-message-7c1e";
const failedExport: WebExportStatus = {
  state: "failed", watcher: "watching", worktreePath: WORKTREE, current: null, currentStale: false, activeRunId: null, pendingRebuild: false, lastRunId: null, lastChangeAt: null,
  lastFailure: { code: "export_failed", message: EXPORT_MESSAGE, runId: null, at: "2026-01-01T11:31:00.000Z" },
};

test("Account: Godot Web says which fields a permission hides, and a rebuild under another session's claim is refused", async ({ page }) => {
  const fixture = await mountRegistration(page, {
    permissions: ["project:read", "runtime:control"], system: { godotWeb: DEFAULT_GODOT_WEB_CONFIG, webExport: failedExport },
    registration: { phase: "running", startedAt: "2026-01-01T11:00:00.000Z", claim: "other", claimWorktreePath: WORKTREE },
  });
  await toggle(page, "godot").click();
  const godot = section(page, "godot");
  await expect(godot.locator('[data-godot-config="hidden"]')).toHaveText(en("accountSystem.godotConfigHidden"));
  await expect(godot).toContainText(en("webExport.failure.export_failed"));
  await expect(godot).toContainText(en("webExport.messageHidden"));
  await expect(page.getByText(EXPORT_MESSAGE)).toHaveCount(0);
  await expect(godot.getByRole("button", { name: en("godotWeb.settings"), exact: true })).toHaveCount(0);

  await godot.getByRole("button", { name: en("webExport.rebuild"), exact: true }).click();
  await expect(godot.locator("[data-web-export-error]")).toContainText(en("registration.reason.claimHeld"));
  expect(sent(fixture.system, "godot_web.rebuild")).toMatchObject([{ body: { registrationId: "web", expectedMappingVersion: 1 }, idempotencyKey: expect.stringMatching(KEY) }]);

  // Both permissions granted: the next read releases both fields.
  fixture.projects[0]!.permissions = ["project:read", "runtime:control", "logs:read", "config:read"];
  await godot.locator("[data-system-refresh]").click();
  await expect(godot.locator('[data-godot-config="shown"]')).toContainText("Web · godot");
  await expect(godot).toContainText(EXPORT_MESSAGE);
  expectAccountTransport(fixture);
});

test("Account: a configuration written without config:read warns that it replaces what it cannot show", async ({ page }) => {
  const fixture = await mountRegistration(page, { permissions: ["project:read", "config:write"], system: { godotWeb: DEFAULT_GODOT_WEB_CONFIG } });
  await toggle(page, "godot").click();
  const settings = section(page, "godot").getByRole("button", { name: en("godotWeb.settings"), exact: true });
  await settings.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator("[data-godot-config-hidden]")).toHaveText(en("godotWeb.configHidden"));
  await page.keyboard.press("Escape");
  await expect(settings).toBeFocused();
  await settings.click();
  await dialog.getByRole("button", { name: en("godotWeb.disable"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(section(page, "godot").locator("[data-godot-not-configured]")).toBeVisible();
  expect(sent(fixture.system, "godot_web.configure")).toMatchObject([{ body: { registrationId: "web", expectedMappingVersion: 1, config: null }, idempotencyKey: expect.stringMatching(KEY) }]);
  expectAccountTransport(fixture);
});

test("Account: the System tab shows the counts without installation permissions and asks for nothing else", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=system" });
  const capacity = page.locator("[data-account-capacity]");
  await expect(capacity.locator("[data-capacity-usage]")).toContainText(en("capacity.usage", { used: 0, limit: "∞" }));
  await expect(capacity).toContainText(en("capacity.readOnly"));
  await expect(capacity.getByRole("button", { name: en("common.save"), exact: true })).toHaveCount(0);
  await expect(page.locator("[data-diagnostics-denied]")).toHaveText(en("accountSystem.diagnosticsDenied"));
  await settle();
  expect(fixture.system.calls.map(call => call.operation)).toEqual(["capacity.read"]);
  expectAccountTransport(fixture);
});

test("Account: an administrator saves the server limit and reads the MCP diagnostics on the System tab", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, installationPermissions: ADMIN_INSTALLATION_PERMISSIONS });
  fixture.system.diagnostics = mcpDiagnosticsFixture;
  await page.getByRole("tab", { name: en("account.tab.system"), exact: true }).click();
  await expect(page).toHaveURL(/\?view=system$/);
  const capacity = page.locator("[data-account-capacity]");
  await capacity.getByRole("switch", { name: en("capacity.enabled"), exact: true }).click();
  await capacity.getByLabel(en("capacity.limit"), { exact: true }).fill("4");
  await capacity.getByRole("button", { name: en("common.save"), exact: true }).click();
  await expect(capacity.locator("[data-system-notice]")).toHaveText(en("capacity.saved"));
  await expect(capacity.locator("[data-capacity-usage]")).toContainText(en("capacity.usage", { used: 0, limit: 4 }));
  expect(sent(fixture.system, "capacity.set")).toMatchObject([{ body: { enabled: true, limit: 4 }, idempotencyKey: null }]);
  expect(sent(fixture.system, "capacity.read")).toEqual([]);
  await expect(page.locator("[data-account-diagnostics]")).toContainText("5 / 128");
  await expect(page.locator("[data-account-diagnostics]")).toContainText("127.0.0.1:47831");
  expectAccountTransport(fixture);
});

test("Account: the open system sections and the System tab fit 320 px in Polish", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const fixture = await mountRegistration(page, {
    system: { storage: [storageMeasurement(WORKTREE, 5 * MIB)], logs: [`long ${"x".repeat(600)}`], godotWeb: DEFAULT_GODOT_WEB_CONFIG, webExport: failedExport },
    registration: { phase: "running", startedAt: "2026-01-01T11:00:00.000Z" }, account: { installationPermissions: ADMIN_INSTALLATION_PERMISSIONS },
  });
  fixture.system.diagnostics = mcpDiagnosticsFixture;
  await page.getByRole("button", { name: en("language.label") }).click();
  for (const name of ["storage", "logs", "godot"]) {
    await toggle(page, name).click();
    await expect(section(page, name)).toBeVisible();
  }
  await expect(section(page, "storage")).toContainText(translate("pl", "storage.stopBeforeDelete"));
  await expect(section(page, "logs").locator("[data-log-lines]")).toContainText("long x");
  await expect(section(page, "godot")).toContainText(EXPORT_MESSAGE);
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(await overflow()).toBeLessThanOrEqual(0);
  await page.getByRole("tab", { name: translate("pl", "account.tab.system"), exact: true }).click();
  await expect(page.locator("[data-account-diagnostics]")).toContainText("5 / 128");
  expect(await overflow()).toBeLessThanOrEqual(0);
  expectAccountTransport(fixture);
});

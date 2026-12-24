import { expect, test, type Page } from "@playwright/test";
import { translate } from "../../src/i18n/messages";
import {
  dashboardFixture, emitChange, FIXTURE_INSTALLATION_TOKEN, fixtureClaimId, mountDashboard, openStreams, quiet, type FixtureOperationCall, type FixtureRegistry,
} from "./dashboard-fixture";
import { selectLanguage } from "./shell-actions";
import { KEY, lifecycleCalls, settle } from "./dashboard-support";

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
  await quiet(page);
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
  snapshot.runtime.failure = { code: "startup_timeout" };
  await mountDashboard(page, data);

  const card = page.locator('[data-project-id="web"]');
  await expect(card.getByText("Failed", { exact: true })).toHaveCount(1);
  await expect(card.getByText("Running", { exact: true })).toHaveCount(0);
  await expect(card.getByText("No server is running", { exact: true })).toBeVisible();
});

for (const [reads, kinds] of [["registry", ["topology", "controller"]], ["installation", ["controller"]]] as const) {
  test(`a refresh of the ${reads} reads preserves an operation error through connection recovery`, async ({ page }) => {
    const data = dashboardFixture();
    const { errors } = await mountDashboard(page, data);
    await expect(page.locator('[data-project-id="web"]').getByText("Fixture Web", { exact: true })).toBeVisible();
    await expect.poll(() => openStreams(page)).toBe(1);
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

    let failing = false;
    await page.route(`**/api/operations/${reads === "registry" ? "project.list" : "capacity.detail_read"}`, route => {
      if (!failing) return route.fallback();
      return reads === "registry" ? route.abort("failed") : route.fulfill({ status: 503, json: { error: rawRefreshFailure } });
    });
    const refresh = (limit: number) => {
      Object.assign(data.capacity, { enabled: true, limit, available: limit });
      return emitChange(page, [...kinds]);
    };
    const expectCapacity = async (usage: string) => {
      await page.getByRole("button", { name: "System", exact: true }).click();
      await expect(page.getByRole("menuitem").filter({ hasText: "Open server capacity" })).toContainText(usage);
      await page.keyboard.press("Escape");
    };
    await refresh(3);
    // The capacity change confirms that React applied the refresh response.
    await expectCapacity("0/3");
    await expect(operationError).toBeVisible();

    failing = true;
    await refresh(3);
    const refreshError = page.locator('[data-refresh-failure="stale"]');
    await expect(refreshError).toContainText(translate("en", "dashboard.refresh.stale"));
    await expect(refreshError).not.toContainText(rawRefreshFailure);
    failing = false;
    await refresh(4);
    await expectCapacity("0/4");
    await expect(refreshError).toBeHidden();
    await expect(operationError).toBeVisible();

    await page.unroute(operationPath);
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect(operationError).toBeHidden();
    expect(errors).toEqual([]);
  });
}

for (const state of ["partial", "unavailable"] as const) {
  test(`a ${state} worktree discovery remains a warning`, async ({ page }) => {
    const data = dashboardFixture();
    if (state === "partial") data.projects[0].worktrees[0].dirty = null;
    else data.projects[0].discoveryFails = true;
    await mountDashboard(page, data);
    const warning = page.locator(`[data-discovery="${state}"]`);
    await expect(warning).toContainText(translate("en", `discovery.${state}`));
    await expect(warning).toContainText(state === "partial" ? /Last successful read:/ : translate("en", "discovery.noRead"));
    await expect(page.locator("[data-worktree-row]")).toHaveCount(state === "partial" ? 1 : 0);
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

for (const aggregate of [false, true]) {
  test(`server failure logs open the exact project and worktree from ${aggregate ? "all projects" : "one project"}`, async ({ page }) => {
    const width = aggregate ? 390 : 1440;
    await page.setViewportSize({ width, height: 844 });
    const data = dashboardFixture();
    const api = structuredClone(data.projects[0]);
    api.project.id = "api";
    api.project.name = "Fixture API";
    api.project.selectedWorktreePath = "/fixture/api";
    api.worktrees = [{ ...api.worktrees[0], path: "/fixture/api", branch: "failed-main" },
      { ...api.worktrees[0], path: "/fixture/api-other", branch: "healthy-other" }];
    const failureLog = aggregate ? "api served requests, then exited with code 7" : "api startup exit 7";
    api.runtime = { ...api.runtime, phase: "failed", worktreePath: "/fixture/api",
      startedAt: aggregate ? "2026-01-01T12:00:00.000Z" : null,
      failure: aggregate ? { code: "process_exit" } : null, logs: [failureLog] };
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

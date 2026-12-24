import { expect, test, type Page } from "@playwright/test";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import { mountAccount, rolePermissions, type AccountFixture } from "./account-fixture";
import { fixtureRunId, fixtureRunTime, isTestRunMutation, testRunFixture, type FixtureTestRun } from "./test-run-fixture";
import { emitChange, quiet } from "./event-fixture";
import { en, KEY, openNarrowView, settle, PRESETS, configuredProjects, literalShown } from "./account-projects-support";
import { mainNavigation, openView, selectLanguage, shellNotice } from "./shell-actions";

// ---------------------------------------------------------------------------
// The Tests and Test analysis views of an account (D3-7): the `test_run.*` operations under the cookie and the tab's
// binding. Nothing is read before Tests opens; presets are discovered only for the open run form. A run's output
// is read on request, and by itself once when the sheet of a run that did not pass opens. The session that enqueued a run alone may cancel it. What is offered follows the
// permissions `session.describe` lists for the project.
// ---------------------------------------------------------------------------

const screen = (page: Page) => page.locator("[data-tests-dashboard]");
const run = (page: Page, runId: string) => screen(page).locator(`[data-test-result="${runId}"]`);
/** The runs of the shared queue belong to no registration: its read is not one of the account's test runs. */
const ofRuns = (fixture: AccountFixture) => fixture.testRunCalls.filter(call => call.operation !== "test_queue.read");
const runOps = (fixture: AccountFixture) => ofRuns(fixture).map(call => call.operation);
const runWrites = (fixture: AccountFixture) => fixture.testRunCalls.filter(call => isTestRunMutation(call.operation)).map(call => [call.operation, call.body] as const);
const details = { name: en("testView.detailsFor", { name: "test", branch: "main" }), exact: true };
const cancel = { name: en("tests.cancelFor", { name: "test", branch: "main" }), exact: true };
const RUNNING: Partial<FixtureTestRun> = { phase: "running", processOutcome: null, finishedAt: null, exitCode: null, attribution: "pending", sourceReasonCodes: [] };
const OUTPUT = "fixture-output-5b2d";

const openTests = (page: Page) => openView(page, "dashboard.navTests");
async function openRunForm(page: Page) {
  await screen(page).getByRole("button", { name: en("tests.run"), exact: true }).click();
  const form = page.getByRole("dialog", { name: en("tests.run"), exact: true });
  await expect(form.getByRole("button", { name: en("tests.run"), exact: true })).toBeEnabled();
  return form;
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

test("Tests: no run is read until the view opens; a run is queued with one key and cancelled, and a passed run's output is read only on request", async ({ page }) => {
  const earlier = testRunFixture({ runId: fixtureRunId(1), logs: [OUTPUT] });
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [earlier] }) });
  expect(ofRuns(fixture)).toEqual([]);

  await openTests(page);
  await expect(run(page, earlier.runId)).toContainText(en("testPhase.passed"));
  await settle();
  expect(runOps(fixture)).toEqual(["test_run.history_list"]);

  // The detail reads the status; the output waits for its own request.
  await run(page, earlier.runId).getByRole("button", details).click();
  const detail = page.getByRole("dialog");
  await expect(detail.locator("[data-test-run-status]")).toBeVisible();
  await settle();
  expect(runOps(fixture)).toEqual(["test_run.history_list", "test_run.read"]);
  expect(await literalShown(page, OUTPUT)).toBe(false);
  await detail.getByRole("button", { name: en("tests.output.load"), exact: true }).click();
  await expect(detail.locator("[data-test-output]")).toContainText(OUTPUT);
  expect(runOps(fixture).slice(2)).toEqual(["test_run.logs"]);
  await page.keyboard.press("Escape");
  await expect(detail).toHaveCount(0);
  await expect(run(page, earlier.runId).getByRole("button", details)).toBeFocused();

  // Presets are discovered for the open form; the enqueue carries the mapping version and no reservation.
  const discoveries = () => fixture.configurationCalls.filter(call => call.operation === "test_preset.list").length;
  expect(discoveries()).toBe(0);
  const form = await openRunForm(page);
  expect(discoveries()).toBe(1);
  await form.getByRole("button", { name: en("tests.run"), exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(shellNotice(page)).toContainText(en("tests.queuedNotice"));
  const queued = fixtureRunId(101);
  await expect(run(page, queued)).toContainText(en("testPhase.queued"));
  expect(runWrites(fixture)).toEqual([
    ["test_run.enqueue", { registrationId: "web", worktreePath: "/fixture/web", presetId: "node:test", expectedMappingVersion: 1 }],
  ]);

  // This tab enqueued it, so this tab may cancel it.
  await run(page, queued).getByRole("button", cancel).click();
  await expect(shellNotice(page)).toContainText(en("tests.cancelRequested"));
  await expect(run(page, queued)).toHaveCount(0);
  await screen(page).getByRole("tab", { name: en("testView.history"), exact: true }).click();
  await expect(run(page, queued)).toContainText(en("testPhase.cancelled"));
  expect(runWrites(fixture)[1]).toEqual(["test_run.cancel", { runId: queued }]);
  // A test run claims nothing and starts no server.
  expect(fixture.lifecycleCalls).toEqual([]);
  expectTestRunTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Tests: another session's run refuses cancellation and another session's claim refuses a run, both in fixed localized text", async ({ page }) => {
  const foreign = testRunFixture({ runId: fixtureRunId(2), ...RUNNING });
  const fixture = await mountAccount(page, {
    preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, {
      testRuns: [foreign], claim: "other", claimWorktreePath: "/fixture/web", claimHolder: { kind: "agent", accountId: null },
    }),
  });
  await openTests(page);
  await run(page, foreign.runId).getByRole("button", cancel).click();
  await expect(page.getByRole("alert").filter({ hasText: en("dashboard.operationError") })).toContainText(en("tests.reason.notOriginatingSession"));
  await expect(run(page, foreign.runId)).toContainText(en("testPhase.running"));

  const form = await openRunForm(page);
  await form.getByRole("button", { name: en("tests.run"), exact: true }).click();
  const refusal = form.locator("[data-test-panel-error]");
  await expect(refusal).toContainText(en("registration.reason.claimHeld"));
  await expect(refusal).not.toContainText("claim_held");
  expect(runWrites(fixture).map(([operation]) => operation)).toEqual(["test_run.cancel", "test_run.enqueue"]);
  expect(fixture.projects[0]!.registrations[0]!.testRuns).toHaveLength(1);
  expectTestRunTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

for (const [role, administer] of [["operator", false], ["maintainer", true]] as const) {
  test(`Tests: the administrative stop of a running run is offered ${administer ? "with" : "only with"} runtime:administer (${role})`, async ({ page }) => {
    const running = testRunFixture({ runId: fixtureRunId(3), ...RUNNING });
    const fixture = await mountAccount(page, {
      preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [running] }, rolePermissions(role)),
    });
    await openTests(page);
    await run(page, running.runId).getByRole("button", details).click();
    const detail = page.locator("[data-test-run-live]");
    await expect(detail.locator("[data-test-run-status]")).toContainText(en("testPhase.running"));
    // The ordinary cancellation stays offered either way; the controller decides whose run it is.
    await expect(detail.getByRole("button", { name: en("tests.cancel"), exact: true })).toBeVisible();
    await expect(detail.getByRole("button", { name: en("tests.adminStop.action"), exact: true })).toHaveCount(administer ? 1 : 0);
    await expect(detail).toContainText(en("tests.cancelHint"));
    if (!administer) await expect(detail).not.toContainText(en("tests.adminStop.hint"));
    expect(runOps(fixture)).not.toContain("test_run.admin_stop");
    expect(fixture.errors).toEqual([]);
  });
}

test("Tests: a reader sees runs but is offered no way to start, repeat or cancel one", async ({ page }) => {
  const [finished, running] = [testRunFixture({ runId: fixtureRunId(1) }), testRunFixture({ runId: fixtureRunId(2), ...RUNNING })];
  const fixture = await mountAccount(page, {
    preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [finished, running] }, rolePermissions("reader")),
  });
  await openTests(page);
  await expect(run(page, running.runId)).toBeVisible();
  await expect(run(page, running.runId).getByRole("button", cancel)).toHaveCount(0);
  await expect(screen(page).getByRole("button", { name: en("tests.run"), exact: true })).toHaveCount(0);
  await run(page, finished.runId).getByRole("button", details).click();
  const detail = page.getByRole("dialog");
  await expect(detail.locator("[data-test-run-status]")).toBeVisible();
  await expect(detail.getByRole("button", { name: en("tests.output.load"), exact: true })).toBeVisible();
  await expect(detail.getByRole("button", { name: en("tests.runAgain"), exact: true })).toHaveCount(0);
  expect(runOps(fixture)).toEqual(["test_run.history_list", "test_run.read"]);
  expect(fixture.errors).toEqual([]);
});

test("Tests: with tests:read alone an active run offers no Cancel, no output is read, and the sheet names the missing logs:read", async ({ page }) => {
  const running = testRunFixture({ runId: fixtureRunId(1), logs: [OUTPUT], ...RUNNING });
  // The end of a failed run's output is read by the list itself, but only with `logs:read`.
  const failed = testRunFixture({ runId: fixtureRunId(2), logs: [OUTPUT], queuedAt: fixtureRunTime(-60_000), phase: "failed", processOutcome: "failed", exitCode: 1 });
  const fixture = await mountAccount(page, {
    preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [running, failed] }, ["project:read", "tests:read"]),
  });
  await openTests(page);
  await expect(run(page, failed.runId)).toContainText(en("testPhase.failed"));
  await expect(screen(page).locator("[data-test-excerpt]")).toHaveCount(0);
  await expect(run(page, running.runId).getByRole("button", cancel)).toHaveCount(0);
  await run(page, running.runId).getByRole("button", details).click();
  const detail = page.getByRole("dialog");
  await expect(detail.locator("[data-test-run-status]")).toContainText(en("testPhase.running"));
  for (const action of ["tests.cancel", "tests.adminStop.action", "tests.runAgain", "tests.output.load"] as const) {
    await expect(detail.getByRole("button", { name: en(action), exact: true })).toHaveCount(0);
  }
  await expect(detail).not.toContainText(en("tests.cancelHint"));
  await expect(detail).toContainText(en("tests.output.denied", { permission: "logs:read" }));
  await settle();
  expect(runOps(fixture)).toEqual(["test_run.history_list", "test_run.read"]);
  expect(await literalShown(page, OUTPUT)).toBe(false);
  expect(fixture.errors).toEqual([]);
});

for (const [view, label] of [["tests", "dashboard.navTests"], ["analysis", "dashboard.navAnalysis"]] as const) {
  test(`Tests: without tests:read the ${view} view is not listed, its address names the permission, and nothing is read`, async ({ page }) => {
    const fixture = await mountAccount(page, {
      preAuthenticated: true, search: `?view=${view}`, projects: configuredProjects({}, { testRuns: [testRunFixture()] }, ["project:read", "claims:manage", "runtime:control"]),
    });
    await expect(page.getByRole("main")).toContainText(en("shell.viewDenied", { view: en(label), permission: "tests:read" }));
    await expect(mainNavigation(page).getByRole("button", { name: en("dashboard.navWorktrees"), exact: true })).toBeVisible();
    await expect(mainNavigation(page).getByRole("button", { name: en(label), exact: true })).toHaveCount(0);
    await settle();
    expect(ofRuns(fixture)).toEqual([]);
    expect(fixture.errors).toEqual([]);
  });
}

test("Tests: a failed run's output is read once as its sheet opens, goes with logs:read, and is read once more when the right returns", async ({ page }) => {
  const failed = testRunFixture({ runId: fixtureRunId(1), logs: [OUTPUT], phase: "failed", processOutcome: "failed", exitCode: 1 });
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [failed] }, rolePermissions("operator")) });
  // The list reads the last 80 lines of a failed result for itself; the sheet asks for 200.
  const reads = () => ofRuns(fixture).filter(call => call.operation === "test_run.logs" && (call.body as { limit: number }).limit === 200).length;
  await openTests(page);
  await run(page, failed.runId).getByRole("button", details).click();
  const detail = page.getByRole("dialog");
  const output = detail.locator("[data-test-output]");
  await expect(output).toContainText(OUTPUT);
  await emitChange(page, ["tests"], ["web"]);
  await quiet(page);
  expect(reads()).toBe(1);

  fixture.projects[0]!.permissions = rolePermissions("operator").filter(permission => permission !== "logs:read");
  await emitChange(page, ["metadata"], ["web"]);
  await expect(detail).toContainText(en("tests.output.denied", { permission: "logs:read" }));
  await expect(output).toHaveCount(0);
  await expect.poll(() => literalShown(page, OUTPUT)).toBe(false);
  await quiet(page);
  expect(reads()).toBe(1);

  fixture.projects[0]!.permissions = rolePermissions("operator");
  await emitChange(page, ["metadata"], ["web"]);
  await expect(output).toContainText(OUTPUT);
  await quiet(page);
  expect(reads()).toBe(2);
  expectTestRunTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Tests: an output that answers after logs:read is gone is not shown, and is not kept for its return", async ({ page }) => {
  const failed = testRunFixture({ runId: fixtureRunId(1), logs: [OUTPUT], phase: "failed", processOutcome: "failed", exitCode: 1 });
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [failed] }, rolePermissions("operator")) });
  const LOGS = "/api/operations/test_run.logs";
  const reads = () => ofRuns(fixture).filter(call => call.operation === "test_run.logs" && (call.body as { limit: number }).limit === 200).length;
  await openTests(page);
  // The list's own excerpt first, so that only the sheet's read is held.
  await expect(run(page, failed.runId)).toContainText(OUTPUT);
  fixture.holds.add(LOGS);
  await run(page, failed.runId).getByRole("button", details).click();
  const detail = page.getByRole("dialog");
  await expect.poll(reads).toBe(1);

  fixture.projects[0]!.permissions = rolePermissions("operator").filter(permission => permission !== "logs:read");
  await emitChange(page, ["metadata"], ["web"]);
  await expect(detail).toContainText(en("tests.output.denied", { permission: "logs:read" }));
  fixture.holds.delete(LOGS);
  await fixture.releaseHeld(LOGS);
  await quiet(page);
  await expect(detail.locator("[data-test-output]")).toHaveCount(0);
  expect(await literalShown(page, OUTPUT)).toBe(false);

  fixture.projects[0]!.permissions = rolePermissions("operator");
  await emitChange(page, ["metadata"], ["web"]);
  await expect(detail.locator("[data-test-output]")).toContainText(OUTPUT);
  expect(reads()).toBe(2);
  expect(fixture.errors).toEqual([]);
});

test("Tests: a refusal of access closes the run's detail, drops the runs and the output, and the focus returns to the view", async ({ page }) => {
  const listed = testRunFixture({ runId: fixtureRunId(1), logs: [OUTPUT] });
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [listed] }) });
  await openTests(page);
  await run(page, listed.runId).getByRole("button", details).click();
  const detail = page.getByRole("dialog");
  await detail.getByRole("button", { name: en("tests.output.load"), exact: true }).click();
  await expect(detail.locator("[data-test-output]")).toContainText(OUTPUT);

  // The account loses tests:read: the run's next read is refused, so is the list read it asks for.
  fixture.projects[0]!.permissions = ["project:read"];
  await detail.getByRole("button", { name: en("tests.status.refresh"), exact: true }).click();
  await expect(detail).toHaveCount(0);
  await expect(screen(page).locator("[data-test-runs-unread]")).toContainText(en("tests.read.access"));
  await expect(run(page, listed.runId)).toHaveCount(0);
  expect(await literalShown(page, OUTPUT)).toBe(false);
  await expect(screen(page)).toBeFocused();
  expect(runOps(fixture).slice(-2)).toEqual(["test_run.read", "test_run.history_list"]);

  // The runs come back with the right; the detail that closed with them stays closed and reads nothing.
  fixture.projects[0]!.permissions = rolePermissions("maintainer");
  await screen(page).locator("[data-test-runs-unread]").getByRole("button").click();
  await expect(run(page, listed.runId)).toBeVisible();
  await quiet(page);
  await expect(detail).toHaveCount(0);
  expect(runOps(fixture).at(-1)).toBe("test_run.history_list");
  expect(fixture.errors).toEqual([]);
});

test("Tests: a refusal of access empties the analysis and its comparison", async ({ page }) => {
  const runs = [1, 2].map(n => testRunFixture({ runId: fixtureRunId(n), queuedAt: fixtureRunTime(-n * 60_000) }));
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: runs }) });
  await openView(page, "dashboard.navAnalysis");
  const analysis = page.locator("[data-analysis-dashboard]");
  await expect(analysis.locator("[data-analysis-run]")).toHaveCount(2);
  for (const index of [0, 1]) await analysis.locator("[data-analysis-run]").nth(index).getByRole("checkbox").check();
  await analysis.getByRole("button", { name: en("analysis.compare.action"), exact: true }).click();
  await expect(analysis.locator("[data-analysis-comparison]")).toBeVisible();

  fixture.projects[0]!.permissions = ["project:read"];
  await analysis.getByRole("button", { name: en("analysis.refresh"), exact: true }).click();
  await expect(analysis).toContainText(en("analysis.error.forbidden"));
  await expect(analysis.locator("[data-analysis-run]")).toHaveCount(0);
  await expect(analysis.locator("[data-analysis-comparison]")).toHaveCount(0);
  await expect(analysis.locator("[data-analysis-kpis]")).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("Tests: a run that is still active behind a full page of newer runs stays listed and can be cancelled", async ({ page }) => {
  const old = testRunFixture({ runId: fixtureRunId(900), queuedAt: fixtureRunTime(-600_000), phase: "queued", startedAt: null, finishedAt: null, processOutcome: null, attribution: "pending", exitCode: null });
  const newer = Array.from({ length: 51 }, (_, index) => testRunFixture({ runId: fixtureRunId(index + 1), queuedAt: fixtureRunTime(-index * 1_000) }));
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [...newer, old] }) });
  await openTests(page);
  await expect(run(page, old.runId)).toContainText(en("testPhase.queued"));
  await expect(screen(page)).toContainText(en("testView.windowTruncated"));
  // The newest 50 and the active one; the 51st newer run is left to the analysis.
  await screen(page).getByRole("tab", { name: en("testView.history"), exact: true }).click();
  await expect(screen(page)).toContainText(en("testView.results", { from: 1, to: 10, count: 51 }));
  await screen(page).locator("[data-tests-active]").getByRole("button", cancel).click();
  await expect.poll(() => runWrites(fixture)).toEqual([["test_run.cancel", { runId: old.runId }]]);
  expect(fixture.errors).toEqual([]);
});

test("Tests: the runs, the run form and a comparison of two runs fit 320 px in Polish", async ({ page }) => {
  const runs = [1, 2].map(n => testRunFixture({ runId: fixtureRunId(n), queuedAt: fixtureRunTime(-n * 60_000) }));
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: runs }) });
  const pl = (key: TranslationKey) => translate("pl", key);
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  await selectLanguage(page);
  await page.setViewportSize({ width: 320, height: 800 });
  await openNarrowView(page, "dashboard.navTests", "pl");
  await expect(run(page, runs[0]!.runId)).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(0);
  await screen(page).getByRole("button", { name: pl("tests.run"), exact: true }).click();
  const form = page.getByRole("dialog", { name: pl("tests.run"), exact: true });
  await expect(form.getByRole("button", { name: pl("tests.run"), exact: true })).toBeEnabled();
  expect(await form.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");

  await openNarrowView(page, "dashboard.navAnalysis", "pl");
  const analysis = page.locator("[data-analysis-dashboard]");
  await expect(analysis.locator("[data-analysis-run]")).toHaveCount(2);
  // A comparison reads both runs; the account may read each of them.
  for (const index of [0, 1]) await analysis.locator("[data-analysis-run]").nth(index).getByRole("checkbox").check();
  await analysis.getByRole("button", { name: pl("analysis.compare.action"), exact: true }).click();
  const comparison = analysis.locator("[data-analysis-comparison]");
  await expect(comparison.getByRole("group", { name: pl("analysis.compare.identity"), exact: true })).toBeVisible();
  await expect(comparison.getByRole("alert")).toHaveCount(0);
  expect(fixture.testRunCalls.find(call => call.operation === "test_run.compare")?.body).toEqual({ leftRunId: runs[1]!.runId, rightRunId: runs[0]!.runId });
  await expect(analysis.getByRole("heading", { name: pl("analysis.runs"), exact: true, level: 3 })).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(0);
  expect(fixture.errors).toEqual([]);
});

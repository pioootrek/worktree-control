import { expect, test, type Page } from "@playwright/test";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import { mountAccount, rolePermissions, type AccountFixture } from "./account-fixture";
import { fixtureRunId, fixtureRunTime, isTestRunMutation, testRunFixture } from "./test-run-fixture";
import { en, KEY, tabRegistration, settle, PRESETS, configuredProjects, literalShown } from "./account-projects-support";

// ---------------------------------------------------------------------------
// Test runs of one registration on the account Projects tab (D3-7): the `test_run.*` operations under the cookie and
// the tab's binding. Nothing is read before the section opens; presets are discovered, and a run's output is read,
// only on request. The session that enqueued a run alone may cancel it.
// ---------------------------------------------------------------------------

const testsToggle = (page: Page) => tabRegistration(page, "web").locator("[data-tests-toggle]");
const testsSection = (page: Page) => tabRegistration(page, "web").locator('[data-tests-section="web"]');
const accountRun = (page: Page, runId: string) => testsSection(page).locator(`[data-account-test-run="${runId}"]`);
const testRunOps = (fixture: AccountFixture) => fixture.testRunCalls.map(call => call.operation);
const testRunWrites = (fixture: AccountFixture) =>
  fixture.testRunCalls.filter(call => isTestRunMutation(call.operation)).map(call => [call.operation, call.body] as const);
const OUTPUT = "fixture-output-5b2d";

async function openTests(page: Page) {
  await page.locator("[data-account-controls-toggle]").click();
  await testsToggle(page).click();
  await expect(testsSection(page)).toBeVisible();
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

test("Tests: nothing is read until the section opens; a run is queued with one key and cancelled, and its output is read only on request", async ({ page }) => {
  const earlier = testRunFixture({ runId: fixtureRunId(1), logs: [OUTPUT] });
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [earlier] }) });
  await page.locator("[data-account-controls-toggle]").click();
  await expect(testsToggle(page)).toHaveAttribute("aria-expanded", "false");
  await settle();
  expect(fixture.testRunCalls).toEqual([]);

  await testsToggle(page).click();
  await expect(accountRun(page, earlier.runId)).toContainText(en("testPhase.passed"));
  await settle();
  expect(testRunOps(fixture)).toEqual(["test_run.history_list"]);
  expect(fixture.configurationCalls).toEqual([]);

  // The detail reads the status; the output waits for its own request.
  const branch = "web", name = "test";
  await accountRun(page, earlier.runId).getByRole("button", { name: en("testView.detailsFor", { name, branch }), exact: true }).click();
  const detail = page.getByRole("dialog");
  await expect(detail.locator("[data-test-run-status]")).toBeVisible();
  await settle();
  expect(testRunOps(fixture)).toEqual(["test_run.history_list", "test_run.read"]);
  expect(await literalShown(page, OUTPUT)).toBe(false);
  await detail.getByRole("button", { name: en("tests.output.load"), exact: true }).click();
  await expect(detail.locator("[data-test-output]")).toContainText(OUTPUT);
  expect(testRunOps(fixture).slice(2)).toEqual(["test_run.logs"]);
  await page.keyboard.press("Escape");
  await expect(detail).toHaveCount(0);

  // Presets are discovered on request; the enqueue carries the mapping version and no reservation.
  await testsSection(page).locator("[data-tests-discover]").click();
  await testsSection(page).locator("button[data-account-test-run]").click();
  await expect(testsSection(page).locator("[data-tests-notice]")).toHaveText(en("tests.queuedNotice"));
  const queued = fixtureRunId(101);
  await expect(accountRun(page, queued)).toContainText(en("testPhase.queued"));
  expect(testRunWrites(fixture)).toEqual([
    ["test_run.enqueue", { registrationId: "web", worktreePath: "/fixture/web", presetId: "node:test", expectedMappingVersion: 1 }],
  ]);

  // This tab enqueued it, so this tab may cancel it.
  await accountRun(page, queued).getByRole("button", { name: en("tests.cancelFor", { name, branch }), exact: true }).click();
  await expect(testsSection(page).locator("[data-tests-notice]")).toHaveText(en("tests.cancelRequested"));
  await expect(accountRun(page, queued)).toContainText(en("testPhase.cancelled"));
  expect(testRunWrites(fixture)[1]).toEqual(["test_run.cancel", { runId: queued }]);
  // A test run claims nothing and starts no server.
  expect(fixture.lifecycleCalls).toEqual([]);
  expectTestRunTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Tests: another session's run refuses cancellation and another session's claim refuses a run, both in fixed localized text", async ({ page }) => {
  const foreign = testRunFixture({ runId: fixtureRunId(2), phase: "running", processOutcome: null, finishedAt: null, exitCode: null, attribution: "pending", sourceReasonCodes: [] });
  const fixture = await mountAccount(page, {
    preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, {
      testRuns: [foreign], claim: "other", claimWorktreePath: "/fixture/web", claimHolder: { kind: "agent", accountId: null },
    }),
  });
  await openTests(page);
  await accountRun(page, foreign.runId).getByRole("button", { name: en("tests.cancelFor", { name: "test", branch: "web" }), exact: true }).click();
  const refusal = testsSection(page).locator("[data-tests-error]");
  await expect(refusal).toContainText(en("tests.reason.notOriginatingSession"));
  await expect(accountRun(page, foreign.runId)).toContainText(en("testPhase.running"));

  await testsSection(page).locator("[data-tests-discover]").click();
  await testsSection(page).locator("button[data-account-test-run]").click();
  await expect(refusal).not.toContainText(en("tests.reason.notOriginatingSession"));
  await expect(refusal).not.toContainText("claim_held");
  expect(testRunWrites(fixture).map(([operation]) => operation)).toEqual(["test_run.cancel", "test_run.enqueue"]);
  expect(fixture.projects[0]!.registrations[0]!.testRuns).toHaveLength(1);
  expectTestRunTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

for (const [role, administer] of [["operator", false], ["maintainer", true]] as const) {
  test(`Tests: the administrative stop of a running run is offered ${administer ? "with" : "only with"} runtime:administer (${role})`, async ({ page }) => {
    const run = testRunFixture({ runId: fixtureRunId(3), phase: "running", processOutcome: null, finishedAt: null, exitCode: null, attribution: "pending", sourceReasonCodes: [] });
    const fixture = await mountAccount(page, {
      preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [run] }, rolePermissions(role)),
    });
    await openTests(page);
    await accountRun(page, run.runId).getByRole("button", { name: en("testView.detailsFor", { name: "test", branch: "web" }), exact: true }).click();
    const detail = page.locator("[data-test-run-live]");
    await expect(detail.locator("[data-test-run-status]")).toContainText(en("testPhase.running"));
    // The ordinary cancellation stays offered either way; the controller decides whose run it is.
    await expect(detail.getByRole("button", { name: en("tests.cancel"), exact: true })).toBeVisible();
    await expect(detail.getByRole("button", { name: en("tests.adminStop.action"), exact: true })).toHaveCount(administer ? 1 : 0);
    await expect(detail).toContainText(en("tests.cancelHint"));
    if (!administer) await expect(detail).not.toContainText(en("tests.adminStop.hint"));
    expect(testRunOps(fixture)).not.toContain("test_run.admin_stop");
    expect(fixture.errors).toEqual([]);
  });
}

test("Tests: a reader sees runs but is offered no way to start one", async ({ page }) => {
  const run = testRunFixture({ runId: fixtureRunId(1) });
  const fixture = await mountAccount(page, {
    preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [run] }, rolePermissions("reader")),
  });
  await openTests(page);
  await expect(accountRun(page, run.runId)).toBeVisible();
  await expect(testsSection(page).locator("[data-account-test-run-form]")).toHaveCount(0);
  expect(testRunOps(fixture)).toEqual(["test_run.history_list"]);
  expect(fixture.errors).toEqual([]);
});

test("Tests: without tests:read the registration says so and nothing is read", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true, projects: configuredProjects({}, { testRuns: [testRunFixture()] }, ["project:read", "claims:manage", "runtime:control"]),
  });
  await page.locator("[data-account-controls-toggle]").click();
  await expect(tabRegistration(page, "web").locator('[data-registration-tests="none"]')).toHaveText(en("accountTests.denied"));
  await expect(testsToggle(page)).toHaveCount(0);
  await settle();
  expect(fixture.testRunCalls).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("Tests: a refusal of access closes the run's detail and the analysis, drops the output, and the focus returns to the section", async ({ page }) => {
  const run = testRunFixture({ runId: fixtureRunId(1), logs: [OUTPUT] });
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [run] }) });
  await openTests(page);
  await testsSection(page).locator("[data-tests-analysis-toggle]").click();
  await expect(testsSection(page).locator("[data-analysis-runs]")).toBeVisible();
  await accountRun(page, run.runId).getByRole("button", { name: en("testView.detailsFor", { name: "test", branch: "web" }), exact: true }).click();
  const detail = page.getByRole("dialog");
  await detail.getByRole("button", { name: en("tests.output.load"), exact: true }).click();
  await expect(detail.locator("[data-test-output]")).toContainText(OUTPUT);

  // The account loses tests:read: the run's next read is refused, so is the list read it asks for.
  fixture.projects[0]!.permissions = ["project:read"];
  await detail.getByRole("button", { name: en("tests.status.refresh"), exact: true }).click();
  await expect(detail).toHaveCount(0);
  await expect(testsSection(page).locator("[data-tests-failure]")).toHaveText(en("tests.read.access"));
  await expect(accountRun(page, run.runId)).toHaveCount(0);
  await expect(testsSection(page).locator("[data-analysis-dashboard]")).toHaveCount(0);
  expect(await literalShown(page, OUTPUT)).toBe(false);
  await expect(testsSection(page).getByRole("heading", { name: en("accountTests.title"), exact: true })).toBeFocused();
  expect(testRunOps(fixture).slice(-2)).toEqual(["test_run.read", "test_run.history_list"]);
  expect(fixture.errors).toEqual([]);
});

test("Tests: a run that is still active behind a full page of newer runs stays listed and can be cancelled", async ({ page }) => {
  const old = testRunFixture({ runId: fixtureRunId(900), queuedAt: fixtureRunTime(-600_000), phase: "queued", startedAt: null, finishedAt: null, processOutcome: null, attribution: "pending", exitCode: null });
  const newer = Array.from({ length: 51 }, (_, index) => testRunFixture({ runId: fixtureRunId(index + 1), queuedAt: fixtureRunTime(-index * 1_000) }));
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: [...newer, old] }) });
  await openTests(page);
  await expect(accountRun(page, old.runId)).toContainText(en("testPhase.queued"));
  await expect(accountRun(page, newer[50]!.runId)).toHaveCount(0);
  await expect(testsSection(page).locator("[data-tests-truncated]")).toBeVisible();
  await accountRun(page, old.runId).getByRole("button", { name: en("tests.cancelFor", { name: "test", branch: "web" }), exact: true }).click();
  await expect.poll(() => testRunWrites(fixture)).toEqual([["test_run.cancel", { runId: old.runId }]]);
  expect(fixture.errors).toEqual([]);
});

test("Tests: the section, its run form and a comparison of two runs fit 320 px in Polish", async ({ page }) => {
  const runs = [1, 2].map(n => testRunFixture({ runId: fixtureRunId(n), queuedAt: fixtureRunTime(-n * 60_000) }));
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, { testRuns: runs }) });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.getByRole("button", { name: en("language.label"), exact: true }).click();
  const pl = (key: TranslationKey) => translate("pl", key);
  await openTests(page);
  await testsSection(page).locator("[data-tests-discover]").click();
  await expect(testsSection(page).locator("button[data-account-test-run]")).toBeEnabled();
  await testsSection(page).locator("[data-tests-analysis-toggle]").click();
  const analysis = testsSection(page).locator("[data-analysis-dashboard]");
  await expect(analysis.locator("[data-analysis-run]")).toHaveCount(2);
  // A comparison reads both runs; the account may read each of them.
  for (const index of [0, 1]) await analysis.locator("[data-analysis-run]").nth(index).getByRole("checkbox").check();
  await analysis.getByRole("button", { name: pl("analysis.compare.action"), exact: true }).click();
  const comparison = analysis.locator("[data-analysis-comparison]");
  await expect(comparison.getByRole("group", { name: pl("analysis.compare.identity"), exact: true })).toBeVisible();
  await expect(comparison.getByRole("alert")).toHaveCount(0);
  expect(fixture.testRunCalls.find(call => call.operation === "test_run.compare")?.body).toEqual({ leftRunId: runs[1]!.runId, rightRunId: runs[0]!.runId });
  // Nested in the registration (h3) and its tests section (h4), the analysis' headings are h5.
  await expect(analysis.getByRole("heading", { name: pl("analysis.runs"), exact: true, level: 5 })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  expect(fixture.errors).toEqual([]);
});

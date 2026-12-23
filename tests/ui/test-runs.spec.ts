import { expect, test, type Page } from "@playwright/test";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import {
  dashboardFixture, fixtureRunId, mountDashboard, testRunFixture,
  type FixtureDashboard, type FixtureOperationCall, type FixtureTestRuns, type TestRunOutcome,
} from "./dashboard-fixture";

// The installation dashboard's test runs (D3-7) over the fixture's store, which selects history by its window and
// whose controller clock runs a second ahead of the browser's: a refresh right after an enqueue must reach past now.
const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
const enqueues = (tests: FixtureTestRuns) => tests.calls.filter(call => call.operation === "test_run.enqueue");
/** The runs the store holds, newest first. */
const stored = (data: FixtureDashboard) => data.projects[0]!.testRuns.map(run => run.runId);
const notice = (page: Page, key: TranslationKey) => page.getByRole("status").filter({ hasText: en(key) });
const cancelButtons = (page: Page) => page.locator("[data-tests-dashboard]").getByRole("button", { name: en("tests.cancelFor", { name: "test", branch: "main" }), exact: true });

async function openTests(page: Page) {
  await page.getByRole("navigation").getByRole("button", { name: en("dashboard.navTests"), exact: true }).click();
  return page.locator("[data-tests-dashboard]");
}
async function openRunDialog(page: Page) {
  await page.getByRole("button", { name: en("tests.run"), exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: en("tests.run"), exact: true })).toBeEnabled();
  return dialog;
}
/** Arms the override for the next enqueue only. */
function nextEnqueue(tests: FixtureTestRuns, outcome: (call: FixtureOperationCall) => TestRunOutcome | null) {
  tests.override = call => {
    if (call.operation !== "test_run.enqueue") return null;
    tests.override = null;
    return outcome(call);
  };
}

test("until the first test read answers, the dashboard says it is reading, never zero counts or no runs", async ({ page }) => {
  const data = dashboardFixture();
  data.projects[0]!.testRuns = [testRunFixture({ phase: "running", finishedAt: null, processOutcome: null, exitCode: null })];
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  // The first history read is held from the start: the override would be armed only after the page loaded.
  const { errors } = await mountDashboard(page, data, {
    operationApi: async (_request, operation) => {
      if (operation === "test_run.history_list") await held;
      return null;
    },
  });
  const screen = await openTests(page);
  await expect(screen.locator("[data-tests-loading]")).toHaveText(en("testView.loading"));
  await expect(screen.locator("[data-test-metrics]")).toHaveCount(0);
  await expect(screen).not.toContainText(en("testView.noActive"));
  release();
  await expect(screen.locator("[data-tests-loading]")).toHaveCount(0);
  await expect(screen.getByRole("button", { name: /^Running\s/ })).toContainText("1");
  expect(errors).toEqual([]);
});

test("a double click queues one run, and the read after it shows the run the controller stamped a moment ahead", async ({ page }) => {
  const data = dashboardFixture();
  const { tests, errors } = await mountDashboard(page, data);
  await openTests(page);
  const dialog = await openRunDialog(page);
  // Two clicks in one task, before React renders the pending state.
  await dialog.getByRole("button", { name: en("tests.run"), exact: true })
    .evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
  // The run's queuedAt is past the browser's current second; the window of the read after the enqueue still holds it.
  await expect(cancelButtons(page)).toHaveCount(1);
  expect(enqueues(tests)).toHaveLength(1);
  expect(stored(data)).toEqual([fixtureRunId(101)]);
  const lastRead = tests.calls.findLastIndex(call => call.operation === "test_run.history_list");
  expect(lastRead).toBeGreaterThan(tests.calls.indexOf(enqueues(tests)[0]!));
  expect(errors).toEqual([]);
});

test("a lost enqueue answer, repeated, says the run was queued once; the next decision queues a new run", async ({ page }) => {
  const data = dashboardFixture();
  const { tests, errors } = await mountDashboard(page, data);
  await openTests(page);
  let dialog = await openRunDialog(page);
  // The controller queues the run, and its answer never reaches the page.
  nextEnqueue(tests, () => ({ commit: true, deliver: "abort" }));
  await dialog.getByRole("button", { name: en("tests.run"), exact: true }).click();
  await expect(dialog.locator("[data-test-panel-error]")).toContainText(en("projectManage.failure.unknown"));
  // The same decision repeats the same key: the retained answer, and no second run.
  await dialog.getByRole("button", { name: en("tests.run"), exact: true }).click();
  await expect(notice(page, "tests.queuedAgainNotice")).toBeVisible();
  await expect(notice(page, "tests.queuedNotice")).toHaveCount(0);
  await expect(dialog).toBeHidden();
  const [lost, repeated] = enqueues(tests);
  expect(repeated!.idempotencyKey).toBe(lost!.idempotencyKey);
  expect(stored(data)).toEqual([fixtureRunId(101)]);
  await expect(cancelButtons(page)).toHaveCount(1);

  // The key was forgotten after that success: another click is another run.
  dialog = await openRunDialog(page);
  await dialog.getByRole("button", { name: en("tests.run"), exact: true }).click();
  await expect(notice(page, "tests.queuedNotice")).toBeVisible();
  expect(enqueues(tests)[2]!.idempotencyKey).not.toBe(lost!.idempotencyKey);
  expect(stored(data)).toEqual([fixtureRunId(102), fixtureRunId(101)]);
  await expect(cancelButtons(page)).toHaveCount(2);
  expect(errors).toEqual([]);
});

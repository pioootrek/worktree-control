import { expect, test, type Page } from "@playwright/test";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import {
  dashboardFixture, fixtureRunId, fixtureRunTime, mountDashboard, testRunFixture,
  type FixtureDashboard, type FixtureOperationCall, type FixtureTestRuns, type TestRunOutcome,
} from "./dashboard-fixture";
import { mainNavigation, openSystemDialog } from "./shell-actions";

// The installation dashboard's test runs (D3-7) over the fixture's store, which selects history by its window and
// whose controller clock runs a second ahead of the browser's: a refresh right after an enqueue must reach past now.
const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
const enqueues = (tests: FixtureTestRuns) => tests.calls.filter(call => call.operation === "test_run.enqueue");
/** The runs the store holds, newest first. */
const stored = (data: FixtureDashboard) => data.projects[0]!.testRuns.map(run => run.runId);
const notice = (page: Page, key: TranslationKey) => page.getByRole("status").filter({ hasText: en(key) });
const cancelButtons = (page: Page) => page.locator("[data-tests-dashboard]").getByRole("button", { name: en("tests.cancelFor", { name: "test", branch: "main" }), exact: true });

async function openTests(page: Page) {
  await mainNavigation(page).getByRole("button", { name: en("dashboard.navTests"), exact: true }).click();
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

test("an administrator stops another session's run with a reason, after a confirmation, and sees the answered outcome", async ({ page }) => {
  const data = dashboardFixture();
  // A run whose originating session is gone: only an administrative stop can end it.
  const run = testRunFixture({ runId: fixtureRunId(7), phase: "running", finishedAt: null, processOutcome: null, exitCode: null, origin: null });
  data.projects[0]!.testRuns = [run];
  const { tests, errors } = await mountDashboard(page, data);
  const screen = await openTests(page);
  // The active card and the list may both show the run.
  await screen.getByRole("button", { name: en("testView.detailsFor", { name: "test", branch: "main" }), exact: true }).first().click();
  const detail = page.locator("[data-test-run-live]");
  await expect(detail.locator("[data-test-run-status]")).toContainText(en("testPhase.running"));
  await detail.getByRole("button", { name: en("tests.cancel"), exact: true }).click();
  await expect(detail.locator("[data-test-cancel-error]")).toContainText(en("tests.reason.notOriginatingSession"));

  const open = detail.getByRole("button", { name: en("tests.adminStop.action"), exact: true });
  await open.click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText(en("tests.adminStop.confirm", { seconds: 10 }));
  const send = confirm.getByRole("button", { name: en("tests.adminStop.action"), exact: true });
  const reason = confirm.getByLabel(en("tests.adminStop.reason"));
  await reason.fill("  x ");
  await expect(send).toBeDisabled();
  // Dismissing sends nothing and returns the focus to the control.
  await confirm.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  await expect(open).toBeFocused();
  expect(tests.calls.filter(call => call.operation === "test_run.admin_stop")).toEqual([]);

  await open.click();
  await reason.fill("  stuck after its tab closed ");
  await send.click();
  const outcome = detail.locator('[data-test-admin-stop="confirmed"]');
  await expect(outcome).toHaveText(en("tests.adminStop.outcome.confirmed"));
  await expect(outcome).toBeFocused();
  await expect(detail.locator("[data-test-run-status]")).toContainText(en("testPhase.cancelled"));
  // The run ended: neither stop is offered any more.
  await expect(open).toHaveCount(0);
  const stops = tests.calls.filter(call => call.operation === "test_run.admin_stop");
  expect(stops).toHaveLength(1);
  expect(stops[0]!.body).toEqual({ runId: run.runId, reason: "stuck after its tab closed", waitMs: 10_000 });
  expect(stops[0]!.idempotencyKey).not.toBeNull();
  expect(tests.committed.get(stops[0]!.idempotencyKey!)).toBe("test_run.admin_stop");
  expect(data.projects[0]!.testRuns[0]!.phase).toBe("cancelled");
  expect(errors).toEqual([]);
});

test("the short-run slot is one more place, is sent only when changed and survives a change of the limit", async ({ page }) => {
  const data = dashboardFixture();
  data.testQueue = { limit: 1, running: 1, queued: 0 };
  const { errors, tests } = await mountDashboard(page, data);
  const dialog = page.getByRole("dialog", { name: en("tests.queueTitle"), exact: true });
  const slot = dialog.getByRole("switch", { name: en("tests.shortRunSlot"), exact: true });
  const save = dialog.getByRole("button", { name: en("common.save"), exact: true });
  const written = () => tests.calls.filter(call => call.operation === "test_queue.set").map(call => call.body);

  await openSystemDialog(page, "tests.openSettings");
  await expect(slot).not.toBeChecked();
  await expect(slot).toHaveAccessibleDescription(en("tests.shortRunSlotHint"));
  await slot.click();
  await save.click();
  await expect(dialog).toBeHidden();
  expect(written()).toEqual([{ limit: 1, shortRunSlot: true }]);
  await expect(page.getByRole("button", { name: en("tests.openSettings"), exact: true })).toContainText("1/2");

  await openSystemDialog(page, "tests.openSettings");
  await expect(slot).toBeChecked();
  await dialog.getByLabel(en("tests.limit"), { exact: true }).fill("2");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(written().at(-1)).toEqual({ limit: 2 });
  expect(data.testQueue.shortRunSlot).toBe(true);
  await expect((await openTests(page)).locator("[data-tests-active]")).toContainText("1/3");
  expect(errors).toEqual([]);
});

test("a paused queue and a cut output are named, and neither is while the queue works and the output is whole", async ({ page }) => {
  const data = dashboardFixture();
  data.testQueue = { limit: 2, running: 0, queued: 0, admissionAvailable: false };
  data.projects[0]!.testRuns = [testRunFixture({ logs: Array.from({ length: 201 }, (_, index) => `line ${index}`) })];
  const { errors } = await mountDashboard(page, data);
  await openSystemDialog(page, "tests.openSettings");
  // Free slots are shown, and that nothing starts in them.
  await expect(page.locator("[data-test-queue-usage]")).toHaveText(en("tests.queueUsageAvailable", { running: 0, queued: 0, available: 2 }));
  await expect(page.locator("[data-test-queue-blocked]")).toHaveText(en("tests.queueBlocked"));
  await page.keyboard.press("Escape");

  // Tests says the same above its active runs.
  const screen = await openTests(page);
  await expect(screen.locator("[data-tests-active]")).toContainText("0/2");
  await expect(screen.locator("[data-tests-queue-blocked]")).toHaveText(en("tests.queueBlocked"));
  await screen.getByRole("button", { name: en("testView.detailsFor", { name: "test", branch: "main" }), exact: true }).first().click();
  const detail = page.getByRole("dialog");
  await detail.getByRole("button", { name: en("tests.output.load"), exact: true }).click();
  await expect(detail.locator("[data-test-output]")).toContainText("line 200");
  await expect(detail.locator("[data-test-output-truncated]")).toHaveText(en("tests.output.truncated"));

  // The next reads: a short output, and a queue that takes work again.
  data.projects[0]!.testRuns[0]!.logs = ["line 1"];
  data.testQueue.admissionAvailable = true;
  await detail.getByRole("button", { name: en("tests.output.reload"), exact: true }).click();
  await expect(detail.locator("[data-test-output]")).toHaveText("line 1");
  await expect(detail.locator("[data-test-output-truncated]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.reload();
  await openSystemDialog(page, "tests.openSettings");
  await expect(page.locator("[data-test-queue-usage]")).toHaveText(en("tests.queueUsageAvailable", { running: 0, queued: 0, available: 2 }));
  await expect(page.locator("[data-test-queue-blocked]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await openTests(page);
  await expect(screen.locator("[data-tests-active]")).toContainText("0/2");
  await expect(screen.locator("[data-tests-queue-blocked]")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a run that is still active behind a full page of newer runs stays listed, can be cancelled and is read again", async ({ page }) => {
  const data = dashboardFixture();
  const old = testRunFixture({ runId: fixtureRunId(900), queuedAt: fixtureRunTime(-600_000), phase: "running", finishedAt: null, processOutcome: "passed", attribution: "pending" });
  // 51 newer finished runs fill the page. The old one is being cleaned up: it has an outcome and is still running.
  data.projects[0]!.testRuns = [...Array.from({ length: 51 }, (_, index) => testRunFixture({ runId: fixtureRunId(index + 1), queuedAt: fixtureRunTime(-index * 1_000) })), old];
  const { tests, errors } = await mountDashboard(page, data);
  const screen = await openTests(page);
  await expect(screen.getByRole("button", { name: /^Running\s/ })).toContainText("1");
  await expect(cancelButtons(page)).toHaveCount(1);
  await cancelButtons(page).click();
  await expect.poll(() => tests.calls.filter(call => call.operation === "test_run.cancel").map(call => call.body)).toEqual([{ runId: old.runId }]);
  expect(errors).toEqual([]);
});

test("runs that were never read are named as unread, without zero counts or an empty list", async ({ page }) => {
  const data = dashboardFixture();
  await mountDashboard(page, data, {
    operationApi: async (_request, operation) => (operation === "test_run.history_list"
      ? { status: 403, json: { error: { category: "forbidden", status: 403, reason: "permission_denied", retry: "none", effect: null } } } : null),
  });
  const screen = await openTests(page);
  await expect(screen.locator("[data-test-runs-unread]")).toContainText(en("tests.runsUnread", { name: "Fixture Web" }));
  await expect(screen.locator("[data-test-metrics]")).toHaveCount(0);
  await expect(screen).not.toContainText(en("testView.noActive"));
});

import { expect, test, type Page } from "@playwright/test";
import { FIXTURE_PROJECT_ID, mountAccount, rolePermissions } from "./account-fixture";
import { chooseRegistration, configuredProjects, project } from "./account-projects-support";
import { FIXTURE_INSTALLATION_TOKEN, quiet } from "./dashboard-fixture";
import { requestCommit, storedAttempt, storedRequest, type FixtureRequests, type StoredRequest } from "./remote-request-fixture";
import { openView, selectLanguage, shellNotice } from "./shell-actions";
import { systemRefusal } from "./system-fixture";
import { accessibilityFaults } from "./view-checks";
import { contact, storedWorker } from "./worker-fixture";
import { ago, button, en, fill, guide, hide, KEY, mountAdministrator, mountInstallation, openWorkers, OTHER, PROJECT, reached, row, save, signIn, view } from "./workers-support";
import type { RequestState } from "../../src/features/workers/request-model";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import { REMOTE_LIST_LIMIT } from "../../src/shared/contracts/remote-operations";

/**
 * The tests sent to the workers of a project: what the page says of each, whose may be cancelled, and that nothing is
 * claimed before a worker confirmed it. `workers.spec.ts` runs these. No worker of the fixture acts by itself.
 */

const SELF = "acct-1", SOMEBODY = "agent-ci";
const history = (page: Page) => page.locator("[data-remote-requests]");
const rows = (page: Page) => page.locator("[data-remote-request]");
const sentTest = (page: Page, requestId: string) => page.locator(`[data-remote-request="${requestId}"]`);
const cancelOf = (page: Page, requestId: string) => sentTest(page, requestId).locator("[data-remote-cancel]");
const question = (page: Page, requestId: string) => page.getByRole("alertdialog", { name: en("workers.requests.cancelTitle", { id: requestId }) });
const confirm = (page: Page) => page.locator("[data-remote-confirm]");
const refusal = (page: Page) => page.locator("[data-remote-refusal]");
const older = (page: Page) => page.locator("[data-remote-next]");
const newer = (page: Page) => page.locator("[data-remote-previous]");
const mine = (page: Page) => page.locator("[data-remote-mine]");
const reload = (page: Page) => page.locator("[data-remote-refresh]").click();
const success = (page: Page) => page.locator("[data-worker-success]");
const shows = (page: Page, requestIds: readonly string[]) =>
  expect.poll(() => rows(page).evaluateAll(items => items.map(item => item.getAttribute("data-remote-request")))).toEqual(requestIds);
const isIn = (page: Page, requestId: string, state: RequestState) => expect(sentTest(page, requestId)).toHaveAttribute("data-remote-state", state);

const callsOf = ({ calls }: FixtureRequests, operation: "list" | "cancel") => calls.filter(call => call.operation === `remote_verification.${operation}`);
const searches = (requests: FixtureRequests) => callsOf(requests, "list").map(({ body }) => body);
const cancellations = (requests: FixtureRequests) => callsOf(requests, "cancel").map(({ body }) => body);
const cancelKeys = (requests: FixtureRequests) => callsOf(requests, "cancel").map(({ idempotencyKey }) => idempotencyKey);
type Outcome = Awaited<ReturnType<NonNullable<FixtureRequests["override"]>>>;
/** Decides the next cancellation alone. */
function onceCancelled(requests: FixtureRequests, outcome: Outcome) {
  requests.override = ({ operation }) => {
    if (operation !== "remote_verification.cancel") return null;
    requests.override = null;
    return outcome;
  };
}
/** Holds back every answer from now on; the result lets them all through and ends that. */
function held(requests: FixtureRequests) {
  const waiting: Array<() => void> = [];
  requests.override = () => new Promise<Outcome>(resolve => { waiting.push(() => resolve(null)); });
  return () => { requests.override = null; for (const answer of waiting.splice(0)) answer(); };
}
/** Notes from now on whether a success comes onto the page, however briefly; the result tells. */
async function watchSuccess(page: Page) {
  await page.evaluate(() => {
    const record = window as unknown as { successSeen: boolean };
    const look = () => { record.successSeen ||= document.querySelector("[data-worker-success]") !== null; };
    record.successSeen = false;
    look();
    new MutationObserver(look).observe(document.body, { childList: true, subtree: true });
  });
  return () => page.evaluate(() => (window as unknown as { successSeen: boolean }).successSeen);
}
const change = (requests: FixtureRequests, requestId: string, to: Partial<StoredRequest>) => Object.assign(requests.stored.find(request => request.requestId === requestId)!, to);
const RUNNING = { phase: "assigned", attempt: storedAttempt("running") } as const satisfies Partial<StoredRequest>;
const PASSED = { phase: "completed", attempt: storedAttempt("succeeded") } as const satisfies Partial<StoredRequest>;
/** Comes back to the page after a while, which reads it again. */
const comeBack = (page: Page) => page.evaluate(() => { Date.now = (now => () => now() + 5_000)(Date.now); window.dispatchEvent(new Event("focus")); });

/** `count` requests of a project a minute apart; the greatest number is the newest. */
const series = (count: number, projectId: string, of: (index: number) => Partial<StoredRequest> = () => ({})) => Array.from({ length: count }, (_, index) =>
  storedRequest(`r-${String(index).padStart(2, "0")}`, projectId, { createdAt: ago(count - index), commitSha: requestCommit(index), ...PASSED, ...of(index) }));
/** The IDs of a series from `from` down to `to`. */
const ids = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, index) => `r-${String(from - index).padStart(2, "0")}`);

/** One request in every state, the newest first, with what its worker gave as the reason. */
const STATES: ReadonlyArray<[state: RequestState, change: Partial<StoredRequest>, reason?: TranslationKey]> = [
  ["waiting", {}],
  ["assigned", { phase: "assigned", attempt: storedAttempt("assigned") }],
  ["preparing", { phase: "assigned", attempt: storedAttempt("preparing") }],
  ["running", RUNNING],
  ["cancelling", { ...RUNNING, cancellationRequested: true }],
  ["uncertain", { ...RUNNING, executionUncertain: true }],
  ["succeeded", PASSED],
  ["failed", { phase: "completed", attempt: storedAttempt("failed", { failureKind: "execution", errorCode: "test_failed" }) }, "workers.failure.test_failed"],
  ["notRun", { phase: "completed", attempt: storedAttempt("failed", { failureKind: "setup", errorCode: "dependency_lockfile_outdated" }) }, "workers.failure.dependency_lockfile_outdated"],
  ["cancelled", { phase: "cancelled", cancellationRequested: true }],
];
const everyState = (projectId: string, extra: Partial<StoredRequest> = {}) => STATES.map(([state, to], index) =>
  storedRequest(`is-${state}`, projectId, { createdAt: ago(index + 1), commitSha: requestCommit(index), ...to, ...extra }));

const RACK = (projectId: string, accountId: string | null = null) => storedWorker("rack", projectId, { name: "Server rack", accountId });

export function remoteRequestSuite() {
  test("a token session sees every test newest first, each with what its worker confirmed, and sends its bearer alone", async ({ page }) => {
    await page.addInitScript(() => {
      const record = window as unknown as { copied: string[] };
      record.copied = [];
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (text: string) => { record.copied.push(text); return Promise.resolve(); } } });
    });
    const { errors, requestHistory } = await mountInstallation(page, workers => { workers.stored = [RACK(PROJECT)]; });
    const same = ago(60);
    requestHistory.stored = [
      ...everyState(PROJECT),
      storedRequest("same-1", PROJECT, { ...PASSED, createdAt: same }), storedRequest("same-2", PROJECT, { ...PASSED, createdAt: same }),
      storedRequest("later-code", PROJECT, { createdAt: ago(70), phase: "completed", attempt: storedAttempt("failed", { failureKind: "setup", errorCode: "a_code_of_a_later_release" }) }),
      storedRequest("silent-end", PROJECT, { createdAt: ago(75), phase: "completed", attempt: storedAttempt("failed", { failureKind: "execution" }) }),
      storedRequest("gone", PROJECT, { ...PASSED, workerId: "old-laptop", createdAt: ago(80) }),
      storedRequest("elsewhere", OTHER),
    ];
    await openWorkers(page);
    await shows(page, [...STATES.map(([state]) => `is-${state}`), "same-2", "same-1", "later-code", "silent-end", "gone"]);
    for (const [state, , reason] of STATES) {
      const shown = sentTest(page, `is-${state}`);
      await isIn(page, `is-${state}`, state);
      await expect(shown).toContainText(en(`workers.requests.state.${state}`));
      await expect(shown).toContainText("Server rack");
      if (reason) await expect(shown.locator("[data-remote-reason]")).toContainText(en(reason));
      else await expect(shown.locator("[data-remote-reason]")).toHaveCount(0);
    }
    // Asked to stop is not stopped, and lost is not failed.
    await expect(sentTest(page, "is-cancelling")).toContainText(en("workers.requests.unconfirmed"));
    await expect(sentTest(page, "is-uncertain")).toContainText(en("workers.requests.uncertainWhy"));
    await expect(rows(page).locator("[data-remote-unconfirmed]")).toHaveCount(1);
    await expect(rows(page).locator("[data-remote-uncertain]")).toHaveCount(1);
    await expect(sentTest(page, "later-code").locator("[data-remote-reason]")).toContainText(en("workers.requests.codeUnknown"));
    await expect(sentTest(page, "later-code").locator("[data-remote-reason]")).toContainText("a_code_of_a_later_release");
    await expect(sentTest(page, "silent-end").locator("[data-remote-reason]")).toContainText(en("workers.requests.noReason"));
    await expect(sentTest(page, "gone")).toContainText("old-laptop");
    // Only what has no end yet, and was not asked to stop.
    await expect.poll(() => rows(page).filter({ has: page.locator("[data-remote-cancel]") }).evaluateAll(items => items.map(item => item.getAttribute("data-remote-state"))))
      .toEqual(["waiting", "assigned", "preparing", "running", "uncertain"]);

    // Whole values, which the page may show shortened.
    for (const key of ["copy.id", "copy.commit"] as const) await sentTest(page, "is-running").getByRole("button", { name: en(key) }).click();
    expect(await page.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual(["is-running", requestCommit(3)]);

    expect(searches(requestHistory)[0]).toEqual({ projectId: PROJECT });
    expect(requestHistory.calls.every(({ operation, authorization, productToken }) => operation === "remote_verification.list" && authorization === `Bearer ${FIXTURE_INSTALLATION_TOKEN}` && productToken === null)).toBe(true);
    expect(errors).toEqual([]);
    await page.mouse.move(0, 0);
    await page.screenshot({ path: test.info().outputPath("remote-requests-light-wide.png"), fullPage: true, animations: "disabled" });
  });

  test("without a worker the history is there, also with what was sent to one that is gone", async ({ page }) => {
    const { errors, requestHistory } = await mountInstallation(page);
    await openWorkers(page);
    await expect(page.getByText(en("workers.none"))).toBeVisible();
    await expect(history(page)).toContainText(en("workers.requests.none"));
    await expect(older(page)).toHaveCount(0);
    requestHistory.stored = [storedRequest("gone", PROJECT, { ...PASSED, workerId: "old-laptop" })];
    await reload(page);
    await shows(page, ["gone"]);
    await expect(sentTest(page, "gone")).toContainText("old-laptop");
    await expect(page.getByText(en("workers.none"))).toBeVisible();
    await expect(page.locator("[data-worker-register]")).toHaveCount(1);
    expect(errors).toEqual([]);
  });

  test("an account that may only run tests cancels its own and is not offered what others sent", async ({ page }) => {
    const { errors, requestHistory, workers } = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({}, {}, rolePermissions("operator")) });
    workers.stored = [RACK(FIXTURE_PROJECT_ID, SOMEBODY)];
    requestHistory.stored = [storedRequest("own", FIXTURE_PROJECT_ID, { submitter: SELF, createdAt: ago(1) }), storedRequest("other", FIXTURE_PROJECT_ID, { submitter: SOMEBODY, createdAt: ago(2) })];
    await openWorkers(page);
    await shows(page, ["own", "other"]);
    await expect(sentTest(page, "own")).toContainText(en("workers.requests.own"));
    await expect(sentTest(page, "other")).not.toContainText(en("workers.requests.own"));
    // Whose it is stays with the controller.
    await expect(history(page)).not.toContainText(SOMEBODY);
    await expect(cancelOf(page, "other")).toHaveCount(0);

    await cancelOf(page, "own").click();
    await expect(question(page, "own")).not.toContainText(en("workers.requests.cancelOther"));
    await confirm(page).click();
    // Nobody had taken it, so it ends at once.
    await isIn(page, "own", "cancelled");
    await expect(shellNotice(page)).toContainText(en("workers.requests.cancelled", { id: "own" }));
    await expect(cancelOf(page, "own")).toHaveCount(0);
    await mine(page).click();
    await shows(page, ["own"]);
    expect(cancellations(requestHistory)).toEqual([{ requestId: "own" }]);
    expect(requestHistory.calls.every(({ authorization, productToken }) => authorization === null && productToken === null)).toBe(true);
    expect(errors).toEqual([]);
  });

  test("an administrator confirms by its ID what somebody else sent, and a running one is only asked to stop", async ({ page }) => {
    const { errors, requestHistory } = await mountAdministrator(page, workers => { workers.stored = [RACK(FIXTURE_PROJECT_ID, SOMEBODY)]; });
    requestHistory.stored = [storedRequest("other-2", FIXTURE_PROJECT_ID, { submitter: SOMEBODY, createdAt: ago(1) }), storedRequest("other-1", FIXTURE_PROJECT_ID, { ...RUNNING, submitter: SOMEBODY, createdAt: ago(2) })];
    await openWorkers(page);
    await button(page, "workers.requests.cancelOf", { id: "other-1" }).click();
    await expect(question(page, "other-1")).toContainText(en("workers.requests.cancelOther"));
    await expect(question(page, "other-1")).toContainText("node:test");
    await question(page, "other-1").getByRole("button", { name: en("workers.requests.cancelKeep"), exact: true }).click();
    await expect(cancelOf(page, "other-1")).toBeFocused();
    expect(cancellations(requestHistory)).toEqual([]);

    await cancelOf(page, "other-1").click();
    await confirm(page).click();
    await isIn(page, "other-1", "cancelling");
    await expect(shellNotice(page)).toContainText(en("workers.requests.cancelSent", { id: "other-1" }));
    await expect(sentTest(page, "other-1")).toContainText(en("workers.requests.unconfirmed"));
    await expect(sentTest(page, "other-1").getByRole("heading")).toBeFocused();
    expect(cancellations(requestHistory)).toEqual([{ requestId: "other-1" }]);
    expect(cancelKeys(requestHistory)[0]).toMatch(KEY);

    // The worker says that it stopped.
    change(requestHistory, "other-1", { phase: "cancelled", attempt: storedAttempt("cancelled") });
    await reload(page);
    await isIn(page, "other-1", "cancelled");
    await expect(rows(page).locator("[data-remote-unconfirmed]")).toHaveCount(0);
    // Another request is another intent.
    await cancelOf(page, "other-2").click();
    await confirm(page).click();
    await isIn(page, "other-2", "cancelled");
    expect(new Set(cancelKeys(requestHistory)).size).toBe(2);
    expect(errors).toEqual([]);
  });

  test("a lost answer to a cancellation that arrived is settled by the list, without a second one", async ({ page }) => {
    const { errors, requestHistory } = await mountInstallation(page, workers => { workers.stored = [RACK(PROJECT)]; });
    requestHistory.stored = [storedRequest("runs", PROJECT, RUNNING)];
    await openWorkers(page);
    onceCancelled(requestHistory, { commit: true, deliver: "abort" });
    await cancelOf(page, "runs").click();
    await confirm(page).click();
    await isIn(page, "runs", "cancelling");
    await expect(refusal(page)).toHaveCount(0);
    await quiet(page);
    expect(cancellations(requestHistory)).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test("a cancellation of unknown outcome is said to be open, never repeated by itself, and sent again under its key until that is spent", async ({ page }) => {
    const { requestHistory } = await mountInstallation(page, workers => { workers.stored = [RACK(PROJECT)]; });
    requestHistory.stored = [storedRequest("runs", PROJECT, RUNNING)];
    await openWorkers(page);
    const again = async (outcome: Outcome, sent: number) => {
      onceCancelled(requestHistory, outcome);
      await cancelOf(page, "runs").click();
      await confirm(page).click();
      await expect.poll(() => cancellations(requestHistory).length).toBe(sent);
      await expect(refusal(page)).toContainText(en("workers.requests.cancelOpen"));
      await expect(refusal(page)).toContainText("runs");
      await isIn(page, "runs", "running");
      await expect(cancelOf(page, "runs")).not.toHaveAttribute("aria-disabled", "true");
    };
    await again("abort", 1);
    await reload(page);
    await quiet(page);
    expect(cancellations(requestHistory)).toHaveLength(1);
    await again(systemRefusal("conflict", 409, "previous_attempt_outcome_unknown", null, "inspect_first"), 2);
    await cancelOf(page, "runs").click();
    await confirm(page).click();
    await isIn(page, "runs", "cancelling");
    await expect(refusal(page)).toHaveCount(0);
    const [first, second, third] = cancelKeys(requestHistory);
    expect(second).toBe(first);
    expect(third).toMatch(KEY);
    expect(third).not.toBe(first);
    expect(cancellations(requestHistory)).toEqual([{ requestId: "runs" }, { requestId: "runs" }, { requestId: "runs" }]);
  });

  test("a test that ends before the cancellation keeps its result, whether the question is still open or answered", async ({ page }) => {
    const { errors, requestHistory } = await mountInstallation(page, workers => { workers.stored = [RACK(PROJECT)]; });
    requestHistory.stored = [storedRequest("first", PROJECT, { ...RUNNING, createdAt: ago(1) }), storedRequest("second", PROJECT, { ...RUNNING, createdAt: ago(2) })];
    await openWorkers(page);
    await cancelOf(page, "first").click();
    await expect(confirm(page)).toBeEnabled();
    change(requestHistory, "first", PASSED);
    await confirm(page).click();
    await isIn(page, "first", "succeeded");
    await expect(shellNotice(page)).toContainText(en("workers.requests.cancelLate", { id: "first" }));

    await cancelOf(page, "second").click();
    await expect(confirm(page)).toBeEnabled();
    change(requestHistory, "second", PASSED);
    await comeBack(page);
    await expect(question(page, "second")).toContainText(en("workers.requests.cancelNothing"));
    await expect(confirm(page)).toBeDisabled();
    await page.keyboard.press("Escape");
    await isIn(page, "second", "succeeded");
    expect(cancellations(requestHistory)).toEqual([{ requestId: "first" }]);
    expect(errors).toEqual([]);
  });

  test("an open question goes with the row or the access it stands on, so nothing old can be confirmed", async ({ page }) => {
    const { errors, requestHistory } = await mountInstallation(page, workers => { workers.stored = [RACK(PROJECT)]; });
    const runs = storedRequest("runs", PROJECT, RUNNING);
    requestHistory.stored = [runs];
    await openWorkers(page);
    await cancelOf(page, "runs").click();
    await expect(confirm(page)).toBeEnabled();
    // A read that merely fails says nothing against it.
    requestHistory.override = () => systemRefusal("unavailable", 503, "database_unavailable", null, "retry");
    await comeBack(page);
    await expect.poll(() => searches(requestHistory).length).toBe(2);
    await quiet(page);
    await expect(question(page, "runs")).toBeVisible();
    requestHistory.override = () => systemRefusal("forbidden", 403, "permission_denied", null);
    // Five seconds later, which is as long as a failed read rests.
    await comeBack(page);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(rows(page)).toHaveCount(0);
    await expect(history(page)).toContainText(en("workers.requests.unread"));
    await expect(page.locator("[data-remote-heading]")).toBeFocused();

    requestHistory.override = null;
    await reload(page);
    await cancelOf(page, "runs").click();
    await expect(confirm(page)).toBeEnabled();
    requestHistory.stored = [storedRequest("newer", PROJECT)];
    await comeBack(page);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await shows(page, ["newer"]);
    expect(cancellations(requestHistory)).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("an account that loses the right to run tests while it is asked is left without the question", async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({}, {}, rolePermissions("operator")) });
    fixture.workers.stored = [RACK(FIXTURE_PROJECT_ID, SOMEBODY)];
    fixture.requestHistory.stored = [storedRequest("own", FIXTURE_PROJECT_ID, { submitter: SELF })];
    await openWorkers(page);
    await cancelOf(page, "own").click();
    await expect(confirm(page)).toBeEnabled();
    fixture.projects[0]!.permissions = rolePermissions("reader");
    await comeBack(page);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(rows(page)).toHaveCount(0);
    expect(cancellations(fixture.requestHistory)).toEqual([]);
    expect(fixture.errors).toEqual([]);
  });

  test("a right that is gone by the time of the cancellation is said in words, and nothing is cancelled", async ({ page }) => {
    const { requestHistory, installationPermissions } = await mountAdministrator(page, workers => { workers.stored = [RACK(FIXTURE_PROJECT_ID, SOMEBODY)]; });
    requestHistory.stored = [storedRequest("other", FIXTURE_PROJECT_ID, { submitter: SOMEBODY })];
    await openWorkers(page);
    await cancelOf(page, "other").click();
    installationPermissions.splice(0);
    await confirm(page).click();
    await expect(refusal(page)).toContainText(en("workers.requests.cancelDenied"));
    await expect(refusal(page)).not.toContainText("not_submitter");
    await isIn(page, "other", "waiting");
    expect(requestHistory.stored[0]).toMatchObject({ phase: "pending", cancellationRequested: false });
  });

  test("older pages, the way back and only my own keep their place while the list is read again", async ({ page }) => {
    const { errors, requestHistory } = await mountInstallation(page);
    const stored = series(45, PROJECT, index => ({ submitter: index % 2 === 0 ? null : SOMEBODY }));
    requestHistory.stored = stored;
    await openWorkers(page);
    await shows(page, ids(44, 25));
    expect(ids(44, 25)).toHaveLength(REMOTE_LIST_LIMIT);
    await expect(newer(page)).toBeDisabled();
    await older(page).click();
    await shows(page, ids(24, 5));
    await expect(page.locator("[data-remote-heading]")).toBeFocused();
    expect(searches(requestHistory).at(-1)).toEqual({ projectId: PROJECT, cursor: "r-25" });
    // What is sent meanwhile belongs to the first page.
    requestHistory.stored = [...stored, storedRequest("r-45", PROJECT, { createdAt: ago(0) })];
    await reload(page);
    await quiet(page);
    await shows(page, ids(24, 5));
    await older(page).click();
    await shows(page, ids(4, 0));
    await expect(older(page)).toBeDisabled();
    await newer(page).click();
    await shows(page, ids(24, 5));
    await newer(page).click();
    await shows(page, ids(45, 26));
    await expect(newer(page)).toBeDisabled();

    await older(page).click();
    await shows(page, ids(25, 6));
    // Another search has pages of its own.
    await mine(page).click();
    await expect(mine(page)).toBeChecked();
    await shows(page, ["r-45", ...ids(44, 0).filter((_, index) => index % 2 === 0).slice(0, 19)]);
    expect(searches(requestHistory).at(-1)).toEqual({ projectId: PROJECT, mine: true });
    await older(page).click();
    await shows(page, ids(44, 0).filter((_, index) => index % 2 === 0).slice(19));
    expect(searches(requestHistory).at(-1)).toEqual({ projectId: PROJECT, mine: true, cursor: "r-08" });

    // The request the page starts after is gone, and with it the page.
    requestHistory.stored = stored.filter(({ requestId }) => requestId !== "r-08");
    await reload(page);
    await shows(page, ids(44, 0).filter((_, index) => index % 2 === 0).filter(requestId => requestId !== "r-08").slice(0, 20));
    await expect(newer(page)).toBeDisabled();
    requestHistory.stored = stored.filter(({ submitter }) => submitter !== null);
    await reload(page);
    await expect(history(page)).toContainText(en("workers.requests.noneMine"));
    expect(errors).toEqual([]);
  });

  test("an answer for the project left behind never reaches the one on screen", async ({ page }) => {
    const { errors, requestHistory } = await mountInstallation(page);
    requestHistory.stored = [storedRequest("of-web", PROJECT), storedRequest("of-api", OTHER)];
    let answer = () => {};
    requestHistory.override = ({ body }) => ((body as { projectId?: string }).projectId === PROJECT ? new Promise<Outcome>(resolve => { answer = () => resolve(null); }) : null);
    await openWorkers(page);
    await expect.poll(() => searches(requestHistory)).toEqual([{ projectId: PROJECT }]);
    await expect(rows(page)).toHaveCount(0);
    await chooseRegistration(page, "Fixture API");
    await shows(page, ["of-api"]);
    answer();
    await quiet(page);
    await shows(page, ["of-api"]);
    await expect(history(page)).toHaveAttribute("data-remote-requests", OTHER);
    requestHistory.override = null;
    await chooseRegistration(page, "Fixture Web");
    await shows(page, ["of-web"]);
    expect(errors).toEqual([]);
  });

  test("a failed read keeps the page as an old one, and a refused one takes it away", async ({ page }) => {
    const { requestHistory } = await mountInstallation(page, workers => { workers.stored = [RACK(PROJECT)]; });
    requestHistory.stored = [storedRequest("runs", PROJECT, RUNNING)];
    await openWorkers(page);
    await shows(page, ["runs"]);
    requestHistory.override = () => systemRefusal("unavailable", 503, "database_unavailable", null, "retry");
    await reload(page);
    await expect(history(page).getByText(en("viewState.stale"))).toBeVisible();
    await shows(page, ["runs"]);
    requestHistory.override = null;
    change(requestHistory, "runs", PASSED);
    await reload(page);
    await isIn(page, "runs", "succeeded");
    await expect(page.getByText(en("viewState.stale"))).toHaveCount(0);
    requestHistory.override = () => systemRefusal("forbidden", 403, "permission_denied", null);
    await reload(page);
    await expect(history(page)).toContainText(en("workers.requests.unread"));
    await expect(rows(page)).toHaveCount(0);
    await expect(row(page, "rack")).toBeVisible();
  });

  test("an account whose right or login ends sees nothing of the history any more", async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({}, {}, rolePermissions("operator")) });
    fixture.workers.stored = [RACK(FIXTURE_PROJECT_ID, SOMEBODY)];
    fixture.requestHistory.stored = [storedRequest("own", FIXTURE_PROJECT_ID, { submitter: SELF })];
    await openWorkers(page);
    await shows(page, ["own"]);
    fixture.session = null;
    await reload(page);
    await signIn(page);
    await openWorkers(page);
    await shows(page, ["own"]);
    fixture.projects[0]!.permissions = rolePermissions("reader");
    await button(page, "workers.refresh").click();
    await expect(page.getByText(en("workers.denied"))).toBeVisible();
    await expect(history(page)).toHaveCount(0);
    await expect(rows(page)).toHaveCount(0);
  });

  test("the history follows the pace of the workers with one read each, and rests while the tab is hidden", async ({ page }) => {
    const { requestHistory, operations } = await mountInstallation(page, workers => { workers.stored = [RACK(PROJECT)]; }, { beforeGoto: () => page.clock.install() });
    requestHistory.stored = [storedRequest("runs", PROJECT, RUNNING)];
    await openWorkers(page);
    await shows(page, ["runs"]);
    await quiet(page);
    const statuses = () => operations.filter(({ operation, body }) => operation === "project.status" && (body as { projectId?: string; compact?: boolean }).projectId === PROJECT).length;
    const before = statuses();
    expect(searches(requestHistory)).toHaveLength(1);
    for (const read of [1, 2]) {
      await page.clock.fastForward(15_000);
      await expect.poll(() => searches(requestHistory).length).toBe(1 + read);
      await quiet(page);
      expect([searches(requestHistory).length, statuses()]).toEqual([1 + read, before + read]);
    }
    await hide(page, true);
    await page.clock.fastForward(60_000);
    await quiet(page);
    expect([searches(requestHistory).length, statuses()]).toEqual([3, before + 2]);
    change(requestHistory, "runs", PASSED);
    await hide(page, false);
    await isIn(page, "runs", "succeeded");
  });

  test("a worker that joined the project is shown its own success there, dated, and as long as the last answer says so", async ({ page }) => {
    const { errors, requestHistory, workers } = await mountInstallation(page, state => { state.stored = [storedWorker("rack", OTHER, { name: "Rack" })]; });
    requestHistory.stored = [
      storedRequest("another-project", OTHER, PASSED), storedRequest("another-worker", PROJECT, { ...PASSED, workerId: "laptop" }),
      storedRequest("before-this-registration", PROJECT, { ...PASSED, generation: 0 }),
      ...series(REMOTE_LIST_LIMIT + 5, PROJECT, () => ({ phase: "completed", attempt: storedAttempt("failed", { failureKind: "execution", errorCode: "test_failed" }) })),
    ];
    await openWorkers(page);
    await fill(page, "Rack", "rack");
    await save(page).click();
    await expect.poll(() => searches(requestHistory).at(-1)).toEqual({ projectId: PROJECT, workerId: "rack", succeeded: true });
    await quiet(page);
    await expect(success(page)).toHaveCount(0);
    await expect(page.getByText(en("workers.setup.joined"))).toBeVisible();
    await expect(reached(page)).toContainText(en("workers.contact.joined"));

    // Older than a whole page of failures.
    const finishedAt = ago(3 * 24 * 60);
    requestHistory.stored.push(storedRequest("ran", PROJECT, { phase: "completed", createdAt: ago(3 * 24 * 60 + 5), presetId: "node:lint", attempt: storedAttempt("succeeded", { finishedAt }) }));
    await comeBack(page);
    await expect(success(page)).toHaveAttribute("data-worker-success", "ran");
    await expect(success(page)).toContainText("node:lint");
    await expect(success(page)).toContainText(await page.evaluate(at => new Date(at).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" }), finishedAt));
    await expect(success(page)).toContainText(en("workers.setup.successHint"));
    await expect(reached(page)).toContainText(en("workers.contact.connected"));
    await expect(guide(page)).not.toContainText(en("workers.setup.joined"));
    // It says nothing of the file on the other machine now, so its steps stay.
    await expect(page.locator('[data-worker-stage="mapping"]')).toBeVisible();
    await expect(history(page)).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("worker-joined-success.png"), fullPage: true, animations: "disabled" });

    requestHistory.override = () => systemRefusal("unavailable", 503, "database_unavailable", null, "retry");
    await comeBack(page);
    await expect(success(page)).toHaveCount(0);
    requestHistory.override = null;
    await page.locator("[data-worker-back]").click();
    // Registered anew meanwhile: what the earlier registration ran proves nothing of this one.
    await row(page, "rack").locator("[data-worker-setup]").click();
    await expect(success(page)).toBeVisible();
    workers.stored[0]!.generation = 2;
    await page.locator("[data-worker-back]").click();
    const asked = searches(requestHistory).length;
    await row(page, "rack").locator("[data-worker-setup]").click();
    await expect.poll(() => searches(requestHistory).slice(asked)).toContainEqual({ projectId: PROJECT, workerId: "rack", succeeded: true });
    await quiet(page);
    await expect(success(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("a worker registered anew while its setup page is open is not shown its earlier success again, however late the answer comes", async ({ page }) => {
    const { errors, requestHistory, workers } = await mountInstallation(page, state => { state.stored = [RACK(PROJECT)]; });
    requestHistory.stored = [storedRequest("ran", PROJECT, PASSED)];
    await openWorkers(page);
    await row(page, "rack").locator("[data-worker-setup]").click();
    await expect(success(page)).toHaveAttribute("data-worker-success", "ran");
    await quiet(page);

    // As long as nothing changed, the last answer stays while the next one is on its way.
    const first = searches(requestHistory).length;
    let release = held(requestHistory);
    await comeBack(page);
    await expect.poll(() => searches(requestHistory).length).toBe(first + 1);
    await quiet(page);
    await expect(success(page)).toBeVisible();
    release();
    await quiet(page);
    await expect(success(page)).toBeVisible();
    expect(searches(requestHistory)).toHaveLength(first + 1);

    Object.assign(workers.stored[0]!, { generation: 2, lastContactAt: null });
    await comeBack(page);
    await expect(reached(page)).toHaveAttribute("data-worker-contact", "waiting");
    await expect(success(page)).toHaveCount(0);
    const seen = await watchSuccess(page);
    release = held(requestHistory);
    contact(workers, "rack");
    // The page asks often while it waits for this contact, and then once for a success.
    await expect(reached(page)).toHaveAttribute("data-worker-contact", "working", { timeout: 10_000 });
    await expect.poll(() => searches(requestHistory).length).toBe(first + 2);
    await quiet(page);
    expect(await seen()).toBe(false);
    release();
    await quiet(page);
    expect(await seen()).toBe(false);
    expect(searches(requestHistory)).toHaveLength(first + 2);

    requestHistory.stored.push(storedRequest("ran-again", PROJECT, { ...PASSED, generation: 2 }));
    await comeBack(page);
    await expect(success(page)).toHaveAttribute("data-worker-success", "ran-again");
    expect(errors).toEqual([]);
  });

  test("a worker given to another account and back while its setup page is open is not shown its earlier success again", async ({ page }) => {
    const { errors, requestHistory, workers } = await mountAdministrator(page, state => { state.stored = [RACK(FIXTURE_PROJECT_ID, SOMEBODY)]; }, { agents: { [SOMEBODY]: ["executor"], "agent-new": ["executor"] } });
    requestHistory.stored = [storedRequest("ran", FIXTURE_PROJECT_ID, { ...PASSED, submitter: SELF })];
    await openWorkers(page);
    await row(page, "rack").locator("[data-worker-setup]").click();
    await expect(success(page)).toHaveAttribute("data-worker-success", "ran");
    await quiet(page);

    const before = searches(requestHistory).length;
    const release = held(requestHistory);
    // It reports between two reads each time, so the page never sees it without a contact.
    Object.assign(workers.stored[0]!, { accountId: "agent-new", generation: 2 });
    await comeBack(page);
    await expect.poll(() => searches(requestHistory).length).toBe(before + 1);
    await expect(success(page)).toHaveCount(0);
    const seen = await watchSuccess(page);
    Object.assign(workers.stored[0]!, { accountId: SOMEBODY, generation: 3 });
    await comeBack(page);
    await expect.poll(() => searches(requestHistory).length).toBe(before + 2);
    await quiet(page);
    expect(await seen()).toBe(false);
    release();
    await quiet(page);
    expect(await seen()).toBe(false);
    expect(searches(requestHistory)).toHaveLength(before + 2);
    expect(errors).toEqual([]);
  });

  test("with all projects one is chosen for its history, also one without a registration, and only that is read", async ({ page }) => {
    const { errors, requestHistory } = await mountInstallation(page, undefined, { registry: { projects: [
      { projectId: OTHER, name: "Fixture API", registrationIds: ["api"] }, { projectId: PROJECT, name: "Fixture Web", registrationIds: ["web"] }, { projectId: "p-remote", name: "Remote only", registrationIds: [] },
    ] } });
    requestHistory.stored = [storedRequest("of-web", PROJECT), storedRequest("of-remote", "p-remote", { ...RUNNING, workerId: "far-box" })];
    await chooseRegistration(page, en("projectSwitcher.all"));
    await openView(page, "workers.title");
    // The registrations have their workers still behind the list above.
    await expect(page.getByText(en("workers.chooseHint"))).toBeVisible();
    const choice = page.locator("[data-remote-project]").getByRole("combobox");
    await expect(choice).toBeVisible();
    await quiet(page);
    expect(searches(requestHistory)).toEqual([]);
    const choose = async (name: string) => { await choice.click(); await page.getByRole("option", { name: new RegExp(`^${name}`) }).click(); };
    await choose("Remote only");
    await shows(page, ["of-remote"]);
    await expect(sentTest(page, "of-remote")).toContainText("far-box");
    await expect(page.locator("[data-worker-register]")).toHaveCount(0);
    await choose("Fixture Web");
    await shows(page, ["of-web"]);
    await expect(history(page)).toHaveAttribute("data-remote-requests", PROJECT);
    expect(searches(requestHistory)).toEqual([{ projectId: "p-remote" }, { projectId: PROJECT }]);
    expect(errors).toEqual([]);
  });

  test("a session without any registration still reaches the history of a project it may run tests in", async ({ page }) => {
    const { errors, requestHistory } = await mountAccount(page, { preAuthenticated: true, search: "?view=workers", projects: [
      project("p-remote", "Remote only", [], { permissions: rolePermissions("operator") }), project("p-read", "Read only", [], { permissions: rolePermissions("reader") }),
    ] });
    requestHistory.stored = [storedRequest("of-remote", "p-remote", { submitter: SELF })];
    await expect(page.getByText(en("shell.noRegistrations"), { exact: true })).toBeVisible();
    const choice = page.locator("[data-remote-project]").getByRole("combobox");
    await choice.click();
    await expect(page.getByRole("option")).toHaveCount(1);
    await page.getByRole("option", { name: /^Remote only/ }).click();
    await shows(page, ["of-remote"]);
    await cancelOf(page, "of-remote").click();
    await confirm(page).click();
    await isIn(page, "of-remote", "cancelled");
    expect(searches(requestHistory).every(body => (body as { projectId: string }).projectId === "p-remote")).toBe(true);
    expect(errors).toEqual([]);
  });

  test("the keyboard alone filters, turns the page and cancels", async ({ page }) => {
    const { requestHistory } = await mountInstallation(page);
    requestHistory.stored = series(22, PROJECT, index => (index === 21 ? RUNNING : {}));
    await openWorkers(page);
    await shows(page, ids(21, 2));
    await mine(page).focus();
    await page.keyboard.press("Space");
    await expect(mine(page)).toBeChecked();
    await expect(mine(page)).toBeFocused();
    await shows(page, ids(21, 2));
    await older(page).focus();
    await page.keyboard.press("Enter");
    await shows(page, ids(1, 0));
    await expect(page.locator("[data-remote-heading]")).toBeFocused();
    await newer(page).focus();
    await page.keyboard.press("Enter");
    await shows(page, ids(21, 2));
    await cancelOf(page, "r-21").focus();
    await page.keyboard.press("Enter");
    // The answer that changes nothing comes first.
    await expect(question(page, "r-21").getByRole("button", { name: en("workers.requests.cancelKeep"), exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(cancelOf(page, "r-21")).toBeFocused();
    expect(cancellations(requestHistory)).toEqual([]);
    await page.keyboard.press("Enter");
    await expect(question(page, "r-21")).toBeVisible();
    await page.keyboard.press("Shift+Tab");
    await expect(confirm(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await isIn(page, "r-21", "cancelling");
    await expect(sentTest(page, "r-21").getByRole("heading")).toBeFocused();
    expect(cancellations(requestHistory)).toEqual([{ requestId: "r-21" }]);
  });

  for (const locale of ["en", "pl"] as const) test(`every state fits any width in both themes, also with text of twice the size, in ${locale}`, async ({ page }) => {
    test.setTimeout(60_000);
    const { errors, requestHistory } = await mountAdministrator(page, workers => { workers.stored = [storedWorker("rack", FIXTURE_PROJECT_ID, { name: "Server rack in the basement of the second building", accountId: SOMEBODY })]; });
    const long = `${"a-request-with-a-long-name-".repeat(4)}end`;
    requestHistory.stored = [
      storedRequest(long, FIXTURE_PROJECT_ID, { ...RUNNING, submitter: SOMEBODY, createdAt: ago(0), workerId: "a-worker-without-a-registration-".repeat(3).slice(0, -1), presetId: "node:test:a-preset-with-a-very-long-name-that-does-not-break" }),
      ...everyState(FIXTURE_PROJECT_ID, { submitter: SELF }), ...series(22, FIXTURE_PROJECT_ID, index => ({ createdAt: ago(100 - index) })),
    ];
    if (locale === "pl") await selectLanguage(page);
    await openWorkers(page, { locale });
    await expect(rows(page)).toHaveCount(REMOTE_LIST_LIMIT);
    const fits = async (width: number, what: string) => {
      const wide = await page.evaluate(most => (document.documentElement.scrollWidth <= most ? [] : [...document.querySelectorAll("body *")]
        .filter(element => element.getBoundingClientRect().right > most + 1).map(element => `${element.tagName} ${Math.round(element.getBoundingClientRect().right)} ${element.textContent?.slice(0, 40)}`)), width);
      expect.soft(wide, `${what} at ${width}`).toEqual([]);
      expect.soft(await accessibilityFaults(view(page)), `${what} at ${width}`).toEqual([]);
    };
    for (const [width, height, theme, size, picture] of [
      [1440, 1000, "light", 100, "light-wide"], [1024, 768, "dark", 100, null], [768, 1000, "light", 200, null], [390, 844, "dark", 100, "dark-narrow"], [390, 844, "light", 200, null], [320, 480, "light", 100, null],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(({ dark, scale }) => { document.documentElement.classList.toggle("dark", dark); document.documentElement.style.fontSize = `${scale}%`; }, { dark: theme === "dark", scale: size });
      await expect(sentTest(page, long)).toBeVisible();
      await fits(width, "history");
      if (picture) await page.screenshot({ path: test.info().outputPath(`remote-requests-${picture}-${locale}.png`), fullPage: true, animations: "disabled" });
      await cancelOf(page, long).click();
      await expect(page.getByRole("alertdialog", { name: translate(locale, "workers.requests.cancelTitle", { id: long }) })).toBeVisible();
      await fits(width, "question");
      await confirm(page).scrollIntoViewIfNeeded();
      await expect(confirm(page)).toBeInViewport({ ratio: 1 });
      if (picture) await page.screenshot({ path: test.info().outputPath(`remote-requests-cancel-${picture}-${locale}.png`), animations: "disabled" });
      await page.keyboard.press("Escape");
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
    }
    expect(cancellations(requestHistory)).toEqual([]);
    expect(errors).toEqual([]);
  });
}

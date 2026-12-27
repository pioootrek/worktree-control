import { expect, test, type Page } from "@playwright/test";

import { translate, type TranslationKey } from "../../src/i18n/messages";
import type { EventKind } from "../../src/shared/contracts/event-operations";
import { FIXTURE_PROJECT_ID, fixtureRegistration, mountAccount, type AccountFixtureOptions, type FixtureProject } from "./account-fixture";
import { publicError } from "./account-operations-fixture";
import { chooseRegistration, strip } from "./account-projects-support";
import { en, openSecurity, signOut } from "./account-support";
import { emitChange, emitEvent, emitKnowledgeChange, endStreams, openedStreams, openStreams, quiet } from "./event-fixture";
import { recordReads } from "./read-recorder";
import { knowledgeProject, mainNavigation, openView, selectLanguage } from "./shell-actions";

/**
 * The tab's one event stream (`events.subscribe`, D3-8b) with an account's cookie: what an event makes the page read
 * again, a refused or lost stream, and the one stream every view shares. `live-updates.spec.ts` proves the same page with
 * the installation's token, and `session-reads.spec.ts` holds the whole budget.
 */

const FORBIDDEN = publicError("forbidden", 403, "permission_denied", "none", null);
const OTHER_PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const LIST = ["session.describe", "project.list"];
const STATUS = `project.status ${FIXTURE_PROJECT_ID}`;
const OTHER_STATUS = `project.status ${OTHER_PROJECT_ID}`;
const COUNTS = ["test_queue.read", "capacity.read"];

const twoProjects = (): FixtureProject[] => [
  { projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [fixtureRegistration("web")] },
  { projectId: OTHER_PROJECT_ID, name: "Fixture API", status: "active", registrations: [fixtureRegistration("api", { port: 3100 })] },
];
const accountSignIn = (page: Page) => page.getByRole("heading", { name: "Account sign-in" });
const streams = async (page: Page) => [await openStreams(page), await openedStreams(page)];
const focusWindow = (page: Page) => page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate(value => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

/** Worktrees with `web` on screen and everything read; the reads recorded so far are forgotten. */
async function mountTwoProjects(page: Page, options: AccountFixtureOptions = {}) {
  const reads = recordReads(page);
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: twoProjects(), ...options });
  await chooseRegistration(page, "web");
  await expect(strip(page)).toBeVisible();
  await quiet(page);
  reads.forget();
  return { fixture, reads };
}

test("an event reads exactly what it names of the open view, and never a Git scan", async ({ page }) => {
  const { fixture, reads } = await mountTwoProjects(page);
  const events: Array<[EventKind[], string[], string[]]> = [
    [["runtime"], ["web"], [STATUS, "capacity.read"]],
    [["reservation"], ["web"], [...LIST, STATUS]],
    [["metadata"], ["web"], [...LIST, STATUS, "config.read web"]],
    [["topology"], ["api"], [...LIST, OTHER_STATUS]],
    [["runtime"], [], [...LIST, STATUS, OTHER_STATUS, "capacity.read"]],
    [["storage"], ["web"], ["storage.read web"]],
    [["storage"], ["api"], []],
    [["tests"], ["web"], ["test_queue.read"]],
    [["logs"], ["web"], []],
  ];
  for (const [kinds, registrationIds, expected] of events) {
    await test.step(`${kinds.join("+")} of ${registrationIds.join("+") || "all"}`, async () => {
      await emitChange(page, kinds, registrationIds);
      await reads.expect(expected);
    });
  }
  await emitEvent(page, "heartbeat");
  await reads.expect([]);
  await focusWindow(page);
  await reads.expect([...LIST, STATUS, OTHER_STATUS, ...COUNTS, "config.read web"]);

  // Tests shows the runs, beside the trees an event marked, and follows its own registration alone.
  await openView(page, "dashboard.navTests");
  await reads.expect(["project.worktrees web", "test_run.history_list web"]);
  await emitChange(page, ["tests"], ["api"]);
  await reads.expect(["test_queue.read"]);
  await emitChange(page, ["tests"], ["web"]);
  await reads.expect(["test_queue.read", "test_run.history_list web"]);

  // Reopened: everything shown is read again but the trees, which were scanned a moment ago.
  await endStreams(page);
  await reads.expect([...LIST, STATUS, OTHER_STATUS, ...COUNTS, "test_run.history_list web"]);
  expect(await streams(page)).toEqual([1, 2]);
  expect(fixture.errors).toEqual([]);
});

test("a Knowledge change rereads its own project, also when another project's change follows at once", async ({ page }) => {
  const { fixture, reads } = await mountTwoProjects(page);
  await openView(page, "knowledge.title");
  await page.getByLabel(en("knowledge.project"), { exact: true }).click();
  await page.getByRole("option", { name: "Fixture Web", exact: true }).click();
  await expect(knowledgeProject(page)).toHaveText("Fixture Web");
  await quiet(page);
  reads.forget();
  const backlog = () => reads.sent().filter(read => read === `knowledge.tasks ${FIXTURE_PROJECT_ID}`).length;

  await emitKnowledgeChange(page, [OTHER_PROJECT_ID]);
  await reads.expect([]);
  await emitKnowledgeChange(page, [FIXTURE_PROJECT_ID]);
  await expect.poll(backlog).toBe(1);
  // Both frames arrive before the page renders again; the later one must not hide the earlier one.
  await page.evaluate(ids => {
    const { fixtureEvents } = window as unknown as { fixtureEvents: { emit(type: string, data: unknown): void } };
    for (const id of ids) fixtureEvents.emit("knowledge-changed", { projectIds: [id] });
  }, [FIXTURE_PROJECT_ID, OTHER_PROJECT_ID]);
  await expect.poll(backlog).toBe(2);
  await quiet(page);
  expect(backlog()).toBe(2);
  // A runtime event is not Knowledge's.
  reads.forget();
  await emitChange(page, ["runtime"], ["web"]);
  await reads.expect([STATUS, "capacity.read"]);
  await endStreams(page);
  await expect.poll(backlog).toBe(1);
  expect(fixture.errors).toEqual([]);
});

test("a denied stream shows the authority that is left and keeps the session", async ({ page }) => {
  const { fixture, reads } = await mountTwoProjects(page);
  fixture.projects.splice(0, 1);
  fixture.events.refusal = FORBIDDEN;
  await endStreams(page);
  await expect(strip(page, "api")).toBeVisible();
  await expect(page.locator("[data-project-removed]")).toHaveText(en("shell.projectRemoved", { name: "web" }));
  await expect(strip(page)).toHaveCount(0);
  await quiet(page);
  expect(reads.sent().filter(read => read === "project.list").length).toBeGreaterThanOrEqual(1);
  await expect(accountSignIn(page)).toHaveCount(0);
  expect(fixture.session).not.toBeNull();
  expect(fixture.events.calls).toHaveLength(2);
  expect(fixture.errors).toEqual([]);
});

test("a stream refused because the controller cannot use its data keeps the view, says why and is back within seconds", async ({ page }) => {
  const { fixture } = await mountTwoProjects(page, { clock: true });
  fixture.events.refusal = publicError("unavailable", 503, "database_unavailable", "retry", null);
  await endStreams(page);
  await page.clock.runFor(1_000);
  const notice = page.locator("[data-refresh-failure]");
  await expect(notice).toHaveAttribute("data-refresh-failure", "dataUnavailable");
  await expect(notice).toContainText(en("dashboard.refresh.dataUnavailable"));
  await expect(strip(page)).toBeVisible();
  await expect(accountSignIn(page)).toHaveCount(0);
  await quiet(page);
  fixture.events.refusal = null;
  await page.clock.runFor(5_000);
  await expect.poll(() => openStreams(page)).toBe(1);
  await expect(notice).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("the open view goes when a changed role no longer allows it, within a minute and without an event", async ({ page }) => {
  const { fixture, reads } = await mountTwoProjects(page, { clock: true });
  await openView(page, "dashboard.navTests");
  await expect(page.locator("[data-tests-dashboard]")).toBeVisible();
  await quiet(page);
  reads.forget();
  for (const project of fixture.projects) project.permissions = ["project:read"];
  await page.clock.fastForward(60_000);
  await expect(page.getByText(en("shell.viewDenied", { view: en("dashboard.navTests"), permission: "tests:read" }), { exact: true })).toBeVisible();
  await expect(page.locator("[data-tests-dashboard]")).toHaveCount(0);
  await expect(mainNavigation(page).getByRole("button", { name: en("dashboard.navTests"), exact: true })).toHaveCount(0);
  await quiet(page);
  expect(reads.sent().filter(read => read === "session.describe")).toHaveLength(1);
  expect(reads.sent().filter(read => read.startsWith("test_run."))).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("output shown under a right since lost goes, also when the list cannot be read", async ({ page }) => {
  const OUTPUT = "fixture-captured-output-7c1e";
  const projects = twoProjects();
  Object.assign(projects[0]!.registrations[0]!, { phase: "failed", failure: { code: "port_in_use", details: OUTPUT } });
  const { fixture } = await mountTwoProjects(page, { clock: true, projects });
  const alert = page.locator('[data-runtime-failure="port_in_use"]');
  await alert.getByText(en("project.technicalDetails"), { exact: true }).click();
  await expect(alert.getByText(OUTPUT, { exact: true })).toBeVisible();

  for (const project of fixture.projects) project.permissions = ["project:read"];
  await page.route("**/api/operations/project.list", route => route.abort());
  await page.clock.fastForward(60_000);
  await expect(page.locator('[data-refresh-failure="stale"]')).toBeVisible();
  // The card stays as possibly out of date, with the fixed text of the failure alone.
  await expect(alert).toContainText(en("failure.port_in_use.message"));
  await expect(alert.getByText(en("project.technicalDetails"), { exact: true })).toHaveCount(0);
  await expect(page.getByText(OUTPUT)).toHaveCount(0);
});

test("a project the role no longer reads goes, also when the list cannot be read", async ({ page }) => {
  const { fixture } = await mountTwoProjects(page, { clock: true });
  const gone = fixture.projects[1]!, kept = fixture.projects[0]!;
  await page.route("**/api/operations/project.list", route => route.abort());
  fixture.projects.splice(1, 1);
  await page.clock.fastForward(60_000);
  await expect(page.locator('[data-refresh-failure="stale"]')).toBeVisible();
  await page.getByRole("combobox", { name: en("projectSwitcher.label") }).click();
  await expect(page.getByRole("option", { name: new RegExp(kept.registrations[0]!.name) })).toHaveCount(1);
  await expect(page.getByRole("listbox")).not.toContainText(gone.name);
  await expect(page.getByRole("listbox")).not.toContainText(gone.registrations[0]!.name);
});

test("a stream refused with 401 ends the session with its notice", async ({ page }) => {
  const { fixture } = await mountTwoProjects(page);
  fixture.session = null;
  await endStreams(page);
  await expect(accountSignIn(page)).toBeVisible();
  await expect(page.locator("[data-sign-in-notice]")).toContainText(en("account.sessionLost"));
  await expect(strip(page)).toHaveCount(0);
  // Longer than the first retry delay of a lost stream.
  await page.waitForTimeout(1_500);
  expect(fixture.events.calls).toHaveLength(2);
  expect(await openStreams(page)).toBe(0);
  expect(fixture.errors).toEqual([]);
});

test("every view shares the one stream, which carries the cookie alone and closes at sign-out", async ({ page }) => {
  const { fixture } = await mountTwoProjects(page);
  const views: TranslationKey[] = [
    "dashboard.navTests", "dashboard.navAnalysis", "dashboard.navResources", "project.logs", "dashboard.navConfiguration", "knowledge.title", "layout.system", "account.tab.roles",
  ];
  for (const view of views) {
    await openView(page, view);
    await quiet(page);
    expect(await streams(page), view).toEqual([1, 1]);
  }
  await openSecurity(page);
  await quiet(page);
  expect(await streams(page)).toEqual([1, 1]);
  await signOut(page);
  await expect(accountSignIn(page)).toBeVisible();
  await expect.poll(() => openStreams(page)).toBe(0);
  expect(fixture.events.calls).toMatchObject([{ method: "POST", body: {}, authorization: null, productToken: null, coordination: null }]);
  expect(fixture.errors).toEqual([]);
});

test("a tab hidden for a minute closes its stream, reads nothing meanwhile and reads again when it is shown", async ({ page }) => {
  const { fixture, reads } = await mountTwoProjects(page, { clock: true });
  await setHidden(page, true);
  await page.clock.fastForward(50_000);
  await quiet(page);
  expect(await streams(page)).toEqual([1, 1]);
  await page.clock.fastForward(10_000);
  await expect.poll(() => streams(page)).toEqual([0, 1]);
  await reads.expect([]);
  Object.assign(fixture.projects[0]!.registrations[0]!, { phase: "running", startedAt: "2026-01-01T11:00:00.000Z" });
  await setHidden(page, false);
  await expect.poll(() => streams(page)).toEqual([1, 2]);
  await expect(strip(page)).toContainText(en("phase.running"));
  await reads.expect([...LIST, STATUS, OTHER_STATUS, ...COUNTS, "config.read web", "project.worktrees web", "storage.read web"]);
  expect(fixture.errors).toEqual([]);
});

for (const [locale, width] of [["en", 1280], ["en", 320], ["pl", 1280], ["pl", 320]] as const) {
  test(`a runtime event shows why a start failed, in ${locale} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { fixture } = await mountTwoProjects(page);
    if (locale === "pl") await selectLanguage(page);
    const alert = page.locator('[data-runtime-failure="port_in_use"]');
    await expect(page.locator("[data-runtime-failure]")).toHaveCount(0);
    Object.assign(fixture.projects[0]!.registrations[0]!, { phase: "failed", failure: { code: "port_in_use" } });
    await emitChange(page, ["runtime"], ["web"]);
    await expect(alert).toContainText(translate(locale, "failure.port_in_use.title", { port: 3000 }));
    await expect(alert).toContainText(translate(locale, "failure.port_in_use.message"));
    await expect(alert).toContainText(translate(locale, "failure.port_in_use.suggestion"));
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    expect(fixture.errors).toEqual([]);
  });
}

import { expect, test, type Page } from "@playwright/test";

import { translate, type Locale, type TranslationKey } from "../../src/i18n/messages";
import type { EventKind } from "../../src/shared/contracts/event-operations";
import { FIXTURE_PROJECT_ID, fixtureRegistration, mountAccount, type AccountFixtureOptions, type FixtureProject } from "./account-fixture";
import { publicError } from "./account-operations-fixture";
import {
  dashboardFixture, emitChange, emitEvent, emitKnowledgeChange, endStreams, FIXTURE_INSTALLATION_TOKEN, mountDashboard, openedStreams, openStreams, quiet,
  type FixtureRegistry,
} from "./dashboard-fixture";
import { openPreferences, selectLanguage } from "./shell-actions";
import { systemRefusal } from "./system-fixture";

/**
 * What the tab's one event stream (`events.subscribe`, D3-8b) makes each dashboard read again: exactly what an event
 * names of what the open view shows, all of that whenever the stream opens, and a Git scan (`project.worktrees`) at most
 * once a minute and never for a heartbeat, a regained focus or a log line. `session-reads.spec.ts` holds the whole budget.
 */

const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
const FORBIDDEN = publicError("forbidden", 403, "permission_denied", "none", null);
const OPERATIONS = "/api/operations/";

/** The reads the page sends, each as its operation and the registration or project it names. */
function recordReads(page: Page) {
  let reads: string[] = [];
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (!pathname.startsWith(OPERATIONS)) return;
    const operation = pathname.slice(OPERATIONS.length);
    // The tab's binding, the stream itself and the metrics poll of a running server follow no event.
    if (operation.startsWith("coordination.") || operation.startsWith("events.") || operation === "runtime.metrics") return;
    const { registrationId, projectId } = (request.postDataJSON() ?? {}) as { registrationId?: string; projectId?: string };
    reads.push([operation, registrationId ?? projectId].filter(Boolean).join(" "));
  });
  return {
    /** The page sends exactly these reads, in any order, and then none; the next call starts from here. */
    async expect(expected: readonly string[]) {
      const sorted = [...expected].sort();
      await expect.poll(() => [...reads].sort()).toEqual(sorted);
      await quiet(page);
      expect([...reads].sort()).toEqual(sorted);
      reads = [];
    },
    sent: () => reads,
    forget: () => { reads = []; },
  };
}

async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate(value => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}
const focusWindow = (page: Page) => page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const streams = async (page: Page) => [await openStreams(page), await openedStreams(page)];

// Installation dashboard ---------------------------------------------------------------------------------------------

const LIST = ["session.describe", "project.list"];
const STATUSES = ["project.status p-web", "project.status p-api"];
const COMMON = [...LIST, ...STATUSES, "test_queue.read", "capacity.detail_read", "diagnostics.mcp"];
/** Worktrees opened on one registration: its structure, its trees from Git and their sizes. */
const shown = (id: string) => [...COMMON, `config.read ${id}`, `project.worktrees ${id}`, `storage.read ${id}`];
/** The same view within a minute of its last scan. */
const reread = (id: string) => [...COMMON, `config.read ${id}`, `storage.read ${id}`];
/** The start, and the first `ready`, which repeats it without the scan and the sizes. */
const START = [...shown("api"), ...COMMON, "config.read api"];

/** `web` and `api` in projects of their own, and `solo` in none; `api`, the first by name, is selected. */
function threeRegistrations() {
  const data = dashboardFixture();
  for (const [id, name, port] of [["api", "Fixture API", 3001], ["solo", "Fixture Solo", 3002]] as const) {
    const snapshot = structuredClone(data.projects[0]!);
    Object.assign(snapshot.project, { id, name, port, repositoryPath: `/fixture/${id}` });
    data.projects.push(snapshot);
  }
  const registry: FixtureRegistry & Required<Pick<FixtureRegistry, "projects">> = {
    projects: [{ projectId: "p-web", name: "Web", registrationIds: ["web"] }, { projectId: "p-api", name: "API", registrationIds: ["api"] }],
  };
  return { data, registry };
}

async function mountThree(page: Page, options: Parameters<typeof mountDashboard>[2] = {}) {
  const { data, registry } = threeRegistrations();
  const reads = recordReads(page);
  const fixture = await mountDashboard(page, data, { registry, ...options });
  return { ...fixture, data, registry, reads };
}

async function choose(page: Page, name: string) {
  await page.getByRole("combobox", { name: en("projectSwitcher.label") }).click();
  await page.getByRole("option", { name: new RegExp(name) }).click();
}
const card = (page: Page, id: string) => page.locator(`[data-project-id="${id}"]`);
const signInHeading = (page: Page) => page.getByRole("heading", { name: en("access.title"), exact: true });

test("Installation: the first ready reads what the view shows once more, and each event exactly what it names of that", async ({ page }) => {
  const { reads, errors, requests } = await mountThree(page);
  await reads.expect(START);

  const events: Array<[EventKind[], string[], string[]]> = [
    [["runtime"], ["web"], ["project.status p-web", "capacity.detail_read"]],
    // The runs show in Tests and the sizes of another registration nowhere here; the queue's count shows everywhere.
    [["tests"], ["web"], ["test_queue.read"]],
    [["storage"], ["web"], []],
    [["storage"], ["api"], ["storage.read api"]],
    [["controller"], [], ["test_queue.read", "capacity.detail_read", "diagnostics.mcp"]],
    [["reservation"], ["web"], [...LIST, "project.status p-web"]],
    // Another registration's trees are marked and read when it is shown.
    [["topology"], ["web"], [...LIST, "project.status p-web"]],
    [["metadata"], ["api"], [...LIST, "project.status p-api", "config.read api"]],
    // A parentless registration has no status of its own: the list carries its placement.
    [["runtime"], ["solo"], [...LIST, "capacity.detail_read"]],
    // One frame about two kinds and two registrations.
    [["runtime", "tests"], ["web", "api"], [...STATUSES, "capacity.detail_read", "test_queue.read"]],
    [["tests"], [], ["test_queue.read"]],
  ];
  for (const [kinds, registrationIds, expected] of events) {
    await test.step(`${kinds.join("+")} of ${registrationIds.join("+") || "all"}`, async () => {
      await emitChange(page, kinds, registrationIds);
      await reads.expect(expected);
    });
  }

  await emitEvent(page, "heartbeat");
  await reads.expect([]);
  // A regained focus reads the lists and details, and scans nothing.
  await focusWindow(page);
  await reads.expect([...COMMON, "config.read api"]);
  expect(await streams(page)).toEqual([1, 1]);
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});

test("Installation: a stream ended in order is reopened without a notice; a broken one says so until it is back. Both reread the view once", async ({ page }) => {
  const { reads, events, errors } = await mountThree(page);
  const notice = page.locator('[data-refresh-failure="connectionLost"]');
  await reads.expect(START);

  await endStreams(page);
  await reads.expect(reread("api"));
  expect(await streams(page)).toEqual([1, 2]);
  await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);

  events.refusal = { status: 500, json: {} };
  await endStreams(page, true);
  await expect(notice).toContainText(en("dashboard.connectionLost"));
  await expect(card(page, "api")).toBeVisible();
  // While the stream is away nothing else is asked for in its place.
  await reads.expect([]);
  events.refusal = null;
  await expect.poll(() => openStreams(page), { timeout: 15_000 }).toBe(1);
  await reads.expect(reread("api"));
  await expect(notice).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("Installation: a denied stream rereads the view once, keeps the session and is asked for again slowly", async ({ page }) => {
  const { reads, events, errors, data, registry } = await mountThree(page, { beforeGoto: () => page.clock.install() });
  await choose(page, "Fixture Web");
  await expect(card(page, "web")).toBeVisible();
  await quiet(page);
  reads.forget();

  // The session lost its grant on `p-web` together with the stream: the reread shows what is left.
  registry.unlisted = ["web"];
  registry.projects.splice(0, 1);
  events.refusal = FORBIDDEN;
  await endStreams(page);
  await expect(card(page, "web")).toHaveCount(0);
  await expect(card(page, "api")).toBeVisible();
  const left = reread("api").filter(read => read !== "project.status p-web");
  await reads.expect(left);
  expect(events.calls).toHaveLength(2);
  await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
  await expect(signInHeading(page)).toHaveCount(0);

  // The same denial again reads nothing more.
  await page.clock.runFor(15_000);
  await expect.poll(() => events.calls.length).toBe(3);
  await reads.expect([]);

  events.refusal = null;
  Object.assign(data.projects.find(({ project }) => project.id === "api")!.runtime, { phase: "running", worktreePath: "/fixture/web", startedAt: "2026-01-01T11:00:00.000Z" });
  await page.clock.runFor(30_000);
  await expect.poll(() => openStreams(page)).toBe(1);
  await reads.expect(left);
  await expect(card(page, "api").getByText(en("phase.running"), { exact: true }).first()).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBe(FIXTURE_INSTALLATION_TOKEN);
  expect(errors).toEqual([]);
});

test("Installation: a stream refused with 401 ends the session view and is not asked for again", async ({ page }) => {
  const accepted = [FIXTURE_INSTALLATION_TOKEN];
  const { events, errors } = await mountThree(page, { acceptedTokens: accepted });
  await expect(card(page, "api")).toBeVisible();
  accepted.length = 0;
  await endStreams(page);
  await expect(signInHeading(page)).toBeVisible();
  await expect(page.getByText(en("access.invalid"), { exact: true })).toBeVisible();
  await expect(page.locator("[data-project-id]")).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
  // Longer than the first retry delay of a lost stream.
  await page.waitForTimeout(1_500);
  expect(events.calls).toHaveLength(2);
  expect(await openStreams(page)).toBe(0);
  expect(errors).toEqual([]);
});

test("Installation: every section shares the tab's one stream; sign-out closes it and a new session opens its own", async ({ page }) => {
  const { events, errors } = await mountThree(page);
  for (const section of ["dashboard.navResources", "dashboard.navTests", "dashboard.navAnalysis", "dashboard.navWorktrees"] as const) {
    await page.getByRole("navigation").getByRole("button", { name: en(section), exact: true }).click();
    await quiet(page);
    expect(await streams(page)).toEqual([1, 1]);
  }
  await openPreferences(page);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(signInHeading(page)).toBeVisible();
  await expect.poll(() => streams(page)).toEqual([0, 1]);

  await page.getByLabel(en("access.token"), { exact: true }).fill(FIXTURE_INSTALLATION_TOKEN);
  await page.getByRole("button", { name: en("access.submit"), exact: true }).click();
  await expect(card(page, "api")).toBeVisible();
  await expect.poll(() => streams(page)).toEqual([1, 2]);
  expect(events.calls).toHaveLength(2);
  expect(errors).toEqual([]);
});

test("Installation: a tab hidden for a minute closes its stream and reads the view, trees included, when it is shown; a shorter while changes nothing", async ({ page }) => {
  const { reads, data, errors } = await mountThree(page, { beforeGoto: () => page.clock.install() });
  await choose(page, "Fixture Web");
  await expect(card(page, "web")).toBeVisible();
  await quiet(page);
  reads.forget();

  await setHidden(page, true);
  await page.clock.fastForward(30_000);
  await setHidden(page, false);
  await page.clock.fastForward(40_000);
  await reads.expect([]);
  expect(await streams(page)).toEqual([1, 1]);

  await setHidden(page, true);
  await page.clock.fastForward(50_000);
  await quiet(page);
  expect(await streams(page)).toEqual([1, 1]);
  await page.clock.fastForward(10_000);
  await expect.poll(() => streams(page)).toEqual([0, 1]);
  // Started while nobody was told.
  Object.assign(data.projects[0]!.runtime, { phase: "running", worktreePath: "/fixture/web", startedAt: "2026-01-01T11:00:00.000Z" });
  await reads.expect([]);
  await expect(card(page, "web").getByText(en("phase.running"), { exact: true })).toHaveCount(0);

  await setHidden(page, false);
  await expect.poll(() => streams(page)).toEqual([1, 2]);
  await reads.expect(shown("web"));
  await expect(card(page, "web").getByText(en("phase.running"), { exact: true }).first()).toBeVisible();
  await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("Installation: a read the controller could not answer is asked for again after 15 and then 30 seconds, alone, until it answers", async ({ page }) => {
  let busy = false;
  const { reads, errors } = await mountThree(page, {
    beforeGoto: () => page.clock.install(),
    systemOverride: ({ operation }) => (busy && operation === "storage.read" ? systemRefusal("unavailable", 503, "database_unavailable", null, "retry") : null),
  });
  await expect(card(page, "api")).toBeVisible();
  await quiet(page);
  reads.forget();
  busy = true;
  await emitChange(page, ["storage"], ["api"]);
  await reads.expect(["storage.read api"]);
  await page.clock.fastForward(14_000);
  await reads.expect([]);
  await page.clock.fastForward(1_000);
  await reads.expect(["storage.read api"]);
  busy = false;
  await page.clock.fastForward(29_000);
  await reads.expect([]);
  await page.clock.fastForward(1_000);
  await reads.expect(["storage.read api"]);
  await page.clock.fastForward(60_000);
  await reads.expect([]);
  expect(errors).toEqual([]);
});

test("Installation: a parentless registration follows its server, and a reread keeps the focus and the typed search", async ({ page }) => {
  const { data, reads, errors } = await mountThree(page);
  await choose(page, "Fixture Solo");
  await expect(card(page, "solo").getByText(en("phase.stopped"), { exact: true }).first()).toBeVisible();
  const search = page.getByRole("searchbox", { name: en("project.searchWorktrees"), exact: true });
  await search.fill("mai");
  await quiet(page);
  reads.forget();
  Object.assign(data.projects.find(({ project }) => project.id === "solo")!.runtime, { phase: "running", worktreePath: "/fixture/web", startedAt: "2026-01-01T11:00:00.000Z" });
  await emitChange(page, ["runtime"], ["solo"]);
  await expect(card(page, "solo").getByText(en("phase.running"), { exact: true }).first()).toBeVisible();
  await reads.expect([...LIST, "capacity.detail_read"]);
  await emitChange(page, ["topology"], ["solo"]);
  await reads.expect([...LIST, "config.read solo"]);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("mai");
  await expect(page.locator("[data-worktree-row]")).toHaveCount(1);
  expect(errors).toEqual([]);
});

test("Installation: a runtime event about a project the session may no longer read lists again and drops its card", async ({ page }) => {
  const { registry, errors } = await mountThree(page);
  await choose(page, "Fixture Web");
  await expect(card(page, "web")).toBeVisible();
  registry.unlisted = ["web"];
  registry.projects.splice(0, 1);
  await emitChange(page, ["runtime"], ["web"]);
  await expect(card(page, "web")).toHaveCount(0);
  await expect(card(page, "api")).toBeVisible();
  await expect(signInHeading(page)).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const [locale, width] of [["en", 1280], ["en", 320], ["pl", 1280], ["pl", 320]] as const) {
  test(`Installation: a worktree list beyond 512 trees says it is incomplete, in ${locale} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const t = (key: TranslationKey, values?: Record<string, string | number>) => translate(locale, key, values);
    const data = dashboardFixture();
    const main = data.projects[0]!.worktrees[0]!;
    data.projects[0]!.worktrees = [main, ...Array.from({ length: 519 }, (_, index) => ({ ...main, path: `/fixture/tree-${index + 1}`, branch: `feature-${index + 1}` }))];
    const { scans, errors } = await mountDashboard(page, data);
    if (locale === "pl") await selectLanguage(page);
    const notice = page.locator('[data-discovery="truncated"]');
    await expect(notice).toContainText(t("discovery.truncated"));
    await expect(notice).toContainText(t("discovery.truncatedDetail", { count: 512 }));
    await expect(page.locator("[data-worktree-overview]").getByRole("button", { name: /512\+/ })).toBeVisible();
    // Eight pages, each after the last tree of the one before; the first `ready` lists none again.
    const pages = [undefined, ...Array.from({ length: 7 }, (_, index) => `/fixture/tree-${(index + 1) * 64 - 1}`)];
    expect(scans.map(call => (call.body as { afterWorktreePath?: string }).afterWorktreePath)).toEqual(pages);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: test.info().outputPath(`worktrees-truncated-${locale}-${width}.png`), animations: "disabled" });
    expect(errors).toEqual([]);
  });
}

test("Installation: a tree Git could not judge is neither merged nor inactive, and none is after a failed discovery", async ({ page }) => {
  const data = dashboardFixture();
  const snapshot = data.projects[0]!;
  const main = snapshot.worktrees[0]!;
  const old = { lastCommitAt: "2020-01-01T00:00:00Z", mergedInto: "main" };
  snapshot.worktrees = [
    main,
    { ...main, ...old, path: "/fixture/done", branch: "done", isDefaultBranch: false, merged: true },
    { ...main, ...old, path: "/fixture/merge-unknown", branch: "merge-unknown", isDefaultBranch: false, merged: null },
    { ...main, ...old, path: "/fixture/default-unknown", branch: "default-unknown", isDefaultBranch: null, merged: true },
    { ...main, ...old, path: "/fixture/status-unknown", branch: "status-unknown", isDefaultBranch: false, merged: true, dirty: null },
  ];
  snapshot.lastLaunchedAt = Object.fromEntries(snapshot.worktrees.map(({ path }) => [path, "2020-01-01T00:00:00Z"]));
  const { errors } = await mountDashboard(page, data);
  const overview = page.locator("[data-worktree-overview]");
  const rows = overview.locator("[data-worktree-row]");
  const row = (branch: string) => rows.filter({ hasText: `${en("project.branch")}: ${branch}` });
  const merged = en("overview.filter.merged"), inactive = en("overview.filter.inactive");
  await expect(rows).toHaveCount(5);
  await expect(row("done").getByText(merged, { exact: true })).toBeVisible();
  await expect(row("done").getByText(inactive, { exact: true })).toBeVisible();
  for (const branch of ["merge-unknown", "default-unknown", "status-unknown"]) {
    await expect(row(branch)).toHaveCount(1);
    await expect(row(branch).getByText(merged, { exact: true })).toHaveCount(0);
    await expect(row(branch).getByText(inactive, { exact: true })).toHaveCount(0);
  }
  await expect(row("status-unknown")).toContainText(en("project.dirtyUnknown"));
  await expect(page.locator('[data-discovery="partial"]')).toContainText(en("discovery.partialDetail"));
  // What the "to review" figure left out is said where it explains itself.
  const help = overview.getByRole("button", { name: en("overview.definitions"), exact: true });
  await help.click();
  await expect(page.getByRole("dialog", { name: en("overview.definitions"), exact: true })).toContainText(en("overview.reviewUnknown", { count: 3 }));
  await page.keyboard.press("Escape");
  await expect(help).toBeFocused();

  const show = async (filter: "inactive" | "merged" | "review") => {
    await page.getByRole("combobox", { name: en("overview.filter"), exact: true }).click();
    await page.getByRole("option", { name: en(`overview.filter.${filter}`), exact: true }).click();
  };
  for (const filter of ["inactive", "merged", "review"] as const) {
    await show(filter);
    await expect(rows).toHaveCount(1);
    await expect(row("done")).toBeVisible();
  }

  // The trees read before stay on screen, but nothing of them is offered for cleanup any more.
  snapshot.discoveryFails = true;
  await page.getByRole("button", { name: en("discovery.refresh"), exact: true }).click();
  await expect(page.locator('[data-discovery="unavailable"]')).toBeVisible();
  await expect(rows).toHaveCount(0);
  await show("merged");
  await expect(rows).toHaveCount(0);
  await overview.getByRole("button", { name: new RegExp(`^${en("overview.worktrees")}`) }).click();
  await expect(rows).toHaveCount(5);
  await expect(row("done").getByText(merged, { exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

// Account dashboard --------------------------------------------------------------------------------------------------

const OTHER_PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const LISTED = "project.list";
const STATUS = `project.status ${FIXTURE_PROJECT_ID}`;
const twoProjects = (): FixtureProject[] => [
  { projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [fixtureRegistration("web")] },
  { projectId: OTHER_PROJECT_ID, name: "Fixture API", status: "active", registrations: [fixtureRegistration("api", { port: 3100 })] },
];
const projectHeading = (page: Page, name: string) => page.locator("[data-account-projects]").getByRole("heading", { name, exact: true });
const accountTab = (page: Page, key: TranslationKey) => page.getByRole("tab", { name: en(key), exact: true });
const accountSignIn = (page: Page) => page.getByRole("heading", { name: "Account sign-in" });
const accountRegistration = (page: Page) => page.locator('[data-project-detail] [data-project-registration="web"]');

/** Signed in on the Projects tab with everything read; the reads recorded so far are forgotten. */
async function mountTwoProjects(page: Page, options: AccountFixtureOptions = {}) {
  const reads = recordReads(page);
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: twoProjects(), ...options });
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  await expect(accountRegistration(page)).toBeVisible();
  reads.forget();
  return { fixture, reads };
}

test("Account: an event reads exactly the shown data it names, never a Git scan, and nothing for another registration", async ({ page }) => {
  const { fixture, reads } = await mountTwoProjects(page);
  const events: Array<[EventKind[], string[], string[]]> = [
    [["runtime"], ["web"], [STATUS]],
    [["reservation"], ["web"], [STATUS]],
    [["metadata"], ["web"], [LISTED, STATUS]],
    // The registry changed: a registration may have moved here or away.
    [["topology"], ["api"], [LISTED, STATUS]],
    [["runtime"], [], [STATUS]],
    [["runtime", "reservation"], ["api"], []],
    // The sections that show these are closed.
    [["tests", "storage", "controller"], ["web"], []],
  ];
  for (const [kinds, registrationIds, expected] of events) {
    await test.step(`${kinds.join("+")} of ${registrationIds.join("+") || "all"}`, async () => {
      await emitChange(page, kinds, registrationIds);
      await reads.expect(expected);
    });
  }
  await emitEvent(page, "heartbeat");
  await focusWindow(page);
  await reads.expect([]);

  // An open Tests section reads its runs for its own registration alone.
  await page.locator("[data-account-controls-toggle]").click();
  await accountRegistration(page).locator("[data-tests-toggle]").click();
  await expect(page.locator('[data-tests-section="web"]')).toBeVisible();
  // The controls ask what the account may do when they open.
  await reads.expect(["session.describe", "test_run.history_list web"]);
  await emitChange(page, ["tests"], ["api"]);
  await reads.expect([]);
  await emitChange(page, ["tests"], ["web"]);
  await reads.expect(["test_run.history_list web"]);

  // Reopened: everything shown is read again, and the worktrees still wait for a request.
  await endStreams(page);
  await reads.expect(["session.describe", LISTED, STATUS, "test_run.history_list web"]);
  expect(await streams(page)).toEqual([1, 2]);
  expect(fixture.errors).toEqual([]);
});

test("Account: a Knowledge change rereads its own project, also when another project's change follows at once", async ({ page }) => {
  const { fixture, reads } = await mountTwoProjects(page);
  await accountTab(page, "knowledge.title").click();
  const project = page.getByLabel(en("knowledge.project"), { exact: true });
  await project.click();
  await page.getByRole("option", { name: "Fixture Web", exact: true }).click();
  await expect(project).toHaveText("Fixture Web");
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
  await reads.expect([]);
  await endStreams(page);
  await expect.poll(backlog).toBe(1);
  expect(fixture.errors).toEqual([]);
});

test("Account: a denied stream shows the authority that is left and keeps the session", async ({ page }) => {
  const { fixture, reads } = await mountTwoProjects(page);
  fixture.projects.splice(0, 1);
  fixture.events.refusal = FORBIDDEN;
  await endStreams(page);
  await expect(projectHeading(page, "Fixture API")).toBeVisible();
  await expect(page.locator("[data-project-removed]")).toHaveText(en("accountProjects.removed", { name: "Fixture Web" }));
  await expect(accountRegistration(page)).toHaveCount(0);
  await quiet(page);
  expect(reads.sent().filter(read => read === LISTED).length).toBeGreaterThanOrEqual(1);
  await expect(accountSignIn(page)).toHaveCount(0);
  expect(fixture.session).not.toBeNull();
  expect(fixture.events.calls).toHaveLength(2);
  expect(fixture.errors).toEqual([]);
});

test("Account: open controls drop what a changed role no longer allows, within a minute and without an event", async ({ page }) => {
  const { fixture, reads } = await mountTwoProjects(page, { clock: true });
  await page.locator("[data-account-controls-toggle]").click();
  const tests = accountRegistration(page).locator("[data-tests-toggle]");
  await expect(tests).toBeVisible();
  await quiet(page);
  reads.forget();
  fixture.projects[0]!.permissions = ["project:read"];
  await page.clock.fastForward(60_000);
  await expect(tests).toHaveCount(0);
  expect(reads.sent().filter(read => read === "session.describe")).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test("Account: a stream refused with 401 ends the session with its notice", async ({ page }) => {
  const { fixture } = await mountTwoProjects(page);
  fixture.session = null;
  await endStreams(page);
  await expect(accountSignIn(page)).toBeVisible();
  await expect(page.locator("[data-sign-in-notice]")).toContainText(en("account.sessionLost"));
  await expect(projectHeading(page, "Fixture Web")).toHaveCount(0);
  // Longer than the first retry delay of a lost stream.
  await page.waitForTimeout(1_500);
  expect(fixture.events.calls).toHaveLength(2);
  expect(await openStreams(page)).toBe(0);
  expect(fixture.errors).toEqual([]);
});

test("Account: every tab shares the one stream, which carries the cookie alone and closes at sign-out", async ({ page }) => {
  const { fixture } = await mountTwoProjects(page);
  for (const tab of ["knowledge.title", "account.tab.security", "account.tab.projects"] as const) {
    await accountTab(page, tab).click();
    await quiet(page);
    expect(await streams(page)).toEqual([1, 1]);
  }
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(accountSignIn(page)).toBeVisible();
  await expect.poll(() => openStreams(page)).toBe(0);
  expect(fixture.events.calls).toMatchObject([{ method: "POST", body: {}, authorization: null, productToken: null, coordination: null }]);
  expect(fixture.errors).toEqual([]);
});

test("Account: a tab hidden for a minute closes its stream, reads nothing meanwhile and reads again when it is shown", async ({ page }) => {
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
  await expect(accountRegistration(page)).toContainText(en("phase.running"));
  await reads.expect([LISTED, STATUS]);
  expect(fixture.errors).toEqual([]);
});

// Both ---------------------------------------------------------------------------------------------------------------

/** The localized reason of a conflict on the fixture's port 3000, within the page's width. */
async function expectPortConflict(page: Page, locale: Locale) {
  const alert = page.locator('[data-runtime-failure="port_in_use"]');
  await expect(alert).toContainText(translate(locale, "failure.port_in_use.title", { port: 3000 }));
  await expect(alert).toContainText(translate(locale, "failure.port_in_use.message"));
  await expect(alert).toContainText(translate(locale, "failure.port_in_use.suggestion"));
  expect(await overflow(page)).toBeLessThanOrEqual(0);
}

for (const [locale, width] of [["en", 1280], ["en", 320], ["pl", 1280], ["pl", 320]] as const) {
  test(`Installation: a runtime event shows why a start failed, in ${locale} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const data = dashboardFixture();
    const { errors } = await mountDashboard(page, data);
    if (locale === "pl") await selectLanguage(page);
    await expect(page.locator("[data-runtime-failure]")).toHaveCount(0);
    Object.assign(data.projects[0]!.runtime, { phase: "failed", worktreePath: "/fixture/web", failure: { code: "port_in_use" } });
    await emitChange(page, ["runtime"], ["web"]);
    await expectPortConflict(page, locale);
    expect(errors).toEqual([]);
  });

  test(`Account: a runtime event shows why a start failed, in ${locale} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { fixture } = await mountTwoProjects(page);
    if (locale === "pl") await page.getByRole("button", { name: en("language.label"), exact: true }).click();
    await expect(page.locator("[data-runtime-failure]")).toHaveCount(0);
    Object.assign(fixture.projects[0]!.registrations[0]!, { phase: "failed", failure: { code: "port_in_use" } });
    await emitChange(page, ["runtime"], ["web"]);
    await expectPortConflict(page, locale);
    expect(fixture.errors).toEqual([]);
  });
}

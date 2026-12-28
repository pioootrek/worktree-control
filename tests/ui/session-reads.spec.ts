import { expect, test, type Page } from "@playwright/test";

import { translate, type TranslationKey } from "../../src/i18n/messages";
import type { EventKind } from "../../src/shared/contracts/event-operations";
import { ADMIN_INSTALLATION_PERMISSIONS, fixtureRegistration, mountAccount, rolePermissions, type FixtureProjectRole } from "./account-fixture";
import { dashboardFixture, emitChange, endStreams, mountDashboard, openStreams, type FixtureRegistry } from "./dashboard-fixture";
import { recordReads } from "./read-recorder";
import { openView } from "./shell-actions";

/**
 * The request budget of one session: what the workspace hook reads, per view, at the start, when the event stream
 * opens again, for an event, a regained focus and on a timer. Only what the open view shows is read, and Git is scanned
 * (`project.worktrees`, `test_preset.list`) only for a view or a form that shows the answer.
 *
 * Every view: LIST (`session.describe`, `project.list`), STATUSES (`project.status` per project) and COUNTS
 * (`test_queue.read`, the server limit, `diagnostics.mcp`). With them, for the selected registration, or for each one
 * with "All projects":
 *
 * | View      | Own reads                                                  |
 * | --------- | ---------------------------------------------------------- |
 * | Worktrees | `config.read`, `project.worktrees`, `storage.read`, and `godot_web.status` of a Godot preview, not with "All projects" |
 * | Tests     | `project.worktrees` of the selected registration, `test_run.history_list`; with the test form also `config.read` and `test_preset.list` |
 * | Resources | `config.read`, `project.worktrees` of the selected registration, `storage.read` of known trees, `test_run.history_list`; while a server runs `runtime.metrics` each 5 s; Sessions `diagnostics.mcp` each 5 s |
 * | Logs      | `config.read`; the lines are the view's own read           |
 * | Workers   | none; the view reads `project.status` of the project and then `remote_verification.list` each 15 s, and with its form open the test form's `test_preset.list`; with "All projects" nothing until a project is chosen in the view |
 * | DEV vault | none; the view reads `vault.list` of the selected registration, and values only when asked |
 * | Exports   | none; the view reads `user_backup.overview`, the results when their tab opens and content only when asked |
 * | Analysis, Knowledge | none; what they show they read themselves |
 *
 * | Occasion        | Read again                                                                                      |
 * | --------------- | ----------------------------------------------------------------------------------------------- |
 * | Start           | everything above, once; the first `ready` repeats it without the scan and the sizes             |
 * | Stream reopened | the same; the trees once 60 s have passed since the last scan, only in a view that scans, with one registration selected |
 * | Event           | what it names, of what the view shows; the rest is read when a view shows it                     |
 * | Focus           | LIST, STATUSES, COUNTS and the view's configuration and runs                                     |
 * | Timer           | none for the installation; LIST each 60 s for an account                                        |
 *
 * | Role                        | Left out                                                                            |
 * | --------------------------- | ----------------------------------------------------------------------------------- |
 * | Installation, open mode     | nothing                                                                             |
 * | Administrator               | nothing                                                                             |
 * | Reader, operator, maintainer | `diagnostics.mcp`; `capacity.read` in place of `capacity.detail_read`              |
 * | Secrets alone               | everything but LIST                                                                 |
 *
 * An account's first list also confirms its tab's binding with one `session.describe` that presents it.
 */

const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
const LIST = ["session.describe", "project.list"];
const STATUSES = ["project.status p-web", "project.status p-api"];
const COUNTS = ["test_queue.read", "capacity.detail_read", "diagnostics.mcp"];
const COMMON = [...LIST, ...STATUSES, ...COUNTS];
/** What one Git scan of a registration sends: the trees, then their recorded sizes. */
const scanOf = (id: string) => [`project.worktrees ${id}`, `storage.read ${id}`];

/** `web` and `api` in projects of their own and `solo` in none; `api`, the first by name, is selected. */
async function mountThree(page: Page, { view, clock = false }: { view?: string; clock?: boolean } = {}) {
  const data = dashboardFixture();
  for (const [id, name, port] of [["api", "Fixture API", 3001], ["solo", "Fixture Solo", 3002]] as const) {
    const snapshot = structuredClone(data.projects[0]!);
    Object.assign(snapshot.project, { id, name, port, repositoryPath: `/fixture/${id}` });
    data.projects.push(snapshot);
  }
  const registry: FixtureRegistry = {
    projects: [{ projectId: "p-web", name: "Web", registrationIds: ["web"] }, { projectId: "p-api", name: "API", registrationIds: ["api"] }],
  };
  const reads = recordReads(page);
  const fixture = await mountDashboard(page, data, {
    registry,
    beforeGoto: async () => {
      if (clock) await page.clock.install();
      // A link straight to another view.
      if (view) await page.addInitScript(id => { window.history.replaceState(null, "", `/?view=${id}${window.location.hash}`); }, view);
    },
  });
  return { ...fixture, data, reads };
}
type Reads = Awaited<ReturnType<typeof mountThree>>["reads"];

const START = [...COMMON, "config.read api", ...scanOf("api"), ...COMMON, "config.read api"];
const started = (reads: Reads) => reads.expect(START);

async function choose(page: Page, name: string) {
  await page.getByRole("combobox", { name: en("projectSwitcher.label") }).click();
  await page.getByRole("option", { name: new RegExp(name) }).click();
}
const open = (page: Page, section: TranslationKey) => page.getByRole("navigation").getByRole("button", { name: en(section), exact: true }).click();

/**
 * `scan`: what the view's own scan sends, once; `left`: what Worktrees still reads when it opens after it; `mounted`:
 * what the view reads itself, once.
 */
const OTHER_STARTS: Array<[view: string, own: string[], scan: string[], left: string[], mounted?: string[]]> = [
  ["tests", ["test_run.history_list api"], ["project.worktrees api"], ["config.read api", "storage.read api"]],
  ["resources", ["config.read api", "test_run.history_list api"], scanOf("api"), []],
  ["logs", ["config.read api"], [], scanOf("api")],
  ["workers", [], [], ["config.read api", ...scanOf("api")], ["project.status p-api", "remote_verification.list p-api"]],
  ["vault", [], [], ["config.read api", ...scanOf("api")], ["vault.list api"]],
  ["exports", [], [], ["config.read api", ...scanOf("api")], ["user_backup.overview"]],
  ["backups", [], [], ["config.read api", ...scanOf("api")], ["backup.overview", "backup.remote_status"]],
];
for (const [view, own, scan, left, mounted = []] of OTHER_STARTS) {
  test(`a session that starts in ${view} reads only what this view shows`, async ({ page }) => {
    const { reads, errors } = await mountThree(page, { view });
    await reads.expect([...COMMON, ...own, ...scan, ...COMMON, ...own, ...mounted]);
    await open(page, "dashboard.navWorktrees");
    await reads.expect(left);
    expect(errors).toEqual([]);
  });
}

test("a session that starts in Worktrees reads the selected registration, and another one when it is shown", async ({ page }) => {
  const { reads, errors } = await mountThree(page);
  await started(reads);
  await open(page, "dashboard.navTests");
  await reads.expect(["test_run.history_list api"]);
  // Everything Resources shows of this registration is already read.
  await open(page, "dashboard.navResources");
  await reads.expect([]);
  await open(page, "dashboard.navWorktrees");
  await reads.expect([]);
  await choose(page, en("projectSwitcher.all"));
  await reads.expect(["config.read web", ...scanOf("web"), "config.read solo", ...scanOf("solo")]);
  await choose(page, "Fixture Web");
  await reads.expect([]);
  expect(errors).toEqual([]);
});

test("an event reads what it names of what the view shows", async ({ page }) => {
  const { reads, errors } = await mountThree(page);
  await started(reads);
  const events: Array<[EventKind[], string[], string[]]> = [
    [["runtime"], ["web"], ["project.status p-web", "capacity.detail_read"]],
    [["storage"], ["api"], ["storage.read api"]],
    [["storage"], ["web"], []],
    [["tests"], ["api"], ["test_queue.read"]],
    [["controller"], [], COUNTS],
    [["reservation"], ["web"], [...LIST, "project.status p-web"]],
    [["metadata"], ["web"], [...LIST, "project.status p-web"]],
    [["metadata"], ["api"], [...LIST, "project.status p-api", "config.read api"]],
    [["logs"], ["api"], []],
  ];
  for (const [kinds, registrationIds, expected] of events) {
    await test.step(`${kinds.join("+")} of ${registrationIds.join("+") || "all"}`, async () => {
      await emitChange(page, kinds, registrationIds);
      await reads.expect(expected);
    });
  }
  // What the events named of the runs, and the trees they marked, are read by the view that shows them.
  await open(page, "dashboard.navTests");
  await reads.expect(["project.worktrees api", "test_run.history_list api"]);
  await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
  await reads.expect([...COMMON, "test_run.history_list api"]);
  expect(errors).toEqual([]);
});

test("events scan the selected registration once a minute, and any other one when it is opened", async ({ page }) => {
  const { reads, errors } = await mountThree(page, { clock: true });
  await started(reads);
  await emitChange(page, ["topology"], ["api"]);
  await reads.expect([...LIST, "project.status p-api", "config.read api"]);
  await emitChange(page, ["topology"], ["api"]);
  await reads.expect([...LIST, "project.status p-api", "config.read api"]);
  await page.clock.fastForward(60_000);
  await reads.expect(scanOf("api"));
  // No timer reads anything by itself.
  await page.clock.fastForward(60_000);
  await reads.expect([]);

  await choose(page, "Fixture Web");
  await reads.expect(["config.read web", ...scanOf("web")]);
  await choose(page, "Fixture API");
  await reads.expect([]);
  await emitChange(page, ["topology"], ["web"]);
  await reads.expect([...LIST, "project.status p-web"]);
  await page.clock.fastForward(60_000);
  await reads.expect([]);
  await choose(page, "Fixture Web");
  await reads.expect(["config.read web", ...scanOf("web")]);

  // "All projects" follows no event with a scan; the Refresh button does.
  await choose(page, en("projectSwitcher.all"));
  await reads.expect(["config.read solo", ...scanOf("solo")]);
  await emitChange(page, ["topology"], ["solo"]);
  await reads.expect([...LIST, "config.read solo"]);
  await page.clock.fastForward(60_000);
  await reads.expect([]);
  await page.getByRole("button", { name: en("discovery.refresh"), exact: true }).click();
  await reads.expect(["web", "api", "solo"].flatMap(scanOf));
  expect(errors).toEqual([]);
});

test("a stream that opens again rereads the view, and its trees once a minute has passed since the last scan", async ({ page }) => {
  const { reads, errors } = await mountThree(page, { clock: true });
  await started(reads);
  await endStreams(page);
  await reads.expect([...COMMON, "config.read api", "storage.read api"]);
  await expect.poll(() => openStreams(page)).toBe(1);
  await page.clock.fastForward(60_000);
  await reads.expect(scanOf("api"));
  await page.clock.fastForward(60_000);
  await reads.expect([]);
  await endStreams(page);
  await reads.expect([...COMMON, "config.read api", ...scanOf("api")]);
  expect(errors).toEqual([]);
});

test("the test form reads the presets when it opens, and the trees that may have changed", async ({ page }) => {
  const { reads, errors } = await mountThree(page);
  await started(reads);
  await open(page, "dashboard.navTests");
  await reads.expect(["test_run.history_list api"]);
  const run = page.locator("[data-tests-dashboard]").getByRole("button", { name: en("tests.run"), exact: true });
  const dialog = page.getByRole("dialog");
  const find = dialog.getByRole("button", { name: en("discovery.find"), exact: true });
  await run.click();
  await reads.expect(["test_preset.list api"]);
  await expect(dialog.getByRole("button", { name: en("tests.run"), exact: true })).toBeEnabled();
  await expect(find).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await run.click();
  await expect(dialog).toBeVisible();
  await reads.expect([]);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await emitChange(page, ["topology"], ["api"]);
  await reads.expect([...LIST, "project.status p-api"]);
  await run.click();
  await reads.expect(["config.read api", "project.worktrees api", "test_preset.list api"]);
  await expect(find).toHaveCount(0);
  expect(errors).toEqual([]);
});

/** What an account of each role reads in Worktrees at its start: everything but the installation's own state, or the list alone. */
const ACCOUNT_STARTS: Array<[name: string, role: FixtureProjectRole, installation: readonly typeof ADMIN_INSTALLATION_PERMISSIONS[number][], counts: string[]]> = [
  ["an administrator", "maintainer", ADMIN_INSTALLATION_PERMISSIONS, COUNTS],
  ["a maintainer", "maintainer", [], ["test_queue.read", "capacity.read"]],
  ["an operator", "operator", [], ["test_queue.read", "capacity.read"]],
  ["a reader", "reader", [], ["test_queue.read", "capacity.read"]],
];
for (const [name, role, installationPermissions, counts] of ACCOUNT_STARTS) {
  test(`${name} reads what the role may read, and the list again each minute`, async ({ page }) => {
    const reads = recordReads(page);
    const permissions = rolePermissions(role);
    const fixture = await mountAccount(page, {
      preAuthenticated: true, clock: true, installationPermissions, projects: [
        { projectId: "p-web", name: "Web", status: "active", registrations: [fixtureRegistration("web")], permissions },
        { projectId: "p-api", name: "API", status: "active", registrations: [fixtureRegistration("api", { port: 3001 })], permissions },
      ],
    });
    const listed = [...LIST, ...STATUSES, ...counts, "config.read api"];
    await reads.expect(["session.describe", ...listed, ...scanOf("api"), ...listed]);
    // The rights of an account change without an event. Nothing else is on a timer, and no list repeats a detail.
    for (let minute = 0; minute < 2; minute += 1) {
      await page.clock.fastForward(60_000);
      await reads.expect(LIST);
    }
    await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
    await reads.expect(listed);
    await emitChange(page, ["controller"], []);
    await reads.expect(counts);
    if (installationPermissions.length === 0) {
      // System names the MCP server as not readable instead of asking for it.
      await openView(page, "layout.system");
      await page.clock.fastForward(10_000);
      await reads.expect([]);
    }
    expect(fixture.errors).toEqual([]);
  });
}

test("an account with secrets alone reads the list and nothing else", async ({ page }) => {
  const reads = recordReads(page);
  const fixture = await mountAccount(page, {
    preAuthenticated: true, clock: true,
    projects: [{ projectId: "p-web", name: "Web", status: "active", registrations: [fixtureRegistration("web")], permissions: rolePermissions("secrets") }],
  });
  await reads.expect(["session.describe", ...LIST, ...LIST]);
  await emitChange(page, ["tests", "storage", "controller"], []);
  await reads.expect([]);
  await page.clock.fastForward(60_000);
  await reads.expect(LIST);
  await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
  await reads.expect(LIST);
  expect(fixture.errors).toEqual([]);
});

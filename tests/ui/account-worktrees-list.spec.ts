import { expect, test, type Page } from "@playwright/test";
import type { AccountId } from "../../src/features/projects/project-reads-client";
import { answerProjectRead, FIXTURE_PROJECT_ID, fixtureRegistration, fixtureWorktree, mountAccount, type AccountFixture, type FixtureProject } from "./account-fixture";
import { translate } from "../../src/i18n/messages";
import { expectOnlyTabBinding, expectSignInNotice, LIST_READ, STATUS_READ, WORKTREES_READ, unauthenticatedRead, en } from "./account-support";

// ---------------------------------------------------------------------------
// Projects (D3-1e): the account-mode Projects tab is a read-only view of the
// shared project reads on the session cookie. Worktrees are discovered only on
// request; polls are bounded; access loss and session loss clear what was shown.
// ---------------------------------------------------------------------------

const OTHER_PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const projectHeading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true, level: 2 });
const registrationItem = (page: Page, id: string) => page.locator(`[data-project-registration="${id}"]`);
const worktreeList = (page: Page, registration: string) => page.getByRole("list", { name: en("accountProjects.worktreesOf", { name: registration }), exact: true });
const loadWorktreesButton = (page: Page) => page.getByRole("button", { name: en("accountProjects.loadWorktrees"), exact: true });
const projectCalls = (fixture: AccountFixture, operation: string) => fixture.projectCalls.filter(call => call.operation === operation);
const readCount = (fixture: AccountFixture, operation: string) => projectCalls(fixture, operation).length;
const publicRefusal = (status: number, category: string, reason: string, retry = "none") => ({ status, json: { error: { category, status, reason, retry, effect: null } } });
/** Real time for in-flight answers to land; the page's clock may be paused. */
const settle = (ms = 300) => new Promise(resolve => setTimeout(resolve, ms));
/** The status is read again this often without an event. */
const STATUS_POLL_MS = 30_000;
/** Stop the page's clock just ahead of now, so only an explicit fast-forward fires a poll. */
const pauseClock = (page: Page) => page.clock.pauseAt(Date.now() + 1_000);

const twoProjects = (): FixtureProject[] => [
  { projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [fixtureRegistration("web")] },
  { projectId: OTHER_PROJECT_ID, name: "Fixture API", status: "active", registrations: [fixtureRegistration("api", { port: 3100 })] },
];

test("Projects: read-only session reads with real DTOs, no bearer and no runtime route; worktrees only on request, one discovery at a time", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  const web = registrationItem(page, "web");
  await expect(web.getByRole("heading", { name: "web", exact: true, level: 3 })).toBeVisible();
  for (const text of [en("phase.stopped"), "3000", "/fixture/web", en("accountProjects.claim.none")]) await expect(web).toContainText(text);
  await expect(page.getByText(en("accountProjects.readOnly"))).toBeVisible();
  // Only the project management dialog's controls are offered (its own spec covers them, and no request is made for
  // it before it opens): nothing to claim, control, test or configure, whatever the account's roles.
  await expect(page.getByRole("button", { name: en("project.manage"), exact: true })).toBeVisible();
  await expect(web.getByRole("button", { name: en("project.detach"), exact: true })).toBeVisible();
  for (const name of ["Claim", "Renew", "Release", "Start", "Restart", "Stop", "Run", "Select profile", "Save"]) {
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
  }
  // The panel's own first read, and the one the stream's first `ready` asks for.
  expect(projectCalls(fixture, "project.list").map(call => call.body)).toEqual([{ limit: 100 }, { limit: 100 }]);
  await expect.poll(() => readCount(fixture, "project.status")).toBeGreaterThanOrEqual(1);
  expect(projectCalls(fixture, "project.status")[0]!.body).toEqual({ projectId: FIXTURE_PROJECT_ID, compact: false });
  expect(fixture.mutationCalls).toEqual([]);
  // Discovery runs Git: never automatically.
  expect(readCount(fixture, "project.worktrees")).toBe(0);
  await expect(worktreeList(page, "web")).toHaveCount(0);

  fixture.holds.add(WORKTREES_READ);
  try {
    await loadWorktreesButton(page).click();
    await expect.poll(() => readCount(fixture, "project.worktrees")).toBe(1);
    await expect(loadWorktreesButton(page)).toBeDisabled();
    await expect(page.getByText(en("accountProjects.worktreesLoading"))).toBeVisible();
    // A second press while the first discovery runs starts nothing.
    await loadWorktreesButton(page).click({ force: true });
    await settle();
    expect(readCount(fixture, "project.worktrees")).toBe(1);
    fixture.holds.delete(WORKTREES_READ);
    await fixture.releaseHeld(WORKTREES_READ, answerProjectRead(fixture.projects, "acct-1", "project.worktrees", { projectId: FIXTURE_PROJECT_ID })!);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
  const trees = worktreeList(page, "web");
  await expect(trees.getByRole("listitem")).toHaveCount(1);
  for (const text of ["/fixture/web", "main", "abcdef1", en("accountProjects.dirty.clean")]) await expect(trees).toContainText(text);
  await expect(loadWorktreesButton(page)).toBeEnabled();
  // Every further discovery is another explicit request.
  await loadWorktreesButton(page).click();
  await expect.poll(() => readCount(fixture, "project.worktrees")).toBe(2);
  await settle();
  expect(readCount(fixture, "project.worktrees")).toBe(2);
  expect(projectCalls(fixture, "project.worktrees").map(call => call.body)).toEqual([{ projectId: FIXTURE_PROJECT_ID }, { projectId: FIXTURE_PROJECT_ID }]);

  // The session cookie is the only credential: no bearer, no product token, and no retired or deferred runtime route.
  for (const call of fixture.projectCalls) expect(call).toMatchObject({ authorization: null, productToken: null });
  expect(fixture.requests.every(request => request.authorization === null)).toBe(true);
  expect(fixture.requests.filter(request => request.path.startsWith("/api/runtime/"))).toEqual([]);
  expect(fixture.requests.filter(request => request.path === "/api/identity")).toEqual([]);
  await expectOnlyTabBinding(page, fixture);
  expect(fixture.errors).toEqual([]);
});

test("Projects: every page of a long list, archived projects, none and many registrations, held claims, every status page and the discovery notice", async ({ page }) => {
  const id = (index: number) => `p-${String(index).padStart(3, "0")}`;
  const projects: FixtureProject[] = Array.from({ length: 101 }, (_, index) => ({ projectId: id(index), name: `Project ${id(index)}`, status: "active", registrations: [] }));
  projects[0] = {
    ...projects[0]!, name: "Alpha multi",
    registrations: [
      fixtureRegistration("alpha-web", { port: 3002, worktreePath: null, selectedWorktreePath: null }),
      fixtureRegistration("alpha-api", {
        port: 3001, phase: "running", worktreePath: "/fixture/alpha-api-feature", startedAt: "2030-01-01T00:00:00.000Z", claim: "other",
        claimHolder: { kind: "agent", accountId: "agent-ci" as AccountId },
      }),
    ],
  };
  projects[1] = { ...projects[1]!, name: "Archived one", status: "archived" };
  projects[2] = { ...projects[2]!, name: "Wide project", registrations: Array.from({ length: 17 }, (_, index) => fixtureRegistration(`wide-${String(index).padStart(2, "0")}`, { port: 4000 + index })) };
  const fixture = await mountAccount(page, { preAuthenticated: true, projects });

  await expect(projectHeading(page, "Alpha multi")).toBeVisible();
  // Both pages were read, the second at the first one's cursor, and both again for the stream's first `ready`.
  const pages = [{ limit: 100 }, { limit: 100, cursor: `p:${id(99)}` }];
  expect(projectCalls(fixture, "project.list").map(call => call.body)).toEqual([...pages, ...pages]);
  const select = page.getByLabel(en("account.projects"), { exact: true });
  await expect(select.locator("option")).toHaveCount(101);
  await expect(select.locator(`option[value="${id(100)}"]`)).toHaveText(`Project ${id(100)}`);
  await expect(select.locator(`option[value="${id(1)}"]`)).toHaveText(en("accountProjects.archivedOption", { name: "Archived one" }));

  // Many registrations, each its own entry, in registration order.
  await expect(page.getByRole("list", { name: en("accountProjects.registrations"), exact: true }).getByRole("heading", { level: 3 })).toHaveText(["alpha-api", "alpha-web"]);
  const api = registrationItem(page, "alpha-api");
  for (const text of [en("phase.running"), "3001", "/fixture/alpha-api-feature", "/fixture/alpha-api", `${en("accountProjects.claim.other")} · ${en("accountProjects.holder.agent")} agent-ci`, en("accountProjects.startedAt")]) {
    await expect(api).toContainText(text);
  }
  await expect(registrationItem(page, "alpha-web")).toContainText(en("accountProjects.noWorktree"));

  // An archived project with no registration says both.
  await select.selectOption(id(1));
  await expect(projectHeading(page, "Archived one")).toBeVisible();
  await expect(page.locator("[data-project-archived]")).toHaveText(en("accountProjects.archived"));
  await expect(page.getByText(en("accountProjects.noRegistrations"))).toBeVisible();
  await expect(projectHeading(page, "Alpha multi")).toHaveCount(0);

  // More registrations than one page releases: the status reads every page, after the last ID of the one before, and
  // shows all 17 without a notice; discovery still covers the first 16 and says so.
  await select.selectOption(id(2));
  await expect(projectHeading(page, "Wide project")).toBeVisible();
  await expect(page.locator("[data-project-registration]")).toHaveCount(17);
  await expect(registrationItem(page, "wide-16")).toContainText("4016");
  await expect(page.getByText(en("accountProjects.registrationsTruncated", { count: 16 }))).toHaveCount(0);
  const wideStatus = projectCalls(fixture, "project.status").filter(call => call.body.projectId === id(2)).map(call => call.body);
  expect(wideStatus.slice(0, 2)).toEqual([{ projectId: id(2), compact: false }, { projectId: id(2), compact: false, afterRegistrationId: "wide-15" }]);
  await loadWorktreesButton(page).click();
  await expect(worktreeList(page, "wide-15")).toBeVisible();
  await expect(page.getByText(en("accountProjects.worktreeRegistrationsTruncated", { count: 16 }))).toBeVisible();
  // The 17th registration is shown, but discovery released nothing for it; it never claims to have no worktrees.
  await expect(worktreeList(page, "wide-16")).toHaveCount(0);
  await expect(registrationItem(page, "wide-16")).not.toContainText(en("accountProjects.noWorktrees"));
  await expect(page.locator("[data-worktrees-failure]")).toHaveCount(0);
  expect(projectCalls(fixture, "project.status").map(call => call.body)).toEqual(expect.arrayContaining([id(0), id(1), id(2)].map(projectId => ({ projectId, compact: false }))));
  expect(fixture.errors).toEqual([]);
});

test("Projects: partial, unavailable, truncated and empty discoveries, detached heads and unknown status are explicit", async ({ page }) => {
  const head = "1234567890abcdef1234567890abcdef12345678";
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{
      projectId: FIXTURE_PROJECT_ID, name: "Discovery", status: "active", registrations: [
        fixtureRegistration("disc-a", { discovered: { discovery: "complete", worktreesTruncated: false, worktrees: [
          fixtureWorktree("/w/a-main"),
          fixtureWorktree("/w/a-feature", { branch: null, detached: true, head, shortHead: "1234567", dirty: true, locked: true, prunable: true }),
        ] } }),
        fixtureRegistration("disc-b", { discovered: { discovery: "partial", worktreesTruncated: true, worktrees: [fixtureWorktree("/w/b", { dirty: null })] } }),
        fixtureRegistration("disc-c", { discovered: { discovery: "unavailable", worktreesTruncated: false, worktrees: [] } }),
        fixtureRegistration("disc-d", { discovered: { discovery: "complete", worktreesTruncated: false, worktrees: [] } }),
      ],
    }],
  });
  await expect(projectHeading(page, "Discovery")).toBeVisible();
  await loadWorktreesButton(page).click();

  const a = worktreeList(page, "disc-a");
  await expect(a.getByRole("listitem")).toHaveCount(2);
  const feature = a.locator('[data-project-worktree="/w/a-feature"]');
  for (const text of [en("accountProjects.detached", { head: "1234567" }), en("accountProjects.dirty.dirty"), en("accountProjects.locked"), en("accountProjects.prunable")]) {
    await expect(feature).toContainText(text);
  }
  await expect(a.locator('[data-project-worktree="/w/a-main"]')).toContainText(en("accountProjects.dirty.clean"));

  const b = registrationItem(page, "disc-b");
  await expect(b).toContainText(en("accountProjects.discoveryPartial"));
  await expect(b.locator('[data-project-worktree="/w/b"]')).toContainText(en("accountProjects.dirty.unknown"));
  await expect(b.locator("[data-worktrees-truncated]")).toHaveText(en("accountProjects.worktreesTruncated"));

  const c = registrationItem(page, "disc-c");
  await expect(c).toContainText(en("accountProjects.discoveryUnavailable"));
  await expect(worktreeList(page, "disc-c")).toHaveCount(0);
  await expect(registrationItem(page, "disc-d")).toContainText(en("accountProjects.noWorktrees"));
  expect(readCount(fixture, "project.worktrees")).toBe(1);
  expect(fixture.errors).toEqual([]);
});

test("Projects: an account with no readable project sees an honest empty state and can refresh it", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: [] });
  await expect(page.getByText(en("account.noProjects"))).toBeVisible();
  await expect(page.getByRole("heading", { level: 2 })).toHaveCount(0);
  await expect(loadWorktreesButton(page)).toHaveCount(0);
  const lists = readCount(fixture, "project.list");
  await page.getByRole("button", { name: en("accountProjects.refresh"), exact: true }).click();
  await expect.poll(() => readCount(fixture, "project.list")).toBe(lists + 1);
  // A project granted meanwhile appears on the next read.
  fixture.projects.push({ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [fixtureRegistration("web")] });
  await page.getByRole("button", { name: en("accountProjects.refresh"), exact: true }).click();
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

for (const [status, category, reason] of [[403, "forbidden", "permission_denied"], [404, "not_found", "resource_not_found"]] as const) {
  test(`Projects: a ${status} on the selected project clears its data and refreshes visibility once, without a loop`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, clock: true });
    await expect(projectHeading(page, "Fixture Web")).toBeVisible();
    await loadWorktreesButton(page).click();
    await expect(worktreeList(page, "web")).toBeVisible();
    await pauseClock(page);
    await settle();

    // Still listed, no longer readable: the next status poll is refused.
    fixture.projectReadOverride = call => (call.operation === "project.status" ? publicRefusal(status, category, reason) : null);
    const lists = readCount(fixture, "project.list"), statuses = readCount(fixture, "project.status"), discoveries = readCount(fixture, "project.worktrees");
    await page.clock.fastForward(STATUS_POLL_MS);
    await expect(page.locator("[data-project-access-lost]")).toHaveText(en("accountProjects.accessLost"));
    await expect(registrationItem(page, "web")).toHaveCount(0);
    await expect(worktreeList(page, "web")).toHaveCount(0);
    await expect(page.getByText("/fixture/web")).toHaveCount(0);
    await expect(loadWorktreesButton(page)).toHaveCount(0);
    await expect.poll(() => readCount(fixture, "project.list")).toBe(lists + 1);
    // One refusal, one list read; nothing more until the next poll.
    await settle();
    expect([readCount(fixture, "project.status"), readCount(fixture, "project.list"), readCount(fixture, "project.worktrees")]).toEqual([statuses + 1, lists + 1, discoveries]);
    await expect(projectHeading(page, "Fixture Web")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);

    // Access restored: the next poll shows the status again, and worktrees wait for a request.
    fixture.projectReadOverride = null;
    await page.clock.fastForward(STATUS_POLL_MS);
    await expect(registrationItem(page, "web")).toBeVisible();
    await expect(page.locator("[data-project-access-lost]")).toHaveCount(0);
    await expect(worktreeList(page, "web")).toHaveCount(0);
    expect(readCount(fixture, "project.worktrees")).toBe(discoveries);
    expect(fixture.errors).toEqual([]);
  });
}

test("Projects: restored access keeps the worktree button busy until the previous scan settles", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, clock: true });
  const button = loadWorktreesButton(page);
  await expect(button).toBeEnabled();
  await pauseClock(page);
  fixture.holds.add(WORKTREES_READ);
  try {
    await button.click();
    await expect.poll(() => readCount(fixture, "project.worktrees")).toBe(1);
    fixture.projectReadOverride = call => call.operation === "project.status" ? publicRefusal(403, "forbidden", "permission_denied") : null;
    await page.clock.fastForward(STATUS_POLL_MS);
    await expect(page.locator("[data-project-access-lost]")).toBeVisible();
    fixture.projectReadOverride = null;
    await page.clock.fastForward(STATUS_POLL_MS);
    await expect(registrationItem(page, "web")).toBeVisible();
    await expect(button).toBeDisabled();
    await expect(button).toHaveAttribute("aria-busy", "true");
  } finally {
    fixture.holds.delete(WORKTREES_READ);
    await fixture.releaseHeld(WORKTREES_READ, answerProjectRead(fixture.projects, "acct-1", "project.worktrees", { projectId: FIXTURE_PROJECT_ID })!);
  }
  await expect(button).toBeEnabled();
  await expect(worktreeList(page, "web")).toHaveCount(0);
  await button.click();
  await expect(worktreeList(page, "web")).toBeVisible();
  expect(readCount(fixture, "project.worktrees")).toBe(2);
  expect(fixture.errors).toEqual([]);
});

test("Projects: a project the list no longer releases is dropped with a notice, and the next one is shown", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, clock: true, projects: twoProjects() });
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  await loadWorktreesButton(page).click();
  await expect(worktreeList(page, "web")).toBeVisible();
  await pauseClock(page);
  await settle();

  fixture.projects.splice(0, 1);
  await page.getByRole("button", { name: en("accountProjects.refresh"), exact: true }).click();
  await expect(projectHeading(page, "Fixture API")).toBeVisible();
  await expect(page.locator("[data-project-removed]")).toHaveText(en("accountProjects.removed", { name: "Fixture Web" }));
  await expect(projectHeading(page, "Fixture Web")).toHaveCount(0);
  await expect(registrationItem(page, "web")).toHaveCount(0);
  await expect(worktreeList(page, "web")).toHaveCount(0);
  await expect(page.getByLabel(en("account.projects"), { exact: true }).locator("option")).toHaveText(["Fixture API"]);
  // Bounded: whatever the removed project's last status answer did, the reads stop.
  await settle();
  const counts = [readCount(fixture, "project.list"), readCount(fixture, "project.status")];
  await settle();
  expect([readCount(fixture, "project.list"), readCount(fixture, "project.status")]).toEqual(counts);
  expect(fixture.errors).toEqual([]);
});

test("Projects: a remap makes loaded worktrees stale, and a discovery conflict or busy refusal says so without stale data", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, clock: true, projects: twoProjects() });
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  await loadWorktreesButton(page).click();
  await expect(worktreeList(page, "web")).toBeVisible();
  await pauseClock(page);
  await settle();

  // The registration moves to the other project and a new one takes its place.
  const [web, api] = fixture.projects;
  api!.registrations.push(web!.registrations[0]!);
  web!.registrations = [fixtureRegistration("web-next", { port: 3200 })];
  const discoveries = readCount(fixture, "project.worktrees");
  await page.clock.fastForward(STATUS_POLL_MS);
  await expect(registrationItem(page, "web-next")).toBeVisible();
  await expect(registrationItem(page, "web")).toHaveCount(0);
  await expect(worktreeList(page, "web")).toHaveCount(0);
  await expect(page.locator('[data-worktrees-failure="changed"]')).toHaveText(en("accountProjects.worktreesChanged"));
  expect(readCount(fixture, "project.worktrees")).toBe(discoveries);
  await loadWorktreesButton(page).click();
  await expect(worktreeList(page, "web-next")).toBeVisible();
  await expect(page.locator("[data-worktrees-failure]")).toHaveCount(0);

  // The registrations change during discovery: nothing is shown, and the status is read once more.
  fixture.projectReadOverride = call => (call.operation === "project.worktrees" ? publicRefusal(409, "conflict", "resource_changed") : null);
  const statuses = readCount(fixture, "project.status");
  await loadWorktreesButton(page).click();
  await expect(page.locator('[data-worktrees-failure="changed"]')).toHaveText(en("accountProjects.worktreesChanged"));
  await expect(worktreeList(page, "web-next")).toHaveCount(0);
  await expect.poll(() => readCount(fixture, "project.status")).toBe(statuses + 1);
  await settle();
  expect(readCount(fixture, "project.status")).toBe(statuses + 1);

  // Discovery capacity is full: a retriable refusal, not a failed discovery.
  fixture.projectReadOverride = call => (call.operation === "project.worktrees" ? publicRefusal(503, "busy", "discovery_capacity", "retry") : null);
  await loadWorktreesButton(page).click();
  await expect(page.locator('[data-worktrees-failure="busy"]')).toHaveText(`${en("accountProjects.worktreesFailed")} ${en("accountProjects.busy")}`);
  await expect(registrationItem(page, "web-next")).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

/** Nothing of the selected project is shown: the access-lost notice only, no status, failure or worktrees. */
async function expectProjectHidden(page: Page) {
  await expect(page.locator("[data-project-access-lost]")).toHaveText(en("accountProjects.accessLost"));
  await expect(page.locator("[data-project-registration]")).toHaveCount(0);
  await expect(page.locator("[data-project-worktree]")).toHaveCount(0);
  await expect(page.getByText("/fixture/web")).toHaveCount(0);
  await expect(page.getByText(en("accountProjects.statusFailed"))).toHaveCount(0);
  await expect(loadWorktreesButton(page)).toHaveCount(0);
}
const statusAnswer = (fixture: AccountFixture) => answerProjectRead(fixture.projects, "acct-1", "project.status", { projectId: FIXTURE_PROJECT_ID, compact: false })!;

for (const [answer, list] of [["successful", "after"], ["successful", "before"], ["failed", "after"]] as const) {
  test(`Projects: a ${answer} status asked before a discovery refusal and answered ${list} the list refresh shows nothing; a later poll does`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, clock: true });
    await expect(registrationItem(page, "web")).toBeVisible();
    await pauseClock(page);
    // What the project looked like when the old status was asked; the list renames it afterwards.
    const old = answer === "successful" ? statusAnswer(fixture) : publicRefusal(503, "unavailable", "service_unavailable", "retry");
    try {
      // A status read held in flight; the manual refresh's own list read answers at once.
      const statuses = readCount(fixture, "project.status"), lists = readCount(fixture, "project.list");
      fixture.holds.add(STATUS_READ);
      await page.getByRole("button", { name: en("accountProjects.refresh"), exact: true }).click();
      await expect.poll(() => readCount(fixture, "project.status")).toBe(statuses + 1);
      await expect.poll(() => readCount(fixture, "project.list")).toBe(lists + 1);

      // Still listed, but its discovery is refused: access is lost, and the panel refreshes its list once.
      fixture.projects[0]!.name = "Fixture Web renamed";
      if (list === "before") fixture.holds.add(LIST_READ);
      fixture.projectReadOverride = call => (call.operation === "project.worktrees" ? publicRefusal(403, "forbidden", "permission_denied") : null);
      await loadWorktreesButton(page).click();
      await expectProjectHidden(page);
      await expect.poll(() => readCount(fixture, "project.list")).toBe(lists + 2);
      fixture.projectReadOverride = null;
      // The list answered and was applied: the heading now comes from it.
      if (list === "after") await expect(projectHeading(page, "Fixture Web renamed")).toBeVisible();

      // A poll asked meanwhile waits behind the old read, so it is sent only once the old answer has been handled.
      await page.clock.fastForward(STATUS_POLL_MS);
      await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === STATUS_READ),
        fixture.releaseHeld(STATUS_READ, old),
      ]);
      await expect.poll(() => readCount(fixture, "project.status")).toBe(statuses + 2);
      await expectProjectHidden(page);
      await expect(projectHeading(page, list === "after" ? "Fixture Web renamed" : "Fixture Web")).toBeVisible();

      if (list === "before") {
        // The list refresh answers after the old status: it shows the project's name, and still none of its data.
        fixture.holds.delete(LIST_READ);
        await fixture.releaseHeld(LIST_READ, answerProjectRead(fixture.projects, "acct-1", "project.list", { limit: 100 })!);
        await expect(projectHeading(page, "Fixture Web renamed")).toBeVisible();
        await expectProjectHidden(page);
      }

      // Control: the poll asked after the loss is authorized and shows the project again; worktrees wait for a request.
      fixture.holds.delete(STATUS_READ);
      await fixture.releaseHeld(STATUS_READ, statusAnswer(fixture));
      await expect(registrationItem(page, "web")).toBeVisible();
      await expect(page.locator("[data-project-access-lost]")).toHaveCount(0);
      await expect(projectHeading(page, "Fixture Web renamed")).toBeVisible();
      await expect(worktreeList(page, "web")).toHaveCount(0);
      expect([readCount(fixture, "project.status"), readCount(fixture, "project.list"), readCount(fixture, "project.worktrees")]).toEqual([statuses + 2, lists + 2, 1]);
      expect(fixture.errors).toEqual([]);
    } finally {
      fixture.holds.clear();
      await fixture.releaseHeld();
    }
  });
}

test("Projects: a 401 answering a status asked before an access loss still ends the session", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, clock: true });
  await expect(registrationItem(page, "web")).toBeVisible();
  await pauseClock(page);
  try {
    const statuses = readCount(fixture, "project.status"), lists = readCount(fixture, "project.list");
    fixture.holds.add(STATUS_READ);
    await page.getByRole("button", { name: en("accountProjects.refresh"), exact: true }).click();
    await expect.poll(() => readCount(fixture, "project.status")).toBe(statuses + 1);
    await expect.poll(() => readCount(fixture, "project.list")).toBe(lists + 1);
    fixture.projects[0]!.name = "Fixture Web renamed";
    fixture.projectReadOverride = call => (call.operation === "project.worktrees" ? publicRefusal(404, "not_found", "resource_not_found") : null);
    await loadWorktreesButton(page).click();
    await expectProjectHidden(page);
    // The list refresh has answered while the session was live, so the held status is the only read left to refuse it.
    await expect(projectHeading(page, "Fixture Web renamed")).toBeVisible();

    fixture.session = null;
    await fixture.releaseHeld(STATUS_READ, unauthenticatedRead);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    await expectSignInNotice(page, en("account.sessionLost"), "neutral");
    await expect(projectHeading(page, "Fixture Web renamed")).toHaveCount(0);
    expect(readCount(fixture, "project.list")).toBe(lists + 2);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("Projects: worktrees a remap dropped stay dropped when the registrations return, and a discovery spanning a remap is never shown", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, clock: true });
  await expect(registrationItem(page, "web")).toBeVisible();
  await pauseClock(page);
  const project = fixture.projects[0]!;
  const original = project.registrations;
  const moved = [fixtureRegistration("web-next", { port: 3200 })];
  const refresh = page.getByRole("button", { name: en("accountProjects.refresh"), exact: true });
  const changed = page.locator('[data-worktrees-failure="changed"]');
  const discoveries = () => readCount(fixture, "project.worktrees");

  await loadWorktreesButton(page).click();
  await expect(worktreeList(page, "web")).toBeVisible();
  expect(discoveries()).toBe(1);

  // A to B: the worktrees shown were found for a registration that no longer stands.
  project.registrations = moved;
  await refresh.click();
  await expect(registrationItem(page, "web-next")).toBeVisible();
  await expect(page.locator("[data-project-worktree]")).toHaveCount(0);
  await expect(changed).toHaveText(en("accountProjects.worktreesChanged"));

  // B to A: the first registration again, rendered in the same update that would bring its old worktrees back.
  project.registrations = original;
  await refresh.click();
  await expect(registrationItem(page, "web")).toBeVisible();
  await expect(registrationItem(page, "web-next")).toHaveCount(0);
  await expect(page.locator("[data-project-worktree]")).toHaveCount(0);
  await expect(changed).toHaveText(en("accountProjects.worktreesChanged"));
  expect(discoveries()).toBe(1);
  // Only an explicit request discovers again.
  await loadWorktreesButton(page).click();
  await expect(worktreeList(page, "web")).toBeVisible();
  await expect(page.locator("[data-worktrees-failure]")).toHaveCount(0);
  expect(discoveries()).toBe(2);

  try {
    // A discovery asked under A, still running while the status shows B and then A again.
    fixture.holds.add(WORKTREES_READ);
    await loadWorktreesButton(page).click();
    await expect.poll(discoveries).toBe(3);
    project.registrations = moved;
    await refresh.click();
    await expect(registrationItem(page, "web-next")).toBeVisible();
    await expect(page.locator("[data-project-worktree]")).toHaveCount(0);
    project.registrations = original;
    await refresh.click();
    await expect(registrationItem(page, "web")).toBeVisible();
    // Its answer names the registrations shown now, yet it may have been found before the remap: it is not shown.
    fixture.holds.delete(WORKTREES_READ);
    await fixture.releaseHeld(WORKTREES_READ, answerProjectRead(fixture.projects, "acct-1", "project.worktrees", { projectId: FIXTURE_PROJECT_ID })!);
    await expect(loadWorktreesButton(page)).toBeEnabled();
    await expect(page.locator("[data-project-worktree]")).toHaveCount(0);
    await expect(changed).toHaveText(en("accountProjects.worktreesChanged"));
    expect(discoveries()).toBe(3);

    // A discovery that sees a remap the status has not shown yet: not shown, and the status is read once to catch up.
    fixture.holds.add(WORKTREES_READ);
    await loadWorktreesButton(page).click();
    await expect.poll(discoveries).toBe(4);
    project.registrations = moved;
    const statuses = readCount(fixture, "project.status");
    fixture.holds.delete(WORKTREES_READ);
    await fixture.releaseHeld(WORKTREES_READ, answerProjectRead(fixture.projects, "acct-1", "project.worktrees", { projectId: FIXTURE_PROJECT_ID })!);
    await expect(registrationItem(page, "web-next")).toBeVisible();
    await expect(page.locator("[data-project-worktree]")).toHaveCount(0);
    await expect(changed).toHaveText(en("accountProjects.worktreesChanged"));
    expect(readCount(fixture, "project.status")).toBe(statuses + 1);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
  await loadWorktreesButton(page).click();
  await expect(worktreeList(page, "web-next")).toBeVisible();
  await expect(page.locator("[data-worktrees-failure]")).toHaveCount(0);
  expect(discoveries()).toBe(5);
  expect(fixture.errors).toEqual([]);
});

test("Projects: a 401 on the status poll ends the session and hides the project", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, clock: true });
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  await pauseClock(page);
  await settle();
  fixture.session = null;
  await page.clock.fastForward(STATUS_POLL_MS);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expectSignInNotice(page, en("account.sessionLost"), "neutral");
  await expect(projectHeading(page, "Fixture Web")).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("Projects: a 401 on a worktree discovery ends the session", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  fixture.projectReadOverride = call => (call.operation === "project.worktrees" ? unauthenticatedRead : null);
  await loadWorktreesButton(page).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expectSignInNotice(page, en("account.sessionLost"), "neutral");
  await expect(page.getByText("/fixture/web")).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("Projects: changing the project abandons the previous project's pending reads; their late answers never render", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: twoProjects() });
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  const select = page.getByLabel(en("account.projects"), { exact: true });
  try {
    // A held status read of Fixture Web, then a switch to Fixture API.
    fixture.holds.add(STATUS_READ);
    const statuses = readCount(fixture, "project.status");
    await page.getByRole("button", { name: en("accountProjects.refresh"), exact: true }).click();
    await expect.poll(() => readCount(fixture, "project.status")).toBe(statuses + 1);
    fixture.holds.delete(STATUS_READ);
    await select.selectOption(OTHER_PROJECT_ID);
    await expect(registrationItem(page, "api")).toBeVisible();
    await fixture.releaseHeld(STATUS_READ, answerProjectRead(fixture.projects, "acct-1", "project.status", { projectId: FIXTURE_PROJECT_ID, compact: false })!);
    await settle();
    await expect(projectHeading(page, "Fixture API")).toBeVisible();
    await expect(registrationItem(page, "web")).toHaveCount(0);

    // A held discovery of Fixture API, then a switch back to Fixture Web.
    fixture.holds.add(WORKTREES_READ);
    await loadWorktreesButton(page).click();
    await expect.poll(() => readCount(fixture, "project.worktrees")).toBe(1);
    fixture.holds.delete(WORKTREES_READ);
    await select.selectOption(FIXTURE_PROJECT_ID);
    await expect(registrationItem(page, "web")).toBeVisible();
    await fixture.releaseHeld(WORKTREES_READ, answerProjectRead(fixture.projects, "acct-1", "project.worktrees", { projectId: OTHER_PROJECT_ID })!);
    await settle();
    await expect(page.locator("[data-project-worktree]")).toHaveCount(0);
    await expect(loadWorktreesButton(page)).toBeEnabled();
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("Projects: long names and paths fit 320 and 390 px in English and Polish with Refresh and Load worktrees reachable", async ({ page }) => {
  const deep = "/home/developer/development/.worktrees/an-unusually-long-repository-name-for-layout/feature/with-a-very-long-branch-directory-name";
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{
      projectId: FIXTURE_PROJECT_ID, name: "A project with a remarkably long name that has to wrap on a phone", status: "archived",
      registrations: [fixtureRegistration("registration-with-a-long-identifier-for-layout", {
        worktreePath: deep, selectedWorktreePath: `${deep}-selected`,
        discovered: { discovery: "complete", worktreesTruncated: false, worktrees: [fixtureWorktree(deep, { branch: "feature/an-extremely-long-branch-name-without-any-natural-break-points" })] },
      })],
    }],
  });
  const name = "A project with a remarkably long name that has to wrap on a phone";
  await expect(projectHeading(page, name)).toBeVisible();
  await loadWorktreesButton(page).click();
  await expect(page.locator(`[data-project-worktree="${deep}"]`)).toBeVisible();
  for (const locale of ["en", "pl"] as const) {
    if (locale === "pl") await page.getByRole("button", { name: translate("en", "language.label"), exact: true }).click();
    for (const viewport of [{ width: 390, height: 800 }, { width: 320, height: 640 }]) {
      await page.setViewportSize(viewport);
      await expect(projectHeading(page, name)).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      for (const control of [
        page.getByRole("button", { name: translate(locale, "accountProjects.refresh"), exact: true }),
        page.getByRole("button", { name: translate(locale, "accountProjects.loadWorktrees"), exact: true }),
        page.getByLabel(translate(locale, "account.projects"), { exact: true }),
      ]) {
        await control.scrollIntoViewIfNeeded();
        await expect(control).toBeInViewport();
        const box = (await control.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      }
      await expect(page.getByRole("list", { name: translate(locale, "accountProjects.worktreesOf", { name: "registration-with-a-long-identifier-for-layout" }), exact: true })).toBeVisible();
    }
  }
  await expect(page.getByText(translate("pl", "accountProjects.archived"), { exact: true })).toBeVisible();
  expect(readCount(fixture, "project.worktrees")).toBe(1);
  expect(fixture.errors).toEqual([]);
});

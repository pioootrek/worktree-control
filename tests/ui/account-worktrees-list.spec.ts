import { expect, test, type Page } from "@playwright/test";
import { translate, type Locale } from "../../src/i18n/messages";
import type { AccountId } from "../../src/features/projects/project-reads-client";
import { answerProjectRead, FIXTURE_PROJECT_ID, fixtureRegistration, fixtureWorktree, mountAccount, type AccountFixture, type FixtureProject } from "./account-fixture";
import { card, chooseRegistration, refreshList, runCommand, settle, strip, tree } from "./account-projects-support";
import { en, expectOnlyTabBinding, expectSignInNotice, STATUS_READ, unauthenticatedRead, WORKTREES_READ } from "./account-support";
import { emitChange } from "./event-fixture";
import { selectLanguage } from "./shell-actions";

// ---------------------------------------------------------------------------
// The registrations and worktrees of an account (D3-1e): Worktrees is the view of the installation on the session
// cookie. Git is read when the view first shows a registration and when the user asks, one discovery at a time; access
// loss and session loss clear what was shown, and an answer asked for before them never brings it back.
// ---------------------------------------------------------------------------

const OTHER_PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const switcher = (page: Page) => page.getByRole("combobox", { name: en("projectSwitcher.label") });
const refreshWorktrees = (page: Page) => page.getByRole("button", { name: en("discovery.refresh"), exact: true });
const removed = (page: Page) => page.locator("[data-project-removed]");
const readsOf = (fixture: AccountFixture, operation: string) => fixture.projectCalls.filter(call => call.operation === operation).map(call => call.body);
const readCount = (fixture: AccountFixture, operation: string) => readsOf(fixture, operation).length;
const treesOf = (registrationId: string) => ({ registrationId, insights: true });
const answerTrees = (fixture: AccountFixture, registrationId: string) => answerProjectRead(fixture.projects, "acct-1", "project.worktrees", treesOf(registrationId))!;
const publicRefusal = (status: number, category: string, reason: string, retry = "none") => ({ status, json: { error: { category, status, reason, retry, effect: null } } });

const twoProjects = (): FixtureProject[] => [
  { projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [fixtureRegistration("web")] },
  { projectId: OTHER_PROJECT_ID, name: "Fixture API", status: "active", registrations: [fixtureRegistration("other", { port: 3100 })] },
];
/** Two projects with `web` on screen. */
async function mountTwo(page: Page) {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: twoProjects() });
  await chooseRegistration(page, "web");
  await expect(tree(page, "/fixture/web")).toBeVisible();
  return fixture;
}

test("Worktrees: session reads on the cookie and the tab's binding, one discovery when the view opens, and further ones only when asked, one at a time", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  const row = tree(page, "/fixture/web");
  for (const text of ["main", "/fixture/web", en("phase.stopped"), en("project.clean")]) await expect(row).toContainText(text);
  await expect(card(page).getByRole("heading", { name: "web", exact: true, level: 2 })).toBeVisible();
  // The start, and what the stream's first `ready` asks for, which scans nothing.
  expect(readsOf(fixture, "project.list")).toEqual([{ limit: 100 }, { limit: 100 }]);
  expect(readsOf(fixture, "project.status")).toEqual(Array(2).fill({ projectId: FIXTURE_PROJECT_ID, compact: false }));
  expect(readsOf(fixture, "project.worktrees")).toEqual([treesOf("web")]);
  await emitChange(page, ["topology"], ["web"]);
  await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
  await settle();
  expect(readCount(fixture, "project.worktrees")).toBe(1);

  fixture.holds.add(WORKTREES_READ);
  try {
    await refreshWorktrees(page).click();
    await expect.poll(() => readCount(fixture, "project.worktrees")).toBe(2);
    await expect(refreshWorktrees(page)).toBeDisabled();
    // The trees read before stay in sight, and a second press while the discovery runs starts nothing.
    await expect(row).toBeVisible();
    await refreshWorktrees(page).click({ force: true });
    await settle();
    expect(readCount(fixture, "project.worktrees")).toBe(2);
    fixture.holds.delete(WORKTREES_READ);
    await fixture.releaseHeld(WORKTREES_READ, answerTrees(fixture, "web"));
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
  await expect(refreshWorktrees(page)).toBeEnabled();
  await settle();
  expect(readCount(fixture, "project.worktrees")).toBe(2);

  // The session cookie is the only credential, every read but the identity's presents the tab's session, and no
  // retired route is asked. The identity is read alone, and once more to confirm that the tab's session is its own.
  for (const call of fixture.projectCalls) expect(call).toMatchObject({ authorization: null, productToken: null });
  expect(fixture.requests.every(request => request.authorization === null)).toBe(true);
  expect(fixture.requests.filter(request => request.path.startsWith("/api/runtime/") || request.path === "/api/identity")).toEqual([]);
  const { secret } = fixture.coordination.sessions[0]!;
  for (const read of fixture.coordination.reads) expect([read.operation, read.operation === "session.describe" && read.session === null ? secret : read.session]).toEqual([read.operation, secret]);
  expect(fixture.coordination.reads.find(read => read.operation === "session.describe")).toMatchObject({ session: null });
  await expectOnlyTabBinding(page, fixture);
  expect([fixture.mutationCalls, fixture.lifecycleCalls, fixture.errors]).toEqual([[], [], []]);
});

test("Worktrees: every page of a long list, projects without a registration, an archived one, held claims and every status page", async ({ page }) => {
  const id = (index: number) => `p-${String(index).padStart(3, "0")}`;
  const projects: FixtureProject[] = Array.from({ length: 101 }, (_, index) => ({ projectId: id(index), name: `Project ${id(index)}`, status: "active", registrations: [] }));
  projects[0] = {
    ...projects[0]!, name: "Alpha multi",
    registrations: [
      fixtureRegistration("alpha-web", { port: 3002, worktreePath: null, selectedWorktreePath: null }),
      fixtureRegistration("alpha-api", {
        port: 3001, phase: "running", worktreePath: "/fixture/alpha-api", startedAt: "2030-01-01T00:00:00.000Z", claim: "other", claimWorktreePath: "/fixture/alpha-api-feature",
        claimHolder: { kind: "agent", accountId: "agent-ci" as AccountId },
      }),
    ],
  };
  projects[1] = { ...projects[1]!, name: "Archived one", status: "archived" };
  projects[2] = { ...projects[2]!, name: "Wide project", registrations: Array.from({ length: 17 }, (_, index) => fixtureRegistration(`wide-${String(index).padStart(2, "0")}`, { port: 4000 + index })) };
  projects[3] = { ...projects[3]!, name: "Archived two", status: "archived", registrations: [fixtureRegistration("kept")] };
  const fixture = await mountAccount(page, { preAuthenticated: true, projects });

  // Both pages were read, the second at the first one's cursor, and both again for the stream's first `ready`.
  const pages = [{ limit: 100 }, { limit: 100, cursor: `p:${id(99)}` }];
  expect(readsOf(fixture, "project.list")).toEqual([...pages, ...pages]);
  // The list truncated the wide project: its status is read to the last page.
  expect(readsOf(fixture, "project.status").filter(body => body.projectId === id(2)).slice(0, 2))
    .toEqual([{ projectId: id(2), compact: false }, { projectId: id(2), compact: false, afterRegistrationId: "wide-15" }]);

  await switcher(page).click();
  const list = page.getByRole("dialog", { name: en("projectSwitcher.label"), exact: true });
  // All of them, and every registration, each under its project; a project without one is named and says so.
  await expect(list.getByRole("option")).toHaveCount(1 + 2 + 17 + 1);
  await expect(list.getByRole("option", { name: /^wide-16/ })).toHaveCount(1);
  await expect(list.getByRole("option", { name: /^kept/ })).toContainText(en("projectManage.archived"));
  await expect(list.getByText("Alpha multi", { exact: true })).toHaveCount(1);
  await expect(list.getByText(`Project ${id(100)}`, { exact: true })).toHaveCount(1);
  await expect(list.getByText(`${en("projectManage.archived")}. ${en("shell.projectWithoutRegistration")}`, { exact: true })).toHaveCount(1);
  await expect(list.getByText(en("shell.projectWithoutRegistration"), { exact: true })).toHaveCount(97);
  await page.keyboard.press("Escape");

  await chooseRegistration(page, "alpha-api");
  for (const text of [en("phase.running"), "/fixture/alpha-api-feature", en("strip.claimOther"), en("registration.heldBy", { holder: en("registration.holder.agent") })]) {
    await expect(strip(page, "alpha-api")).toContainText(text);
  }
  await chooseRegistration(page, "alpha-web");
  await expect(strip(page, "alpha-web")).toContainText(en("strip.noTarget"));
  await expect(strip(page, "alpha-web")).toContainText(en("projectManage.portValue", { port: 3002 }));
  await chooseRegistration(page, "wide-16");
  await expect(tree(page, "/fixture/wide-16", "wide-16")).toBeVisible();
  await expect(page.locator("[data-projects-incomplete]")).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("Worktrees: partial, unavailable, truncated and empty discoveries, detached heads and unknown status are explicit", async ({ page }) => {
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
  await chooseRegistration(page, en("projectSwitcher.all"));
  const feature = tree(page, "/w/a-feature", "disc-a");
  for (const text of ["detached HEAD", en("project.dirty"), en("row.gitLocked"), en("row.missing")]) await expect(feature).toContainText(text);
  // Its folder is gone, so nothing can start there.
  await expect(feature.getByRole("button", { name: en("row.start"), exact: true })).toBeDisabled();
  await expect(tree(page, "/w/a-main", "disc-a")).toContainText(en("project.clean"));

  await expect(tree(page, "/w/b", "disc-b")).toContainText(en("project.dirtyUnknown"));
  const partial = page.locator('[data-discovery="partial"]');
  await expect(partial).toContainText(`disc-b: ${en("discovery.partial")}`);
  await expect(partial).toContainText(en("discovery.truncatedDetail", { count: 1 }));
  await expect(page.locator('[data-discovery="unavailable"]')).toContainText(`disc-c: ${en("discovery.unavailable")}`);
  await expect(page.locator("[data-discovery]")).toHaveCount(2);

  await chooseRegistration(page, "disc-d");
  await expect(page.getByText(en("project.noWorktree"), { exact: true })).toBeVisible();
  // A discovery that failed is offered again in its own place, and is no empty repository.
  await chooseRegistration(page, "disc-c");
  await expect(card(page, "disc-c")).toContainText(en("discovery.unavailable"));
  await expect(page.getByText(en("project.noWorktree"), { exact: true })).toHaveCount(0);
  const reads = () => readsOf(fixture, "project.worktrees").filter(body => body.registrationId === "disc-c").length;
  const before = reads();
  await refreshWorktrees(page).click();
  await expect.poll(reads).toBe(before + 1);
  expect(fixture.errors).toEqual([]);
});

test("Worktrees: an account with no readable project is told so, and a project granted meanwhile appears when it asks again", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: [] });
  await expect(page.getByText(en("shell.noProjects"), { exact: true })).toBeVisible();
  await expect(switcher(page)).toHaveCount(0);
  expect(readCount(fixture, "project.worktrees")).toBe(0);
  const lists = readCount(fixture, "project.list");
  await runCommand(page, "shell.refreshList");
  await expect.poll(() => readCount(fixture, "project.list")).toBe(lists + 1);
  await expect(page.getByText(en("shell.noProjects"), { exact: true })).toBeVisible();
  fixture.projects.push({ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", registrations: [fixtureRegistration("web")] });
  await runCommand(page, "shell.refreshList");
  await expect(tree(page, "/fixture/web")).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

for (const [status, category, reason] of [[403, "forbidden", "permission_denied"], [404, "not_found", "resource_not_found"]] as const) {
  test(`Worktrees: a ${status} on the shown project lists again once, without a loop, and what the account may no longer read is gone`, async ({ page }) => {
    const fixture = await mountTwo(page);
    const counts = () => ["project.status", "project.list", "project.worktrees"].map(operation => readCount(fixture, operation));

    // Still listed: the refusal is followed by one list read and nothing more.
    fixture.projectReadOverride = call => (call.operation === "project.status" ? publicRefusal(status, category, reason) : null);
    const [statuses, lists, discoveries] = counts();
    await emitChange(page, ["runtime"], ["web"]);
    await expect.poll(counts).toEqual([statuses! + 1, lists! + 1, discoveries]);
    await settle();
    expect(counts()).toEqual([statuses! + 1, lists! + 1, discoveries]);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);

    // The account's access ended: the next registration takes the place, and nothing of the lost one stays.
    fixture.projects.splice(0, 1);
    await emitChange(page, ["runtime"], ["web"]);
    await expect(removed(page)).toHaveText(en("shell.projectRemoved", { name: "web" }));
    await expect(card(page, "other")).toBeVisible();
    await expect(card(page)).toHaveCount(0);
    await expect(page.getByText("/fixture/web")).toHaveCount(0);
    expect(fixture.errors).toEqual([]);
  });
}

test("Worktrees: a registration the list no longer releases is dropped with a notice, and returns when it is listed again", async ({ page }) => {
  const fixture = await mountTwo(page);
  const web = fixture.projects.splice(0, 1)[0]!;
  await refreshList(page);
  await expect(removed(page)).toHaveText(en("shell.projectRemoved", { name: "web" }));
  await expect(tree(page, "/fixture/other", "other")).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await switcher(page).click();
  await expect(page.getByRole("option", { name: /^web/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  // Bounded: the reads stop.
  await settle();
  const count = fixture.projectCalls.length;
  await settle();
  expect(fixture.projectCalls).toHaveLength(count);

  // Listed again it is what the user chose, so it returns, read anew, and the notice goes.
  const discoveries = readCount(fixture, "project.worktrees");
  fixture.projects.push(web);
  await refreshList(page);
  await expect(tree(page, "/fixture/web")).toBeVisible();
  await expect(removed(page)).toHaveCount(0);
  expect(readsOf(fixture, "project.worktrees").slice(discoveries)).toEqual([treesOf("web")]);
  expect(fixture.errors).toEqual([]);
});

test("Worktrees: a remapped registration takes its trees with it, and a discovery conflict or busy refusal says so and keeps the last trees", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(tree(page, "/fixture/web")).toBeVisible();
  // Another registration takes the place of the first.
  fixture.projects[0]!.registrations = [fixtureRegistration("web-next", { port: 3200 })];
  await emitChange(page, ["topology"], []);
  await expect(tree(page, "/fixture/web-next", "web-next")).toBeVisible();
  await expect(removed(page)).toHaveText(en("shell.projectRemoved", { name: "web" }));
  await expect(tree(page, "/fixture/web")).toHaveCount(0);

  for (const [refused, sent] of [
    // The registrations change during discovery: it starts over once.
    [publicRefusal(409, "conflict", "resource_changed"), 2],
    [publicRefusal(503, "busy", "discovery_capacity", "retry"), 1],
  ] as const) {
    fixture.projectReadOverride = call => (call.operation === "project.worktrees" ? refused : null);
    const discoveries = readCount(fixture, "project.worktrees");
    await refreshWorktrees(page).click();
    await expect(page.locator('[data-discovery="unavailable"]')).toContainText(en("discovery.unavailable"));
    await expect(refreshWorktrees(page)).toBeEnabled();
    await settle();
    expect(readCount(fixture, "project.worktrees")).toBe(discoveries + sent);
    await expect(tree(page, "/fixture/web-next", "web-next")).toBeVisible();
    fixture.projectReadOverride = null;
    await refreshWorktrees(page).click();
    await expect(page.locator("[data-discovery]")).toHaveCount(0);
  }
  expect(fixture.errors).toEqual([]);
});

for (const answer of ["successful", "failed"] as const) {
  test(`Worktrees: a ${answer} status asked before the access was lost and answered after it leaves nothing of the project`, async ({ page }) => {
    const fixture = await mountTwo(page);
    const old = answer === "successful" ? answerProjectRead(fixture.projects, "acct-1", "project.status", { projectId: FIXTURE_PROJECT_ID, compact: false })!
      : publicRefusal(503, "unavailable", "service_unavailable", "retry");
    try {
      const statuses = readCount(fixture, "project.status"), lists = readCount(fixture, "project.list");
      fixture.holds.add(STATUS_READ);
      await emitChange(page, ["runtime"], ["web"]);
      await expect.poll(() => readCount(fixture, "project.status")).toBe(statuses + 1);
      fixture.projects.splice(0, 1);
      await refreshList(page);
      fixture.holds.delete(STATUS_READ);
      await fixture.releaseHeld(STATUS_READ, old);
      await expect.poll(() => readCount(fixture, "project.list")).toBeGreaterThan(lists);
      await expect(card(page, "other")).toBeVisible();
      await settle();
      await expect(card(page)).toHaveCount(0);
      await expect(page.getByText("/fixture/web")).toHaveCount(0);
      expect(fixture.errors).toEqual([]);
    } finally {
      fixture.holds.clear();
      await fixture.releaseHeld();
    }
  });
}

test("Worktrees: a 401 answering a status asked before an access loss still ends the session", async ({ page }) => {
  const fixture = await mountTwo(page);
  try {
    const statuses = readCount(fixture, "project.status"), lists = readCount(fixture, "project.list");
    fixture.holds.add(STATUS_READ);
    await emitChange(page, ["runtime"], ["web"]);
    await expect.poll(() => readCount(fixture, "project.status")).toBe(statuses + 1);
    fixture.session = null;
    await refreshList(page);
    await fixture.releaseHeld(STATUS_READ, unauthenticatedRead);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    await expectSignInNotice(page, en("account.sessionLost"), "neutral");
    await expect(page.locator("[data-project-id]")).toHaveCount(0);
    // The refresh that waited was the ended session's: it is not sent.
    await settle();
    expect(readCount(fixture, "project.list")).toBe(lists);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("Worktrees: a discovery spanning a remap or another choice is never shown elsewhere", async ({ page }) => {
  const fixture = await mountTwo(page);
  try {
    // A discovery of `web`, still running when its registration is gone.
    fixture.holds.add(WORKTREES_READ);
    const discoveries = readCount(fixture, "project.worktrees");
    await refreshWorktrees(page).click();
    await expect.poll(() => readCount(fixture, "project.worktrees")).toBe(discoveries + 1);
    const late = answerTrees(fixture, "web");
    fixture.projects[0]!.registrations = [fixtureRegistration("web-next", { port: 3200 })];
    await emitChange(page, ["topology"], []);
    await expect(removed(page)).toHaveText(en("shell.projectRemoved", { name: "web" }));
    await chooseRegistration(page, "web-next");
    await expect(card(page, "web-next")).toBeVisible();
    fixture.holds.delete(WORKTREES_READ);
    await fixture.releaseHeld(WORKTREES_READ, late);
    await expect(tree(page, "/fixture/web-next", "web-next")).toBeVisible();
    await expect(page.getByText("/fixture/web", { exact: true })).toHaveCount(0);
    await expect(page.locator("[data-worktree-row]")).toHaveCount(1);

    // The registration that returns is discovered anew, not from what was read of it before.
    fixture.projects[0]!.registrations = [fixtureRegistration("web", { discovered: { discovery: "complete", worktrees: [fixtureWorktree("/fixture/web-moved")], worktreesTruncated: false } })];
    await emitChange(page, ["topology"], []);
    await chooseRegistration(page, "web");
    await expect(tree(page, "/fixture/web-moved")).toBeVisible();
    await expect(tree(page, "/fixture/web")).toHaveCount(0);

    // Another choice while a discovery runs: its late answer stays with its own registration, which then needs no other.
    fixture.holds.add(WORKTREES_READ);
    const held = readCount(fixture, "project.worktrees") + 1;
    await refreshWorktrees(page).click();
    await expect.poll(() => readCount(fixture, "project.worktrees")).toBe(held);
    await chooseRegistration(page, "other");
    fixture.holds.delete(WORKTREES_READ);
    await fixture.releaseHeld(WORKTREES_READ, answerTrees(fixture, "web"));
    await expect(card(page, "other")).toBeVisible();
    await expect(tree(page, "/fixture/web-moved")).toHaveCount(0);
    await chooseRegistration(page, "web");
    await expect(tree(page, "/fixture/web-moved")).toBeVisible();
    expect(readsOf(fixture, "project.worktrees").slice(held).filter(body => body.registrationId === "web")).toEqual([]);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("Worktrees: a 401 on the minute's list read ends the session and hides the project", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, clock: true });
  await expect(card(page)).toBeVisible();
  fixture.session = null;
  await page.clock.fastForward(60_000);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expectSignInNotice(page, en("account.sessionLost"), "neutral");
  await expect(card(page)).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("Worktrees: a 401 on a worktree discovery ends the session", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(card(page)).toBeVisible();
  fixture.projectReadOverride = call => (call.operation === "project.worktrees" ? unauthenticatedRead : null);
  await refreshWorktrees(page).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expectSignInNotice(page, en("account.sessionLost"), "neutral");
  await expect(page.getByText("/fixture/web")).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("Worktrees: long names and paths fit 320 and 390 px in English and Polish with the project list and Refresh reachable", async ({ page }) => {
  const deep = "/home/developer/development/.worktrees/an-unusually-long-repository-name-for-layout/feature/with-a-very-long-branch-directory-name";
  const branch = "feature/an-extremely-long-branch-name-without-any-natural-break-points";
  const name = "registration-with-a-long-identifier-for-layout";
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: [{
      projectId: FIXTURE_PROJECT_ID, name: "A project with a remarkably long name that has to wrap on a phone", status: "archived",
      registrations: [fixtureRegistration(name, {
        worktreePath: deep, selectedWorktreePath: `${deep}-selected`,
        discovered: { discovery: "complete", worktreesTruncated: false, worktrees: [fixtureWorktree(deep, { branch })] },
      })],
    }],
  });
  for (const locale of ["en", "pl"] as Locale[]) {
    if (locale === "pl") await selectLanguage(page);
    for (const viewport of [{ width: 390, height: 800 }, { width: 320, height: 640 }]) {
      await page.setViewportSize(viewport);
      await expect(card(page, name).getByRole("heading", { name, exact: true, level: 2 })).toBeVisible();
      await expect(tree(page, deep, name)).toContainText(branch);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      for (const control of [
        page.getByRole("combobox", { name: translate(locale, "projectSwitcher.label") }),
        page.getByRole("button", { name: translate(locale, "discovery.refresh"), exact: true }),
        tree(page, deep, name).getByRole("button", { name: translate(locale, "row.start"), exact: true }),
      ]) {
        await control.scrollIntoViewIfNeeded();
        await expect(control).toBeInViewport();
        const box = (await control.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      }
    }
  }
  expect(readCount(fixture, "project.worktrees")).toBe(1);
  expect(fixture.errors).toEqual([]);
});

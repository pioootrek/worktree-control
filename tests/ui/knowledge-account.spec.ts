import { expect, test, type Page, type Response } from "@playwright/test";
import { knowledgeSourceHref } from "../../src/shared/contracts/knowledge-links";
import {
  answerAttachmentRead, answerProjectRead, defaultProjects, FIXTURE_PROJECT_ID, isKnowledgeWrite, mountAccount, rolePermissions, STALE_LOGIN, type AccountFixture, type FixtureProject, type KnowledgeAnswer, type KnowledgeCall,
} from "./account-fixture";
import type { TranslationKey } from "../../src/i18n/messages";
import { publicError } from "./account-operations-fixture";
import { COORDINATION_HEADER, COORDINATION_STORAGE_KEY, secretPlacement, type CoordinationReadCall } from "./coordination-fixture";
import { quiet } from "./dashboard-fixture";
import { expectOnlyTabBinding, LIST_READ, openSecurity, signOut, STATUS_READ, WORKTREES_READ, unauthenticatedRead, workspace, en } from "./account-support";
import { runCommand } from "./account-projects-support";
import { knowledgeProject, mainNavigation, openView } from "./shell-actions";

// ---------------------------------------------------------------------------
// Knowledge (D3-2b, D3-2c): the account's Knowledge view runs on the
// operations surface with the session cookie and the tab's coordination
// binding alone. Identity is `session.describe`, discovery and the header are
// `project.list` and `project.status`, and content and attachments are
// `/api/operations/knowledge.<name>`; the legacy `/api/knowledge` route,
// retired in D3-3b, is never used (the fixture answers it 404 and records any
// use as an error). There is no separate
// Knowledge sign-in. The attachment views themselves are covered in
// `account-attachments.spec.ts`; here a record has no attachments.
// ---------------------------------------------------------------------------

const DESCRIBE_READ = "/api/operations/session.describe";
/** The operations-surface path of one Knowledge operation. */
const knowledgePath = (name: string) => `/api/operations/knowledge.${name}`;
const knowledgeCalls = (fixture: AccountFixture, name: string) => fixture.knowledgeCalls.filter(call => call.operation === name);
const answeredAt = (response: Response, path: string, status: number) => new URL(response.url()).pathname === path && response.status() === status;
/** A released Knowledge refusal: a write's refusal before any effect says `not_started`, a read's carries no effect. */
const knowledgeRefusal = (name: string, category: string, status: number, reason: string, retry: string) =>
  publicError(category, status, reason, retry, isKnowledgeWrite(name) ? "not_started" : null);
const legacyKnowledgeRequests = (fixture: AccountFixture) => fixture.requests.filter(request => request.path === "/api/knowledge");
const FRESH_LOGIN = { state: "satisfied", validUntil: "2030-01-01T00:00:00.000Z" } as const;
/** Lets the page process whatever it would still send; a request that arrives meanwhile is counted by the caller. */
const pause = (page: Page, ms = 300) => page.evaluate(delay => new Promise(resolve => setTimeout(resolve, delay)), ms);

/**
 * The newest coordination session is live and is the only thing the tab stores: after a lost login and a new
 * sign-in the earlier session may still be live in the store, but its secret is gone from the tab.
 */
async function expectLatestTabBinding(page: Page, fixture: AccountFixture): Promise<void> {
  const latest = fixture.coordination.sessions.at(-1)!;
  expect(latest.state).toBe("live");
  const { state, holders } = await secretPlacement(page, latest.secret);
  expect([Object.keys(state.local), Object.keys(state.session)]).toEqual([[], [COORDINATION_STORAGE_KEY]]);
  expect(holders).toEqual([`session:${COORDINATION_STORAGE_KEY}`]);
}

test("Knowledge runs on the operations surface with the session cookie and the tab's binding, never a bearer or the legacy route", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(workspace(page)).toBeVisible();
  const live = fixture.coordination.sessions.filter(session => session.state === "live");
  expect(live).toHaveLength(1);
  const secret = live[0]!.secret;
  const presented = (reads: CoordinationReadCall[], operation: string) => reads.filter(read => read.operation === operation).map(read => read.session);

  // The workspace acquired the tab's binding: acquiring it confirms the account with one `session.describe` that
  // presents the new binding. The identity is read unbound, and it is the only unbound read.
  const projectsPhase = fixture.coordination.reads.length;
  const beforeKnowledge = fixture.coordination.reads.slice(0, projectsPhase);
  expect(presented(beforeKnowledge, "session.describe").filter(session => session !== null)).toEqual([secret]);
  expect(beforeKnowledge.filter(read => read.session === null).every(read => read.operation === "session.describe" && read.outcome === "unbound")).toBe(true);
  expect(beforeKnowledge.filter(read => read.session !== null).every(read => read.session === secret && read.outcome === "bound")).toBe(true);

  await openView(page, "knowledge.title");
  // Knowledge discovers the projects the session may read; there is no separate Knowledge project list.
  await expect(knowledgeProject(page)).toHaveText("Fixture Web");
  await expect.poll(() => knowledgeCalls(fixture, "tasks").length).toBeGreaterThan(0);
  expect(knowledgeCalls(fixture, "tasks")[0]!.input).toMatchObject({ projectId: FIXTURE_PROJECT_ID, offset: 0 });
  const knowledgePhase = () => fixture.coordination.reads.slice(projectsPhase);
  for (const operation of ["session.describe", "project.list", "project.status"]) {
    await expect.poll(() => presented(knowledgePhase(), operation).length).toBeGreaterThan(0);
  }
  for (const call of fixture.knowledgeCalls) {
    expect(call).toMatchObject({ authorization: null, productToken: null, idempotencyKey: null, coordination: secret });
  }
  // After the switch the identity is read unbound, and it is the only unbound read; discovery, the project header and
  // the content present the binding the workspace acquired, never another secret.
  const afterSwitch = knowledgePhase();
  expect(presented(afterSwitch, "session.describe").every(session => session === null)).toBe(true);
  for (const operation of ["project.list", "project.status"]) {
    expect(presented(afterSwitch, operation).every(session => session === secret)).toBe(true);
  }
  expect(afterSwitch.filter(read => read.session === null).every(read => read.operation === "session.describe" && read.outcome === "unbound")).toBe(true);
  expect(afterSwitch.filter(read => read.session !== null).every(read => read.session === secret && read.outcome === "bound")).toBe(true);
  // The switch neither opened nor replaced a binding.
  expect(fixture.coordination.sessions.filter(session => session.state === "live").map(session => session.secret)).toEqual([secret]);
  expect(fixture.requests.every(request => request.authorization === null)).toBe(true);
  expect(legacyKnowledgeRequests(fixture)).toEqual([]);
  await expectOnlyTabBinding(page, fixture);
  expect(fixture.errors).toEqual([]);
});

const linkedProject = { id: "linked-project", name: "Linked knowledge" };
const linkedTask = { id: "linked-task", projectId: linkedProject.id, title: "Linked account task", description: "Private task context", status: "open", priority: "next", revision: 1, createdBy: "acct-1", createdAt: "2026-01-01", updatedAt: "2026-01-01" };
const secondLinkedTask = { ...linkedTask, id: "second-linked-task", title: "Second account task" };
const linkedSearch = knowledgeSourceHref(linkedProject.id, { kind: "task", id: linkedTask.id, revision: linkedTask.revision }) + "&unrelated=kept";

/** A Knowledge project without registrations, as `project.list` releases it, on which the account holds `permissions`. */
const knowledgeOnlyProject = (projectId: string, name: string, permissions = rolePermissions("maintainer")): FixtureProject =>
  ({ projectId, name, status: "active", registrations: [], permissions });
/** The default project with a server, and two Knowledge projects; `linked` is what the account holds on the linked one. */
const knowledgeProjects = (linked = rolePermissions("maintainer"), withServer = true): FixtureProject[] => [
  ...(withServer ? defaultProjects() : []),
  knowledgeOnlyProject(linkedProject.id, linkedProject.name, linked),
  knowledgeOnlyProject("other-project", "Other knowledge"),
];

function accountKnowledge(call: KnowledgeCall): KnowledgeAnswer {
  const { operation, input } = call;
  // No record has attachments: a memory's documents list is an empty page, a valid answer rather than a refusal.
  const attachment = answerAttachmentRead([], call);
  if (attachment) return attachment;
  const tasks = input.projectId === linkedProject.id ? [linkedTask, secondLinkedTask] : [];
  const empty = { items: [], nextOffset: null };
  if (operation === "tasks") return { json: { ...empty, items: tasks, total: tasks.length, counts: { active: tasks.length, now: 0, next: tasks.length, blocked: 0, done: 0, all: tasks.length } } };
  if (operation === "task") {
    const task = tasks.find(candidate => candidate.id === input.taskId);
    return task ? { json: task } : knowledgeRefusal(operation, "not_found", 404, "resource_not_found", "none");
  }
  if (operation === "task_state") return { json: { state: null, assessment: {}, replyThreadIds: [], systemFacts: { approvedDecisions: 0, proposals: 0, openQuestions: 0, attachments: 0 } } };
  if (operation === "relations") return { json: empty };
  return knowledgeRefusal(operation, "invalid_request", 400, "invalid_input", "none");
}

async function expectLinkedTask(page: Page, task = linkedTask) {
  await expect(mainNavigation(page).getByRole("button", { name: en("knowledge.title"), exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("tab", { name: "Backlog", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(knowledgeProject(page)).toHaveText(linkedProject.name);
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  const params = new URL(page.url()).searchParams;
  expect(params.get("view")).toBe("knowledge");
  expect(params.get("knowledgeProject")).toBe(linkedProject.id);
  expect(params.get("knowledgeTab")).toBe("backlog");
  expect(params.get("record")).toBe(task.id);
}

/** The Knowledge view discovers no worktree and reads no status beyond the linked project's header and the listed registration's. */
function expectNoScan(fixture: AccountFixture) {
  expect(fixture.requests.filter(request => request.path.startsWith("/api/runtime/") || request.path === WORKTREES_READ)).toEqual([]);
  const read = new Set(fixture.projectCalls.filter(call => call.operation === "project.status").map(call => call.body.projectId));
  expect(read.delete(linkedProject.id)).toBe(true);
  expect([...read].filter(id => id !== FIXTURE_PROJECT_ID)).toEqual([]);
}
/** The Knowledge view's own Refresh. */
const refreshKnowledge = (page: Page) => page.locator("[data-knowledge-workspace]").getByRole("button", { name: en("knowledge.refresh"), exact: true }).first().click();

for (const knowledgeOnly of [false, true]) {
  test(`account Knowledge deep link survives an actual reload${knowledgeOnly ? " with Knowledge-only access" : ""}`, async ({ page }) => {
    const fixture = await mountAccount(page, {
      preAuthenticated: true, search: linkedSearch, knowledge: accountKnowledge,
      // Knowledge-only access: a reader of Knowledge projects that have no registration, and no project with a server.
      projects: knowledgeOnly ? knowledgeProjects(rolePermissions("reader"), false) : knowledgeProjects(),
    });
    await expectLinkedTask(page);
    expect(new URL(page.url()).search).toBe(linkedSearch);
    const probes = fixture.requests.filter(request => request.path === "/api/auth/get-session").length;
    await page.reload();
    await expectLinkedTask(page);
    expect(new URL(page.url()).search).toBe(linkedSearch);
    expect(fixture.requests.filter(request => request.path === "/api/auth/get-session").length).toBeGreaterThan(probes);
    expectNoScan(fixture);
    expect(legacyKnowledgeRequests(fixture)).toEqual([]);
    expect(fixture.requests.every(request => request.authorization === null)).toBe(true);
    // Knowledge presents the tab's one binding, renewed across the reload, and it is all the tab stores.
    await expectOnlyTabBinding(page, fixture);
    expect(fixture.errors).toEqual([]);
  });
}

test("sign-in preserves the account Knowledge deep-link destination", async ({ page }) => {
  const fixture = await mountAccount(page, { search: linkedSearch, knowledge: accountKnowledge, projects: knowledgeProjects() });
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await page.getByLabel("Email address").fill("user@example.com");
  await page.getByLabel("Password", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expectLinkedTask(page);
  expect(new URL(page.url()).search).toBe(linkedSearch);
  expectNoScan(fixture);
  expect(legacyKnowledgeRequests(fixture)).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("the account's views and Knowledge record links follow browser Back and Forward", async ({ page }) => {
  const totp = page.getByRole("button", { name: "Enable TOTP" });
  const fixture = await mountAccount(page, { preAuthenticated: true, knowledge: accountKnowledge, projects: knowledgeProjects() });
  await expect(workspace(page)).toBeVisible();
  await openView(page, "knowledge.title");
  await page.getByLabel("Knowledge project", { exact: true }).click();
  await page.getByRole("option", { name: linkedProject.name, exact: true }).click();
  await page.getByRole("link", { name: linkedTask.title, exact: true }).click();
  await expectLinkedTask(page);
  await page.getByRole("link", { name: secondLinkedTask.title, exact: true }).click();
  await expectLinkedTask(page, secondLinkedTask);
  await openSecurity(page);
  await expect(totp).toBeVisible();
  // Another view's address names no record: only Back returns to it.
  expect(new URL(page.url()).search).toBe("?view=security");
  await openView(page, "dashboard.navWorktrees");
  await expect(workspace(page)).toBeVisible();

  await page.goBack();
  await expect(totp).toBeVisible();
  await page.goBack();
  await expectLinkedTask(page, secondLinkedTask);
  await page.goBack();
  await expectLinkedTask(page);
  await page.goBack();
  await expect(page.getByRole("heading", { name: linkedTask.title, exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: linkedTask.title, exact: true })).toBeVisible();
  await page.goForward();
  await expectLinkedTask(page);
  await page.goForward();
  await expectLinkedTask(page, secondLinkedTask);
  await page.goForward();
  await expect(totp).toBeVisible();
  await page.goForward();
  await expect(workspace(page)).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

/** Every read a Knowledge refresh or record view can send: identity, discovery, the header, the content and the attachment reads. */
const KNOWLEDGE_READS = [
  DESCRIBE_READ, LIST_READ, STATUS_READ,
  ...["tasks", "task", "threads", "thread", "replies", "relations", "task_state", "task_context", "search", "memory", "history"].map(knowledgePath),
  ...["attachments", "attachment_policy", "attachment"].map(knowledgePath),
];

/** A read of the account's Knowledge session: the identity, discovery, a project header or any Knowledge content read. */
const isSessionRead = (path: string) => path === DESCRIBE_READ || path === LIST_READ || path === STATUS_READ || path.startsWith("/api/operations/knowledge.");

// A refresh sends the identity (`session.describe`, unbound) and then the content reads, one at a time in the order it
// called them; it never asks the auth route. The 401 of either read alone ends the session while `get-session` is held
// and not sent: the reads called before it were answered as the server answers them, and none called after it is sent.
for (const source of [DESCRIBE_READ, knowledgePath("tasks")]) {
  test(`Knowledge refresh 401 from ${source} clears the account view and permits sign-in`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, search: linkedSearch, knowledge: accountKnowledge, projects: knowledgeProjects() });
    try {
      await expectLinkedTask(page);
      const reads = (path: string) => fixture.requests.filter(request => request.path === path).length;
      const before = reads(source);
      const sessionProbes = reads("/api/auth/get-session");
      const clicked = fixture.requests.length;
      fixture.holds.add("/api/auth/get-session");
      fixture.holds.add(source);
      await refreshKnowledge(page);
      // Only the refused read is held. For the task list the identity and the listing it waited behind were answered.
      await expect.poll(() => reads(source)).toBe(before + 1);
      const refreshed = fixture.requests.slice(clicked).map(request => request.path).filter(isSessionRead);
      expect(refreshed.filter(path => path === source)).toHaveLength(1);
      if (source !== DESCRIBE_READ) {
        expect(refreshed.indexOf(DESCRIBE_READ)).toBeGreaterThanOrEqual(0);
        expect(refreshed.indexOf(LIST_READ)).toBeGreaterThan(refreshed.indexOf(DESCRIBE_READ));
        expect(refreshed.indexOf(source)).toBeGreaterThan(refreshed.indexOf(LIST_READ));
      }
      // Anything sent from here on is held and counted: the refused read is the only one answered under the ended session.
      for (const path of KNOWLEDGE_READS) fixture.holds.add(path);
      fixture.session = null;
      const answered = fixture.requests.length;
      const [expired] = await Promise.all([
        page.waitForResponse(response => answeredAt(response, source, 401)),
        fixture.releaseHeld(source, unauthenticatedRead),
      ]);
      expect(await expired.json()).toEqual(unauthenticatedRead.json);
      await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
      expect(reads("/api/auth/get-session")).toBe(sessionProbes);
      // The reads the refresh called after the refused one were never sent: the lost login ended them, without a retry.
      expect(fixture.requests.slice(answered).filter(request => isSessionRead(request.path))).toEqual([]);
      await expect(page.getByText("The session expired or was revoked. Sign in again.")).toBeVisible();
      await expect(page.locator("[data-knowledge-workspace]")).toHaveCount(0);
      await expect(page.getByRole("heading", { name: linkedTask.title, exact: true })).toHaveCount(0);
      await expect(mainNavigation(page)).toHaveCount(0);
      fixture.holds.clear();
      await fixture.releaseHeld();

      await page.getByLabel("Email address").fill("user@example.com");
      await page.getByLabel("Password", { exact: true }).fill("fixture-password");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expectLinkedTask(page);
      expect(new URL(page.url()).search).toBe(linkedSearch);
      expect(fixture.requests.every(request => request.authorization === null)).toBe(true);
      expect(legacyKnowledgeRequests(fixture)).toEqual([]);
      await expectLatestTabBinding(page, fixture);
      expect(fixture.errors).toEqual([]);
    } finally {
      fixture.holds.clear();
      await fixture.releaseHeld();
    }
  });
}

// Only an actual reload (or a sign-in) asks the auth route again. A session ended server-side while Knowledge was
// shown is then answered as the server answers an ended cookie, `{authenticated:false}`, without any 401: the view
// is cleared, the tab keeps no binding and sends nothing more, and the deep link survives the sign-in that follows.
test("an actual reload after the session ended server-side asks get-session once, clears Knowledge and keeps its deep link for sign-in", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: linkedSearch, knowledge: accountKnowledge, projects: knowledgeProjects() });
  await expectLinkedTask(page);
  const ended = fixture.coordination.sessions.filter(session => session.state === "live");
  expect(ended).toHaveLength(1);
  const probes = () => fixture.requests.filter(request => request.path === "/api/auth/get-session").length;
  const sessionProbes = probes();
  fixture.session = null;
  const [probe] = await Promise.all([
    page.waitForResponse(response => answeredAt(response, "/api/auth/get-session", 200)),
    page.reload(),
  ]);
  expect(await probe.json()).toEqual({ authenticated: false });
  const probed = fixture.requests.findLastIndex(request => request.path === "/api/auth/get-session");
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.locator("[data-knowledge-workspace]")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: linkedTask.title, exact: true })).toHaveCount(0);
  await expect(mainNavigation(page)).toHaveCount(0);
  expect(probes()).toBe(sessionProbes + 1);
  // Nothing follows the anonymous answer: no Knowledge, discovery or lifecycle request, and the ended binding is gone.
  expect(fixture.requests.slice(probed + 1)).toEqual([]);
  expect((await secretPlacement(page, ended[0]!.secret)).holders).toEqual([]);

  await page.getByLabel("Email address").fill("user@example.com");
  await page.getByLabel("Password", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expectLinkedTask(page);
  expect(new URL(page.url()).search).toBe(linkedSearch);
  expect(fixture.requests.every(request => request.authorization === null)).toBe(true);
  expect(legacyKnowledgeRequests(fixture)).toEqual([]);
  await expectLatestTabBinding(page, fixture);
  expect(fixture.errors).toEqual([]);
});

// The tab's binding confirms its account with a bound `session.describe` once, when it is acquired (here by the
// deep link's first bound read); a refresh with the binding held sends only the identity, unbound.
for (const denial of ["session.describe", "tasks"] as const) {
  test(`Knowledge ${denial} 403 retains the account session, is not repeated and can recover`, async ({ page }) => {
    let denied = false;
    const fixture = await mountAccount(page, {
      preAuthenticated: true, search: linkedSearch, projects: knowledgeProjects(),
      knowledge: call => denied && call.operation === denial ? knowledgeRefusal(call.operation, "forbidden", 403, "permission_denied", "none") : accountKnowledge(call),
    });
    fixture.projectReadOverride = call => denied && call.operation === denial ? publicError("forbidden", 403, "permission_denied", "none", null) : null;
    const sent = () => denial === "session.describe" ? fixture.projectCalls.filter(call => call.operation === denial).length : knowledgeCalls(fixture, denial).length;
    await expectLinkedTask(page);
    const before = sent();
    denied = true;
    await refreshKnowledge(page);
    await expect(page.getByRole("alert").first()).toBeVisible();
    await expect(page.getByRole("heading", { name: linkedTask.title, exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    await expect(mainNavigation(page)).toBeVisible();
    expect(fixture.session).not.toBeNull();
    // One refusal, one request: it is neither repeated nor tried on another route or credential.
    await pause(page);
    expect(sent()).toBe(before + 1);
    expect(legacyKnowledgeRequests(fixture)).toEqual([]);
    // Another view of the account remains usable after the denial.
    await openView(page, "dashboard.navWorktrees");
    await expect(workspace(page)).toBeVisible();
    denied = false;
    await page.goBack();
    await expectLinkedTask(page);
    expect(fixture.requests.some(request => request.path === "/api/auth/sign-in/email" || request.path === "/api/auth/sign-out")).toBe(false);
    expect(fixture.errors).toEqual([]);
  });
}

test("a Knowledge record-read 401 ends the account session while the identity probe is held", async ({ page }) => {
  let denied = false;
  const fixture = await mountAccount(page, {
    preAuthenticated: true, search: linkedSearch, projects: knowledgeProjects(),
    knowledge: call => denied && call.operation === "task" ? knowledgeRefusal("task", "unauthenticated", 401, "invalid_credential", "reauthenticate") : accountKnowledge(call),
  });
  try {
    await expectLinkedTask(page);
    fixture.holds.add("/api/auth/get-session");
    denied = true;
    const [expired] = await Promise.all([
      page.waitForResponse(response => answeredAt(response, knowledgePath("task"), 401)),
      refreshKnowledge(page),
    ]);
    expect(await expired.json()).toEqual(unauthenticatedRead.json);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    await expect(page.getByText("The session expired or was revoked. Sign in again.")).toBeVisible();
    await expect(page.locator("[data-knowledge-workspace]")).toHaveCount(0);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

/** A project the session is described with, for Knowledge alone, and `project.list` leaves out: the view opens without a project. */
const unlistedProject = knowledgeOnlyProject(linkedProject.id, linkedProject.name, ["knowledge:read"]);

// An account without any role has no Knowledge view: its address names the missing permission and nothing of it is read.
// A first role arrives with the next description, here the list the person asks for, and opens the view.
test("account Knowledge without a role names the missing permission, reads nothing and opens after a first grant", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=knowledge", projects: [], knowledge: accountKnowledge });
  await expect(page.getByText(en("shell.viewDenied", { view: en("knowledge.title"), permission: "knowledge:read" }), { exact: true })).toBeVisible();
  await expect(mainNavigation(page).getByRole("button", { name: en("knowledge.title"), exact: true })).toHaveCount(0);
  await expect(page.locator("[data-knowledge-workspace]")).toHaveCount(0);
  expect(fixture.knowledgeCalls).toEqual([]);

  fixture.projects = [knowledgeOnlyProject(linkedProject.id, linkedProject.name, rolePermissions("reader"))];
  await runCommand(page, "shell.refreshList");
  await expect(knowledgeProject(page)).toHaveText(linkedProject.name);
  await expect(page.getByRole("link", { name: linkedTask.title, exact: true })).toBeVisible();
  await expect(mainNavigation(page).getByRole("button", { name: en("knowledge.title"), exact: true })).toHaveAttribute("aria-current", "page");
  expect(legacyKnowledgeRequests(fixture)).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

// Without a readable project the owner's help is shown once, and only after the identity and the listing both answered.
// A refresh refused by either is the one localized alert in place of the help, on every tab, and nothing repeats it.
// The manual refresh after the owner grants a first role, on a project without registrations, selects that project and
// reads its backlog under the tab's original binding.
for (const failing of ["session.describe", "project.list"] as const) {
  test(`account Knowledge without projects reports a ${failing} 503 and shows a first granted project after a manual refresh`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=knowledge", projects: [unlistedProject], knowledge: accountKnowledge });
    const knowledge = page.locator("[data-knowledge-workspace]");
    const help = knowledge.getByText(en("knowledge.noProjectsHelp"), { exact: true });
    const alerts = knowledge.getByRole("alert");
    const select = knowledgeProject(page);
    const refresh = knowledge.getByRole("button", { name: en("knowledge.refresh"), exact: true });
    const knowledgeTab = (key: TranslationKey) => knowledge.getByRole("tab", { name: en(key), exact: true });
    // The view's own identity reads are unbound; a bound `session.describe` only confirms a binding.
    const identityReads = () => fixture.coordination.reads.filter(read => read.operation === "session.describe" && read.session === null).length;
    const listReads = () => fixture.projectCalls.filter(call => call.operation === "project.list").length;
    const statusReads = () => fixture.projectCalls.filter(call => call.operation === "project.status");

    await expect(help).toHaveCount(1);
    await expect(alerts).toHaveCount(0);
    await expect(select).toHaveText(en("knowledge.noProjects"));
    // The empty Memory tab repeats nothing: the same help, once.
    await knowledgeTab("knowledge.memory").click();
    await expect(knowledgeTab("knowledge.memory")).toHaveAttribute("aria-selected", "true");
    await expect(help).toHaveCount(1);
    await knowledgeTab("knowledge.backlog").click();
    await expect(knowledgeTab("knowledge.backlog")).toHaveAttribute("aria-selected", "true");
    await expect(help).toHaveCount(1);
    const live = fixture.coordination.sessions.filter(session => session.state === "live");
    expect(live).toHaveLength(1);
    const secret = live[0]!.secret;
    expect(fixture.knowledgeCalls).toEqual([]);
    expect(statusReads()).toEqual([]);
    const emptyPhase = fixture.coordination.reads.length;
    const [identities, lists] = [identityReads(), listReads()];

    fixture.projectReadOverride = call => call.operation === failing ? publicError("unavailable", 503, "service_unavailable", "retry", null) : null;
    await refresh.click();
    await expect(alerts).toHaveCount(1);
    await expect(alerts).toContainText(en("knowledge.loadFailed"));
    await expect(help).toHaveCount(0);
    // The refresh sent the identity and then the listing, each once.
    await expect.poll(() => [identityReads(), listReads()]).toEqual([identities + 1, lists + 1]);
    await knowledgeTab("knowledge.memory").click();
    await expect(knowledgeTab("knowledge.memory")).toHaveAttribute("aria-selected", "true");
    await expect(alerts).toHaveCount(1);
    await expect(help).toHaveCount(0);
    await knowledgeTab("knowledge.backlog").click();
    await expect(knowledgeTab("knowledge.backlog")).toHaveAttribute("aria-selected", "true");
    await expect(alerts).toHaveCount(1);
    await expect(help).toHaveCount(0);
    await expect(select).toHaveText(en("knowledge.noProjects"));
    expect(fixture.knowledgeCalls).toEqual([]);
    expect(statusReads()).toEqual([]);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    expect(fixture.session).not.toBeNull();

    // The owner grants a first role, reader, on a project without registrations; the view learns of it on a manual refresh.
    fixture.projectReadOverride = null;
    fixture.projects = [knowledgeOnlyProject(linkedProject.id, linkedProject.name, rolePermissions("reader"))];
    const refreshPhase = fixture.coordination.reads.length;
    await refresh.click();
    await expect(select).toHaveText(linkedProject.name);
    await expect(page.getByRole("link", { name: linkedTask.title, exact: true })).toBeVisible();
    await expect(page.getByText(en("knowledge.readOnly"), { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: en("knowledge.addTask"), exact: true })).toBeDisabled();
    await expect(alerts).toHaveCount(0);
    await expect(help).toHaveCount(0);
    // One refused and one manual refresh: neither read was repeated on its own.
    expect([identityReads(), listReads()]).toEqual([identities + 2, lists + 2]);

    // The identity is read unbound; the listing, the header and the backlog present the tab's original binding.
    const refreshed = fixture.coordination.reads.slice(refreshPhase);
    const presented = (operation: string) => refreshed.filter(read => read.operation === operation);
    expect(presented("session.describe").length).toBeGreaterThan(0);
    expect(presented("session.describe").every(read => read.session === null && read.outcome === "unbound")).toBe(true);
    for (const operation of ["project.list", "project.status", "knowledge.tasks"]) {
      expect(presented(operation).length, operation).toBeGreaterThan(0);
      expect(presented(operation).every(read => read.session === secret && read.outcome === "bound"), operation).toBe(true);
    }
    const sinceEmpty = fixture.coordination.reads.slice(emptyPhase);
    expect(sinceEmpty.filter(read => read.session === null).every(read => read.operation === "session.describe" && read.outcome === "unbound")).toBe(true);
    expect(sinceEmpty.filter(read => read.session !== null).every(read => read.session === secret && read.outcome === "bound")).toBe(true);
    // The header is the granted project's, and a backlog list reads only its tasks, with the cookie and the binding alone.
    expect(statusReads().length).toBeGreaterThan(0);
    expect(statusReads().every(call => call.body.projectId === linkedProject.id)).toBe(true);
    expect(fixture.knowledgeCalls.length).toBeGreaterThan(0);
    for (const call of fixture.knowledgeCalls) {
      expect(call).toMatchObject({ operation: "tasks", input: { projectId: linkedProject.id, offset: 0 }, authorization: null, productToken: null, idempotencyKey: null, coordination: secret });
    }
    expect(fixture.coordination.sessions.filter(session => session.state === "live").map(session => session.secret)).toEqual([secret]);
    await expectOnlyTabBinding(page, fixture);
    expect(fixture.requests.every(request => request.authorization === null)).toBe(true);
    expect(legacyKnowledgeRequests(fixture)).toEqual([]);
    expect(fixture.errors).toEqual([]);
  });
}

// The controller admits one read of a coordination session at a time and refuses a concurrent one as
// `busy`/`admission_refused`: a refresh after a first role grant that sent the bound listing beside the unbound
// identity lost the listing. The view therefore sends its reads one at a time in the order it called them. Each is held
// here until it is answered, as the fixture answers it, and nothing else is sent while it is out.
test("the manual refresh after a first role grant sends one Knowledge read at a time and then shows the granted project", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=knowledge", projects: [unlistedProject], knowledge: accountKnowledge });
  const knowledge = page.locator("[data-knowledge-workspace]");
  const help = knowledge.getByText(en("knowledge.noProjectsHelp"), { exact: true });
  const refresh = knowledge.getByRole("button", { name: en("knowledge.refresh"), exact: true });
  try {
    await expect(help).toHaveCount(1);
    const live = fixture.coordination.sessions.filter(session => session.state === "live");
    expect(live).toHaveLength(1);
    const secret = live[0]!.secret;
    fixture.projects = [knowledgeOnlyProject(linkedProject.id, linkedProject.name, rolePermissions("reader"))];

    // What the page sent and received, in the order Chromium reported it, with the binding each read presented.
    const events: string[] = [];
    const presented: Array<{ path: string; session: string | null }> = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (!isSessionRead(path)) return;
      events.push(`sent ${path}`);
      presented.push({ path, session: request.headers()[COORDINATION_HEADER] ?? null });
    });
    page.on("response", response => {
      const path = new URL(response.url()).pathname;
      if (isSessionRead(path)) events.push(`answered ${path}`);
    });
    const start = fixture.requests.length;
    const sent = () => fixture.requests.slice(start).filter(request => isSessionRead(request.path));
    for (const path of KNOWLEDGE_READS) fixture.holds.add(path);
    await refresh.click();

    // The identity, the listing, then the granted project's backlog and header, as the view called them.
    const expected = [DESCRIBE_READ, LIST_READ, knowledgePath("tasks"), STATUS_READ];
    for (const [step, path] of expected.entries()) {
      await expect.poll(() => sent().map(request => request.path)).toEqual(expected.slice(0, step + 1));
      const body = (sent()[step]!.body ?? {}) as Record<string, unknown>;
      const answer = path === knowledgePath("tasks")
        ? accountKnowledge(fixture.knowledgeCalls.at(-1)!)
        : answerProjectRead(fixture.projects, "acct-1", path.slice("/api/operations/".length), body, fixture.freshLogin)!;
      await fixture.releaseHeld(path, { status: answer.status ?? 200, json: answer.json });
    }

    await expect(knowledgeProject(page)).toHaveText(linkedProject.name);
    await expect(page.getByRole("link", { name: linkedTask.title, exact: true })).toBeVisible();
    await expect(page.getByText(en("knowledge.readOnly"), { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: en("knowledge.addTask"), exact: true })).toBeDisabled();
    await expect(knowledge.getByRole("alert")).toHaveCount(0);
    await expect(help).toHaveCount(0);
    // Each read was answered before the next was sent, and none was repeated.
    expect(sent().map(request => request.path)).toEqual(expected);
    expect(events).toEqual(expected.flatMap(path => [`sent ${path}`, `answered ${path}`]));
    // The identity is read unbound; the listing, the backlog and the header present the tab's original binding.
    expect(presented).toEqual(expected.map(path => ({ path, session: path === DESCRIBE_READ ? null : secret })));
    expect(fixture.knowledgeCalls.at(-1)).toMatchObject({ operation: "tasks", input: { projectId: linkedProject.id, offset: 0 }, authorization: null, productToken: null, idempotencyKey: null, coordination: secret });
    expect(fixture.projectCalls.filter(call => call.operation === "project.status").map(call => call.body.projectId)).toEqual([linkedProject.id]);
    expect(fixture.coordination.sessions.filter(session => session.state === "live").map(session => session.secret)).toEqual([secret]);
    await expectOnlyTabBinding(page, fixture);
    expect(fixture.requests.every(request => request.authorization === null)).toBe(true);
    expect(legacyKnowledgeRequests(fixture)).toEqual([]);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

const linkedMemory ={ id: "linked-memory", projectId: linkedProject.id, title: "Private account memory", body: "Private memory body", category: "decision", status: "active", revision: 1, tags: [], legacyId: null, sources: [], supersededBy: null, approval: null, createdBy: "acct-1", createdAt: "2026-01-01", updatedAt: "2026-01-01" };
const memorySearch = knowledgeSourceHref(linkedProject.id, { kind: "memory", id: linkedMemory.id, revision: 1 });
const independentOperations = ["task_context", "export_context", "search", "memory", "history", "task_state", "archive_memory"] as const;
type IndependentOperation = typeof independentOperations[number];

function independentKnowledge(call: KnowledgeCall): KnowledgeAnswer {
  if (call.operation === "memory") return { json: linkedMemory };
  if (call.operation === "search") return { json: { items: [{ kind: "memory", id: linkedMemory.id, projectId: linkedProject.id, title: linkedMemory.title, excerpt: linkedMemory.body, revision: 1, status: "active", accessible: true }], nextOffset: null } };
  if (call.operation === "history") return { json: { items: [], nextOffset: null } };
  if (call.operation === "task_context") return { json: { scope: "Private exported task scope", decisions: [], proposals: [], openQuestions: [], nextOffset: null, fingerprint: "fixture-context" } };
  if (call.operation === "export_context") return { json: { content: "Private exported task scope", fingerprint: "fixture-context" } };
  return accountKnowledge(call);
}

/**
 * Holds every other read once `operation` is held in flight. The session sends its reads one at a time in the order
 * called, so whatever the trigger called before `operation` was answered already, and anything called after it waits
 * behind it: what the test releases to `operation` is then the only answer the page receives.
 */
function holdOtherKnowledge(fixture: AccountFixture, operation: IndependentOperation) {
  for (const path of [DESCRIBE_READ, LIST_READ, STATUS_READ]) fixture.holds.add(path);
  for (const other of ["tasks", "task", "threads", "thread", "replies", "relations", ...independentOperations]) {
    if (other !== operation) fixture.holds.add(knowledgePath(other));
  }
}

async function triggerIndependentKnowledge(page: Page, operation: IndependentOperation) {
  if (operation === "task_context") await page.getByRole("button", { name: "Next session context", exact: true }).click();
  else if (operation === "export_context") await page.getByRole("button", { name: "Copy context for agent", exact: true }).click();
  else if (operation === "archive_memory") await page.getByRole("button", { name: "Archive memory", exact: true }).click();
  else if (operation === "history") await page.locator("[data-memory-detail] summary").filter({ hasText: "Revision history" }).click();
  else if (operation === "task_state") await page.locator("section").filter({ has: page.getByRole("heading", { name: "Current state", exact: true }) }).getByRole("button", { name: "Refresh", exact: true }).click();
  else {
    await page.getByLabel("Search titles, content and memory", { exact: true }).fill("Private");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
  }
}

for (const operation of independentOperations) for (const status of [401, 403]) {
  test(`independent Knowledge ${operation} ${status} ${status === 401 ? "clears privileged content" : "retains the session and recovers"}`, async ({ page }) => {
    const memory = ["search", "memory", "history", "archive_memory"].includes(operation);
    let denied = false;
    let stateUnavailable = operation === "task_state";
    const fixture = await mountAccount(page, {
      preAuthenticated: true, search: memory ? memorySearch : linkedSearch, projects: knowledgeProjects(),
      knowledge: call => call.operation !== operation || !(denied || stateUnavailable) ? independentKnowledge(call)
        : !denied ? knowledgeRefusal(operation, "unavailable", 503, "service_unavailable", "retry")
        : status === 401 ? knowledgeRefusal(operation, "unauthenticated", 401, "invalid_credential", "reauthenticate")
        : knowledgeRefusal(operation, "forbidden", 403, "permission_denied", "none"),
    });
    try {
      await expect(page.getByRole("heading", { name: memory ? linkedMemory.title : linkedTask.title, exact: true })).toBeVisible();
      if (operation === "task_state") await expect(page.getByText("The current state could not be loaded.")).toBeVisible();
      fixture.holds.add("/api/auth/get-session");
      fixture.holds.add(knowledgePath(operation));
      stateUnavailable = false;
      denied = true;
      const before = knowledgeCalls(fixture, operation).length;
      await triggerIndependentKnowledge(page, operation);
      await expect.poll(() => knowledgeCalls(fixture, operation).length).toBe(before + 1);
      holdOtherKnowledge(fixture, operation);
      // The cookie session itself ends for a 401, and the answer is the fixture's refusal of the ended cookie.
      if (status === 401) fixture.session = null;
      await Promise.all([
        page.waitForResponse(response => answeredAt(response, knowledgePath(operation), status)),
        fixture.releaseHeld(knowledgePath(operation), status === 401 ? unauthenticatedRead : knowledgeRefusal(operation, "forbidden", 403, "permission_denied", "none")),
      ]);
      // No finished(): a 401 unmounts Knowledge and aborts the body read, and an aborted response never resolves finished().
      if (status === 401) {
        await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
        await expect(page.getByText("The session expired or was revoked. Sign in again.")).toBeVisible();
        await expect(page.locator("[data-knowledge-workspace]")).toHaveCount(0);
        await expect(mainNavigation(page)).toHaveCount(0);
        await expect(page.getByText(memory ? linkedMemory.body : linkedTask.description, { exact: true })).toHaveCount(0);
      } else {
        if (operation === "task_state") await expect(page.getByText("The current state could not be loaded.")).toBeVisible();
        else await expect(page.getByRole("alert").filter({ hasText: /Could not|Saving failed/i }).first()).toBeVisible();
        await expect(mainNavigation(page)).toBeVisible();
        await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
        expect(fixture.session).not.toBeNull();
        // The refusal is final: nothing repeats the request on its own.
        await pause(page);
        expect(knowledgeCalls(fixture, operation)).toHaveLength(before + 1);
        // Recovery remounts Knowledge without another login, after removing the denial.
        fixture.holds.clear(); await fixture.releaseHeld(); denied = false;
        await openSecurity(page);
        await expect(page.getByRole("button", { name: "Enable TOTP" })).toBeVisible();
        await page.goBack();
        await expect(page.getByRole("heading", { name: memory ? linkedMemory.title : linkedTask.title, exact: true })).toBeVisible();
        if (operation === "task_context" || operation === "export_context" || operation === "history") {
          await triggerIndependentKnowledge(page, operation);
          const recovered = operation === "history" ? page.getByText("No recorded changes.", { exact: true })
            : page.getByRole("paragraph").filter({ hasText: /^Private exported task scope$/ });
          await expect(recovered).toBeVisible();
        }
        if (operation === "task_state") await expect(page.getByText("No current state recorded", { exact: true })).toBeVisible();
        expect(fixture.requests.some(request => request.path === "/api/auth/sign-in/email" || request.path === "/api/auth/sign-out")).toBe(false);
      }
      expect(fixture.errors).toEqual([]);
    } finally { fixture.holds.clear(); await fixture.releaseHeld(); }
  });
}

for (const operation of ["task_context", "export_context"] as const) {
  test(`obsolete independent Knowledge ${operation} 401 cannot end a newer session`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, search: linkedSearch, knowledge: independentKnowledge, projects: knowledgeProjects() });
    try {
      await expectLinkedTask(page);
      fixture.holds.add(knowledgePath(operation));
      if (operation === "export_context") {
        await triggerIndependentKnowledge(page, "task_context");
        await page.getByRole("button", { name: en("knowledge.exportMarkdown"), exact: true }).click();
      } else await triggerIndependentKnowledge(page, operation);
      await expect.poll(() => knowledgeCalls(fixture, operation).length).toBe(1);
      await signOut(page);
      await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
      fixture.holds.clear();
      await page.getByLabel("Email address").fill("user@example.com");
      await page.getByLabel("Password", { exact: true }).fill("fixture-password");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      // The new session's reads do not wait behind the ended session's read, which the fixture still holds unanswered.
      await expectLinkedTask(page);
      await quiet(page);
      // task_context is cancelled on unmount; a file export is not and really arrives late, on an ended tab handle.
      // Its 401 reaching the page is the proof that it arrived. No finished(), for it or for the fresh read below: it can stay
      // pending for a fulfilled response whose body the page streams or aborts.
      const late = operation === "export_context" ? page.waitForResponse(response => answeredAt(response, knowledgePath(operation), 401)) : null;
      await fixture.releaseHeld(knowledgePath(operation), knowledgeRefusal(operation, "unauthenticated", 401, "invalid_credential", "reauthenticate"));
      if (late) await late;
      // A fresh context read, sent after the late answer arrived whole and rendered by the page, is the processing barrier,
      // without sleeps: handling the late answer waits for nothing more from the network.
      await Promise.all([
        page.waitForResponse(response => answeredAt(response, knowledgePath("task_context"), 200)),
        triggerIndependentKnowledge(page, "task_context"),
      ]);
      await expect(page.getByText("Private exported task scope", { exact: true })).toBeVisible();
      await expectLinkedTask(page);
      await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
      await expect(page.getByText("The session expired or was revoked. Sign in again.")).toHaveCount(0);
      expect(fixture.session).not.toBeNull();
      // The obsolete request was sent once and never again.
      expect(knowledgeCalls(fixture, operation)).toHaveLength(operation === "task_context" ? 2 : 1);
      expect(fixture.errors).toEqual([]);
    } finally { fixture.holds.clear(); await fixture.releaseHeld(); }
  });
}

// Approval and export controls follow the session description as hints; the controller decides every request.
const approveButton = (page: Page) => page.getByRole("button", { name: en("knowledge.approve"), exact: true });
// The controller's confirmation of the approval: the next revision, approved at exactly that revision.
const approvedMemory = { ...linkedMemory, revision: 2, approval: { revision: 2, principalId: "acct-1", approvedAt: "2026-01-02T00:00:00.000Z" }, updatedAt: "2026-01-02T00:00:00.000Z" };

for (const [name, permissions, freshLogin, hint] of [
  ["a maintainer with a stale login", rolePermissions("maintainer"), STALE_LOGIN, "knowledge.approveRelogin"],
  ["a reader with a fresh login", rolePermissions("reader"), FRESH_LOGIN, "knowledge.approveNotPermitted"],
] as const) {
  test(`memory approval for ${name} is disabled with the reason it describes, and nothing is sent`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, search: memorySearch, projects: knowledgeProjects(permissions), freshLogin, knowledge: independentKnowledge });
    await expect(page.getByRole("heading", { name: linkedMemory.title, exact: true })).toBeVisible();
    await expect(approveButton(page)).toBeDisabled();
    const help = page.getByText(en(hint), { exact: true });
    await expect(help).toBeVisible();
    await expect(approveButton(page)).toHaveAttribute("aria-describedby", `memory-approval-help-${linkedMemory.id}`);
    await expect(help).toHaveAttribute("id", `memory-approval-help-${linkedMemory.id}`);
    // The other reason is never shown beside it.
    const other = hint === "knowledge.approveRelogin" ? "knowledge.approveNotPermitted" : "knowledge.approveRelogin";
    await expect(page.getByText(en(other), { exact: true })).toHaveCount(0);
    expect(knowledgeCalls(fixture, "approve_memory")).toEqual([]);
    expect(fixture.errors).toEqual([]);
  });
}

test("a fresh human maintainer approves with the cookie and a header key; a stale-login refusal is explained, not retried, and the next approval is a new request", async ({ page }) => {
  let refuse = true;
  let approved = false;
  const fixture = await mountAccount(page, {
    preAuthenticated: true, search: memorySearch, projects: knowledgeProjects(), freshLogin: FRESH_LOGIN,
    knowledge: call => {
      if (call.operation === "approve_memory") {
        // The login aged before the first approval arrived; the controller refuses it before any effect.
        if (refuse) { refuse = false; return knowledgeRefusal("approve_memory", "login_stale", 403, "fresh_login_required", "reauthenticate"); }
        approved = true;
        return { json: { value: approvedMemory } };
      }
      if (call.operation === "memory") return { json: approved ? approvedMemory : linkedMemory };
      return independentKnowledge(call);
    },
  });
  await expect(page.getByRole("heading", { name: linkedMemory.title, exact: true })).toBeVisible();
  await expect(approveButton(page)).toBeEnabled();
  await expect(page.getByText(en("knowledge.approveRelogin"), { exact: true })).toHaveCount(0);
  await expect(page.getByText(en("knowledge.approveNotPermitted"), { exact: true })).toHaveCount(0);

  await approveButton(page).click();
  await expect(page.getByRole("alert").filter({ hasText: en("knowledge.approveRelogin") })).toBeVisible();
  await expect(page.getByRole("button", { name: en("knowledge.retryOperation"), exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  expect(fixture.session).not.toBeNull();
  await pause(page);
  expect(knowledgeCalls(fixture, "approve_memory")).toHaveLength(1);

  await approveButton(page).click();
  await expect.poll(() => knowledgeCalls(fixture, "approve_memory").length).toBe(2);
  await expect(approveButton(page)).toBeDisabled();
  await expect(page.getByRole("alert").filter({ hasText: en("knowledge.approveRelogin") })).toHaveCount(0);
  const [first, second] = knowledgeCalls(fixture, "approve_memory");
  for (const call of [first!, second!]) {
    // The key travels in the header alone; the input names the record and the revision being approved.
    expect(call.input).toEqual({ projectId: linkedProject.id, memoryId: linkedMemory.id, expectedRevision: 1 });
    expect(call).toMatchObject({ authorization: null, productToken: null });
    expect(call.idempotencyKey).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
  }
  // A definite refusal released its key, so the person's next approval is a new request.
  expect(second!.idempotencyKey).not.toBe(first!.idempotencyKey);
  const live = fixture.coordination.sessions.filter(session => session.state === "live");
  expect(live).toHaveLength(1);
  expect(second!.coordination).toBe(live[0]!.secret);
  expect(legacyKnowledgeRequests(fixture)).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

for (const [name, permissions, exportable] of [
  ["a maintainer", rolePermissions("maintainer"), true],
  ["a reader", rolePermissions("reader"), false],
] as const) {
  test(`task context for ${name}: reading needs knowledge:read, ${exportable ? "export and copy are offered" : "export and copy are disabled with the reason and never sent"}`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, search: linkedSearch, projects: knowledgeProjects(permissions), knowledge: independentKnowledge });
    await expectLinkedTask(page);
    const copy = page.getByRole("button", { name: en("knowledge.copyForAgent"), exact: true });
    const help = page.getByText(en("knowledge.exportNotPermitted"), { exact: true });
    await page.getByRole("button", { name: en("knowledge.taskContext"), exact: true }).click();
    await expect(page.getByRole("paragraph").filter({ hasText: /^Private exported task scope$/ })).toBeVisible();
    const downloads = [en("knowledge.exportJson"), en("knowledge.exportMarkdown")].map(label => page.getByRole("button", { name: label, exact: true }));
    if (exportable) {
      await expect(copy).toBeEnabled();
      await expect(help).toHaveCount(0);
      for (const download of downloads) await expect(download).toBeEnabled();
      await copy.click();
      await expect.poll(() => knowledgeCalls(fixture, "export_context").length).toBe(1);
      expect(knowledgeCalls(fixture, "export_context")[0]).toMatchObject({
        idempotencyKey: null, authorization: null, productToken: null, input: { projectId: linkedProject.id, taskId: linkedTask.id, format: "markdown" },
      });
    } else {
      await expect(copy).toBeDisabled();
      await expect(help).toBeVisible();
      await expect(copy).toHaveAttribute("aria-describedby", `context-export-help-${linkedTask.id}`);
      for (const download of downloads) await expect(download).toBeDisabled();
      expect(knowledgeCalls(fixture, "export_context")).toEqual([]);
    }
    expect(knowledgeCalls(fixture, "task_context").length).toBeGreaterThan(0);
    expect(fixture.errors).toEqual([]);
  });
}

// A write whose answer arrives after its session or binding went stale.
const archivedMemory = { ...linkedMemory, revision: 2, status: "archived" };
const retryButton = (page: Page) => page.getByRole("button", { name: en("knowledge.retryOperation"), exact: true });

function archiveKnowledge(state: { archived: boolean }) {
  return (call: KnowledgeCall): KnowledgeAnswer => {
    if (call.operation === "archive_memory") { state.archived = true; return { json: { value: archivedMemory } }; }
    if (call.operation === "memory") return { json: state.archived ? archivedMemory : linkedMemory };
    return independentKnowledge(call);
  };
}

test("an archive committed as its binding ended is an unknown outcome: the login stays, nothing resends it, and only an explicit retry repeats it with the same key under a new binding", async ({ page }) => {
  const state = { archived: false };
  const fixture = await mountAccount(page, { preAuthenticated: true, search: memorySearch, projects: knowledgeProjects(), knowledge: archiveKnowledge(state) });
  const ARCHIVE = knowledgePath("archive_memory");
  try {
    await expect(page.getByRole("heading", { name: linkedMemory.title, exact: true })).toBeVisible();
    fixture.holds.add(ARCHIVE);
    await page.getByRole("button", { name: en("knowledge.archiveMemory"), exact: true }).click();
    await expect.poll(() => knowledgeCalls(fixture, "archive_memory").length).toBe(1);
    const [first] = knowledgeCalls(fixture, "archive_memory");
    const binding = fixture.coordination.bySecret(first!.coordination);
    expect(binding?.state).toBe("live");
    // The write commits, then its binding ends during the final phase: the refusal says so and keeps the effect.
    state.archived = true;
    fixture.coordination.expire(binding!.sessionId);
    fixture.holds.delete(ARCHIVE);
    await fixture.releaseHeld(ARCHIVE, publicError("unauthenticated", 401, "coordination_session_not_live", "reauthenticate", "committed"));

    await expect(page.getByRole("alert").filter({ hasText: en("knowledge.outcomeUnknown") })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    await expect(mainNavigation(page)).toBeVisible();
    expect(fixture.session).not.toBeNull();
    await expect(retryButton(page)).toBeVisible();
    await pause(page);
    expect(knowledgeCalls(fixture, "archive_memory")).toHaveLength(1);

    await retryButton(page).click();
    await expect.poll(() => knowledgeCalls(fixture, "archive_memory").length).toBe(2);
    const [, retry] = knowledgeCalls(fixture, "archive_memory");
    expect(retry!.idempotencyKey).toBe(first!.idempotencyKey);
    expect(retry!.input).toEqual(first!.input);
    expect(retry!.coordination).not.toBe(first!.coordination);
    expect(fixture.coordination.bySecret(retry!.coordination)?.state).toBe("live");
    await expect(page.getByRole("alert").filter({ hasText: en("knowledge.outcomeUnknown") })).toHaveCount(0);
    await expect(retryButton(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: en("knowledge.restoreMemory"), exact: true })).toBeVisible();
    expect(fixture.errors).toEqual([]);
  } finally { fixture.holds.clear(); await fixture.releaseHeld(); }
});

test("an archive whose cookie session ended before a torn answer ends the login and is never sent again after the next sign-in", async ({ page }) => {
  const state = { archived: false };
  const fixture = await mountAccount(page, { preAuthenticated: true, search: memorySearch, projects: knowledgeProjects(), knowledge: archiveKnowledge(state) });
  const ARCHIVE = knowledgePath("archive_memory");
  try {
    await expect(page.getByRole("heading", { name: linkedMemory.title, exact: true })).toBeVisible();
    fixture.holds.add(ARCHIVE);
    await page.getByRole("button", { name: en("knowledge.archiveMemory"), exact: true }).click();
    await expect.poll(() => knowledgeCalls(fixture, "archive_memory").length).toBe(1);
    // The session ends while the write is in flight; what arrives is a 401 that is no released error.
    fixture.session = null;
    fixture.holds.delete(ARCHIVE);
    await Promise.all([
      page.waitForResponse(response => answeredAt(response, ARCHIVE, 401)),
      fixture.releaseHeld(ARCHIVE, { status: 401, json: { code: "invalid_credential" } }),
    ]);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    await expect(page.getByText("The session expired or was revoked. Sign in again.")).toBeVisible();
    await expect(page.locator("[data-knowledge-workspace]")).toHaveCount(0);

    await page.getByLabel("Email address").fill("user@example.com");
    await page.getByLabel("Password", { exact: true }).fill("fixture-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("heading", { name: linkedMemory.title, exact: true })).toBeVisible();
    // The new session reads the record as it is; the earlier attempt is not resent and offers no retry.
    await pause(page);
    expect(knowledgeCalls(fixture, "archive_memory")).toHaveLength(1);
    await expect(retryButton(page)).toHaveCount(0);
    await expectLatestTabBinding(page, fixture);
    expect(fixture.errors).toEqual([]);
  } finally { fixture.holds.clear(); await fixture.releaseHeld(); }
});

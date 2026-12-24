import { expect, test, type Locator, type Page, type Response, type Route } from "@playwright/test";

import { SIGN_OUT_ATTEMPT_TIMEOUT_MS, SIGN_OUT_UNCONFIRMED_KEY } from "../../src/features/account/use-account-session";
import { knowledgeSourceHref } from "../../src/shared/contracts/knowledge-links";
import type { AccountId } from "../../src/features/projects/project-reads-client";
import {
  answerAttachmentRead, answerProjectRead, defaultProjects, FIXTURE_PROJECT_ID, fixtureRegistration, fixtureWorktree, isKnowledgeWrite, mockWebAuthn, mountAccount, rolePermissions,
  STALE_LOGIN, type AccountFixture, type FixtureProject, type FixtureRawAnswer, type KnowledgeAnswer, type KnowledgeCall,
} from "./account-fixture";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import { accountOperationsFixture, answerAccountOperation, LONG_LABEL, publicError, SELF_ID, tokenIdOf, type AccountOperationsFixture } from "./account-operations-fixture";
import { COORDINATION_HEADER, COORDINATION_STORAGE_KEY, isCoordinationOperation, secretPlacement, type CoordinationReadCall } from "./coordination-fixture";
import { dashboardFixture, mountDashboard, quiet } from "./dashboard-fixture";
import { openSystemDialog, selectLanguage } from "./shell-actions";

/** An input held across the change that removes or empties it. */
type HeldNode = Awaited<ReturnType<Locator["elementHandle"]>>;

/**
 * Signed in with the projects listed: the tab's one live coordination session is the only thing it
 * stores, under the dedicated sessionStorage key, and its secret is nowhere else (no other storage,
 * cookie, address or window name). The cookie stays the sole credential.
 */
async function expectOnlyTabBinding(page: Page, fixture: AccountFixture): Promise<void> {
  const live = fixture.coordination.sessions.filter(session => session.state === "live");
  expect(live).toHaveLength(1);
  const { state, holders } = await secretPlacement(page, live[0]!.secret);
  expect([Object.keys(state.local), Object.keys(state.session)]).toEqual([[], [COORDINATION_STORAGE_KEY]]);
  expect(holders).toEqual([`session:${COORDINATION_STORAGE_KEY}`]);
}

/** The sign-in notice and its tone: only a confirmed effect is a success. */
const signInNotice = (page: Page) => page.locator("[data-sign-in-notice]");
async function expectSignInNotice(page: Page, text: string, tone: "success" | "caution" | "neutral"): Promise<void> {
  await expect(signInNotice(page)).toHaveCount(1);
  await expect(signInNotice(page)).toContainText(text);
  await expect(signInNotice(page)).toHaveAttribute("data-sign-in-notice", tone);
  await expect(signInNotice(page)).toHaveAttribute("role", "alert");
}

test("rejects a wrong password and signs in with the right one without storing any credential", async ({ page }) => {
  const fixture = await mountAccount(page);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();

  await page.getByLabel("Email address").fill("user@example.com");
  await page.getByLabel("Password", { exact: true }).pressSequentially("wrong-password");
  // The typed password is the input's live value only: React writes no `value` attribute, so the serialized page holds none.
  await expect(page.getByLabel("Password", { exact: true })).toHaveValue("wrong-password");
  expect(await page.getByLabel("Password", { exact: true }).getAttribute("value")).toBeNull();
  expect(await pageText(page)).not.toContain("wrong-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Sign-in failed. Check the credentials and try again.")).toBeVisible();
  expect(await pageText(page)).not.toContain("wrong-password");
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();

  await page.getByLabel("Password", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  // The signed-in page shows the web registration's own claim: exactly the localized label, and exactly its value beside it.
  const web = page.locator('[data-project-registration="web"]');
  await expect(web.getByRole("heading", { name: "web", exact: true, level: 3 })).toBeVisible();
  const claimTerm = web.locator("dt").filter({ hasText: new RegExp(`^${en("accountProjects.claim")}$`) });
  await expect(claimTerm).toHaveCount(1);
  await expect(claimTerm).toBeVisible();
  await expect(claimTerm.locator("+ dd")).toHaveText(en("accountProjects.claim.none"));

  // The cookie is the sole authority: no token is stored or sent as a header; the tab keeps only its coordination handle.
  await expectOnlyTabBinding(page, fixture);
  const apiRequests = fixture.requests.filter(request => request.path !== "/api/auth/status");
  expect(apiRequests.length).toBeGreaterThan(0);
  expect(apiRequests.every(request => request.authorization === null)).toBe(true);
  expect(fixture.errors).toEqual([]);
});

test("completes the TOTP challenge after a password sign-in", async ({ page }) => {
  await mountAccount(page, { totpCode: "123456" });
  await page.getByLabel("Email address").fill("user@example.com");
  await page.getByLabel("Password", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Verification code" })).toBeVisible();

  await page.getByLabel("TOTP code").fill("123456");
  await page.getByRole("button", { name: "Verify" }).click();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
});

test("a sign-in password hidden with the page is emptied in the same node and in what a submit sends, and ordinary renders keep it", async ({ page }) => {
  const fixture = await mountAccount(page);
  const email = page.getByLabel("Email address");
  const password = page.getByLabel("Password", { exact: true });
  const secret = "typed-before-hiding";
  const signIns = () => fixture.requests.filter(request => request.path === "/api/auth/sign-in/email").map(request => (request.body as { password?: unknown }).password);
  const isTheField = (node: HeldNode) => node!.evaluate(element => element === document.getElementById("account-password"));
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();

  // Ordinary renders (every keystroke in the email field) keep the typed password in the same uncontrolled node.
  await password.pressSequentially(secret);
  const node = await password.elementHandle();
  await email.fill("user@example.com");
  await expect(password).toHaveValue(secret);
  expect(await isTheField(node)).toBe(true);
  expect(await password.getAttribute("value")).toBeNull();
  expect(await pageText(page)).not.toContain(secret);

  // A page kept for Back and Forward keeps its nodes: hiding it empties that very node, still attached.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  expect(await node!.evaluate(element => [element.isConnected, (element as HTMLInputElement).value])).toEqual([true, ""]);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await expect(password).toHaveValue("");
  expect(await isTheField(node)).toBe(true);
  // The state a submit sends was emptied too. A probe value written without an input event never reaches that state,
  // so the request shows the state itself: empty, never the password typed before the page was hidden.
  await node!.evaluate(element => { (element as HTMLInputElement).value = "probe"; });
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Sign-in failed. Check the credentials and try again.")).toBeVisible();
  expect(signIns()).toEqual([""]);

  // The restored form still signs in with the same node, and the error's render did not replace it.
  expect(await isTheField(node)).toBe(true);
  await password.fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  expect(signIns()).toEqual(["", "fixture-password"]);
  expect(await node!.evaluate(element => [element.isConnected, (element as HTMLInputElement).value])).toEqual([false, ""]);
  expect(fixture.requests.filter(request => JSON.stringify(request.body).includes(secret))).toHaveLength(0);
  expect(await pageText(page)).not.toContain(secret);
  expect(fixture.errors).toEqual([]);
});

test("a typed sign-in password left behind by a passkey sign-in is emptied in its detached node", async ({ page }) => {
  await mockWebAuthn(page);
  const fixture = await mountAccount(page, { passkey: true });
  const password = page.getByLabel("Password", { exact: true });
  const secret = "typed-then-passkey";
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await password.fill(secret);
  const node = await password.elementHandle();
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  // The form left with the password typed and never sent: React detached the node, and the detach emptied it.
  expect(await node!.evaluate(element => [element.isConnected, (element as HTMLInputElement).value])).toEqual([false, ""]);
  expect(fixture.requests.filter(request => JSON.stringify(request.body).includes(secret))).toHaveLength(0);
  expect(await pageText(page)).not.toContain(secret);
  expect(fixture.errors).toEqual([]);
});

test("signs in with a passkey through the platform credential API", async ({ page }) => {
  await mockWebAuthn(page);
  await mountAccount(page, { passkey: true });
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
});

test("resumes a live session after a reload and drops to sign-in when it is gone", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();

  const sessionProbes = fixture.requests.filter(request => request.path === "/api/auth/get-session").length;
  const [resumed] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/auth/get-session") && response.status() === 200),
    page.reload(),
  ]);
  expect(await resumed.json()).toMatchObject({ authenticated: true, principal: { id: "acct-1", kind: "human" } });
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  expect(fixture.requests.filter(request => request.path === "/api/auth/get-session")).toHaveLength(sessionProbes + 1);
  expect(fixture.requests.some(request => request.path === "/api/auth/sign-in/email")).toBe(false);
  await expectOnlyTabBinding(page, fixture);

  await expireSessionOnRefresh(page, fixture);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toHaveCount(0);
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  expect(fixture.requests.every(request => request.authorization === null)).toBe(true);
  expect(fixture.errors).toEqual([]);
});

const LIST_READ = "/api/operations/project.list";
const STATUS_READ = "/api/operations/project.status";
const WORKTREES_READ = "/api/operations/project.worktrees";
const unauthenticatedRead = { status: 401, json: { error: { category: "unauthenticated", status: 401, reason: "invalid_credential", retry: "reauthenticate", effect: null } } };

/** Keep background reads from ending the session before the user can refresh. */
async function expireSessionOnRefresh(page: Page, fixture: AccountFixture): Promise<void> {
  const lists = () => fixture.requests.filter(request => request.path === LIST_READ).length;
  const before = lists();
  // Hold every project read while the session is live, the manual refresh's included.
  for (const path of [LIST_READ, STATUS_READ, WORKTREES_READ]) fixture.holds.add(path);
  try {
    await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
    await expect.poll(lists).toBeGreaterThan(before);
    await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();

    // The session ends server-side; the refresh's list read is the one answered 401.
    fixture.session = null;
    const [expired] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === LIST_READ && response.status() === 401, { timeout: 10_000 }),
      fixture.releaseHeld(LIST_READ, unauthenticatedRead),
    ]);
    expect(await expired.json()).toEqual(unauthenticatedRead.json);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Fixture Web" })).toHaveCount(0);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
}

test("sign-out ends the session and leaves no stale project data", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toHaveCount(0);
  expect(fixture.session).toBeNull();
  expect(fixture.requests.some(request => request.path === "/api/auth/sign-out")).toBe(true);
});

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
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  const live = fixture.coordination.sessions.filter(session => session.state === "live");
  expect(live).toHaveLength(1);
  const secret = live[0]!.secret;
  const presented = (reads: CoordinationReadCall[], operation: string) => reads.filter(read => read.operation === operation).map(read => read.session);

  // The Projects panel acquired the tab's binding: acquiring it confirms the account with one `session.describe` that
  // presents the new binding, and the panel shows its list only after that. It never reads unbound.
  const projectsPhase = fixture.coordination.reads.length;
  const beforeKnowledge = fixture.coordination.reads.slice(0, projectsPhase);
  expect(presented(beforeKnowledge, "session.describe")).toEqual([secret]);
  expect(beforeKnowledge.every(read => read.session === secret && read.outcome === "bound")).toBe(true);

  await page.getByRole("tab", { name: "Knowledge" }).click();
  // Knowledge discovers the projects the session may read; there is no separate Knowledge project list.
  await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue(FIXTURE_PROJECT_ID);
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
  // the content present the binding the Projects panel acquired, never another secret.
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
  await expect(page.getByRole("tab", { name: "Knowledge", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "Backlog", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue(linkedProject.id);
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  const params = new URL(page.url()).searchParams;
  expect(params.get("view")).toBe("knowledge");
  expect(params.get("knowledgeProject")).toBe(linkedProject.id);
  expect(params.get("knowledgeTab")).toBe("backlog");
  expect(params.get("record")).toBe(task.id);
}

/** Never mounting the Projects panel means no worktree discovery and no status read beyond the linked project's header. */
function expectNoProjectsPanel(fixture: AccountFixture) {
  expect(fixture.requests.filter(request => request.path.startsWith("/api/runtime/") || request.path === WORKTREES_READ)).toEqual([]);
  const statuses = fixture.projectCalls.filter(call => call.operation === "project.status");
  expect(statuses.length).toBeGreaterThan(0);
  expect(statuses.every(call => call.body.projectId === linkedProject.id)).toBe(true);
}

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
    expectNoProjectsPanel(fixture);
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
  expectNoProjectsPanel(fixture);
  expect(legacyKnowledgeRequests(fixture)).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("account tabs and Knowledge record links follow browser Back and Forward", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, knowledge: accountKnowledge, projects: knowledgeProjects() });
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  await page.getByRole("tab", { name: "Knowledge", exact: true }).click();
  await page.getByLabel("Knowledge project", { exact: true }).selectOption(linkedProject.id);
  await page.getByRole("link", { name: linkedTask.title, exact: true }).click();
  await expectLinkedTask(page);
  await page.getByRole("link", { name: secondLinkedTask.title, exact: true }).click();
  await expectLinkedTask(page, secondLinkedTask);
  await page.getByRole("tab", { name: "Security", exact: true }).click();
  await expect(page.getByRole("button", { name: "Enable TOTP" })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("record")).toBe(secondLinkedTask.id);
  await page.getByRole("tab", { name: "Projects", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();

  await page.goBack();
  await expect(page.getByRole("tab", { name: "Security", exact: true })).toHaveAttribute("aria-selected", "true");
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
  await expect(page.getByRole("tab", { name: "Security", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.goForward();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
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
      await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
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
      await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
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
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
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
    await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
    await expect(page.getByRole("alert").first()).toBeVisible();
    await expect(page.getByRole("heading", { name: linkedTask.title, exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
    expect(fixture.session).not.toBeNull();
    // One refusal, one request: it is neither repeated nor tried on another route or credential.
    await pause(page);
    expect(sent()).toBe(before + 1);
    expect(legacyKnowledgeRequests(fixture)).toEqual([]);
    // Another authorized account panel remains usable after the denial.
    await page.getByRole("tab", { name: "Projects", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
    denied = false;
    await page.getByRole("tab", { name: "Knowledge", exact: true }).click();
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
      page.getByRole("button", { name: "Refresh", exact: true }).first().click(),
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

// Without a readable project the owner's help is shown once, and only after the identity and the listing both answered.
// A refresh refused by either is the one localized alert in place of the help, on every tab, and nothing repeats it.
// The manual refresh after the owner grants a first role, on a project without registrations, selects that project and
// reads its backlog under the tab's original binding.
for (const failing of ["session.describe", "project.list"] as const) {
  test(`account Knowledge without projects reports a ${failing} 503 and shows a first granted project after a manual refresh`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=knowledge", projects: [], knowledge: accountKnowledge });
    const workspace = page.locator("[data-knowledge-workspace]");
    const help = workspace.getByText(en("knowledge.noProjectsHelp"), { exact: true });
    const alerts = workspace.getByRole("alert");
    const select = page.getByLabel("Knowledge project", { exact: true });
    const refresh = workspace.getByRole("button", { name: en("knowledge.refresh"), exact: true });
    const knowledgeTab = (key: TranslationKey) => workspace.getByRole("tab", { name: en(key), exact: true });
    // The view's own identity reads are unbound; a bound `session.describe` only confirms a binding.
    const identityReads = () => fixture.coordination.reads.filter(read => read.operation === "session.describe" && read.session === null).length;
    const listReads = () => fixture.projectCalls.filter(call => call.operation === "project.list").length;
    const statusReads = () => fixture.projectCalls.filter(call => call.operation === "project.status");

    await expect(help).toHaveCount(1);
    await expect(alerts).toHaveCount(0);
    await expect(select).toHaveValue("");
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
    await expect(alerts).toHaveText(en("knowledge.loadFailed"));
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
    await expect(select).toHaveValue("");
    expect(fixture.knowledgeCalls).toEqual([]);
    expect(statusReads()).toEqual([]);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    expect(fixture.session).not.toBeNull();

    // The owner grants a first role, reader, on a project without registrations; the view learns of it on a manual refresh.
    fixture.projectReadOverride = null;
    fixture.projects = [knowledgeOnlyProject(linkedProject.id, linkedProject.name, rolePermissions("reader"))];
    const refreshPhase = fixture.coordination.reads.length;
    await refresh.click();
    await expect(select).toHaveValue(linkedProject.id);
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
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=knowledge", projects: [], knowledge: accountKnowledge });
  const workspace = page.locator("[data-knowledge-workspace]");
  const help = workspace.getByText(en("knowledge.noProjectsHelp"), { exact: true });
  const refresh = workspace.getByRole("button", { name: en("knowledge.refresh"), exact: true });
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

    await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue(linkedProject.id);
    await expect(page.getByRole("link", { name: linkedTask.title, exact: true })).toBeVisible();
    await expect(page.getByText(en("knowledge.readOnly"), { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: en("knowledge.addTask"), exact: true })).toBeDisabled();
    await expect(workspace.getByRole("alert")).toHaveCount(0);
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
        await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
        await expect(page.getByText(memory ? linkedMemory.body : linkedTask.description, { exact: true })).toHaveCount(0);
      } else {
        if (operation === "task_state") await expect(page.getByText("The current state could not be loaded.")).toBeVisible();
        else await expect(page.getByRole("alert").filter({ hasText: /Could not|Saving failed/i }).first()).toBeVisible();
        await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
        await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
        expect(fixture.session).not.toBeNull();
        // The refusal is final: nothing repeats the request on its own.
        await pause(page);
        expect(knowledgeCalls(fixture, operation)).toHaveLength(before + 1);
        // Recovery remounts Knowledge without another login, after removing the denial.
        fixture.holds.clear(); await fixture.releaseHeld(); denied = false;
        await page.getByRole("tab", { name: "Security", exact: true }).click();
        await page.getByRole("tab", { name: "Knowledge", exact: true }).click();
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
      await triggerIndependentKnowledge(page, operation);
      await expect.poll(() => knowledgeCalls(fixture, operation).length).toBe(1);
      await page.getByRole("button", { name: "Sign out" }).click();
      await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
      fixture.holds.clear();
      await page.getByLabel("Email address").fill("user@example.com");
      await page.getByLabel("Password", { exact: true }).fill("fixture-password");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      // The new session's reads do not wait behind the ended session's read, which the fixture still holds unanswered.
      await expectLinkedTask(page);
      await quiet(page);
      // task_context is cancelled on unmount; export_context has no AbortSignal and really arrives late, on an ended tab handle.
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
    await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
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

test("enrolling TOTP ends the session and returns to sign-in with a notice", async ({ page }) => {
  await mountAccount(page, { preAuthenticated: true, totpCode: "123456" });
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();

  await page.getByRole("tab", { name: "Security" }).click();
  await page.getByLabel("Confirm with password").fill("fixture-password");
  await page.getByRole("button", { name: "Enable TOTP" }).click();
  await expect(page.getByLabel("Authenticator app URI")).toHaveValue(/otpauth:\/\/totp\//);
  await page.getByLabel("TOTP code").fill("123456");
  await page.getByRole("button", { name: "Verify" }).click();

  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.getByText("TOTP was enabled. Sign in again.")).toBeVisible();
  await expectSignInNotice(page, "TOTP was enabled. Sign in again.", "success");
});

test("registers a passkey in two steps and returns to sign-in", async ({ page }) => {
  await mockWebAuthn(page);
  await mountAccount(page, { preAuthenticated: true, passkey: true });
  await page.getByRole("tab", { name: "Security" }).click();

  await page.getByRole("button", { name: "Register a passkey" }).click();
  await expect(page.getByText("Passkey created. Confirm it to finish registration.")).toBeVisible();
  await page.getByRole("button", { name: "Confirm passkey" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.getByText("The passkey was registered. Sign in again.")).toBeVisible();
});

test("open and token modes keep the legacy dashboard untouched", async ({ page }) => {
  await mountAccount(page, { loginAvailable: false });
  // The legacy surface asks for the installation token; no account form renders.
  await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
});

test("a failed mode probe shows a retriable error instead of the legacy dashboard", async ({ page }) => {
  const fixture = await mountAccount(page, { authStatusFails: true });
  // A probe error is not a definitive answer: neither surface renders.
  await expect(page.getByText("Could not determine the sign-in mode")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);

  fixture.authStatusFails = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
});

for (const [name, answer] of [
  ["a dropped connection", "network"],
  ["a 200 without a usable body", { json: {} }],
  ["a 200 with an unknown mode", { json: { mode: "kerberos", loginAvailable: false } }],
  ["a 200 claiming a token mode with a login surface", { json: { mode: "token", loginAvailable: true } }],
] as const) {
  test(`${name} from the mode probe never selects the legacy token dashboard`, async ({ page }) => {
    await mountAccount(page, { authStatusAnswer: answer });
    await expect(page.getByText("Could not determine the sign-in mode")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  });
}

test("account mode with an unavailable provider shows a retriable notice, not the legacy dashboard", async ({ page }) => {
  await mountAccount(page, { authStatusAnswer: { json: { mode: "better-auth", loginAvailable: false } } });
  await expect(page.getByText("Account sign-in is temporarily unavailable")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
});

test("a failed session probe hides account data and the sign-in form until a retry answers", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, getSessionFailures: 1 });
  await expect(page.getByText("Could not check the session")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toHaveCount(0);

  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  expect(fixture.requests.filter(request => request.path === "/api/auth/get-session")).toHaveLength(2);
});

test("sign-out retries once after a failure and then confirms", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, signOutFailures: 1 });
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  // The first attempt failed with a 503; the bounded retry confirmed the sign-out.
  expect(fixture.requests.filter(request => request.path === "/api/auth/sign-out")).toHaveLength(2);
  expect(fixture.session).toBeNull();
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  expect(fixture.errors).toEqual([]);
});

test("an unconfirmed sign-out blocks the account UI until a manual retry confirms it", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, signOutFailures: 2 });
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  // Both bounded attempts failed: the honest unconfirmed state, never a fake sign-in screen.
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toHaveCount(0);
  expect(fixture.session).not.toBeNull();
  expect(await page.evaluate(key => localStorage.getItem(key), SIGN_OUT_UNCONFIRMED_KEY)).not.toBeNull();

  fixture.signOutFailures = 0;
  await page.getByRole("button", { name: "Retry sign-out" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  expect(fixture.session).toBeNull();
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
});

test("a reload with an unconfirmed sign-out marker finishes the sign-out instead of resuming the session", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, signOutFailures: 2 });
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();

  // The session survived server-side and the marker remembers the intent: a reload
  // must complete the sign-out, never silently resume the account.
  fixture.signOutFailures = 0;
  await page.reload();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toHaveCount(0);
  expect(fixture.session).toBeNull();
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
});

test("a reload whose session probe fails keeps a pending sign-out unconfirmed instead of offering sign-in", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, signOutFailures: 2 });
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();

  fixture.getSessionFailures = 1;
  await page.reload();
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toHaveCount(0);
  expect(fixture.session).not.toBeNull();

  await page.getByRole("button", { name: "Retry sign-out" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  expect(fixture.session).toBeNull();
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
});

test("a fresh sign-in supersedes a stale sign-out marker from another tab instead of ending the new session", async ({ page }) => {
  const fixture = await mountAccount(page);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  // Another tab of the same origin recorded an unconfirmed sign-out meanwhile.
  await page.evaluate(key => localStorage.setItem(key, "1"), SIGN_OUT_UNCONFIRMED_KEY);

  await page.getByLabel("Email address").fill("user@example.com");
  await page.getByLabel("Password", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  expect(fixture.requests.filter(request => request.path === "/api/auth/sign-out")).toHaveLength(0);
  expect(fixture.session).not.toBeNull();
  expect(await page.evaluate(key => localStorage.getItem(key), SIGN_OUT_UNCONFIRMED_KEY)).toBeNull();
});

test("a reload that cannot confirm the sign-out stays on the unconfirmed screen until the user chooses", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, signOutFailures: 99 });
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();

  await page.reload();
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toHaveCount(0);

  // An explicit user choice returns to the account and clears the intent marker.
  await page.getByRole("button", { name: "Return to account" }).click();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  expect(await page.evaluate(key => localStorage.getItem(key), SIGN_OUT_UNCONFIRMED_KEY)).toBeNull();
  fixture.signOutFailures = 0;
});

test("losing the session mid-work returns to sign-in with a session-lost notice", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();

  await expireSessionOnRefresh(page, fixture);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.getByText("The session expired or was revoked. Sign in again.")).toBeVisible();
  // A plain session loss is information, not a confirmed success.
  await expectSignInNotice(page, "The session expired or was revoked. Sign in again.", "neutral");
});

const signOutRequests = (fixture: AccountFixture) => fixture.requests.filter(request => request.path === "/api/auth/sign-out").length;
const marker = (page: Page) => page.evaluate(key => localStorage.getItem(key), SIGN_OUT_UNCONFIRMED_KEY);

test("the sign-out intent is recorded before the request, so a reload during a stalled sign-out finishes it", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  try {
    await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
    fixture.holds.add("/api/auth/sign-out");

    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByText("Signing out…")).toBeVisible();
    await expect.poll(() => signOutRequests(fixture)).toBe(1);
    // No answer exists yet, but the intent is already durable and the session is still live.
    expect(await marker(page)).toBe("1");
    expect(fixture.session).not.toBeNull();

    fixture.holds.clear();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Fixture Web" })).toHaveCount(0);
    expect(fixture.session).toBeNull();
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
    await fixture.releaseHeld();
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("a sign-out that never answers becomes unconfirmed in bounded time and keeps the intent", async ({ page }) => {
  await page.clock.install();
  const fixture = await mountAccount(page, { preAuthenticated: true });
  try {
    await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
    fixture.holds.add("/api/auth/sign-out");

    await page.getByRole("button", { name: "Sign out" }).click();
    await expect.poll(() => signOutRequests(fixture)).toBe(1);
    await page.clock.fastForward(SIGN_OUT_ATTEMPT_TIMEOUT_MS);
    await expect.poll(() => signOutRequests(fixture)).toBe(2);
    await expect(page.getByText("Signing out…")).toBeVisible();
    await page.clock.fastForward(SIGN_OUT_ATTEMPT_TIMEOUT_MS);
    await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Fixture Web" })).toHaveCount(0);
    expect(await marker(page)).toBe("1");
    expect(fixture.session).not.toBeNull();

    fixture.holds.clear();
    await fixture.releaseHeld();
    await page.getByRole("button", { name: "Retry sign-out" }).click();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    expect(fixture.session).toBeNull();
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("a 200 sign-out without the server's sign-out proof is not a confirmation", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  fixture.signOutAnswer = { json: {} };

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();
  expect(signOutRequests(fixture)).toBe(2);
  expect(fixture.session).not.toBeNull();
  expect(await marker(page)).toBe("1");

  fixture.signOutAnswer = null;
  await page.getByRole("button", { name: "Retry sign-out" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  expect(fixture.session).toBeNull();
});

const liveSessionShape = { principal: { id: "acct-1", kind: "human" }, expiresAt: "2030-01-01T00:00:00.000Z", authentication: { method: "password", factors: 1 } };
for (const [name, answer] of [
  ["an empty 200", { json: {} }],
  ["a non-JSON proxy page", { body: "<html><body>Proxy sign-in</body></html>", contentType: "text/html" }],
  ["a string authentication flag", { json: { authenticated: "false" } }],
  ["an unknown principal kind", { json: { authenticated: true, ...liveSessionShape, principal: { id: "acct-1", kind: "agent" } } }],
  ["a non-canonical expiry", { json: { authenticated: true, ...liveSessionShape, expiresAt: 1893456000000 } }],
] as Array<[string, FixtureRawAnswer]>) {
  test(`${name} from get-session is neither anonymous nor a session`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, getSessionAnswer: answer });
    await expect(page.getByText("Could not check the session")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Fixture Web" })).toHaveCount(0);

    fixture.getSessionAnswer = null;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  });
}

test("a malformed get-session answer keeps a pending sign-out unconfirmed and its marker", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, signOutFailures: 2 });
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();

  fixture.getSessionAnswer = { json: {} };
  await page.reload();
  await expect(page.getByText("Sign-out was not confirmed")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toHaveCount(0);
  // No proof arrived, so the intent survives.
  expect(await marker(page)).toBe("1");

  fixture.getSessionAnswer = null;
  await page.getByRole("button", { name: "Retry sign-out" }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  expect(fixture.session).toBeNull();
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
});

test("a late 401 from the previous session's view cannot end the next session", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  try {
    await expect(page.getByRole("heading", { name: "Fixture Web", exact: true })).toBeVisible();
    const reads = () => fixture.requests.filter(request => request.path === LIST_READ).length;
    const before = reads();

    // Hold a manual refresh's list read across a whole session change.
    fixture.holds.add(LIST_READ);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect.poll(reads).toBeGreaterThan(before);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    fixture.holds.delete(LIST_READ);

    await page.getByLabel("Email address").fill("user@example.com");
    await page.getByLabel("Password", { exact: true }).fill("fixture-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Fixture Web", exact: true })).toBeVisible();

    // The previous view aborted its read when it unmounted; whether or not the
    // browser still takes the late 401, it reaches nothing of the new session.
    await fixture.releaseHeld(LIST_READ, unauthenticatedRead);
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)));
    await expect(page.getByRole("heading", { name: "Fixture Web", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    await expect(page.getByText("The session expired or was revoked. Sign in again.")).toHaveCount(0);
    expect(fixture.session).not.toBeNull();
    expect(fixture.errors).toEqual([]);
  } finally {
    // Never leave a held request behind a failure; it would stall context teardown.
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

// ---------------------------------------------------------------------------
// Account administration (D3-1a): the account-mode Accounts view and the
// installation dashboard's System menu entry share one typed client.
// ---------------------------------------------------------------------------

const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
const rows = (page: Page) => page.locator("[data-account-row]");
const row = (page: Page, id: string) => page.locator(`[data-account-row="${id}"]`);
const detailHeading = (page: Page, id: string) => page.getByRole("heading", { name: en("accountAdmin.detailHeading", { id }), exact: true });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function openAccounts(page: Page) {
  await page.getByRole("tab", { name: en("account.tab.accounts"), exact: true }).click();
  await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeVisible();
}

async function openDisable(page: Page, id: string) {
  await row(page, id).click();
  await expect(detailHeading(page, id)).toBeFocused();
  await page.getByRole("button", { name: en("accountAdmin.disable.open"), exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.locator("[data-disable-target]")).toHaveText(id);
  return dialog;
}

/**
 * The shared Alert always carries role="alert", so the self-disable dialog
 * holds two: the static warning about one's own account and the answer to an
 * attempt. Each is located on its own; a dialog without the warning holds only
 * the attempt alert.
 */
const selfWarning = (dialog: Locator) => dialog.getByRole("alert").filter({ hasText: en("accountAdmin.disable.self") });
const attemptAlert = (dialog: Locator) => dialog.getByRole("alert").filter({ hasNotText: en("accountAdmin.disable.self") });

test("Accounts view: paged list, explicit detail with roles and token metadata, refresh in place and Back focus", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  await openAccounts(page);
  await expect(page).toHaveURL(/\?view=accounts$/);
  await expect(rows(page)).toHaveCount(20);
  await expect(row(page, SELF_ID)).toContainText(en("accountAdmin.kind.human"));
  await expect(row(page, "agent-old")).toContainText(en("accountAdmin.status.disabled"));
  await expect(row(page, "agent-ci")).toContainText(en("accountAdmin.rowTokensTruncated", { count: 8 }));
  // Nothing beyond the first page is read before an explicit selection; the cookie is the only credential.
  expect(fixture.accountOperations.calls.map(call => [call.operation, call.body])).toEqual([["account.list", {}]]);

  await page.getByRole("button", { name: en("accountAdmin.nextPage"), exact: true }).click();
  await expect(rows(page)).toHaveCount(3);
  await expect(row(page, "user-19")).toBeVisible();
  expect(fixture.accountOperations.calls.at(-1)!.body).toEqual({ cursor: "user-16" });
  await expect(page.getByRole("button", { name: en("accountAdmin.nextPage"), exact: true })).toBeDisabled();
  await page.getByRole("button", { name: en("accountAdmin.previousPage"), exact: true }).click();
  await expect(rows(page)).toHaveCount(20);
  expect(fixture.accountOperations.calls.at(-1)!.body).toEqual({});

  await row(page, "agent-ci").click();
  await expect(detailHeading(page, "agent-ci")).toBeFocused();
  await expect(row(page, "agent-ci")).toHaveAttribute("aria-current", "true");
  const detail = page.locator('[data-account-detail="agent-ci"]');
  await expect(detail).toContainText(LONG_LABEL);
  await expect(detail.locator("[data-account-tokens] li")).toHaveCount(8);
  await expect(detail).toContainText(en("accountAdmin.tokens.truncated", { limit: 8 }));
  await expect(detail).toContainText(en("accountAdmin.token.status.revoked"));
  await expect(detail.locator("[data-account-project-roles]")).toContainText("operator");
  await expect(detail.locator("[data-account-project-roles]")).toContainText("executor");
  await expect(detail).toContainText(en("accountAdmin.enrollment.agent"));
  expect(fixture.accountOperations.calls.at(-1)).toMatchObject({ operation: "account.get", body: { accountId: "agent-ci" } });

  // A server-side change appears after an explicit refresh, without losing the open detail or the page.
  const current = fixture.accountOperations.accounts.get("agent-ci")!;
  fixture.accountOperations.accounts.set("agent-ci", { ...current, status: "disabled" });
  await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
  await expect(detail).toContainText(en("accountAdmin.detail.retained"));
  await expect(row(page, "agent-ci")).toContainText(en("accountAdmin.status.disabled"));
  await expect(rows(page)).toHaveCount(20);

  // Small screens show the list or the detail; long token labels wrap inside the detail.
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(page.locator("[data-account-list]")).toBeHidden();
  expect(await detail.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await page.getByRole("button", { name: en("accountAdmin.back"), exact: true }).click();
  await expect(row(page, "agent-ci")).toBeFocused();
  await expect(detail).toHaveCount(0);

  for (const call of fixture.accountOperations.calls) {
    expect(call).toMatchObject({ authorization: null, productToken: null, key: null });
  }
  // Polish labels.
  await page.getByRole("button", { name: en("language.label") }).click();
  await expect(page.getByRole("tab", { name: translate("pl", "account.tab.accounts"), exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: translate("pl", "accountAdmin.listHeading") })).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

const ACCOUNT_TABS = ["account.tab.projects", "knowledge.title", "account.tab.accounts", "account.tab.roles", "account.tab.system", "account.tab.security"] as const satisfies readonly TranslationKey[];

/**
 * The account header's geometry: nothing scrolls sideways, every tab lies
 * inside its list and the header, no tab, control or the title overlaps
 * another, and the topmost element at the centre of each tab and control is
 * that tab or control, so a pointer reaches it.
 */
async function headerLayout(page: Page) {
  return page.evaluate(() => {
    const header = document.querySelector<HTMLElement>("[data-account-header]")!;
    const list = header.querySelector<HTMLElement>('[role="tablist"]')!;
    const tabs = [...list.querySelectorAll<HTMLElement>('[role="tab"]')];
    const controls = [...header.querySelectorAll<HTMLElement>('button:not([role="tab"])')];
    const title = header.querySelector<HTMLElement>("h1")!;
    const name = (element: HTMLElement) => (element.getAttribute("aria-label") ?? element.textContent ?? "").trim();
    const box = (element: HTMLElement) => element.getBoundingClientRect();
    const inside = (inner: DOMRect, outer: DOMRect) =>
      inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5 && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;
    const overlap = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
    const reachable = (element: HTMLElement) => {
      const rect = box(element);
      const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return top !== null && element.contains(top);
    };
    const items = [title, ...tabs, ...controls];
    const overlapping: string[] = [];
    items.forEach((a, index) => items.slice(index + 1).forEach(b => { if (overlap(box(a), box(b))) overlapping.push(`${name(a)} / ${name(b)}`); }));
    return {
      overflow: header.scrollWidth > header.clientWidth + 1 || list.scrollWidth > list.clientWidth + 1 || box(header).right > window.innerWidth + 0.5,
      outsideList: tabs.filter(tab => !inside(box(tab), box(list))).map(name),
      outsideHeader: items.filter(item => !inside(box(item), box(header))).map(name),
      overlapping,
      unreachable: [...tabs, ...controls].filter(element => !reachable(element)).map(name),
      tabRows: new Set(tabs.map(tab => Math.round(box(tab).top))).size,
      headerHeight: box(header).height,
    };
  });
}

async function expectUsableHeader(page: Page) {
  const { tabRows, headerHeight, ...problems } = await headerLayout(page);
  expect(problems).toEqual({ overflow: false, outsideList: [], outsideHeader: [], overlapping: [], unreachable: [] });
  return { tabRows, headerHeight };
}

test("account header: six tabs and the controls stay reachable without overflow at phone widths in English and Polish, compact on desktop", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();

  for (const locale of ["en", "pl"] as const) {
    const tab = (key: TranslationKey) => page.getByRole("tab", { name: translate(locale, key), exact: true });
    await expect(page.getByRole("tablist", { name: translate(locale, "account.navigation"), exact: true }).getByRole("tab")).toHaveCount(ACCOUNT_TABS.length);

    // Desktop keeps one compact row.
    await page.setViewportSize({ width: 1280, height: 800 });
    const desktop = await expectUsableHeader(page);
    expect(desktop.tabRows).toBe(1);
    expect(desktop.headerHeight).toBeLessThanOrEqual(60);

    for (const viewport of [{ width: 390, height: 800 }, { width: 320, height: 640 }]) {
      await page.setViewportSize(viewport);
      await expectUsableHeader(page);

      // Pointer: every tab takes a real click and becomes the selected view.
      for (const key of ACCOUNT_TABS) {
        await tab(key).click();
        await expect(tab(key)).toHaveAttribute("aria-selected", "true");
        await expectUsableHeader(page);
      }

      // Keyboard: the selected tab is in the Tab order, and the arrow keys move through all six and loop.
      await tab(ACCOUNT_TABS[0]).click();
      for (const [index, key] of ACCOUNT_TABS.entries()) {
        const next = ACCOUNT_TABS[(index + 1) % ACCOUNT_TABS.length]!;
        await expect(tab(key)).toHaveAttribute("tabindex", "0");
        await tab(key).focus();
        await expect(tab(key)).toBeFocused();
        await page.keyboard.press("ArrowRight");
        await expect(tab(next)).toHaveAttribute("aria-selected", "true");
      }
      await expect(tab(ACCOUNT_TABS[0])).toHaveAttribute("aria-selected", "true");
    }

    // The language control takes a real click at the smallest width.
    await page.getByRole("button", { name: translate(locale, "language.label"), exact: true }).click();
    const other = locale === "en" ? "pl" : "en";
    await expect(page.getByRole("tab", { name: translate(other, "account.tab.projects"), exact: true })).toHaveAttribute("aria-selected", "true");
  }

  // Back in English after two real switches.
  await expect(page.getByRole("tab", { name: en("account.tab.security"), exact: true })).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

test("create: no issuance, one stable intent key across an explicit retry of an unknown outcome, a new key per intent", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  // The first create commits, but its answer is lost in transit.
  ops.dropAnswers.add("account.create");
  const trigger = page.getByRole("button", { name: en("accountAdmin.create.open"), exact: true });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(en("accountAdmin.create.description"));
  await expect(dialog.getByRole("radio", { name: new RegExp(`^${en("accountAdmin.kind.human")}`) })).toBeChecked();
  await dialog.getByRole("radio", { name: new RegExp(`^${en("accountAdmin.kind.agent")}`) }).check();
  await dialog.getByRole("button", { name: en("accountAdmin.create.submit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.error.outcomeUnknown"));
  expect(ops.created).toBe(1);
  // No automatic retry: one request so far.
  expect(ops.calls.filter(call => call.operation === "account.create")).toHaveLength(1);
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(page.locator('[role="status"]').filter({ hasText: en("accountAdmin.create.done", { id: "new-agent-1" }) })).toBeVisible();
  const creates = ops.calls.filter(call => call.operation === "account.create");
  expect(creates).toHaveLength(2);
  expect(creates[0]!.key).toMatch(UUID);
  expect(creates[1]!.key).toBe(creates[0]!.key);
  expect(creates.map(call => call.body)).toEqual([{ kind: "agent" }, { kind: "agent" }]);
  // The retry replayed the retained result: one account, empty.
  expect(ops.created).toBe(1);
  const detail = page.locator('[data-account-detail="new-agent-1"]');
  await expect(detail).toContainText(en("accountAdmin.tokens.none"));
  await expect(detail.getByText(en("accountAdmin.detail.none"), { exact: true })).toHaveCount(2);

  // A new intent (a new dialog) gets a new key; Escape closes and restores focus.
  await trigger.click();
  await dialog.getByRole("button", { name: en("accountAdmin.create.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const keys = ops.calls.filter(call => call.operation === "account.create").map(call => call.key);
  expect(new Set(keys).size).toBe(2);
  expect(ops.calls.filter(call => call.operation === "account.create").at(-1)).toMatchObject({ body: { kind: "human" } });
  expect(ops.created).toBe(2);
  await trigger.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  for (const call of ops.calls) expect(call).toMatchObject({ authorization: null, productToken: null });
  expect(fixture.errors).toEqual([]);
});

test("disable: exact-ID confirmation, last-admin and stale-login refusals keep the account, success reports its effects", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);

  // The signed-in sole administrator: the self warning, then the last-admin refusal.
  let dialog = await openDisable(page, SELF_ID);
  await expect(selfWarning(dialog)).toHaveCount(1);
  await expect(selfWarning(dialog)).toHaveText(en("accountAdmin.disable.self"));
  await expect(attemptAlert(dialog)).toHaveCount(0);
  const confirm = dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill("acct-");
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill(SELF_ID);
  await confirm.click();
  await expect(attemptAlert(dialog)).toContainText(en("accountAdmin.error.lastAdmin"));
  // The refusal is reported next to the warning, which stays.
  await expect(dialog.getByRole("alert")).toHaveCount(2);
  await expect(selfWarning(dialog)).toHaveCount(1);
  await expect(dialog).toBeVisible();
  expect(ops.accounts.get(SELF_ID)!.status).toBe("active");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: en("accountAdmin.disable.open"), exact: true })).toBeFocused();

  // A login older than ten minutes: guidance to sign in again, no permission refusal and no change.
  ops.loginStale = true;
  dialog = await openDisable(page, "human-reader");
  await expect(selfWarning(dialog)).toHaveCount(0);
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill("human-reader");
  await dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true }).click();
  await expect(attemptAlert(dialog)).toContainText(en("accountAdmin.error.loginStale"));
  await expect(dialog.getByRole("alert")).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: en("accountAdmin.reauthenticate") })).toBeVisible();
  expect(ops.accounts.get("human-reader")!.status).toBe("active");
  await dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  await expect(rows(page)).toHaveCount(20);

  ops.loginStale = false;
  dialog = await openDisable(page, "agent-ci");
  await expect(dialog).not.toContainText(en("accountAdmin.disable.self"));
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill("agent-ci");
  await dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[role="status"]').filter({ hasText: en("accountAdmin.disable.done", { id: "agent-ci", tokens: 7, sessions: 2 }) })).toBeVisible();
  await expect(page.locator('[data-account-detail="agent-ci"]')).toContainText(en("accountAdmin.detail.retained"));
  // The trigger is gone with the active status; focus stays on the detail heading.
  await expect(page.getByRole("button", { name: en("accountAdmin.disable.open"), exact: true })).toHaveCount(0);
  await expect(detailHeading(page, "agent-ci")).toBeFocused();
  const disables = ops.calls.filter(call => call.operation === "account.disable");
  expect(disables.map(call => call.body)).toEqual([{ accountId: SELF_ID }, { accountId: "human-reader" }, { accountId: "agent-ci" }]);
  expect(new Set(disables.map(call => call.key)).size).toBe(3);
  for (const call of disables) expect(call.key).toMatch(UUID);
  expect(fixture.errors).toEqual([]);
});

test("self-disable that commits and then loses the session ends it with an explicit notice", async ({ page }) => {
  const ops = accountOperationsFixture();
  const user = ops.accounts.get("user-01")!;
  ops.accounts.set("user-01", { ...user, roles: { installation: ["admin"], projects: [] } });
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts", accountOperations: ops });
  await expect(rows(page)).toHaveCount(20);
  // The release check refuses the answer after the commit: the session was reclaimed by the disable itself.
  ops.override = call => {
    if (call.operation !== "account.disable") return null;
    ops.accounts.set(SELF_ID, { ...ops.accounts.get(SELF_ID)!, status: "disabled" });
    fixture.session = null;
    return publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", "committed");
  };
  const dialog = await openDisable(page, SELF_ID);
  await expect(dialog).toContainText(en("accountAdmin.disable.self"));
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill(SELF_ID);
  await dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true }).click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.getByText(en("accountAdmin.selfDisabled"))).toBeVisible();
  await expect(page.locator("[data-account-row]")).toHaveCount(0);
  expect(ops.calls.filter(call => call.operation === "account.disable")).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

const LIST_PATH = "/api/operations/account.list";
const notice = (page: Page) => page.locator("[data-account-notice]");
const forbidden = () => publicError("forbidden", 403, "permission_denied", "none", null);

for (const [name, answer, expected, locale] of [
  ["a released 200 (control)", null, "accountAdmin.selfDisabled", "en"],
  ["a 401 whose effect is committed", publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", "committed"), "accountAdmin.selfDisabled", "en"],
  // Not an error the controller can release (an unknown effect is only `outcome_unknown`): nothing in it is believed, and
  // the 401 alone leaves the outcome unknown.
  ["a non-contract 401 claiming an unknown effect", publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", "unknown"), "accountAdmin.selfDisableUncertain", "en"],
  ["a malformed 401", { status: 401, json: "<html>proxy</html>" }, "accountAdmin.selfDisableUncertain", "pl"],
] as const) {
  test(`self-disable answered by ${name} signs out and claims success only when it is proven`, async ({ page }) => {
    const ops = accountOperationsFixture();
    const user = ops.accounts.get("user-01")!;
    ops.accounts.set("user-01", { ...user, roles: { installation: ["admin"], projects: [] } });
    const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts", accountOperations: ops });
    const tr = (key: TranslationKey, values?: Record<string, string | number>) => translate(locale, key, values);
    await expect(rows(page)).toHaveCount(20);
    if (answer) {
      ops.override = call => {
        if (call.operation !== "account.disable") return null;
        // The disable may have ended this session before its answer was released.
        fixture.session = null;
        return answer;
      };
    }
    if (locale === "pl") await page.getByRole("button", { name: en("language.label") }).click();
    await row(page, SELF_ID).click();
    await expect(page.getByRole("heading", { name: tr("accountAdmin.detailHeading", { id: SELF_ID }), exact: true })).toBeFocused();
    await page.getByRole("button", { name: tr("accountAdmin.disable.open"), exact: true }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText(tr("accountAdmin.disable.self"));
    await dialog.getByLabel(tr("accountAdmin.disable.confirmLabel")).fill(SELF_ID);
    await dialog.getByRole("button", { name: tr("accountAdmin.disable.submit"), exact: true }).click();
    await expect(page.getByRole("heading", { name: tr("account.title") })).toBeVisible();
    await expect(page.getByText(tr(expected))).toBeVisible();
    // Only the proven disable is presented as a success; the unknown outcome is a caution in both languages.
    await expectSignInNotice(page, tr(expected), expected === "accountAdmin.selfDisabled" ? "success" : "caution");
    if (expected !== "accountAdmin.selfDisabled") await expect(page.getByText(tr("accountAdmin.selfDisabled"))).toHaveCount(0);
    await expect(rows(page)).toHaveCount(0);
    expect(ops.calls.filter(call => call.operation === "account.disable")).toHaveLength(1);
    expect(fixture.errors).toEqual([]);
  });
}

test("a self-disable answer about another account claims nothing; the next answer ends the session without claiming success", async ({ page }) => {
  const ops = accountOperationsFixture();
  const user = ops.accounts.get("user-01")!;
  ops.accounts.set("user-01", { ...user, roles: { installation: ["admin"], projects: [] } });
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts", accountOperations: ops });
  await expect(rows(page)).toHaveCount(20);
  // The disable commits (the fixture ends the session), but the released answer names another account.
  ops.override = call => (call.operation === "account.disable"
    ? { status: 200, json: { account: { accountId: "user-01", kind: "human", status: "disabled" }, changed: true, revokedTokens: 0, reclaimedSessions: 1, sessionsRemaining: false } }
    : null);
  const dialog = await openDisable(page, SELF_ID);
  await expect(selfWarning(dialog)).toHaveCount(1);
  await expect(attemptAlert(dialog)).toHaveCount(0);
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill(SELF_ID);
  await dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true }).click();
  await expect(attemptAlert(dialog)).toContainText(en("accountAdmin.error.outcomeUnknown"));
  await expect(selfWarning(dialog)).toHaveCount(1);
  expect(fixture.session).toBeNull();
  await expect(page.getByText(en("accountAdmin.selfDisabled"))).toHaveCount(0);
  // The explicit retry of the same intent meets the ended session: sign-in with the plain session notice.
  ops.override = null;
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(page.getByRole("heading", { name: en("account.title") })).toBeVisible();
  await expect(page.getByText(en("account.sessionLost"))).toBeVisible();
  await expectSignInNotice(page, en("account.sessionLost"), "neutral");
  await expect(page.getByText(en("accountAdmin.selfDisabled"))).toHaveCount(0);
  const disables = ops.calls.filter(call => call.operation === "account.disable");
  expect(disables).toHaveLength(2);
  expect(disables[1]!.key).toBe(disables[0]!.key);
  expect(fixture.errors).toEqual([]);
});

test("mismatched and malformed mutation answers stay unknown; an explicit retry reuses the key and a cleanup uses a fresh one", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);

  // Create: an agent was chosen, the answer describes a human.
  ops.override = call => (call.operation === "account.create"
    ? { status: 200, json: { account: { accountId: "new-human-9", kind: "human", status: "active", enrollment: "absent", tokens: [], tokensTruncated: false } } }
    : null);
  const trigger = page.getByRole("button", { name: en("accountAdmin.create.open"), exact: true });
  await trigger.click();
  const createDialog = page.getByRole("dialog");
  await createDialog.getByRole("radio", { name: new RegExp(`^${en("accountAdmin.kind.agent")}`) }).check();
  await createDialog.getByRole("button", { name: en("accountAdmin.create.submit"), exact: true }).click();
  await expect(createDialog.getByRole("alert")).toContainText(en("accountAdmin.error.outcomeUnknown"));
  await expect(page.getByText("new-human-9")).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  ops.override = null;
  await createDialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(createDialog).toHaveCount(0);
  await expect(notice(page)).toContainText(en("accountAdmin.create.done", { id: "new-agent-1" }));
  const creates = ops.calls.filter(call => call.operation === "account.create");
  expect(creates.map(call => call.body)).toEqual([{ kind: "agent" }, { kind: "agent" }]);
  expect(creates[1]!.key).toBe(creates[0]!.key);

  // Disable: an answer about another account, then a failure without the released envelope.
  let dialog = await openDisable(page, "human-reader");
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill("human-reader");
  ops.override = call => (call.operation === "account.disable"
    ? { status: 200, json: { account: { accountId: "user-01", kind: "human", status: "disabled" }, changed: true, revokedTokens: 0, reclaimedSessions: 0, sessionsRemaining: false } }
    : null);
  await dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.error.outcomeUnknown"));
  ops.override = call => (call.operation === "account.disable" ? { status: 500, json: { error: "proxy failure" } } : null);
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect.poll(() => ops.calls.filter(call => call.operation === "account.disable").length).toBe(2);
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.error.outcomeUnknown"));
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true })).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  expect(ops.accounts.get("human-reader")!.status).toBe("active");
  expect(ops.accounts.get("user-01")!.status).toBe("active");

  // The third attempt commits but leaves provider sessions behind.
  ops.override = call => {
    if (call.operation !== "account.disable") return null;
    ops.override = null;
    ops.accounts.set("human-reader", { ...ops.accounts.get("human-reader")!, status: "disabled" });
    return { status: 200, json: { account: { accountId: "human-reader", kind: "human", status: "disabled" }, changed: true, revokedTokens: 0, reclaimedSessions: 1, sessionsRemaining: true } };
  };
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toContainText(en("accountAdmin.disable.done", { id: "human-reader", tokens: 0, sessions: 1 }));
  await expect(notice(page)).toContainText(en("accountAdmin.disable.remaining"));
  await expect(page.locator('[data-account-detail="human-reader"]')).toContainText(en("accountAdmin.detail.retained"));

  // The cleanup is a new intent: a new dialog, the exact ID again and a fresh key.
  const cleanup = page.getByRole("button", { name: en("accountAdmin.disable.continue"), exact: true });
  await cleanup.focus();
  await page.keyboard.press("Enter");
  dialog = page.getByRole("alertdialog");
  await expect(dialog.locator("[data-disable-target]")).toHaveText("human-reader");
  await expect(dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true })).toBeDisabled();
  await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill("human-reader");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toContainText(en("accountAdmin.disable.unchanged", { id: "human-reader", tokens: 0, sessions: 0 }));
  await expect(cleanup).toHaveCount(0);
  const disables = ops.calls.filter(call => call.operation === "account.disable");
  expect(disables.map(call => call.body)).toEqual(Array.from({ length: 4 }, () => ({ accountId: "human-reader" })));
  expect(new Set(disables.slice(0, 3).map(call => call.key)).size).toBe(1);
  expect(disables[3]!.key).toMatch(UUID);
  expect(disables[3]!.key).not.toBe(disables[0]!.key);
  expect(fixture.errors).toEqual([]);
});

test("a late refresh refusal clears an ID-bearing success notice, and re-admission shows no stale ID", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  try {
    await expect(rows(page)).toHaveCount(20);
    const dialog = await openDisable(page, "agent-ci");
    await dialog.getByLabel(en("accountAdmin.disable.confirmLabel")).fill("agent-ci");
    await dialog.getByRole("button", { name: en("accountAdmin.disable.submit"), exact: true }).click();
    await expect(notice(page)).toContainText(en("accountAdmin.disable.done", { id: "agent-ci", tokens: 7, sessions: 2 }));
    await expect(page.locator('[data-account-detail="agent-ci"]')).toContainText(en("accountAdmin.detail.retained"));
    // The re-read after the disable has answered too, so the next held list is the refresh's own.
    await expect(row(page, "agent-ci")).toContainText(en("accountAdmin.status.disabled"));

    // A refresh whose list answer arrives only after the authority was withdrawn.
    const lists = () => fixture.requests.filter(request => request.path === LIST_PATH).length;
    const before = lists();
    fixture.holds.add(LIST_PATH);
    await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
    await expect.poll(lists).toBe(before + 1);
    await expect(notice(page)).toBeVisible();
    fixture.holds.delete(LIST_PATH);
    await fixture.releaseHeld(LIST_PATH, forbidden());
    await expect(page.locator('[data-account-refusal="denied"]')).toBeVisible();
    await expect(notice(page)).toHaveCount(0);
    await expect(page.getByText("agent-ci")).toHaveCount(0);
    await expect(page.getByRole("button", { name: en("accountAdmin.create.open"), exact: true })).toBeDisabled();

    // Re-admission: the rows return, the earlier notice and detail do not.
    await page.locator('[data-account-refusal="denied"]').getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    await expect(notice(page)).toHaveCount(0);
    await expect(page.locator("[data-account-detail]")).toHaveCount(0);
    await expect(page.locator('[role="status"]').filter({ hasText: "agent-ci" })).toHaveCount(0);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("a concurrent refusal closes the create dialog and cancels its pending create; its late answer is discarded even after a reload", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  try {
    await page.setViewportSize({ width: 390, height: 800 });
    await expect(rows(page)).toHaveCount(20);
    const lists = () => fixture.requests.filter(request => request.path === LIST_PATH).length;
    const before = lists();
    fixture.holds.add(LIST_PATH);
    await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
    await expect.poll(lists).toBe(before + 1);

    // While that read is pending, a create is sent and held by the server.
    const trigger = page.getByRole("button", { name: en("accountAdmin.create.open"), exact: true });
    await trigger.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("radio", { name: new RegExp(`^${en("accountAdmin.kind.agent")}`) }).check();
    ops.override = call => (call.operation === "account.create" ? "hold" : null);
    await dialog.getByRole("button", { name: en("accountAdmin.create.submit"), exact: true }).click();
    await expect.poll(() => ops.calls.filter(call => call.operation === "account.create").length).toBe(1);

    // The earlier read answers with a refusal: the dialog closes and nothing privileged stays offered.
    fixture.holds.delete(LIST_PATH);
    await fixture.releaseHeld(LIST_PATH, forbidden());
    await expect(page.locator('[data-account-refusal="denied"]')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeDisabled();

    // Restart after the refusal, then a new dialog; the create sent before the refusal answers late.
    ops.override = null;
    await page.locator('[data-account-refusal="denied"]').getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    await trigger.click();
    await expect(dialog).toBeVisible();
    await fixture.releaseHeld("/api/operations/account.create", {
      status: 200, json: { account: { accountId: "late-agent", kind: "agent", status: "active", enrollment: null, tokens: [], tokensTruncated: false } },
    });
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
    await expect(dialog).toBeVisible();
    await expect(page.getByText("late-agent")).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    await expect(page.locator("[data-account-detail]")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    // Nothing was retried automatically.
    expect(ops.calls.filter(call => call.operation === "account.create")).toHaveLength(1);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("a refusal clears the rows and leaves other views usable; late answers are discarded; a 401 ends the session", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await row(page, "agent-ci").click();
  await expect(page.locator('[data-account-detail="agent-ci"]')).toContainText(LONG_LABEL);
  const GET_PATH = "/api/operations/account.get";
  /** Requests for a path recorded since a mark; a mark taken with a hold in place covers only held requests. */
  const since = (mark: number, path: string) => fixture.requests.slice(mark).filter(request => request.path === path).map(request => request.body);

  // Permission lost: rows and the open detail are cleared, nothing privileged stays offered.
  // The refresh reads the list and the open detail; both are held until each has
  // reached the server, so neither request can still arrive after this step.
  ops.mode = "denied";
  for (const path of [LIST_PATH, GET_PATH]) fixture.holds.add(path);
  let mark = fixture.requests.length;
  await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
  await expect.poll(() => since(mark, LIST_PATH)).toEqual([{}]);
  await expect.poll(() => since(mark, GET_PATH)).toEqual([{ accountId: "agent-ci" }]);
  for (const path of [LIST_PATH, GET_PATH]) fixture.holds.delete(path);
  await fixture.releaseHeld(LIST_PATH, forbidden());
  await expect(page.locator('[data-account-refusal="denied"]')).toContainText(en("accountAdmin.refusal.denied"));
  // The detail read answered after the refusal is discarded: no detail comes back.
  await fixture.releaseHeld(GET_PATH, { status: 200, json: { account: { ...ops.accounts.get("agent-ci"), adminRevision: "0" } } });
  await expect(rows(page)).toHaveCount(0);
  await expect(page.locator("[data-account-detail]")).toHaveCount(0);
  await expect(page.getByText(LONG_LABEL)).toHaveCount(0);
  await expect(page.getByRole("button", { name: en("accountAdmin.create.open"), exact: true })).toBeDisabled();
  await expect(page.getByText(en("accountAdmin.create.unavailable"))).toBeVisible();
  await page.getByRole("tab", { name: "Projects", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();

  // Permission regained: a fresh visit re-proves it.
  ops.mode = "allowed";
  await openAccounts(page);
  await expect(rows(page)).toHaveCount(20);
  await expect(page.locator("[data-account-detail]")).toHaveCount(0);

  // Choosing another account cancels the pending detail; its late answer never renders.
  fixture.holds.add(GET_PATH);
  mark = fixture.requests.length;
  await row(page, "agent-ci").click();
  // Exactly this selection's read is held before the switch.
  await expect.poll(() => since(mark, GET_PATH)).toEqual([{ accountId: "agent-ci" }]);
  await expect(page.getByText(LONG_LABEL)).toHaveCount(0);
  fixture.holds.delete(GET_PATH);
  await row(page, "human-reader").click();
  await expect(page.locator('[data-account-detail="human-reader"]')).toContainText(en("accountAdmin.enrollment.absent"));
  expect(since(mark, GET_PATH)).toEqual([{ accountId: "agent-ci" }, { accountId: "human-reader" }]);
  await fixture.releaseHeld(GET_PATH, { status: 200, json: { account: { ...ops.accounts.get("agent-ci"), adminRevision: "0" } } });
  await expect(page.locator('[data-account-detail="agent-ci"]')).toHaveCount(0);
  await expect(page.getByText(LONG_LABEL)).toHaveCount(0);

  // Leaving the view cancels a pending list read; returning starts a fresh one.
  fixture.holds.add(LIST_PATH);
  mark = fixture.requests.length;
  await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
  await expect.poll(() => since(mark, LIST_PATH)).toEqual([{}]);
  await page.getByRole("tab", { name: "Projects", exact: true }).click();
  fixture.holds.delete(LIST_PATH);
  await fixture.releaseHeld(LIST_PATH, { status: 200, json: { items: [], nextCursor: null } });
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();

  // The session ends server-side: the next account read returns to sign-in with the session notice.
  // The session stays live, so no background read can end it first; the
  // Accounts visit's own list read is held and is the only request answered 401.
  const unauthenticated = publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null);
  fixture.holds.add(LIST_PATH);
  try {
    mark = fixture.requests.length;
    const [listRequest] = await Promise.all([
      page.waitForRequest(request => new URL(request.url()).pathname === LIST_PATH),
      page.getByRole("tab", { name: en("account.tab.accounts"), exact: true }).click(),
    ]);
    // Exactly this visit's read is held, and the account view is still signed in.
    await expect.poll(() => since(mark, LIST_PATH)).toEqual([{}]);
    expect(fixture.requests.slice(mark).filter(request => request.path === LIST_PATH).map(request => [request.method, request.authorization])).toEqual([["POST", null]]);
    await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeVisible();
    await expect(page.getByText(en("accountAdmin.create.pending"))).toBeVisible();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    await expect(page.getByText(en("account.sessionLost"))).toHaveCount(0);

    // Only now does the server refuse that held read; the observed answer is its own.
    const [refused] = await Promise.all([
      page.waitForResponse(response => response.request() === listRequest),
      fixture.releaseHeld(LIST_PATH, unauthenticated),
    ]);
    expect(refused.status()).toBe(401);
    expect(await refused.json()).toEqual(unauthenticated.json);
    fixture.session = null;
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    await expect(page.getByText(en("account.sessionLost"))).toBeVisible();
    await expect(page.locator("[data-account-row]")).toHaveCount(0);
    expect(since(mark, LIST_PATH)).toEqual([{}]);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

/** An installation bearer in the controller's exact grammar, which every operations client requires. */
const INSTALLATION_TOKEN = `wsi_33333333-3333-4333-8333-333333333333_${"c".repeat(64)}`;
/**
 * The installation dashboard with `/api/operations/account.*` answered by the
 * fixture store. Every other operation falls back to the dashboard fixture's own
 * handler; `reads` records the credential each one carried, those of the mount included.
 */
async function mountInstallationAccounts(page: Page, options: Parameters<typeof mountDashboard>[2] = {}, { awaitShell = true } = {}) {
  const ops: AccountOperationsFixture = accountOperationsFixture();
  // Open and token modes: account administration is disabled by mode.
  ops.mode = "disabled";
  const held: Route[] = [];
  const reads: Array<{ operation: string; authorization: string | null; productToken: string | null; cookie: string | null }> = [];
  const OPERATIONS = "/api/operations/";
  const administers = (operation: string) => /^(account|role)\./.test(operation);
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    const operation = pathname.slice(OPERATIONS.length);
    if (!pathname.startsWith(OPERATIONS) || administers(operation) || isCoordinationOperation(operation)) return;
    const headers = request.headers();
    reads.push({ operation, authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null, cookie: headers.cookie ?? null });
  });
  const shell = await mountDashboard(page, dashboardFixture(), options);
  await page.route("**/api/operations/**", route => {
    const request = route.request();
    const headers = request.headers();
    const operation = new URL(request.url()).pathname.slice(OPERATIONS.length);
    // The tab binding and every other operation belong to the dashboard fixture's store, in the fixture's own mode.
    if (!administers(operation)) return route.fallback();
    const answer = answerAccountOperation(ops, {
      operation, body: request.postDataJSON() ?? {},
      key: headers["idempotency-key"] ?? null, authorization: headers.authorization ?? null, productToken: headers["x-worktree-control-token"] ?? null,
      cookie: headers.cookie ?? null,
    });
    if (answer === "hold") { held.push(route); return; }
    if (answer === "abort") return route.abort("connectionreset");
    return route.fulfill({ status: answer.status, json: answer.json });
  });
  if (awaitShell) {
    await expect(page.getByRole("button", { name: en("layout.system"), exact: true })).toBeVisible();
    await expect(page.getByText(en("dashboard.connecting"))).toHaveCount(0);
  }
  return { ops, shell, held, reads };
}

test("installation dashboard: the System menu explains disabled account administration with the installation bearer only", async ({ page }) => {
  const { ops, shell, reads } = await mountInstallationAccounts(page, { accessToken: INSTALLATION_TOKEN });
  await openSystemDialog(page, "accountAdmin.title");
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator('[data-account-refusal="disabled"]')).toContainText(en("accountAdmin.refusal.disabled"));
  // Roles do not exist in open and token mode; the dialog says so instead of offering them.
  await expect(dialog.locator("[data-installation-roles-note]")).toHaveText(en("accountAdmin.installation.roles"));
  await expect(dialog.getByRole("button", { name: en("accountAdmin.create.open") })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: en("accountAdmin.disable.open") })).toHaveCount(0);
  await dialog.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
  await expect.poll(() => ops.calls.length).toBe(2);
  await expect(dialog.locator('[data-account-refusal="disabled"]')).toBeVisible();
  for (const call of ops.calls) {
    expect(call).toMatchObject({ operation: "account.list", body: {}, key: null, authorization: `Bearer ${INSTALLATION_TOKEN}`, productToken: null, cookie: null });
  }
  // The shared reads the dashboard made went to its own fixture, with the installation bearer only, and so did its tab binding.
  await expect.poll(() => reads.map(read => read.operation)).toEqual(expect.arrayContaining(["config.read", "test_preset.list"]));
  for (const read of reads) expect(read).toMatchObject({ authorization: `Bearer ${INSTALLATION_TOKEN}`, productToken: null, cookie: null });
  expect(shell.coordination.lifecycle("coordination.open").map(call => [call.authorization, call.productToken, call.cookie, call.status])).toEqual([
    [`Bearer ${INSTALLATION_TOKEN}`, null, null, 200],
  ]);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: en("layout.system"), exact: true })).toBeFocused();

  await selectLanguage(page);
  await openSystemDialog(page, "accountAdmin.title", "pl");
  await expect(page.getByRole("dialog")).toContainText(translate("pl", "accountAdmin.refusal.disabled.title"));
  expect(shell.errors).toEqual([]);
});

test("installation dashboard: open mode sends no credential, not even the open-mode placeholder", async ({ page }) => {
  const open = await mountInstallationAccounts(page, { openMode: true, openWithToken: false });
  await openSystemDialog(page, "accountAdmin.title");
  await expect(page.getByRole("dialog").locator('[data-account-refusal="disabled"]')).toBeVisible();
  expect(open.ops.calls).toHaveLength(1);
  expect(open.ops.calls[0]).toMatchObject({ operation: "account.list", authorization: null, productToken: null, cookie: null });
  expect(JSON.stringify(open.ops.calls)).not.toContain("open-mode");
  await expect.poll(() => open.reads.map(read => read.operation)).toEqual(expect.arrayContaining(["config.read", "test_preset.list"]));
  for (const read of open.reads) expect(read).toMatchObject({ authorization: null, productToken: null, cookie: null });
  expect(JSON.stringify(open.reads)).not.toContain("open-mode");
  expect(open.shell.coordination.lifecycle("coordination.open").map(call => [call.identity, call.authorization, call.productToken, call.cookie, call.status])).toEqual([
    ["open", null, null, null, 200],
  ]);
  expect(open.shell.errors).toEqual([]);
});

test("installation dashboard: a legacy token is refused at sign-in, never stored, and never reaches an operation", async ({ page }) => {
  const LEGACY_TOKEN = "ui-fixture-token";
  const legacy = await mountInstallationAccounts(page, { accessToken: LEGACY_TOKEN }, { awaitShell: false });
  // Not the installation bearer: the shell refuses it locally and asks for one.
  await expect(page.getByRole("heading", { name: en("access.title"), exact: true })).toBeVisible();
  await expect(page.getByText(en("access.invalid"))).toBeVisible();
  await expect(page.getByText(en("dashboard.connecting"))).toHaveCount(0);
  // The System menu still explains that account administration needs the installation bearer.
  await openSystemDialog(page, "accountAdmin.title");
  await expect(page.getByRole("dialog").locator('[data-account-refusal="credential"]')).toContainText(en("accountAdmin.installation.credentialRequired"));
  // Nothing was sent: no account operation, no shared read (no session was opened), no other request carrying it.
  expect(legacy.ops.calls).toEqual([]);
  expect(legacy.reads).toEqual([]);
  expect(legacy.shell.coordination.calls).toEqual([]);
  expect(JSON.stringify(legacy.shell.requests)).not.toContain(LEGACY_TOKEN);
  // The link's token is neither kept in the address nor stored.
  expect(await page.evaluate(() => JSON.stringify([location.href, Object.entries(sessionStorage), Object.entries(localStorage)]))).not.toContain(LEGACY_TOKEN);
  expect(legacy.shell.errors).toEqual([]);
});

test("installation dashboard: a released list is read-only, keyboard detail returns focus, and closing discards a pending read", async ({ page }) => {
  const { ops, shell, held } = await mountInstallationAccounts(page, { accessToken: INSTALLATION_TOKEN });
  ops.mode = "allowed";
  await openSystemDialog(page, "accountAdmin.title");
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator("[data-account-row]")).toHaveCount(20);
  await expect(dialog).toContainText(en("accountAdmin.installation.readOnly"));
  await row(page, "human-reader").focus();
  await page.keyboard.press("Enter");
  await expect(detailHeading(page, "human-reader")).toBeFocused();
  await expect(dialog.locator('[data-account-detail="human-reader"]')).toContainText("reader");
  await expect(dialog.getByRole("button", { name: en("accountAdmin.disable.open") })).toHaveCount(0);
  // Roles are shown, never changed, here: no administrator control and no link into role management.
  await expect(dialog.locator("[data-admin-role]")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: en("accountAdmin.detail.manageRoles", { id: "fixture-web" }) })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: en("accountAdmin.create.open") })).toHaveCount(0);
  // A human's sign-in is never set up or recovered here.
  await expect(dialog.locator("[data-provider-credential], [data-provider-open]")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: en("accountAdmin.provider.enroll") })).toHaveCount(0);
  await dialog.getByRole("button", { name: en("accountAdmin.back"), exact: true }).click();
  await expect(row(page, "human-reader")).toBeFocused();
  // Token metadata is shown read-only: no issue, replacement or revocation here.
  await row(page, "agent-ci").click();
  await expect(detailHeading(page, "agent-ci")).toBeFocused();
  await expect(dialog.locator("[data-account-tokens] li")).toHaveCount(8);
  await expect(dialog.locator("[data-token-revoke]")).toHaveCount(0);
  await expect(dialog.locator("[data-token-issue]")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace") })).toHaveCount(0);
  await dialog.getByRole("button", { name: en("accountAdmin.back"), exact: true }).click();
  await expect(row(page, "agent-ci")).toBeFocused();

  // A pending read is cancelled with the dialog; its late answer has nowhere to go.
  ops.override = call => (call.operation === "account.list" ? "hold" : null);
  await dialog.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
  await expect.poll(() => held.length).toBe(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: en("layout.system"), exact: true })).toBeFocused();
  await held[0]!.fulfill({ status: 200, json: { items: [], nextCursor: null } }).catch(() => undefined);
  ops.override = null;
  await openSystemDialog(page, "accountAdmin.title");
  await expect(page.getByRole("dialog").locator("[data-account-row]")).toHaveCount(20);
  for (const call of ops.calls) expect(call).toMatchObject({ authorization: `Bearer ${INSTALLATION_TOKEN}`, productToken: null, key: null });
  expect(shell.errors).toEqual([]);
});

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

// ---------------------------------------------------------------------------
// Agent tokens (D3-1c): issue (replacement) and revocation in the account-mode
// Accounts view. The token is delivered once and shown only in the issue
// dialog's transient success view.
// ---------------------------------------------------------------------------

const ISSUE_PATH = "/api/operations/account.token_issue";
const issueCalls = (ops: AccountOperationsFixture) => ops.calls.filter(call => call.operation === "account.token_issue");
const revokeCalls = (ops: AccountOperationsFixture) => ops.calls.filter(call => call.operation === "account.token_revoke");
const issueDialog = (page: Page) => page.locator("[data-token-issue-dialog]");
const secretField = (page: Page) => page.locator("[data-token-secret]");

/** A recording clipboard: what the page wrote and how often, so a test can prove nothing is copied without a request. */
async function recordClipboard(page: Page) {
  await page.addInitScript(() => {
    const record = window as unknown as { __clipboardWrites: string[] };
    record.__clipboardWrites = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: (text: string) => { record.__clipboardWrites.push(text); return Promise.resolve(); } },
    });
  });
  return () => page.evaluate(() => (window as unknown as { __clipboardWrites: string[] }).__clipboardWrites.slice());
}

/** Every place the browser could keep a secret without the user asking: URL, storage, history state, cookies the page sees. */
async function persistedText(page: Page): Promise<string> {
  return page.evaluate(() => JSON.stringify([
    location.href, history.length, history.state, document.cookie,
    Object.entries(localStorage), Object.entries(sessionStorage),
  ]));
}
const pageText = (page: Page) => page.evaluate(() => document.documentElement.outerHTML);

async function openAgent(page: Page, id: string) {
  await row(page, id).click();
  await expect(detailHeading(page, id)).toBeFocused();
}

test("token issue: explicit replacement shows the token once in a transient view, copies only on request and leaves it nowhere else", async ({ page }) => {
  const logs: string[] = [];
  page.on("console", message => logs.push(message.text()));
  const clipboard = await recordClipboard(page);
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);

  // A human has no token controls; a disabled agent says why it cannot be given one.
  await openAgent(page, "human-reader");
  await expect(page.locator("[data-token-issue]")).toHaveCount(0);
  await openAgent(page, "agent-old");
  await expect(page.locator("[data-token-issue-note]")).toHaveText(en("accountAdmin.tokenIssue.disabled"));
  await expect(page.getByRole("button", { name: en("accountAdmin.tokenIssue.open") })).toHaveCount(0);

  await openAgent(page, "agent-ci");
  const detail = page.locator('[data-account-detail="agent-ci"]');
  const trigger = page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });
  await trigger.click();
  const dialog = issueDialog(page);
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenIssue.title") })).toBeVisible();
  await expect(dialog.locator("[data-token-issue-target]")).toHaveText("agent-ci");
  await expect(dialog).toContainText(en("accountAdmin.tokenIssue.description"));
  // The label is validated as it is typed: too long blocks the submit, and nothing is sent.
  const label = dialog.getByLabel(en("accountAdmin.tokenIssue.label"));
  await expect(label).toBeFocused();
  await label.fill("x".repeat(121));
  await expect(dialog.locator('[data-token-label-problem="length"]')).toBeVisible();
  await expect(label).toHaveAttribute("aria-invalid", "true");
  const submit = dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });
  await expect(submit).toBeDisabled();
  await label.fill("  CI runner  ");
  await expect(dialog.locator("[data-token-label-problem]")).toHaveCount(0);
  // An expiry in the past is refused in the dialog; a future local time is sent as canonical UTC.
  const expiry = dialog.getByLabel(en("accountAdmin.tokenIssue.expiry"));
  await expiry.fill("2001-01-01T10:00");
  await submit.click();
  await expect(dialog.locator("[data-token-expiry-problem]")).toHaveText(en("accountAdmin.tokenIssue.expiryInvalid"));
  await expect(expiry).toBeFocused();
  expect(issueCalls(ops)).toHaveLength(0);
  await expiry.fill("2999-06-01T12:30");
  const expiresAt = await page.evaluate(() => new Date("2999-06-01T12:30").toISOString());
  const before = await persistedText(page);
  await submit.click();

  // The one-time view: its heading takes focus, the token is the one issued, and nothing was copied.
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenIssue.secretHeading") })).toBeFocused();
  expect(ops.issued).toHaveLength(1);
  const { token: secret, tokenId } = ops.issued[0]!;
  await expect(secretField(page)).toHaveValue(secret);
  await expect(dialog.getByLabel(en("accountAdmin.tokenIssue.secretLabel", { id: "agent-ci" }))).toHaveValue(secret);
  await expect(dialog.locator("[data-token-result-id]")).toContainText(tokenId);
  expect(issueCalls(ops).map(call => call.body)).toEqual([{ accountId: "agent-ci", label: "CI runner", expiresAt }]);
  expect(issueCalls(ops)[0]!.key).toMatch(UUID);
  expect(await clipboard()).toEqual([]);
  // The success notice names the IDs, never the token; the URL, storage and history do not change.
  await expect(notice(page)).toHaveText(en("accountAdmin.tokenIssue.issued", { id: "agent-ci", tokenId: tokenId }));
  expect(await persistedText(page)).toBe(before);
  // The re-read behind the dialog shows the replacement: the new token active, every earlier one revoked.
  await expect(detail.locator("[data-account-tokens] li").first()).toContainText("CI runner");

  // A click beside the dialog does not throw the token away; Copy writes it, once, on request.
  await page.mouse.click(4, 4);
  await expect(secretField(page)).toHaveValue(secret);
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.copy"), exact: true }).click();
  await expect(dialog.locator('[data-token-copy="copied"]')).toHaveText(en("accountAdmin.tokenIssue.copied"));
  expect(await clipboard()).toEqual([secret]);

  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.finish"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(await pageText(page)).not.toContain(secret);
  expect(await persistedText(page)).not.toContain(secret);
  expect(logs.join("\n")).not.toContain(secret);
  expect(JSON.stringify(ops.calls)).not.toContain(secret);
  expect(JSON.stringify(fixture.requests)).not.toContain(secret);
  const stored = ops.accounts.get("agent-ci")!;
  expect(stored.tokens.filter(entry => entry.status === "active").map(entry => entry.tokenId)).toEqual([tokenId]);
  await expect(detail.locator(`[data-token-revoke]`)).toHaveCount(1);
  for (const call of ops.calls) expect(call).toMatchObject({ authorization: null, productToken: null });
  expect(fixture.errors).toEqual([]);
});

test("token issue: a lost answer is retried with the same key only on request, yields a receipt without the token, and recovery is a new deliberate replacement", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const trigger = page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });
  const dialog = issueDialog(page);

  // The first issue commits, and its answer, the only one carrying the token, is lost.
  ops.dropAnswers.add("account.token_issue");
  await trigger.focus();
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.uncertain"));
  expect(ops.issued).toHaveLength(1);
  // Nothing is retried on its own.
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
  expect(issueCalls(ops)).toHaveLength(1);
  await expect(secretField(page)).toHaveCount(0);

  // An explicit retry of the same intent reuses the key; the replay returns the receipt alone.
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenIssue.receiptTitle") })).toBeFocused();
  await expect(dialog).toContainText(en("accountAdmin.tokenIssue.receiptHelp"));
  await expect(dialog.locator("[data-token-result-id]")).toContainText(ops.issued[0]!.tokenId);
  await expect(secretField(page)).toHaveCount(0);
  expect(ops.issued).toHaveLength(1);
  const [first, retry] = issueCalls(ops);
  expect(retry!.key).toBe(first!.key);
  expect(retry!.body).toEqual(first!.body);
  await expect(notice(page)).toHaveText(en("accountAdmin.tokenIssue.receiptNotice", { id: "agent-ci", tokenId: ops.issued[0]!.tokenId }));
  expect(await pageText(page)).not.toContain(ops.issued[0]!.token);

  // Recovery: a deliberate new replacement, under a new key, sent only on submit.
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.newReplacement"), exact: true }).click();
  await expect(dialog.getByLabel(en("accountAdmin.tokenIssue.label"))).toBeFocused();
  expect(issueCalls(ops)).toHaveLength(2);
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(secretField(page)).toHaveValue(ops.issued[1]!.token);
  const third = issueCalls(ops)[2]!;
  expect(third.key).toMatch(UUID);
  expect(third.key).not.toBe(first!.key);
  // Escape closes the one-time view, drops the token and returns focus to the trigger.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(await pageText(page)).not.toContain(ops.issued[1]!.token);

  // After an uncertain attempt, editing a field is a different intent: no retry of the old key is offered or sent.
  ops.dropAnswers.add("account.token_issue");
  await trigger.click();
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true })).toBeVisible();
  await dialog.getByLabel(en("accountAdmin.tokenIssue.label")).fill("deploy");
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.newReplacement"), exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(secretField(page)).toHaveValue(ops.issued[3]!.token);
  const [, , , uncertain, edited] = issueCalls(ops);
  expect(edited!.key).not.toBe(uncertain!.key);
  expect(edited!.body).toEqual({ accountId: "agent-ci", label: "deploy" });
  await dialog.getByRole("button", { name: en("common.close"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(fixture.errors).toEqual([]);
});

test("token issue: an explicit retry resends the first request after its expiry passed and gets the retained receipt; a new issue with that date is blocked", async ({ page }) => {
  // The browser clock stands still and moves only when the test moves it; timers keep running. The fixture controller
  // judges expiry by the real clock, for which 2028 is in the future.
  await page.clock.setFixedTime(new Date("2028-01-01T00:00:00.000Z"));
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const dialog = issueDialog(page);
  await page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  const expiry = dialog.getByLabel(en("accountAdmin.tokenIssue.expiry"));
  await expiry.fill("2028-01-03T00:00");
  const expiresAt = await page.evaluate(() => new Date("2028-01-03T00:00").toISOString());

  // The first issue commits, and its answer is lost.
  ops.dropAnswers.add("account.token_issue");
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.uncertain"));
  const request = dialog.locator("[data-token-retry-request]");
  await expect(request).toContainText(en("accountAdmin.tokenIssue.retryExact"));
  await expect(request).toContainText(en("accountAdmin.tokenIssue.retryLabel", { label: "Agent token" }));
  expect(ops.issued).toHaveLength(1);

  // The expiry passes before the user retries; the retry still sends the first request unchanged, under its key.
  await page.clock.setFixedTime(new Date("2028-01-05T00:00:00.000Z"));
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenIssue.receiptTitle") })).toBeFocused();
  await expect(dialog.locator("[data-token-result-id]")).toContainText(ops.issued[0]!.tokenId);
  await expect(dialog).toContainText(en("accountAdmin.tokenIssue.receiptHelp"));
  const [first, retry] = issueCalls(ops);
  expect(first!.body).toEqual({ accountId: "agent-ci", expiresAt });
  expect(retry!.body).toEqual(first!.body);
  expect(retry!.key).toBe(first!.key);
  expect(ops.issued).toHaveLength(1);
  await expect(secretField(page)).toHaveCount(0);

  // A deliberate new replacement is a new issue: the same date, now past, is refused in the dialog and nothing is sent.
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.newReplacement"), exact: true }).click();
  await expect(expiry).toHaveValue("2028-01-03T00:00");
  await expect(dialog.locator("[data-token-retry-request]")).toHaveCount(0);
  const submit = dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });
  await submit.click();
  await expect(dialog.locator("[data-token-expiry-problem]")).toHaveText(en("accountAdmin.tokenIssue.expiryInvalid"));
  await expect(expiry).toBeFocused();
  expect(issueCalls(ops)).toHaveLength(2);
  // A changed date is a new intent under a fresh key.
  await expiry.fill("2028-02-01T00:00");
  const later = await page.evaluate(() => new Date("2028-02-01T00:00").toISOString());
  await submit.click();
  await expect(secretField(page)).toHaveValue(ops.issued[1]!.token);
  const third = issueCalls(ops)[2]!;
  expect(third.body).toEqual({ accountId: "agent-ci", expiresAt: later });
  expect(third.key).toMatch(UUID);
  expect(third.key).not.toBe(first!.key);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("token issue: a first request that never reached the controller is retried on request, issues a token and replaces whichever one is active then", async ({ page }) => {
  const ops = accountOperationsFixture();
  // No active token is shown when the dialog opens.
  ops.accounts.set("agent-ci", { ...ops.accounts.get("agent-ci")!, tokens: [], tokensTruncated: false });
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts", accountOperations: ops });
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const dialog = issueDialog(page);
  await page.getByRole("button", { name: en("accountAdmin.tokenIssue.open"), exact: true }).click();

  // The connection drops before the controller sees the request: nothing is issued, yet the browser cannot know that.
  let unreached = true;
  ops.override = call => (call.operation === "account.token_issue" && unreached ? "abort" : null);
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.open"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.uncertain"));
  expect(ops.issued).toHaveLength(0);
  // The lost attempt may have left a token active: from now on the dialog says it replaces one.
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.newReplacement"), exact: true }).click();
  await expect(dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.open"), exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.uncertain"));
  expect(ops.issued).toHaveLength(0);
  const [first, lost] = issueCalls(ops);
  expect(lost!.key).not.toBe(first!.key);

  // Meanwhile another administrator issues a token.
  const newer = { tokenId: tokenIdOf(0x77), label: "newer", status: "active" as const, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null, revokedAt: null };
  ops.accounts.set("agent-ci", { ...ops.accounts.get("agent-ci")!, tokens: [newer] });

  // The controller has no record of the key, so the explicit retry runs as a new issue: it delivers a token and ends the newer one.
  unreached = false;
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenIssue.secretHeading") })).toBeFocused();
  expect(ops.issued).toHaveLength(1);
  await expect(secretField(page)).toHaveValue(ops.issued[0]!.token);
  const retry = issueCalls(ops)[2]!;
  expect(retry.key).toBe(lost!.key);
  expect(retry.body).toEqual(lost!.body);
  expect(issueCalls(ops)).toHaveLength(3);
  const stored = ops.accounts.get("agent-ci")!.tokens;
  expect(stored.filter(entry => entry.status === "active").map(entry => entry.tokenId)).toEqual([ops.issued[0]!.tokenId]);
  expect(stored.find(entry => entry.tokenId === newer.tokenId)?.status).toBe("revoked");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("token issue: a stale login, a refusal while the token is shown, a late answer and leaving the page never keep or show a token", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const dialog = issueDialog(page);
  try {
    await expect(rows(page)).toHaveCount(20);
    await openAgent(page, "agent-ci");
    const trigger = page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });

    // A login older than ten minutes: guidance to sign in again, nothing issued.
    ops.loginStale = true;
    await trigger.click();
    await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.error.loginStale"));
    await expect(dialog.getByRole("button", { name: en("accountAdmin.reauthenticate") })).toBeVisible();
    expect(ops.issued).toHaveLength(0);
    ops.loginStale = false;
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();

    // The token is shown; then the re-read after the issue is refused: the token goes with the authority.
    ops.override = call => (call.operation === "account.list" && ops.issued.length === 1 ? forbidden() : null);
    await trigger.click();
    await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
    await expect(page.locator('[data-account-refusal="denied"]')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(ops.issued).toHaveLength(1);
    expect(await pageText(page)).not.toContain(ops.issued[0]!.token);
    await expect(notice(page)).toHaveCount(0);
    await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeFocused();

    // Restart. A read is pending, then an issue is sent and held by the server; the read's refusal closes the dialog.
    ops.override = null;
    await page.locator('[data-account-refusal="denied"]').getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    await openAgent(page, "agent-ci");
    const lists = () => fixture.requests.filter(request => request.path === LIST_PATH).length;
    const listed = lists();
    fixture.holds.add(LIST_PATH);
    await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
    await expect.poll(lists).toBe(listed + 1);
    ops.override = call => (call.operation === "account.token_issue" ? "hold" : null);
    await trigger.click();
    await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
    // The stale-login attempt, the shown issue and this held one.
    await expect.poll(() => issueCalls(ops).length).toBe(3);
    fixture.holds.delete(LIST_PATH);
    await fixture.releaseHeld(LIST_PATH, forbidden());
    await expect(page.locator('[data-account-refusal="denied"]')).toBeVisible();
    await expect(dialog).toHaveCount(0);

    // Restart and open a new dialog; the issue sent before the refusal answers late, with a token: it is never shown.
    ops.override = null;
    await page.locator('[data-account-refusal="denied"]').getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    await openAgent(page, "agent-ci");
    await trigger.click();
    await expect(dialog).toBeVisible();
    const lateId = tokenIdOf(0x999);
    const late = { accountId: "agent-ci", tokenId: lateId, expiresAt: null, token: `wts_${lateId}_${"c".repeat(64)}` };
    await fixture.releaseHeld(ISSUE_PATH, { status: 200, json: late });
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
    await expect(dialog.getByLabel(en("accountAdmin.tokenIssue.label"))).toBeVisible();
    await expect(secretField(page)).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    expect(await pageText(page)).not.toContain(late.token);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    // Nothing was retried on its own.
    expect(issueCalls(ops)).toHaveLength(3);

    // Leaving the page with the token on screen drops it; coming back shows no token.
    await trigger.click();
    await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
    const shown = ops.issued.at(-1)!.token;
    await expect(secretField(page)).toHaveValue(shown);
    const address = page.url();
    await page.goto("about:blank");
    await page.goBack();
    await expect(page).toHaveURL(address);
    await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeVisible();
    await expect(secretField(page)).toHaveCount(0);
    expect(await pageText(page)).not.toContain(shown);
    expect(await persistedText(page)).not.toContain(shown);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("token revoke: one exact token after an explicit confirmation, by keyboard, with already-revoked and unknown-token outcomes", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const detail = page.locator('[data-account-detail="agent-ci"]');
  const target = tokenIdOf(1);
  // Only active tokens offer a revocation, each named by its exact ID.
  await expect(detail.locator("[data-token-revoke]")).toHaveCount(7);
  await expect(detail.locator(`[data-token-revoke="${tokenIdOf(8)}"]`)).toHaveCount(0);
  const revoke = page.getByRole("button", { name: en("accountAdmin.tokenRevoke.openNamed", { id: target }), exact: true });
  await revoke.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenRevoke.title") })).toBeVisible();
  await expect(dialog.locator("[data-token-revoke-target]")).toHaveText(target);
  await expect(dialog).toContainText(LONG_LABEL);
  // Cancel sends nothing and returns focus to the token's own button.
  await dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  await expect(revoke).toBeFocused();
  expect(revokeCalls(ops)).toHaveLength(0);

  // The token is revoked elsewhere meanwhile; the answer says nothing changed.
  const stored = ops.accounts.get("agent-ci")!;
  ops.accounts.set("agent-ci", { ...stored, tokens: stored.tokens.map(entry => (entry.tokenId === target ? { ...entry, status: "revoked", revokedAt: "2030-01-01T00:00:00.000Z" } : entry)) });
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: en("accountAdmin.tokenRevoke.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.tokenRevoke.unchanged", { id: "agent-ci", tokenId: target }));
  await expect(detailHeading(page, "agent-ci")).toBeFocused();
  await expect(revoke).toHaveCount(0);

  // An unknown token (removed from this account) is refused before any effect; the submit stays off.
  const other = tokenIdOf(2);
  await page.getByRole("button", { name: en("accountAdmin.tokenRevoke.openNamed", { id: other }), exact: true }).click();
  const current = ops.accounts.get("agent-ci")!;
  ops.accounts.set("agent-ci", { ...current, tokens: current.tokens.filter(entry => entry.tokenId !== other) });
  await dialog.getByRole("button", { name: en("accountAdmin.tokenRevoke.submit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenRevoke.error.notFound"));
  await expect(dialog.getByRole("button", { name: en("accountAdmin.tokenRevoke.submit"), exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // A revocation that changes the token.
  const third = tokenIdOf(3);
  await page.getByRole("button", { name: en("accountAdmin.tokenRevoke.openNamed", { id: third }), exact: true }).click();
  await dialog.getByRole("button", { name: en("accountAdmin.tokenRevoke.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.tokenRevoke.done", { id: "agent-ci", tokenId: third }));
  expect(ops.accounts.get("agent-ci")!.tokens.find(entry => entry.tokenId === third)!.status).toBe("revoked");
  const calls = revokeCalls(ops);
  expect(calls.map(call => call.body)).toEqual([
    { accountId: "agent-ci", tokenId: target }, { accountId: "agent-ci", tokenId: other }, { accountId: "agent-ci", tokenId: third },
  ]);
  expect(new Set(calls.map(call => call.key)).size).toBe(3);

  // Polish labels.
  await page.getByRole("button", { name: en("language.label") }).click();
  await expect(page.getByRole("button", { name: translate("pl", "accountAdmin.tokenIssue.replace"), exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: translate("pl", "accountAdmin.tokenRevoke.openNamed", { id: tokenIdOf(4) }), exact: true })).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

const accountsFocus = (page: Page) => page.locator("[data-accounts-focus]");
const savedBeforeLoss = (page: Page) => page.locator('[data-saved-before-loss="saved"]');
const detailReads = (ops: AccountOperationsFixture, id: string) => ops.calls.filter(call => call.operation === "account.get" && call.body.accountId === id).length;

test("token issue and revoke saved before another administrator took accounts:manage say only that the change was saved, never the token", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const self = ops.accounts.get(SELF_ID)!;
  const demote = () => ops.accounts.set(SELF_ID, { ...self, roles: { ...self.roles, installation: [] } });
  const denied = page.locator('[data-account-refusal="denied"]');
  const issueTrigger = page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });
  const readmit = async () => {
    ops.accounts.set(SELF_ID, self);
    await denied.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    // Checking again re-proves access from scratch; the note belonged to the earlier attempt.
    await expect(savedBeforeLoss(page)).toHaveCount(0);
    await openAgent(page, "agent-ci");
  };
  const expectRefusedAfterSave = async (saved: boolean, ...hidden: string[]) => {
    await expect(denied).toContainText(en("accountAdmin.refusal.denied"));
    await expect(accountsFocus(page)).toBeFocused();
    if (saved) await expect(savedBeforeLoss(page)).toHaveText(en("accountRoles.savedBeforeLoss"));
    else await expect(savedBeforeLoss(page)).toHaveCount(0);
    // Generic: neither the account nor the token is named, and it is not this account's own revocation.
    for (const text of hidden) await expect(page.getByText(text)).toHaveCount(0);
    await expect(page.getByText(en("accountAdmin.admin.selfRevoked"))).toHaveCount(0);
    await expect(rows(page)).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    await expect(page.locator("[data-token-issue-dialog], [data-token-revoke-dialog]")).toHaveCount(0);
  };
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");

  // A revocation commits; before its release another administrator takes this account's role, so the release is refused.
  const revoked = tokenIdOf(2);
  await page.getByRole("button", { name: en("accountAdmin.tokenRevoke.openNamed", { id: revoked }), exact: true }).click();
  let dialog = page.getByRole("alertdialog");
  ops.beforeRelease = () => { ops.beforeRelease = null; demote(); };
  await dialog.getByRole("button", { name: en("accountAdmin.tokenRevoke.submit"), exact: true }).click();
  await expectRefusedAfterSave(true, "agent-ci", revoked);
  expect(ops.accounts.get("agent-ci")!.tokens.find(entry => entry.tokenId === revoked)!.status).toBe("revoked");

  // A revocation refused before it started confirms nothing.
  await readmit();
  const kept = tokenIdOf(3);
  await page.getByRole("button", { name: en("accountAdmin.tokenRevoke.openNamed", { id: kept }), exact: true }).click();
  dialog = page.getByRole("alertdialog");
  demote();
  await dialog.getByRole("button", { name: en("accountAdmin.tokenRevoke.submit"), exact: true }).click();
  await expectRefusedAfterSave(false);
  expect(ops.accounts.get("agent-ci")!.tokens.find(entry => entry.tokenId === kept)!.status).toBe("active");

  // Neither does an issue refused before it started: no token exists to report.
  await readmit();
  await issueTrigger.click();
  demote();
  await issueDialog(page).getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expectRefusedAfterSave(false);
  expect(ops.issued).toHaveLength(0);

  // An issue commits and its release is refused: the token, delivered only in that answer, is never shown or kept.
  await readmit();
  await issueTrigger.click();
  ops.beforeRelease = () => { ops.beforeRelease = null; demote(); };
  await issueDialog(page).getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect.poll(() => ops.issued.length).toBe(1);
  const { token: secret, tokenId } = ops.issued[0]!;
  await expectRefusedAfterSave(true, "agent-ci", tokenId);
  await expect(secretField(page)).toHaveCount(0);
  expect(await pageText(page)).not.toContain(secret);
  expect(await persistedText(page)).not.toContain(secret);
  expect(ops.accounts.get("agent-ci")!.tokens.filter(entry => entry.status === "active").map(entry => entry.tokenId)).toEqual([tokenId]);

  // Each attempt was sent once, under its own key; nothing was replayed on its own.
  expect(revokeCalls(ops).map(call => call.body.tokenId)).toEqual([revoked, kept]);
  expect(issueCalls(ops)).toHaveLength(2);
  expect(new Set([...revokeCalls(ops), ...issueCalls(ops)].map(call => call.key)).size).toBe(4);
  for (const call of ops.calls) expect(call).toMatchObject({ authorization: null, productToken: null });
  expect(fixture.errors).toEqual([]);
});

test("token issue: a first request answered request_in_progress keeps its key and exact input past the expiry, and only an explicit retry returns the receipt", async ({ page }) => {
  // The browser clock stands still and moves only when the test moves it; the fixture controller judges expiry by the real clock.
  await page.clock.setFixedTime(new Date("2028-01-01T00:00:00.000Z"));
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const dialog = issueDialog(page);
  await page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await dialog.getByLabel(en("accountAdmin.tokenIssue.label")).fill("runner");
  const expiry = dialog.getByLabel(en("accountAdmin.tokenIssue.expiry"));
  await expiry.fill("2028-01-03T00:00");
  const expiresAt = await page.evaluate(() => new Date("2028-01-03T00:00").toISOString());

  // An earlier delivery of this very key is still running at the controller: this answer says so and claims no outcome.
  ops.inProgressAnswers.add("account.token_issue");
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.inProgress"));
  await expect(dialog.getByText(en("accountAdmin.tokenIssue.uncertain"))).toHaveCount(0);
  const request = dialog.locator("[data-token-retry-request]");
  await expect(request).toContainText(en("accountAdmin.tokenIssue.retryExact"));
  await expect(request).toContainText(en("accountAdmin.tokenIssue.retryLabel", { label: "runner" }));
  await expect(secretField(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  expect(ops.issued).toHaveLength(1);
  expect(issueCalls(ops)).toHaveLength(1);

  // The expiry passes before the user retries; the explicit retry still sends the first request unchanged, under its key.
  await page.clock.setFixedTime(new Date("2028-01-05T00:00:00.000Z"));
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog.locator("[data-token-expiry-problem]")).toHaveCount(0);
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.tokenIssue.receiptTitle") })).toBeFocused();
  await expect(dialog).toContainText(en("accountAdmin.tokenIssue.receiptHelp"));
  await expect(dialog.locator("[data-token-result-id]")).toContainText(ops.issued[0]!.tokenId);
  await expect(secretField(page)).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.tokenIssue.receiptNotice", { id: "agent-ci", tokenId: ops.issued[0]!.tokenId }));
  const [first, retry] = issueCalls(ops);
  expect(first!.body).toEqual({ accountId: "agent-ci", label: "runner", expiresAt });
  expect(retry!.body).toEqual(first!.body);
  expect(retry!.key).toBe(first!.key);
  expect(issueCalls(ops)).toHaveLength(2);
  expect(ops.issued).toHaveLength(1);
  expect(await pageText(page)).not.toContain(ops.issued[0]!.token);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

for (const locale of ["en", "pl"] as const) {
  test(`token issue (${locale}): a retry met by previous_attempt_outcome_unknown says so distinctly, offers no retry of the same request, and recovers by a deliberate new replacement`, async ({ page }) => {
    const tr = (key: TranslationKey, values?: Record<string, string | number>) => translate(locale, key, values);
    // A message of its own in each language, not the lost-answer one.
    expect(tr("accountAdmin.tokenIssue.previousUnknown")).not.toBe(tr("accountAdmin.tokenIssue.uncertain"));
    expect(translate("pl", "accountAdmin.tokenIssue.previousUnknown")).not.toBe(translate("en", "accountAdmin.tokenIssue.previousUnknown"));
    const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
    const ops = fixture.accountOperations;
    await expect(rows(page)).toHaveCount(20);
    if (locale === "pl") await page.getByRole("button", { name: en("language.label") }).click();
    await row(page, "agent-ci").click();
    await expect(page.getByRole("heading", { name: tr("accountAdmin.detailHeading", { id: "agent-ci" }), exact: true })).toBeFocused();
    const trigger = page.getByRole("button", { name: tr("accountAdmin.tokenIssue.replace"), exact: true });
    const dialog = issueDialog(page);
    await trigger.click();

    // The first issue commits and its answer is lost.
    ops.dropAnswers.add("account.token_issue");
    await dialog.getByRole("button", { name: tr("accountAdmin.tokenIssue.replace"), exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText(tr("accountAdmin.tokenIssue.uncertain"));
    expect(ops.issued).toHaveLength(1);

    // The controller no longer knows how that attempt ended: the retry of the same request is refused before replay.
    ops.override = call => (call.operation === "account.token_issue" && issueCalls(ops).length === 2
      ? publicError("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown") : null);
    await dialog.getByRole("button", { name: tr("accountAdmin.retrySame"), exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText(tr("accountAdmin.tokenIssue.previousUnknown"));
    await expect(dialog.getByText(tr("accountAdmin.tokenIssue.uncertain"))).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: tr("accountAdmin.retrySame"), exact: true })).toHaveCount(0);
    // The one way on takes focus; no submit of another request is offered beside it.
    await expect(dialog.getByRole("button", { name: tr("accountAdmin.tokenIssue.newReplacement"), exact: true })).toBeFocused();
    await expect(dialog.getByRole("button", { name: tr("accountAdmin.tokenIssue.replace"), exact: true })).toHaveCount(0);
    await expect(secretField(page)).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    const [first, retry] = issueCalls(ops);
    expect(retry!.key).toBe(first!.key);
    expect(retry!.body).toEqual(first!.body);
    expect(ops.issued).toHaveLength(1);
    expect(issueCalls(ops)).toHaveLength(2);

    // Recovery is a deliberate new replacement: a new key, sent only on submit, and it delivers a token.
    ops.override = null;
    await dialog.getByRole("button", { name: tr("accountAdmin.tokenIssue.newReplacement"), exact: true }).click();
    await expect(dialog.getByLabel(tr("accountAdmin.tokenIssue.label"))).toBeFocused();
    expect(issueCalls(ops)).toHaveLength(2);
    await dialog.getByRole("button", { name: tr("accountAdmin.tokenIssue.replace"), exact: true }).click();
    await expect(dialog.getByRole("heading", { name: tr("accountAdmin.tokenIssue.secretHeading") })).toBeFocused();
    await expect(secretField(page)).toHaveValue(ops.issued[1]!.token);
    const third = issueCalls(ops)[2]!;
    expect(third.key).toMatch(UUID);
    expect(third.key).not.toBe(first!.key);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(await pageText(page)).not.toContain(ops.issued[1]!.token);
    // Nothing was sent on its own: the first issue, its explicit retry and the deliberate replacement.
    expect(issueCalls(ops)).toHaveLength(3);
    expect(fixture.errors).toEqual([]);
  });
}

test("token issue: an agent disabled meanwhile is refused 409 account_disabled before any effect, with nothing to retry", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const dialog = issueDialog(page);
  await page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  ops.accounts.set("agent-ci", { ...ops.accounts.get("agent-ci")!, status: "disabled" });
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.error.disabled"));
  await expect(dialog.getByText(en("accountAdmin.tokenIssue.uncertain"))).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true })).toHaveCount(0);
  await expect(page.locator("[data-account-refusal]")).toHaveCount(0);
  expect(ops.issued).toHaveLength(0);
  expect(issueCalls(ops)).toHaveLength(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("token issue: cancelling an unresolved attempt re-reads the token metadata, and browser Back drops a shown token for good", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  const ops = fixture.accountOperations;
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  // A real tab switch, so Back has an entry to return to.
  await openAccounts(page);
  await expect(rows(page)).toHaveCount(20);
  await openAgent(page, "agent-ci");
  const detail = page.locator('[data-account-detail="agent-ci"]');
  const trigger = page.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true });
  const dialog = issueDialog(page);

  // The issue commits and its answer is lost; the user cancels instead of retrying.
  await trigger.click();
  await dialog.getByLabel(en("accountAdmin.tokenIssue.label")).fill("lost runner");
  ops.dropAnswers.add("account.token_issue");
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.tokenIssue.uncertain"));
  const reads = detailReads(ops, "agent-ci");
  await dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  // The metadata is read again, so the view shows what the lost attempt did: its token active, the earlier ones revoked.
  await expect.poll(() => detailReads(ops, "agent-ci")).toBeGreaterThan(reads);
  await expect(detail.locator("[data-account-tokens] li").first()).toContainText("lost runner");
  await expect(detail.locator("[data-token-revoke]")).toHaveCount(1);
  await expect(detail.locator(`[data-token-revoke="${ops.issued[0]!.tokenId}"]`)).toHaveCount(1);
  // Nothing claims a success, and nothing was retried.
  await expect(notice(page)).toHaveCount(0);
  expect(issueCalls(ops)).toHaveLength(1);
  expect(await pageText(page)).not.toContain(ops.issued[0]!.token);

  // A new issue shows its token; browser Back leaves the view, and Forward does not bring the token back.
  await trigger.click();
  await dialog.getByRole("button", { name: en("accountAdmin.tokenIssue.replace"), exact: true }).click();
  const shown = ops.issued[1]!.token;
  await expect(secretField(page)).toHaveValue(shown);
  await page.goBack();
  await expect(page).not.toHaveURL(/view=accounts/);
  await expect(page.getByRole("heading", { name: "Fixture Web" })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(secretField(page)).toHaveCount(0);
  expect(await pageText(page)).not.toContain(shown);
  await page.goForward();
  await expect(page).toHaveURL(/\?view=accounts$/);
  await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeVisible();
  await expect(secretField(page)).toHaveCount(0);
  expect(await pageText(page)).not.toContain(shown);
  expect(await persistedText(page)).not.toContain(shown);
  expect(issueCalls(ops)).toHaveLength(2);
  expect(fixture.errors).toEqual([]);
});

// ---------------------------------------------------------------------------
// Provider sign-in (D3-1d): set up (`account.enroll`) or recover
// (`account.recover`) the sign-in of a human account from its detail in the
// account-mode Accounts view. The password is sent once and kept nowhere.
// ---------------------------------------------------------------------------

const ENROLL_PATH = "/api/operations/account.enroll";
const providerCalls = (ops: AccountOperationsFixture, operation: "account.enroll" | "account.recover") => ops.calls.filter(call => call.operation === operation);
const providerDialog = (page: Page) => page.locator("[data-provider-dialog]");
/** Surrounding spaces are part of the password: they must reach the server untrimmed. */
const PASSWORD = "  correct horse battery staple  ";
const NEW_PASSWORD = "an0ther long passphrase";
const field = (dialog: Locator, key: TranslationKey) => dialog.getByLabel(en(key), { exact: true });
/** Hold the dialog's two password inputs, so that whatever removes them can be checked to have emptied them too. */
async function holdSecretInputs(dialog: Locator, first: "accountAdmin.provider.password" | "accountAdmin.provider.newPassword"): Promise<HeldNode[]> {
  return [await field(dialog, first).elementHandle(), await field(dialog, "accountAdmin.provider.repeat").elementHandle()];
}
async function expectDetachedEmpty(nodes: HeldNode[]): Promise<void> {
  for (const node of nodes) expect(await node!.evaluate(element => [element.isConnected, (element as HTMLInputElement).value])).toEqual([false, ""]);
}
/** A session-storage key the Back check below writes booleans to, and removes before anything inspects storage. */
const HIDE_PROBE = "test:provider-inputs-at-pagehide";
const enrollButton = (page: Page) => page.getByRole("button", { name: en("accountAdmin.provider.enroll"), exact: true });
const recoverButton = (page: Page) => page.getByRole("button", { name: en("accountAdmin.provider.recover"), exact: true });

async function openHuman(page: Page, id: string) {
  await row(page, id).click();
  await expect(detailHeading(page, id)).toBeFocused();
}
async function fillEnrollment(dialog: Locator, values: { email: string; name: string; password: string }) {
  await field(dialog, "accountAdmin.provider.email").fill(values.email);
  await field(dialog, "accountAdmin.provider.name").fill(values.name);
  await field(dialog, "accountAdmin.provider.password").fill(values.password);
  await field(dialog, "accountAdmin.provider.repeat").fill(values.password);
}
async function fillRecovery(dialog: Locator, password: string) {
  await field(dialog, "accountAdmin.provider.newPassword").fill(password);
  await field(dialog, "accountAdmin.provider.repeat").fill(password);
}

test("sign-in setup: only an active human without a sign-in offers it; the email is normalized and the password sent untrimmed, once, and kept nowhere", async ({ page }) => {
  const logs: string[] = [];
  page.on("console", message => logs.push(message.text()));
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  ops.accounts.set("user-02", { ...ops.accounts.get("user-02")!, status: "disabled" });
  ops.accounts.set("user-03", { ...ops.accounts.get("user-03")!, enrollment: "revoked" });
  await expect(rows(page)).toHaveCount(20);

  // An agent has no sign-in section; a disabled human and a revoked sign-in say why nothing is offered.
  await openHuman(page, "agent-ci");
  await expect(page.locator("[data-provider-credential]")).toHaveCount(0);
  await openHuman(page, "user-02");
  await expect(page.locator('[data-provider-note="disabled"]')).toHaveText(en("accountAdmin.provider.disabledNote"));
  await expect(page.locator("[data-provider-open]")).toHaveCount(0);
  await openHuman(page, "user-03");
  await expect(page.locator('[data-provider-note="revoked"]')).toHaveText(en("accountAdmin.provider.revokedNote"));
  await expect(page.locator("[data-provider-open]")).toHaveCount(0);
  await openHuman(page, "user-01");
  await expect(page.locator("[data-provider-open]")).toHaveAttribute("data-provider-open", "recover");
  await expect(enrollButton(page)).toHaveCount(0);

  await openHuman(page, "human-reader");
  const detail = page.locator('[data-account-detail="human-reader"]');
  await expect(detail).toContainText(en("accountAdmin.enrollment.absent"));
  await expect(recoverButton(page)).toHaveCount(0);
  await enrollButton(page).click();
  const dialog = providerDialog(page);
  await expect(dialog).toHaveAttribute("data-provider-dialog", "enroll");
  await expect(dialog.getByRole("heading", { name: en("accountAdmin.provider.enrollTitle") })).toBeVisible();
  await expect(dialog).toContainText(en("accountAdmin.provider.enrollDescription"));
  await expect(dialog.locator("[data-provider-target]")).toHaveText("human-reader");
  const email = field(dialog, "accountAdmin.provider.email");
  const name = field(dialog, "accountAdmin.provider.name");
  const password = field(dialog, "accountAdmin.provider.password");
  const repeat = field(dialog, "accountAdmin.provider.repeat");
  await expect(email).toBeFocused();
  const submit = dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true });

  // Nothing is sent until every field holds: each problem is named in words and focus goes to the first.
  await submit.click();
  await expect(dialog.locator('[data-provider-problem="email"]')).toHaveText(en("accountAdmin.provider.problem.emailRequired"));
  await expect(dialog.locator('[data-provider-problem="name"]')).toHaveText(en("accountAdmin.provider.problem.nameRequired"));
  await expect(dialog.locator('[data-provider-problem="password"]')).toHaveText(en("accountAdmin.provider.problem.passwordShort", { min: 12 }));
  await expect(email).toBeFocused();
  await expect(email).toHaveAttribute("aria-invalid", "true");
  await email.fill("ada lovelace@example.test");
  await expect(dialog.locator('[data-provider-problem="email"]')).toHaveText(en("accountAdmin.provider.problem.emailFormat"));
  await email.fill("  Ada.Lovelace@Example.TEST ");
  await name.fill("  Ada Lovelace  ");
  await password.fill(PASSWORD);
  // Differing only in the surrounding spaces is a different password.
  await repeat.fill(PASSWORD.trim());
  await submit.click();
  await expect(dialog.locator('[data-provider-problem="repeat"]')).toHaveText(en("accountAdmin.provider.problem.repeatMismatch"));
  await expect(repeat).toBeFocused();
  await repeat.fill(PASSWORD);
  await expect(dialog.locator("[data-provider-problem]")).toHaveCount(0);
  expect(providerCalls(ops, "account.enroll")).toHaveLength(0);

  // The passwords stay masked until the user asks to see them; no field is named or offered to autofill.
  const reveal = dialog.getByRole("button", { name: en("accountAdmin.provider.reveal"), exact: true });
  await expect(password).toHaveAttribute("type", "password");
  await expect(reveal).toHaveAttribute("aria-pressed", "false");
  await reveal.click();
  await expect(reveal).toHaveAttribute("aria-pressed", "true");
  await expect(password).toHaveAttribute("type", "text");
  await expect(repeat).toHaveAttribute("type", "text");
  await reveal.click();
  await expect(password).toHaveAttribute("type", "password");
  await expect(repeat).toHaveAttribute("type", "password");
  for (const input of [email, name, password, repeat]) {
    await expect(input).toHaveAttribute("autocomplete", "off");
    expect(await input.getAttribute("name")).toBeNull();
  }

  const before = await persistedText(page);
  await submit.click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.provider.enrolled", { id: "human-reader" }));
  // The same control now offers recovery and has focus back; the re-read shows the sign-in.
  await expect(recoverButton(page)).toBeFocused();
  await expect(detail).toContainText(en("accountAdmin.enrollment.active"));
  const [call] = providerCalls(ops, "account.enroll");
  expect(call!.body).toEqual({ accountId: "human-reader", email: "ada.lovelace@example.test", name: "Ada Lovelace", password: PASSWORD });
  expect(call!.key).toMatch(UUID);
  expect(ops.providerChanges).toEqual([{ operation: "account.enroll", accountId: "human-reader", factors: null, revision: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
  // Sent in that one body only: not in the notice, the page, the URL, storage, history, the console or the retained receipt.
  expect(fixture.requests.filter(request => JSON.stringify(request.body).includes(PASSWORD.trim()))).toHaveLength(1);
  expect(await persistedText(page)).toBe(before);
  expect(await pageText(page)).not.toContain(PASSWORD.trim());
  expect(logs.join("\n")).not.toContain(PASSWORD.trim());
  expect(JSON.stringify([...ops.retained.values()])).not.toContain(PASSWORD.trim());
  for (const entry of ops.calls) expect(entry).toMatchObject({ authorization: null, productToken: null });

  // Polish labels.
  await page.getByRole("button", { name: en("language.label") }).click();
  await expect(page.getByRole("button", { name: translate("pl", "accountAdmin.provider.recover"), exact: true })).toBeVisible();
  await expect(page.locator("[data-provider-credential]")).toContainText(translate("pl", "accountAdmin.provider.heading"));
  expect(fixture.errors).toEqual([]);
});

test("password recovery keeps the factors unless removing them is confirmed by the account ID; refusals before any effect change nothing", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openHuman(page, "user-01");
  const dialog = providerDialog(page);
  const preserve = dialog.getByRole("radio", { name: en("accountAdmin.provider.factors.preserve") });
  const reset = dialog.getByRole("radio", { name: en("accountAdmin.provider.factors.reset") });
  const recoverSubmit = dialog.getByRole("button", { name: en("accountAdmin.provider.recoverSubmit"), exact: true });

  // The default keeps the verification code and passkeys, and says so in the request.
  await recoverButton(page).click();
  await expect(dialog).toHaveAttribute("data-provider-dialog", "recover");
  await expect(field(dialog, "accountAdmin.provider.newPassword")).toBeFocused();
  await expect(dialog.locator("[data-provider-self]")).toHaveCount(0);
  await expect(preserve).toBeChecked();
  await expect(dialog.locator("[data-provider-reset]")).toHaveCount(0);
  await fillRecovery(dialog, NEW_PASSWORD);
  await recoverSubmit.click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.provider.recovered", { id: "user-01" }));
  await expect(recoverButton(page)).toBeFocused();
  expect(providerCalls(ops, "account.recover").map(call => call.body)).toEqual([{ accountId: "user-01", newPassword: NEW_PASSWORD, factors: "preserve" }]);

  // Removing them is destructive: the dialog says so and needs the exact account ID typed.
  await recoverButton(page).click();
  await fillRecovery(dialog, NEW_PASSWORD);
  await reset.check();
  await expect(dialog.locator("[data-provider-reset]")).toContainText(en("accountAdmin.provider.resetWarning"));
  const resetSubmit = dialog.getByRole("button", { name: en("accountAdmin.provider.resetSubmit"), exact: true });
  await expect(resetSubmit).toBeDisabled();
  const confirm = field(dialog, "accountAdmin.provider.resetConfirm");
  await confirm.fill("user-1");
  await expect(resetSubmit).toBeDisabled();
  // Choosing to keep them forgets the confirmation.
  await preserve.check();
  await expect(dialog.locator("[data-provider-reset]")).toHaveCount(0);
  await reset.check();
  await expect(confirm).toHaveValue("");
  await confirm.fill("user-01");
  await expect(resetSubmit).toBeEnabled();
  await resetSubmit.click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.provider.recoveredReset", { id: "user-01" }));
  const recovers = providerCalls(ops, "account.recover");
  expect(recovers.at(-1)!.body).toEqual({ accountId: "user-01", newPassword: NEW_PASSWORD, factors: "reset" });
  expect(ops.providerChanges.map(change => change.factors)).toEqual(["preserve", "reset"]);
  // Two intents, two keys.
  expect(new Set(recovers.map(entry => entry.key)).size).toBe(2);

  // The provider cannot set passwords here: refused before any effect, in words, with nothing to retry.
  ops.recoveryAvailable = false;
  await recoverButton(page).click();
  await expect(notice(page)).toHaveCount(0);
  await fillRecovery(dialog, NEW_PASSWORD);
  await recoverSubmit.click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.provider.error.recoveryUnavailable"));
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame") })).toHaveCount(0);
  await expect(recoverSubmit).toBeEnabled();
  expect(ops.providerChanges).toHaveLength(2);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(recoverButton(page)).toBeFocused();
  ops.recoveryAvailable = true;

  // An email another account uses is refused on that field; editing it is a new request with a new key.
  await openHuman(page, "human-reader");
  await enrollButton(page).click();
  const email = field(dialog, "accountAdmin.provider.email");
  await fillEnrollment(dialog, { email: "USER-01@example.test", name: "Reader", password: PASSWORD });
  const enrollSubmit = dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true });
  await enrollSubmit.click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.provider.error.emailInUse"));
  await expect(email).toHaveAttribute("aria-invalid", "true");
  await email.fill("reader@example.test");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(email).not.toHaveAttribute("aria-invalid", "true");
  await enrollSubmit.click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.provider.enrolled", { id: "human-reader" }));
  const enrolls = providerCalls(ops, "account.enroll");
  expect(enrolls.map(entry => entry.body.email)).toEqual(["user-01@example.test", "reader@example.test"]);
  expect(enrolls[0]!.key).not.toBe(enrolls[1]!.key);
  expect(ops.emails.get("human-reader")).toBe("reader@example.test");

  // A login older than ten minutes: guidance to sign in again, nothing changed.
  ops.loginStale = true;
  await recoverButton(page).click();
  await fillRecovery(dialog, NEW_PASSWORD);
  await recoverSubmit.click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.error.loginStale"));
  await expect(dialog.getByRole("button", { name: en("accountAdmin.reauthenticate") })).toBeVisible();
  expect(ops.providerChanges).toHaveLength(3);
  ops.loginStale = false;
  await page.keyboard.press("Escape");
  await expect(recoverButton(page)).toBeFocused();
  for (const entry of ops.calls) expect(entry).toMatchObject({ authorization: null, productToken: null });
  expect(fixture.errors).toEqual([]);
});

for (const [answer, refusal, expected, locale] of [
  ["receipt", null, "accountAdmin.provider.selfRecovered", "en"],
  ["refusal stating the commit", publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", "committed"), "accountAdmin.provider.selfRecovered", "pl"],
  // Neither is an error the controller can release, so nothing either body claims is believed: an unknown effect is only
  // `outcome_unknown`, and once an effect committed no retry is safe. The 401 alone leaves the outcome unknown.
  ["non-contract 401 claiming an unknown effect", publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", "unknown"), "accountAdmin.provider.selfRecoverUncertain", "en"],
  ["non-contract 401 claiming a commit with a safe retry", publicError("unauthenticated", 401, "invalid_credential", "retry", "committed"), "accountAdmin.provider.selfRecoverUncertain", "en"],
] as const) {
  test(`recovering one's own password says beforehand that it ends this session, and a ${answer} returns to sign-in saying what is known`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
    const ops = fixture.accountOperations;
    const tr = (key: TranslationKey, values?: Record<string, string | number>) => translate(locale, key, values);
    // The provider ends the sessions of the recovered account.
    ops.onRecovered = accountId => { if (accountId === fixture.session?.principal.id) fixture.session = null; };
    if (refusal !== null) {
      ops.override = call => {
        if (call.operation !== "account.recover") return null;
        ops.override = null;
        const committed = answerAccountOperation(ops, call);
        expect(committed).toMatchObject({ status: 200 });
        // The release finds the session gone: the refusal states that the change was made, or its body cannot be believed.
        return refusal;
      };
    }
    await expect(rows(page)).toHaveCount(20);
    if (locale === "pl") await page.getByRole("button", { name: en("language.label") }).click();
    await row(page, SELF_ID).click();
    await expect(page.getByRole("heading", { name: tr("accountAdmin.detailHeading", { id: SELF_ID }), exact: true })).toBeFocused();
    await expect(page.locator("[data-provider-credential]")).toContainText(tr("accountAdmin.provider.selfRecoverHelp"));
    await page.getByRole("button", { name: tr("accountAdmin.provider.recover"), exact: true }).click();
    const dialog = providerDialog(page);
    await expect(dialog.locator("[data-provider-self]")).toHaveText(tr("accountAdmin.provider.self"));
    const password = dialog.getByLabel(tr("accountAdmin.provider.newPassword"), { exact: true });
    // One's own new password may go to a password manager.
    await expect(password).toHaveAttribute("autocomplete", "new-password");
    await password.fill(NEW_PASSWORD);
    await dialog.getByLabel(tr("accountAdmin.provider.repeat"), { exact: true }).fill(NEW_PASSWORD);
    await dialog.getByRole("button", { name: tr("accountAdmin.provider.recoverSubmit"), exact: true }).click();
    await expect(page.getByRole("heading", { name: tr("account.title") })).toBeVisible();
    // Only a validated receipt or an answer stating the commit is a confirmed recovery; neither is an ordinary expiry.
    await expectSignInNotice(page, tr(expected), expected === "accountAdmin.provider.selfRecovered" ? "success" : "caution");
    await expect(page.getByText(tr("account.sessionLost"))).toHaveCount(0);
    if (expected !== "accountAdmin.provider.selfRecovered") await expect(page.getByText(tr("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    expect(ops.providerChanges).toEqual([{ operation: "account.recover", accountId: SELF_ID, factors: "preserve", revision: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
    // Sent once (the override replays nothing), and kept nowhere.
    expect(fixture.requests.filter(request => request.path === "/api/operations/account.recover")).toHaveLength(1);
    expect(await pageText(page)).not.toContain(NEW_PASSWORD);
    expect(await persistedText(page)).not.toContain(NEW_PASSWORD);
    expect(fixture.errors).toEqual([]);
  });
}

test("recovering one's own password answered by a non-contract 403 claiming an unauthenticated commit is an access denial that confirms nothing", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const denied = page.locator('[data-account-refusal="denied"]');
  // `unauthenticated` is released only with 401: the body is not believed. The 403 alone says that authority was lost
  // with the outcome unknown, so it is neither the end of this session nor a confirmed, or saved, recovery.
  ops.override = call => {
    if (call.operation !== "account.recover") return null;
    ops.override = null;
    expect(answerAccountOperation(ops, call)).toMatchObject({ status: 200 });
    return publicError("unauthenticated", 403, "invalid_credential", "reauthenticate", "committed");
  };
  await expect(rows(page)).toHaveCount(20);
  await openHuman(page, SELF_ID);
  await recoverButton(page).click();
  const dialog = providerDialog(page);
  await expect(dialog.locator("[data-provider-self]")).toHaveText(en("accountAdmin.provider.self"));
  await fillRecovery(dialog, NEW_PASSWORD);
  await dialog.getByRole("button", { name: en("accountAdmin.provider.recoverSubmit"), exact: true }).click();
  await expect(denied).toContainText(en("accountAdmin.refusal.denied"));
  await expect(dialog).toHaveCount(0);
  await expect(accountsFocus(page)).toBeFocused();
  // No saved confirmation of any kind: the 403 does not state a committed effect.
  await expect(page.locator("[data-saved-before-loss]")).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  await expect(signInNotice(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: en("account.title") })).toHaveCount(0);
  await expect(page.getByText(en("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
  await expect(page.getByText(en("accountAdmin.provider.selfRecoverUncertain"))).toHaveCount(0);
  // Sent once and committed once. The override asks for the simulated commit through `answerAccountOperation`, which
  // logs that same call a second time, so the one request is counted where it was sent, not in the operation log.
  expect(fixture.requests.filter(request => request.path === "/api/operations/account.recover")).toHaveLength(1);
  expect(new Set(providerCalls(ops, "account.recover").map(call => call.key)).size).toBe(1);
  expect(ops.providerChanges).toEqual([{ operation: "account.recover", accountId: SELF_ID, factors: "preserve", revision: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
  expect(await pageText(page)).not.toContain(NEW_PASSWORD);
  expect(await persistedText(page)).not.toContain(NEW_PASSWORD);
  expect(fixture.errors).toEqual([]);
});

/** Open the recovery of one human account, then send it with its answer lost: the change commits and the dialog cannot tell. */
async function loseRecoveryAnswer(page: Page, ops: AccountOperationsFixture, accountId: string): Promise<Locator> {
  await openHuman(page, accountId);
  await recoverButton(page).click();
  const dialog = providerDialog(page);
  await fillRecovery(dialog, NEW_PASSWORD);
  ops.dropAnswers.add("account.recover");
  await dialog.getByRole("button", { name: en("accountAdmin.provider.recoverSubmit"), exact: true }).click();
  await expect(dialog.getByRole("alert").filter({ hasText: en("accountAdmin.provider.uncertain") })).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true })).toBeVisible();
  expect(ops.providerChanges).toEqual([{ operation: "account.recover", accountId, factors: "preserve", revision: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
  return dialog;
}
const accountReads = (ops: AccountOperationsFixture) => ops.calls.filter(call => call.operation === "account.list" || call.operation === "account.get").length;

for (const branch of ["retry", "cancel"] as const) {
  test(`recovering one's own password: after a lost first answer, a bare lost session on the ${branch === "retry" ? "exact retry" : "re-read Cancel starts"} still says the outcome is unknown`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
    const ops = fixture.accountOperations;
    await expect(rows(page)).toHaveCount(20);
    const dialog = await loseRecoveryAnswer(page, ops, SELF_ID);
    // The commit ended this session at the provider; the browser learns it only from the next answer, a plain 401 without any effect.
    fixture.session = null;
    const reads = accountReads(ops);
    if (branch === "retry") await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
    else await dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
    await expect(page.getByRole("heading", { name: en("account.title") })).toBeVisible();
    // Neither an ordinary expiry nor a success: the first attempt may be what ended the session.
    await expectSignInNotice(page, en("accountAdmin.provider.selfRecoverUncertain"), "caution");
    await expect(page.getByText(en("account.sessionLost"))).toHaveCount(0);
    await expect(page.getByText(en("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    const recovers = providerCalls(ops, "account.recover");
    if (branch === "retry") {
      // The explicit retry resent the exact request under its key, and nothing else was sent.
      expect(recovers).toHaveLength(2);
      expect(recovers[1]!.key).toBe(recovers[0]!.key);
      expect(recovers[1]!.body).toEqual(recovers[0]!.body);
    } else {
      // Cancel only read: no recovery was sent again.
      expect(recovers).toHaveLength(1);
      expect(accountReads(ops)).toBeGreaterThan(reads);
    }
    expect(ops.providerChanges).toHaveLength(1);
    expect(await pageText(page)).not.toContain(NEW_PASSWORD);
    expect(await persistedText(page)).not.toContain(NEW_PASSWORD);
    expect(fixture.errors).toEqual([]);
  });
}

for (const control of ["another account", "a later read"] as const) {
  test(`a lost recovery answer leaves an unrelated lost session neutral: ${control}`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
    const ops = fixture.accountOperations;
    await expect(rows(page)).toHaveCount(20);
    const cancel = (dialog: Locator) => dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
    if (control === "another account") {
      // Another person's recovery cannot end this session: a lost session on the re-read after Cancel is an ordinary expiry.
      const dialog = await loseRecoveryAnswer(page, ops, "user-01");
      fixture.session = null;
      await cancel(dialog);
    } else {
      // One's own recovery whose answer was lost, while the session survives: the re-read after Cancel succeeds and ends that check.
      const dialog = await loseRecoveryAnswer(page, ops, SELF_ID);
      const reads = detailReads(ops, SELF_ID);
      await cancel(dialog);
      await expect(dialog).toHaveCount(0);
      await expect(recoverButton(page)).toBeFocused();
      await expect.poll(() => detailReads(ops, SELF_ID)).toBeGreaterThan(reads);
      // A later expiry, met by an explicit refresh, is not that recovery's.
      fixture.session = null;
      await page.locator("[data-account-administration]").getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
    }
    await expect(page.getByRole("heading", { name: en("account.title") })).toBeVisible();
    await expectSignInNotice(page, en("account.sessionLost"), "neutral");
    await expect(page.getByText(en("accountAdmin.provider.selfRecoverUncertain"))).toHaveCount(0);
    await expect(page.getByText(en("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
    expect(providerCalls(ops, "account.recover")).toHaveLength(1);
    expect(fixture.errors).toEqual([]);
  });
}

// A page kept for Back and Forward is hidden and later shown again as the same document: `persisted` on both events.
const RECOVER_PATH = "/api/operations/account.recover";
const DETAIL_PATH = "/api/operations/account.get";
/**
 * Hide the page and count the requests the page sends while the event is dispatched, its synchronous renders and
 * effects included. Only this page's own `fetch` is counted; the original is restored before the count is returned.
 */
const hidePage = (page: Page) => page.evaluate(() => {
  const original = window.fetch;
  let sent = 0;
  window.fetch = ((...args: Parameters<typeof fetch>) => { sent += 1; return original(...args); }) as typeof fetch;
  try {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
  } finally {
    window.fetch = original;
  }
  return sent;
});
const showPage = (page: Page) => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
const accountsRefresh = (page: Page) => page.locator("[data-account-administration]").getByRole("button", { name: en("accountAdmin.refresh"), exact: true });
const sessionLostAnswer = () => publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null);

for (const moment of ["after its answer was lost", "while it runs"] as const) {
  test(`recovering one's own password: a page hidden ${moment} and restored to a lost session says the outcome is unknown; hiding sends nothing and keeps no password`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
    const ops = fixture.accountOperations;
    try {
      await expect(rows(page)).toHaveCount(20);
      let dialog: Locator;
      if (moment === "after its answer was lost") {
        dialog = await loseRecoveryAnswer(page, ops, SELF_ID);
        // The commit ended this session at the provider; the browser has not learned it yet.
        fixture.session = null;
      } else {
        // The recovery commits, which ends this session at the provider, and its answer is still on the way.
        ops.onRecovered = accountId => { if (accountId === fixture.session?.principal.id) fixture.session = null; };
        ops.override = call => {
          if (call.operation !== "account.recover") return null;
          ops.override = null;
          expect(answerAccountOperation(ops, call)).toMatchObject({ status: 200 });
          return "hold";
        };
        await openHuman(page, SELF_ID);
        await recoverButton(page).click();
        dialog = providerDialog(page);
        await fillRecovery(dialog, NEW_PASSWORD);
        await dialog.getByRole("button", { name: en("accountAdmin.provider.recoverSubmit"), exact: true }).click();
        await expect.poll(() => fixture.requests.filter(request => request.path === RECOVER_PATH).length).toBe(1);
        await expect(field(dialog, "accountAdmin.provider.newPassword")).toBeDisabled();
      }
      const inputs = await holdSecretInputs(dialog, "accountAdmin.provider.newPassword");

      // Hiding closes the dialog, empties both detached inputs, and sends nothing: no read, no retry.
      expect(await hidePage(page)).toBe(0);
      await expect(dialog).toHaveCount(0);
      await expectDetachedEmpty(inputs);
      await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeVisible();
      await expect(signInNotice(page)).toHaveCount(0);
      if (moment === "while it runs") {
        // Hiding abandoned the running attempt: its receipt, arriving now, reaches no one and confirms nothing.
        await fixture.releaseHeld(RECOVER_PATH, { status: 200, json: { accountId: SELF_ID, revision: "f".repeat(32) } });
        await expect(notice(page)).toHaveCount(0);
        await expect(signInNotice(page)).toHaveCount(0);
      }

      // The restored page re-reads; the lost session it meets may be the recovery's own commit.
      await showPage(page);
      await expect(page.getByRole("heading", { name: en("account.title") })).toBeVisible();
      await expectSignInNotice(page, en("accountAdmin.provider.selfRecoverUncertain"), "caution");
      await expect(page.getByText(en("account.sessionLost"))).toHaveCount(0);
      await expect(page.getByText(en("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
      // One recovery was sent and never again. The override in the running case asks for the simulated commit through
      // `answerAccountOperation`, which logs that call a second time, so the request is counted where it was sent.
      expect(fixture.requests.filter(request => request.path === RECOVER_PATH)).toHaveLength(1);
      expect(new Set(providerCalls(ops, "account.recover").map(call => call.key)).size).toBe(1);
      expect(ops.providerChanges).toEqual([{ operation: "account.recover", accountId: SELF_ID, factors: "preserve", revision: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
      expect(await pageText(page)).not.toContain(NEW_PASSWORD);
      expect(await persistedText(page)).not.toContain(NEW_PASSWORD);
      expect(fixture.errors).toEqual([]);
    } finally {
      fixture.holds.clear();
      await fixture.releaseHeld();
    }
  });
}

test("recovering one's own password: the re-read Cancel starts, still running when the page is hidden, hands its unknown outcome to the restored page's re-read", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const detailRequests = () => fixture.requests.filter(request => request.path === DETAIL_PATH).length;
  try {
    await expect(rows(page)).toHaveCount(20);
    const dialog = await loseRecoveryAnswer(page, ops, SELF_ID);
    fixture.session = null;
    for (const path of [LIST_PATH, DETAIL_PATH]) fixture.holds.add(path);
    const before = detailRequests();
    await dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(detailRequests).toBe(before + 1);
    // The dialog is gone: hiding sends nothing, and the held re-read stays unanswered across it.
    expect(await hidePage(page)).toBe(0);
    await showPage(page);
    // The restored page's re-read replaces the held one and answers the same question.
    await expect.poll(detailRequests).toBe(before + 2);
    fixture.holds.clear();
    // The replaced reads were abandoned and cannot be answered; the restored page's reads meet the lost session.
    await fixture.releaseHeld(LIST_PATH, sessionLostAnswer());
    await fixture.releaseHeld(DETAIL_PATH, sessionLostAnswer());
    await expect(page.getByRole("heading", { name: en("account.title") })).toBeVisible();
    await expectSignInNotice(page, en("accountAdmin.provider.selfRecoverUncertain"), "caution");
    await expect(page.getByText(en("account.sessionLost"))).toHaveCount(0);
    await expect(page.getByText(en("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
    expect(providerCalls(ops, "account.recover")).toHaveLength(1);
    expect(await pageText(page)).not.toContain(NEW_PASSWORD);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

for (const control of ["another account", "no attempt", "a surviving session", "a refusal and restart"] as const) {
  test(`a page hidden and restored to a lost session stays neutral after ${control}`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
    const ops = fixture.accountOperations;
    const denied = page.locator('[data-account-refusal="denied"]');
    await expect(rows(page)).toHaveCount(20);
    if (control === "another account") {
      // Another person's recovery cannot end this session, whatever its outcome.
      const dialog = await loseRecoveryAnswer(page, ops, "user-01");
      expect(await hidePage(page)).toBe(0);
      await expect(dialog).toHaveCount(0);
    } else if (control === "no attempt") {
      // One's own recovery typed but never sent: nothing can have ended the session.
      await openHuman(page, SELF_ID);
      await recoverButton(page).click();
      const dialog = providerDialog(page);
      await fillRecovery(dialog, NEW_PASSWORD);
      const inputs = await holdSecretInputs(dialog, "accountAdmin.provider.newPassword");
      expect(await hidePage(page)).toBe(0);
      await expect(dialog).toHaveCount(0);
      await expectDetachedEmpty(inputs);
    } else {
      const dialog = await loseRecoveryAnswer(page, ops, SELF_ID);
      expect(await hidePage(page)).toBe(0);
      await expect(dialog).toHaveCount(0);
      if (control === "a surviving session") {
        // The session survived the recovery: the restored page's re-read succeeds and has used the hint up.
        const reads = detailReads(ops, SELF_ID);
        await showPage(page);
        await expect.poll(() => detailReads(ops, SELF_ID)).toBeGreaterThan(reads);
        // An explicit refresh, still signed in, replaces that re-read; the next hide and restore meets a later expiry.
        const refreshed = detailReads(ops, SELF_ID);
        await accountsRefresh(page).click();
        await expect.poll(() => detailReads(ops, SELF_ID)).toBeGreaterThan(refreshed);
        expect(await hidePage(page)).toBe(0);
      } else {
        // A refusal clears the hint with the rows; the restart proves access again without it.
        ops.mode = "denied";
        await accountsRefresh(page).click();
        await expect(denied).toBeVisible();
        ops.mode = "allowed";
        await denied.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
        await expect(rows(page)).toHaveCount(20);
      }
    }
    fixture.session = null;
    await showPage(page);
    await expect(page.getByRole("heading", { name: en("account.title") })).toBeVisible();
    await expectSignInNotice(page, en("account.sessionLost"), "neutral");
    await expect(page.getByText(en("accountAdmin.provider.selfRecoverUncertain"))).toHaveCount(0);
    await expect(page.getByText(en("accountAdmin.provider.selfRecovered"))).toHaveCount(0);
    expect(providerCalls(ops, "account.recover")).toHaveLength(control === "no attempt" ? 0 : 1);
    expect(await pageText(page)).not.toContain(NEW_PASSWORD);
    expect(fixture.errors).toEqual([]);
  });
}

test("sign-in setup: a lost answer is retried with the same key and exact request only on request; an edit is a new request; a forgotten outcome offers no retry", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(20);
  await openHuman(page, "human-reader");
  const dialog = providerDialog(page);
  const attempt = dialog.getByRole("alert");
  const retrySame = dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true });

  // The enrollment commits and its answer is lost.
  await enrollButton(page).click();
  await fillEnrollment(dialog, { email: "Ada@Example.test", name: "Ada", password: PASSWORD });
  ops.dropAnswers.add("account.enroll");
  await dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true }).click();
  await expect(attempt).toContainText(en("accountAdmin.provider.uncertain"));
  // What a retry sends, without the password.
  await expect(dialog.locator("[data-provider-retry-request]")).toContainText(en("accountAdmin.provider.retryEnroll", { email: "ada@example.test", name: "Ada" }));
  await expect(dialog.locator("[data-provider-retry-request]")).not.toContainText(PASSWORD.trim());
  // A retry is not always a replay: what a first request that never arrived, or an expired result, means here.
  await expect(dialog.locator("[data-provider-retry-effect]")).toHaveText(en("accountAdmin.provider.retryEffect.enroll"));
  await expect(notice(page)).toHaveCount(0);
  expect(ops.providerChanges).toHaveLength(1);
  expect(providerCalls(ops, "account.enroll")).toHaveLength(1);

  // The explicit retry: the same key and body; the retained receipt answers it, so nothing is enrolled twice.
  await retrySame.click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountAdmin.provider.enrolled", { id: "human-reader" }));
  const [first, retry] = providerCalls(ops, "account.enroll");
  expect(retry!.key).toBe(first!.key);
  expect(retry!.body).toEqual(first!.body);
  expect(ops.providerChanges).toHaveLength(1);

  // A recovery whose first delivery is still running: a retry would learn its outcome, but an edit is a new request with a new key.
  await expect(recoverButton(page)).toBeFocused();
  await recoverButton(page).click();
  await fillRecovery(dialog, NEW_PASSWORD);
  ops.inProgressAnswers.add("account.recover");
  const recoverSubmit = dialog.getByRole("button", { name: en("accountAdmin.provider.recoverSubmit"), exact: true });
  await recoverSubmit.click();
  await expect(attempt).toContainText(en("accountAdmin.provider.inProgress"));
  await expect(retrySame).toBeVisible();
  await expect(dialog.locator("[data-provider-retry-request]")).toContainText(en("accountAdmin.provider.retryRecover.preserve"));
  await expect(dialog.locator("[data-provider-retry-effect]")).toHaveText(en("accountAdmin.provider.retryEffect.preserve"));
  await field(dialog, "accountAdmin.provider.newPassword").fill(`${NEW_PASSWORD}!`);
  await expect(dialog.locator("[data-provider-retry-request]")).toHaveCount(0);
  await expect(retrySame).toHaveCount(0);
  await expect(attempt).toHaveCount(0);
  await field(dialog, "accountAdmin.provider.repeat").fill(`${NEW_PASSWORD}!`);
  await recoverSubmit.click();
  await expect(dialog).toHaveCount(0);
  let recovers = providerCalls(ops, "account.recover");
  expect(recovers.map(entry => entry.body.newPassword)).toEqual([NEW_PASSWORD, `${NEW_PASSWORD}!`]);
  expect(recovers[1]!.key).not.toBe(recovers[0]!.key);

  // The controller forgot how an attempt ended: no retry of that request is offered; Cancel takes focus and re-reads the account.
  await recoverButton(page).click();
  await fillRecovery(dialog, NEW_PASSWORD);
  ops.dropAnswers.add("account.recover");
  await recoverSubmit.click();
  await expect(attempt).toContainText(en("accountAdmin.provider.uncertain"));
  ops.override = call => (call.operation === "account.recover" && providerCalls(ops, "account.recover").length === 4
    ? publicError("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown") : null);
  await retrySame.click();
  await expect(attempt).toContainText(en("accountAdmin.provider.previousUnknown"));
  await expect(retrySame).toHaveCount(0);
  await expect(recoverSubmit).toBeDisabled();
  const cancel = dialog.getByRole("button", { name: en("common.cancel"), exact: true });
  await expect(cancel).toBeFocused();
  recovers = providerCalls(ops, "account.recover");
  expect(recovers[3]!.key).toBe(recovers[2]!.key);
  expect(recovers[3]!.body).toEqual(recovers[2]!.body);
  ops.override = null;
  const reads = detailReads(ops, "human-reader");
  await cancel.click();
  await expect(dialog).toHaveCount(0);
  await expect(recoverButton(page)).toBeFocused();
  await expect.poll(() => detailReads(ops, "human-reader")).toBeGreaterThan(reads);
  await expect(notice(page)).toHaveCount(0);
  // Nothing was sent on its own.
  expect(providerCalls(ops, "account.recover")).toHaveLength(4);
  expect(fixture.errors).toEqual([]);
});

test("sign-in setup: a refusal closes the dialog and discards a pending answer, a change refused at release is reported only as saved, and leaving the page drops typed passwords", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const self = ops.accounts.get(SELF_ID)!;
  const denied = page.locator('[data-account-refusal="denied"]');
  const dialog = providerDialog(page);
  const enrollSubmit = dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true });
  const readmit = async () => {
    ops.accounts.set(SELF_ID, self);
    await denied.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    await expect(savedBeforeLoss(page)).toHaveCount(0);
    await openHuman(page, "human-reader");
  };
  try {
    await expect(rows(page)).toHaveCount(20);
    await openHuman(page, "human-reader");

    // A read is pending, then an enrollment is sent and held; the read's refusal closes the dialog and its typed password.
    const lists = () => fixture.requests.filter(request => request.path === LIST_PATH).length;
    const listed = lists();
    fixture.holds.add(LIST_PATH);
    await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
    await expect.poll(lists).toBe(listed + 1);
    ops.override = call => (call.operation === "account.enroll" ? "hold" : null);
    await enrollButton(page).click();
    await fillEnrollment(dialog, { email: "ada@example.test", name: "Ada", password: PASSWORD });
    const sentInputs = await holdSecretInputs(dialog, "accountAdmin.provider.password");
    await enrollSubmit.click();
    await expect.poll(() => providerCalls(ops, "account.enroll").length).toBe(1);
    fixture.holds.delete(LIST_PATH);
    await fixture.releaseHeld(LIST_PATH, forbidden());
    await expect(denied).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expectDetachedEmpty(sentInputs);
    await expect(accountsFocus(page)).toBeFocused();
    expect(await pageText(page)).not.toContain(PASSWORD.trim());

    // Restart and open a new dialog; the enrollment sent before the refusal answers late: it is never applied.
    ops.override = null;
    await denied.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(20);
    await openHuman(page, "human-reader");
    await enrollButton(page).click();
    await expect(field(dialog, "accountAdmin.provider.email")).toHaveValue("");
    await expect(field(dialog, "accountAdmin.provider.password")).toHaveValue("");
    await fixture.releaseHeld(ENROLL_PATH, { status: 200, json: { accountId: "human-reader", revision: "f".repeat(32) } });
    await expect(dialog).toBeVisible();
    await expect(notice(page)).toHaveCount(0);
    expect(ops.providerChanges).toHaveLength(0);

    // The enrollment commits; before its release another administrator takes this account's role: reported only as saved.
    await fillEnrollment(dialog, { email: "ada@example.test", name: "Ada", password: PASSWORD });
    const committedInputs = await holdSecretInputs(dialog, "accountAdmin.provider.password");
    ops.beforeRelease = () => { ops.beforeRelease = null; ops.accounts.set(SELF_ID, { ...self, roles: { ...self.roles, installation: [] } }); };
    await enrollSubmit.click();
    await expect(denied).toContainText(en("accountAdmin.refusal.denied"));
    await expect(savedBeforeLoss(page)).toHaveText(en("accountRoles.savedBeforeLoss"));
    await expect(accountsFocus(page)).toBeFocused();
    await expect(page.getByText("human-reader")).toHaveCount(0);
    await expect(page.getByText("ada@example.test")).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    await expectDetachedEmpty(committedInputs);
    expect(ops.providerChanges.map(change => [change.operation, change.accountId])).toEqual([["account.enroll", "human-reader"]]);
    expect(await pageText(page)).not.toContain(PASSWORD.trim());

    // Leaving the page with typed passwords drops them with the dialog; coming back shows neither.
    await readmit();
    await recoverButton(page).click();
    await fillRecovery(dialog, NEW_PASSWORD);
    // The way back may load a new document, so the inputs cannot be held across it. A listener added after the dialog's
    // own records, as the page is hidden, whether each held input is detached and empty by then: booleans only.
    const leftInputs = await holdSecretInputs(dialog, "accountAdmin.provider.newPassword");
    await page.evaluate(({ key, nodes }) => {
      window.addEventListener("pagehide", () => {
        sessionStorage.setItem(key, JSON.stringify(nodes.map(node => [node!.isConnected, (node as HTMLInputElement).value === ""])));
      }, { once: true });
    }, { key: HIDE_PROBE, nodes: leftInputs });
    const address = page.url();
    await page.goto("about:blank");
    await page.goBack();
    await expect(page).toHaveURL(address);
    expect(await page.evaluate(key => {
      const seen = sessionStorage.getItem(key);
      sessionStorage.removeItem(key);
      return seen;
    }, HIDE_PROBE)).toBe(JSON.stringify([[false, true], [false, true]]));
    await expect(page.getByRole("heading", { name: en("accountAdmin.title"), level: 2 })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(await pageText(page)).not.toContain(NEW_PASSWORD);
    expect(await persistedText(page)).not.toContain(NEW_PASSWORD);
    expect(providerCalls(ops, "account.recover")).toHaveLength(0);
    for (const entry of ops.calls) expect(entry).toMatchObject({ authorization: null, productToken: null });
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("provider passwords stay out of the serialized page while typing, after a reveal, a validation re-render and pagehide, and keep their typed value until dropped", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const secret = PASSWORD.trim();
  /** No secret text in the markup, and no `value` attribute on either password input: only their live values hold it. */
  const expectNoSerializedPassword = async (dialog: Locator, ...inputs: Locator[]) => {
    expect(await pageText(page)).not.toContain(secret);
    expect(await pageText(page)).not.toContain(secret.slice(0, 12));
    for (const input of inputs) expect(await input.getAttribute("value")).toBeNull();
    expect(await dialog.evaluate(element => element.outerHTML)).not.toContain(secret.slice(0, 12));
  };
  await expect(rows(page)).toHaveCount(20);
  await openHuman(page, "human-reader");
  await enrollButton(page).click();
  const dialog = providerDialog(page);
  const password = field(dialog, "accountAdmin.provider.password");
  const repeat = field(dialog, "accountAdmin.provider.repeat");
  const reveal = dialog.getByRole("button", { name: en("accountAdmin.provider.reveal"), exact: true });
  const submit = dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true });
  await field(dialog, "accountAdmin.provider.email").fill("ada@example.test");
  await field(dialog, "accountAdmin.provider.name").fill("Ada");

  // Typing, key by key: every intermediate value stays the input's live value only.
  await password.pressSequentially(PASSWORD.slice(0, 14));
  await expect(password).toHaveValue(PASSWORD.slice(0, 14));
  expect(await pageText(page)).not.toContain(PASSWORD.slice(2, 14));
  await password.pressSequentially(PASSWORD.slice(14));
  await expect(password).toHaveValue(PASSWORD);
  await repeat.pressSequentially(secret);
  await expect(repeat).toHaveValue(secret);
  await expectNoSerializedPassword(dialog, password, repeat);

  // A validation re-render (the surrounding spaces differ) keeps both typed values and still writes neither into the markup.
  await submit.click();
  await expect(dialog.locator('[data-provider-problem="repeat"]')).toHaveText(en("accountAdmin.provider.problem.repeatMismatch"));
  await expect(repeat).toBeFocused();
  await expect(password).toHaveValue(PASSWORD);
  await expect(repeat).toHaveValue(secret);
  await expectNoSerializedPassword(dialog, password, repeat);

  // Revealing changes only the input type: the values stay, and the markup still holds no password.
  await reveal.click();
  await expect(password).toHaveAttribute("type", "text");
  await expect(repeat).toHaveAttribute("type", "text");
  await expect(password).toHaveValue(PASSWORD);
  await expectNoSerializedPassword(dialog, password, repeat);
  await repeat.fill(PASSWORD);
  await expect(dialog.locator("[data-provider-problem]")).toHaveCount(0);
  await expect(repeat).toHaveValue(PASSWORD);
  await expectNoSerializedPassword(dialog, password, repeat);
  await reveal.click();
  await expect(password).toHaveAttribute("type", "password");
  await expect(password).toHaveValue(PASSWORD);
  await expectNoSerializedPassword(dialog, password, repeat);

  // Hiding the page empties the live values before the dialog closes, so no detached node keeps them either.
  const nodes = [await password.elementHandle(), await repeat.elementHandle()];
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
  await expect(dialog).toHaveCount(0);
  for (const node of nodes) expect(await node!.evaluate(element => (element as HTMLInputElement).value)).toBe("");
  await expect(enrollButton(page)).toBeFocused();
  expect(await pageText(page)).not.toContain(secret);
  expect(await persistedText(page)).not.toContain(secret);

  // A new dialog starts empty; closing it with typed passwords, by Cancel or by Escape, empties both detached inputs as well.
  for (const closeDialog of [
    () => dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click(),
    () => page.keyboard.press("Escape"),
  ]) {
    await enrollButton(page).click();
    await expect(password).toHaveValue("");
    await expect(repeat).toHaveValue("");
    await password.fill(PASSWORD);
    await repeat.fill(PASSWORD);
    await expect(repeat).toBeFocused();
    const closed = [await password.elementHandle(), await repeat.elementHandle()];
    await closeDialog();
    await expect(dialog).toHaveCount(0);
    for (const node of closed) {
      expect(await node!.evaluate(element => [element.isConnected, (element as HTMLInputElement).value])).toEqual([false, ""]);
    }
    await expect(enrollButton(page)).toBeFocused();
  }
  expect(await pageText(page)).not.toContain(secret);
  expect(providerCalls(ops, "account.enroll")).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});

test("sign-in setup and recovery keep long values inside the dialog at 320 and 390 px, with UTF-16 limits named in words", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const dialog = providerDialog(page);
  /** Neither the page nor the dialog scrolls sideways, and the dialog stays inside the viewport. */
  const expectContained = async (width: number) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
  };
  // One unbroken address and name, and a password at the limit of 256 UTF-16 code units made of two-unit emoji.
  const email = `${"a".repeat(220)}@${"b".repeat(80)}.example.test`;
  const name = "N".repeat(400);
  const longest = "🔑".repeat(128);
  expect(longest.length).toBe(256);

  await page.setViewportSize({ width: 320, height: 640 });
  await expect(rows(page)).toHaveCount(20);
  await openHuman(page, "human-reader");
  await enrollButton(page).click();
  const password = field(dialog, "accountAdmin.provider.password");
  const repeat = field(dialog, "accountAdmin.provider.repeat");
  await expect(dialog).toContainText(en("accountAdmin.provider.passwordHelp", { min: 12, max: 256 }));
  await field(dialog, "accountAdmin.provider.email").fill(email);
  // One unit over each limit is named as a limit in UTF-16 code units, and nothing is sent.
  await field(dialog, "accountAdmin.provider.name").fill("N".repeat(1025));
  await password.fill(`${longest}x`);
  await repeat.fill(`${longest}x`);
  await dialog.getByRole("button", { name: en("accountAdmin.provider.reveal"), exact: true }).click();
  await dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true }).click();
  await expect(dialog.locator('[data-provider-problem="name"]')).toHaveText(en("accountAdmin.provider.problem.nameLength", { max: 1024 }));
  await expect(dialog.locator('[data-provider-problem="password"]')).toHaveText(en("accountAdmin.provider.problem.passwordLong", { max: 256 }));
  await expectContained(320);
  expect(providerCalls(ops, "account.enroll")).toHaveLength(0);

  // At the limits the request goes; its answer is lost, and the exact request shown for the retry wraps inside the dialog.
  await field(dialog, "accountAdmin.provider.name").fill(name);
  await password.fill(longest);
  await repeat.fill(longest);
  await expect(dialog.locator("[data-provider-problem]")).toHaveCount(0);
  await expect(password).toHaveValue(longest);
  ops.dropAnswers.add("account.enroll");
  await dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.provider.uncertain"));
  await expect(dialog.locator("[data-provider-retry-request]")).toContainText(email);
  await expect(dialog.locator("[data-provider-retry-effect]")).toHaveText(en("accountAdmin.provider.retryEffect.enroll"));
  await expectContained(320);
  expect(await pageText(page)).not.toContain(longest);
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const enrolls = providerCalls(ops, "account.enroll");
  expect(enrolls.map(entry => entry.body)).toEqual([0, 1].map(() => ({ accountId: "human-reader", email, name, password: longest })));
  expect(enrolls[1]!.key).toBe(enrolls[0]!.key);

  // Recovery at 390 px: a long password, revealed, with removal confirmed, and the destructive late-retry effect in words.
  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole("button", { name: en("accountAdmin.back"), exact: true }).click();
  await openHuman(page, "user-01");
  await recoverButton(page).click();
  await field(dialog, "accountAdmin.provider.newPassword").fill(longest);
  await repeat.fill(longest);
  await dialog.getByRole("button", { name: en("accountAdmin.provider.reveal"), exact: true }).click();
  await dialog.getByRole("radio", { name: en("accountAdmin.provider.factors.reset") }).check();
  await field(dialog, "accountAdmin.provider.resetConfirm").fill("user-01");
  // Choosing removal shows its warning as an alert of its own, before anything is sent.
  const removalWarning = dialog.locator("[data-provider-reset]").getByRole("alert");
  await expect(removalWarning).toHaveText(en("accountAdmin.provider.resetWarning"));
  await expect(dialog.getByRole("alert")).toHaveCount(1);
  await expectContained(390);
  ops.dropAnswers.add("account.recover");
  await dialog.getByRole("button", { name: en("accountAdmin.provider.resetSubmit"), exact: true }).click();
  // The unknown outcome is a second alert; the removal warning stays, and nothing else is announced.
  const unknownOutcome = dialog.getByRole("alert").filter({ hasText: en("accountAdmin.provider.uncertain") });
  await expect(unknownOutcome).toHaveCount(1);
  await expect(unknownOutcome).toContainText(en("accountAdmin.provider.uncertain"));
  await expect(unknownOutcome).not.toContainText(en("accountAdmin.provider.resetWarning"));
  await expect(removalWarning).toHaveText(en("accountAdmin.provider.resetWarning"));
  await expect(dialog.getByRole("alert")).toHaveCount(2);
  await expect(dialog.locator("[data-provider-retry-request]")).toContainText(en("accountAdmin.provider.retryRecover.reset"));
  await expect(dialog.locator("[data-provider-retry-effect]")).toHaveText(en("accountAdmin.provider.retryEffect.reset"));
  await expectContained(390);
  expect(await pageText(page)).not.toContain(longest);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(recoverButton(page)).toBeFocused();
  expect(fixture.errors).toEqual([]);
});

test("subject_conflict names sign-in history, a revoked sign-in included, for a setup, and a changed sign-in for a recovery", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const dialog = providerDialog(page);
  // The server keeps every mapping, revoked ones included, and refuses before any effect.
  ops.override = call => (call.operation === "account.enroll" || call.operation === "account.recover"
    ? publicError("conflict", 409, "subject_conflict", "none", "not_started") : null);
  await expect(rows(page)).toHaveCount(20);
  await openHuman(page, "human-reader");
  await enrollButton(page).click();
  await fillEnrollment(dialog, { email: "ada@example.test", name: "Ada", password: PASSWORD });
  await dialog.getByRole("button", { name: en("accountAdmin.provider.enrollSubmit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.provider.error.subjectConflict"));
  await expect(dialog.getByRole("button", { name: en("accountAdmin.retrySame") })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(enrollButton(page)).toBeFocused();

  await openHuman(page, "user-01");
  await recoverButton(page).click();
  await fillRecovery(dialog, NEW_PASSWORD);
  await dialog.getByRole("button", { name: en("accountAdmin.provider.recoverSubmit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.provider.error.subjectChanged"));
  await expect(dialog.getByRole("alert")).not.toContainText(en("accountAdmin.provider.error.subjectConflict"));
  await page.keyboard.press("Escape");
  await expect(recoverButton(page)).toBeFocused();
  ops.override = null;
  expect(ops.providerChanges).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});

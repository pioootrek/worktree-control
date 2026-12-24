import { expect, test, type Page, type Route } from "@playwright/test";

import { translate, type TranslationKey } from "../../src/i18n/messages";
import { mountAccount, type FixtureProject } from "./account-fixture";
import {
  CANONICAL_INSTANT, COORDINATION_SECRET, COORDINATION_STORAGE_KEY, createCoordination, secretPlacement, tabState,
  type CoordinationFixture, type CoordinationLifecycleCall, type CoordinationReadCall, type CoordinationSession,
} from "./coordination-fixture";
import { dashboardFixture, FIXTURE_INSTALLATION_TOKEN, isConfigurationOperation, mountDashboard, type FixtureConfiguration, type FixtureTestRuns } from "./dashboard-fixture";
import { openPreferences } from "./shell-actions";

// Tab coordination bindings of both dashboards (D1c-2), against the static export and the shared
// coordination store of `coordination-fixture`. Every secret is random and bound to the one credential
// that opened it, so a handle the page should not hold is refused rather than silently accepted. Each
// step waits on an observed request, a recorded call or a rendered state, never on a delay.
//
// The installation tabs load from a fully intercepted loopback origin: a secure context, so the page has
// Web Locks and may keep its binding in tab storage. The fixture's default origin is not one; the one test
// that mounts there proves the memory-only binding.

const en = (key: TranslationKey, params?: Record<string, string | number>) => translate("en", key, params);
const BEARER = `Bearer ${FIXTURE_INSTALLATION_TOKEN}`;
const TOKEN_KEY = "worktree-control-token";
const SIGN_IN = "Sign in to Worktree Control";
const OPERATIONS = "/api/operations/";

const card = (page: Page) => page.locator('[data-project-id="web"]');
const storedToken = (page: Page) => page.evaluate(key => sessionStorage.getItem(key), TOKEN_KEY);
const emitChange = (page: Page, kinds: string[], revision: number) => page.evaluate(({ kinds, revision }) => {
  (window as unknown as { fixtureEvents: { emit(type: string, data: unknown): void } }).fixtureEvents.emit(
    "changed", { epoch: "fixture", revision, kinds, projectIds: ["web"], allProjects: false, at: "2026-01-01T12:00:01.000Z" },
  );
}, { kinds, revision });

/** The operations the page requested, in the order it sent them. */
function operationSequence(page: Page): string[] {
  const sequence: string[] = [];
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith(OPERATIONS)) sequence.push(pathname.slice(OPERATIONS.length));
  });
  return sequence;
}

/** Every request a page sends, with its headers and body, to prove a secret never left it. */
function outgoing(page: Page): string[] {
  const sent: string[] = [];
  page.on("request", request => sent.push(JSON.stringify([request.url(), request.headers(), request.postData()])));
  return sent;
}

const lists = (reads: CoordinationReadCall[]) => reads.filter(read => read.operation === "project.list");
const presentation = (read: CoordinationReadCall) => [read.session, read.outcome];
/** The dashboard's reads of a registration's recent runs and of the test queue (D3-7). */
const TEST_READS = ["test_run.history_list", "test_queue.read"];
/**
 * The bootstrap's last requests, its preset discovery (D3-6) and its test reads (D3-7), have reached the store: no read
 * of that bootstrap is still on its way to present the binding a test is about to invalidate.
 */
const discovered = async (configuration: FixtureConfiguration, tests: FixtureTestRuns) => {
  await expect.poll(() => configuration.calls.some(call => call.operation === "test_preset.list")).toBe(true);
  await expect.poll(() => TEST_READS.every(operation => tests.calls.some(call => call.operation === operation))).toBe(true);
};
const opened = (coordination: CoordinationFixture, call: CoordinationLifecycleCall) => coordination.sessions.find(session => session.sessionId === call.sessionId)!;

/** A loopback origin is a secure context for Chromium; every request is still answered by the fixture. */
const SECURE_ORIGIN = "http://localhost";
const mountSecure = (page: Page, data = dashboardFixture(), options: NonNullable<Parameters<typeof mountDashboard>[2]> = {}) =>
  mountDashboard(page, data, { origin: SECURE_ORIGIN, ...options });

/** A binding's entry is written only once its Web Lock is granted, so its placement is awaited rather than sampled. */
const expectKept = (page: Page, secret: string) =>
  expect.poll(async () => (await secretPlacement(page, secret)).holders).toEqual([`session:${COORDINATION_STORAGE_KEY}`]);

/**
 * Every list since a sign-in, a mode change or a new tab presented `secret` and was admitted. A new session's
 * event stream may reconcile once more, so the count is at least one; no list was unbound or presented another handle.
 */
function expectListsBound(reads: CoordinationReadCall[], secret: string) {
  const presented = lists(reads).map(presentation);
  expect(presented.length).toBeGreaterThanOrEqual(1);
  expect(presented).toEqual(Array(presented.length).fill([secret, "bound"]));
}

/** A fresh open as the store saw it: the ordinary credential, no presented handle, exactly `{}`. */
function expectFreshOpen(call: CoordinationLifecycleCall, authorization: string | null) {
  expect([call.authorization, call.productToken, call.session]).toEqual([authorization, null, null]);
  // An open retains its receipt, so a key is allowed; when sent it is the runner's grammar.
  if (call.idempotencyKey !== null) expect(call.idempotencyKey).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
  expect(call.contentType).toMatch(/^application\/json\b/i);
  expect(call.body).toEqual({});
}

/** A renew or close presenting `secret`: the same credential, the singleton header, exactly `{}`, no idempotency key. */
function expectPresented(call: CoordinationLifecycleCall, authorization: string | null, secret: string) {
  expect([call.authorization, call.productToken, call.session, call.idempotencyKey, call.body]).toEqual([authorization, null, secret, null, {}]);
  expect(call.contentType).toMatch(/^application\/json\b/i);
}

test("the browser accepts a fresh open in the controller's grammar, and the store grants a handle to its own credential only", async ({ page }) => {
  const second = `wsi_22222222-2222-4222-8222-222222222222_${"b".repeat(64)}`;
  const { coordination, errors } = await mountSecure(page, dashboardFixture(), { acceptedTokens: [FIXTURE_INSTALLATION_TOKEN, second] });
  await expect(card(page)).toBeVisible();
  const [session] = coordination.sessions;
  expect(session!.secret).toMatch(COORDINATION_SECRET);
  expect(COORDINATION_SECRET.exec(session!.secret)![1]).toBe(session!.sessionId);
  expect(session!.expiresAt).toMatch(CANONICAL_INSTANT);
  expect(session!.identity).toBe(`bearer:${FIXTURE_INSTALLATION_TOKEN}`);

  // Requests the page itself would never send: another accepted bearer with this handle, a joined duplicate
  // header and a malformed one are refused, and only a request without any handle stays an unbound read.
  const refusals = await page.evaluate(async ({ secret, own, other }) => {
    const list = async (authorization: string, presentation?: string) => {
      const headers: Record<string, string> = { Authorization: `Bearer ${authorization}`, "Content-Type": "application/json", Accept: "application/json" };
      if (presentation !== undefined) headers["Coordination-Session"] = presentation;
      const response = await fetch("/api/operations/project.list", { method: "POST", headers, body: JSON.stringify({ limit: 100 }) });
      const body = await response.json() as { error?: { reason?: string } };
      return [response.status, body.error?.reason ?? null];
    };
    return [await list(other, secret), await list(own, `${secret}, ${secret}`), await list(own, secret.toUpperCase()), await list(other)];
  }, { secret: session!.secret, own: FIXTURE_INSTALLATION_TOKEN, other: second });
  expect(refusals).toEqual([
    [401, "invalid_coordination_session"], [401, "invalid_coordination_presentation"], [401, "invalid_coordination_presentation"], [200, null],
  ]);
  expect(coordination.bySecret(session!.secret)?.state).toBe("live");
  expect(errors).toEqual([]);
});

test("a token tab opens one binding after the identity probe, presents it on every list and keeps it under its own key alone", async ({ page }) => {
  const sequence = operationSequence(page);
  const { coordination, operations, errors, configuration, tests } = await mountSecure(page);
  await expect(card(page)).toBeVisible();
  await discovered(configuration, tests);

  // The identity probe first, then the binding, then the first list that presents it.
  expect(sequence.slice(0, 3)).toEqual(["session.describe", "coordination.open", "project.list"]);
  const opens = coordination.lifecycle("coordination.open");
  expect(opens).toHaveLength(1);
  expectFreshOpen(opens[0]!, BEARER);
  expect(opens[0]).toMatchObject({ cookie: null, status: 200, reason: null });
  const { secret } = opened(coordination, opens[0]!);
  const registryReads = coordination.reads.filter(read => !isConfigurationOperation(read.operation) && !TEST_READS.includes(read.operation));
  expect(registryReads.map(read => [read.operation, ...presentation(read)])).toEqual([["session.describe", null, "unbound"], ["project.list", secret, "bound"]]);
  // The registration's configuration reads follow the list under the same binding.
  const configurationReads = coordination.reads.filter(read => isConfigurationOperation(read.operation));
  expect(configurationReads.map(read => [read.operation, ...presentation(read)])).toEqual([["config.read", secret, "bound"], ["test_preset.list", secret, "bound"]]);
  // So do the reads of its recent runs and of the queue, once each; their order is the network's.
  const testReads = coordination.reads.filter(read => TEST_READS.includes(read.operation));
  expect(testReads.map(read => read.operation).sort()).toEqual([...TEST_READS].sort());
  expect(testReads.map(presentation)).toEqual(Array(2).fill([secret, "bound"]));

  // The secret lives in tab storage under the dedicated key, beside the token, and nowhere else.
  await expectKept(page, secret);
  const { state } = await secretPlacement(page, secret);
  expect(Object.keys(state.session).sort()).toEqual([TOKEN_KEY, COORDINATION_STORAGE_KEY].sort());
  expect(Object.keys(state.local)).not.toContain(COORDINATION_STORAGE_KEY);
  expect((await secretPlacement(page, FIXTURE_INSTALLATION_TOKEN)).holders).toEqual([`session:${TOKEN_KEY}`]);

  // Later refreshes reuse the binding: no second open, every list presents the same handle.
  await emitChange(page, ["topology"], 1);
  await expect.poll(() => lists(coordination.reads).length).toBe(2);
  await emitChange(page, ["topology"], 2);
  await expect.poll(() => lists(coordination.reads).length).toBe(3);
  expect(lists(coordination.reads).map(presentation)).toEqual(Array(3).fill([secret, "bound"]));
  expect(coordination.reads.filter(read => read.operation === "session.describe").every(read => read.session === null)).toBe(true);
  expect(coordination.lifecycle("coordination.open")).toHaveLength(1);
  expect(coordination.lifecycle("coordination.close")).toEqual([]);
  // The read log keeps its D3-1e shape: lifecycle calls are not reads.
  expect(operations.map(call => call.operation)).toEqual(["session.describe", "project.list", "session.describe", "project.list", "session.describe", "project.list"]);
  expect(errors).toEqual([]);
});

test("a reload continues the tab's binding with a renewal instead of a new open", async ({ page }) => {
  const { coordination, errors } = await mountSecure(page);
  await expect(card(page)).toBeVisible();
  const { secret, sessionId } = coordination.sessions[0]!;
  // Only a stored entry can be continued: it is written once the lock is held. The reload restores the stored
  // token, not the link's, which would be an explicit sign-in that ends the binding.
  await expectKept(page, secret);
  expect(await page.evaluate(() => location.hash)).toBe("");
  const mark = { reads: coordination.reads.length, calls: coordination.calls.length };

  await page.reload();
  await expect(card(page)).toBeVisible();
  await expect.poll(() => lists(coordination.reads.slice(mark.reads)).length).toBeGreaterThanOrEqual(1);
  const renewals = coordination.calls.slice(mark.calls).filter(call => call.operation === "coordination.renew");
  expect(renewals.length).toBeGreaterThanOrEqual(1);
  expectPresented(renewals[0]!, BEARER, secret);
  expect(renewals[0]).toMatchObject({ status: 200, sessionId });
  expect(coordination.calls.slice(mark.calls).filter(call => call.operation !== "coordination.renew")).toEqual([]);
  expectListsBound(coordination.reads.slice(mark.reads), secret);
  expect(coordination.sessions.map(session => [session.sessionId, session.state])).toEqual([[sessionId, "live"]]);
  await expectKept(page, secret);
  expect(errors).toEqual([]);
});

test("without Web Locks the binding stays in memory, bound across live reads, and a reload opens one of its own", async ({ page }) => {
  // The fixture's default origin is not a secure context, so the page has no Web Locks and stores no binding.
  const { coordination, errors } = await mountDashboard(page);
  await expect(card(page)).toBeVisible();
  expect(await page.evaluate(() => [window.isSecureContext, "locks" in navigator])).toEqual([false, false]);
  const opens = coordination.lifecycle("coordination.open");
  expect(opens).toHaveLength(1);
  expectFreshOpen(opens[0]!, BEARER);
  const first = opened(coordination, opens[0]!);
  expect(lists(coordination.reads).map(presentation)).toEqual([[first.secret, "bound"]]);

  // Later refreshes present the binding held in memory; no new open, and nothing of it in the tab.
  await emitChange(page, ["topology"], 1);
  await expect.poll(() => lists(coordination.reads).length).toBe(2);
  await emitChange(page, ["topology"], 2);
  await expect.poll(() => lists(coordination.reads).length).toBe(3);
  expect(lists(coordination.reads).map(presentation)).toEqual(Array(3).fill([first.secret, "bound"]));
  expect(coordination.calls.map(call => call.operation)).toEqual(["coordination.open"]);
  // A memory-only binding has no keeper, so no entry can appear later either.
  expect((await secretPlacement(page, first.secret)).holders).toEqual([]);
  expect(Object.keys((await tabState(page)).session)).toEqual([TOKEN_KEY]);

  // The reload restores the stored token, not the link's; with nothing to adopt it opens its own binding.
  expect(await page.evaluate(() => location.hash)).toBe("");
  const mark = { reads: coordination.reads.length, calls: coordination.calls.length };
  await page.reload();
  await expect(card(page)).toBeVisible();
  const after = coordination.calls.slice(mark.calls);
  expect(after.map(call => call.operation)).toEqual(["coordination.open"]);
  expectFreshOpen(after[0]!, BEARER);
  const second = opened(coordination, after[0]!);
  expect(second.secret).not.toBe(first.secret);
  expectListsBound(coordination.reads.slice(mark.reads), second.secret);
  // The first binding was neither renewed, presented nor closed: it lives on at the controller until its deadline.
  expect(coordination.reads.slice(mark.reads).some(read => read.session === first.secret)).toBe(false);
  expect(coordination.bySecret(first.secret)?.state).toBe("live");
  for (const secret of [first.secret, second.secret]) expect((await secretPlacement(page, secret)).holders).toEqual([]);
  expect(Object.keys((await tabState(page)).session)).toEqual([TOKEN_KEY]);
  expect(errors).toEqual([]);
});

test("a copied tab discards the inherited handle, opens its own and leaves the original tab's session alive", async ({ page }) => {
  const original = await mountSecure(page);
  await expect(card(page)).toBeVisible();
  const shared = original.coordination;
  const inherited = shared.sessions[0]!;
  // A duplicated tab starts with a copy of the original's tab storage: the token and the binding, once its lock is held.
  await expectKept(page, inherited.secret);
  const copied = (await tabState(page)).session;
  expect(Object.keys(copied)).toContain(COORDINATION_STORAGE_KEY);
  const mark = { reads: shared.reads.length, calls: shared.calls.length };

  const copy = await page.context().newPage();
  const sent = outgoing(copy);
  await copy.addInitScript(entries => { for (const [key, value] of Object.entries(entries)) sessionStorage.setItem(key, value); }, copied);
  const second = await mountSecure(copy, dashboardFixture(), { openWithToken: false, coordination: shared });
  await expect(card(copy)).toBeVisible();

  // The copy opened a session of its own with the same bearer and presented only that one.
  const calls = shared.calls.slice(mark.calls);
  expect(calls.map(call => call.operation)).toEqual(["coordination.open"]);
  expectFreshOpen(calls[0]!, BEARER);
  const own = opened(shared, calls[0]!);
  expect(own.secret).not.toBe(inherited.secret);
  expectListsBound(shared.reads.slice(mark.reads), own.secret);
  // The inherited secret never left the copy, not even to close it, and the copy keeps only its own.
  expect(sent.filter(request => request.includes(inherited.secret))).toEqual([]);
  await expectKept(copy, own.secret);
  expect((await secretPlacement(copy, inherited.secret)).holders).toEqual([]);

  // The original tab's session is untouched and still admits its next list.
  expect(shared.bySecret(inherited.secret)?.state).toBe("live");
  await expectKept(page, inherited.secret);
  const before = shared.reads.length;
  await emitChange(page, ["topology"], 1);
  await expect.poll(() => lists(shared.reads.slice(before)).length).toBe(1);
  expect(lists(shared.reads.slice(before)).map(presentation)).toEqual([[inherited.secret, "bound"]]);
  await expect(card(page)).toBeVisible();
  expect([...original.errors, ...second.errors]).toEqual([]);
});

for (const close of ["answered", "lost"] as const) {
  test(`sign-out discards the handle before a best-effort close (${close}), and the next sign-in opens a new binding`, async ({ page }) => {
    const { coordination, errors } = await mountSecure(page);
    await expect(card(page)).toBeVisible();
    const first = coordination.sessions[0]!;
    // The handle is in tab storage before the sign-out, so its absence below shows it was discarded.
    await expectKept(page, first.secret);
    coordination.holds.add("coordination.close");
    try {
      await openPreferences(page);
      await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
      await expect.poll(() => coordination.lifecycle("coordination.close").length).toBe(1);
      // While the close is in flight the tab already holds nothing to resume.
      expect((await secretPlacement(page, first.secret)).holders).toEqual([]);
      expect(Object.keys((await tabState(page)).session)).not.toContain(COORDINATION_STORAGE_KEY);
      expectPresented(coordination.lifecycle("coordination.close")[0]!, BEARER, first.secret);
    } finally {
      coordination.holds.clear();
      await coordination.releaseHeld("coordination.close", close === "answered" ? "answer" : "abort");
    }
    await expect(page.getByRole("heading", { name: SIGN_IN })).toBeVisible();
    expect(await storedToken(page)).toBeNull();
    expect(first.state).toBe(close === "answered" ? "closed" : "live");
    const signedOut = { reads: coordination.reads.length, calls: coordination.calls.length };

    // The same token signs in again: a new binding, never the discarded one.
    await page.getByLabel("Access token", { exact: true }).fill(FIXTURE_INSTALLATION_TOKEN);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(card(page)).toBeVisible();
    const after = coordination.calls.slice(signedOut.calls);
    expect(after.map(call => call.operation)).toEqual(["coordination.open"]);
    expectFreshOpen(after[0]!, BEARER);
    const next = opened(coordination, after[0]!);
    expect(next.secret).not.toBe(first.secret);
    expectListsBound(coordination.reads.slice(signedOut.reads), next.secret);
    // One best-effort close in all, and the first secret was never presented again.
    expect(coordination.lifecycle("coordination.close")).toHaveLength(1);
    expect([...coordination.calls.slice(signedOut.calls), ...coordination.reads.slice(signedOut.reads)].some(entry => entry.session === first.secret)).toBe(false);
    await expectKept(page, next.secret);
    expect((await secretPlacement(page, first.secret)).holders).toEqual([]);
    expect(errors).toEqual([]);
  });
}

for (const [label, invalidate, reason] of [
  ["expired", (coordination: CoordinationFixture, id: string) => coordination.expire(id), "coordination_session_not_live"],
  ["unknown", (coordination: CoordinationFixture, id: string) => coordination.forget(id), "invalid_coordination_session"],
] as const) {
  test(`an ${label} handle keeps the login, opens one fresh binding and restarts the list from its first page`, async ({ page }) => {
    const { coordination, errors, configuration, tests } = await mountSecure(page);
    await expect(card(page)).toBeVisible();
    await discovered(configuration, tests);
    const stale = coordination.sessions[0]!;
    await expectKept(page, stale.secret);
    const mark = { reads: coordination.reads.length, calls: coordination.calls.length };
    invalidate(coordination, stale.sessionId);

    await emitChange(page, ["topology"], 1);
    await expect.poll(() => lists(coordination.reads.slice(mark.reads)).length).toBe(2);
    await expect(card(page)).toBeVisible();
    // The refused binding is discarded: never renewed; at most a close may still name it.
    const reopened = coordination.calls.slice(mark.calls).filter(call => call.operation !== "coordination.close");
    expect(reopened.map(call => call.operation)).toEqual(["coordination.open"]);
    expect(coordination.lifecycle("coordination.close").every(call => call.session === stale.secret)).toBe(true);
    expectFreshOpen(reopened[0]!, BEARER);
    const fresh = opened(coordination, reopened[0]!);
    // The refused handle was replaced, never dropped for an unbound read, and the list started again at its first page.
    expect(lists(coordination.reads.slice(mark.reads)).map(read => [read.body, ...presentation(read)])).toEqual([
      [{ limit: 100 }, stale.secret, reason], [{ limit: 100 }, fresh.secret, "bound"],
    ]);
    // A coordination refusal is not a lost login.
    await expect(page.getByRole("heading", { name: SIGN_IN })).toHaveCount(0);
    expect(await storedToken(page)).toBe(FIXTURE_INSTALLATION_TOKEN);
    await expectKept(page, fresh.secret);
    expect((await secretPlacement(page, stale.secret)).holders).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("a second stale refusal hides the projects as unavailable without an unbound read, keeps the login, and the next refresh recovers", async ({ page }) => {
  const { coordination, errors } = await mountSecure(page);
  await expect(card(page)).toBeVisible();
  const first = coordination.sessions[0]!;
  await expectKept(page, first.secret);
  const mark = { reads: coordination.reads.length, calls: coordination.calls.length };
  // Every handle a list presents has just expired. The store removes an expired row once a presentation observed it,
  // so each row is copied before it expires.
  const presented: CoordinationSession[] = [];
  coordination.beforeRead = read => {
    const session = read.operation === "project.list" ? coordination.bySecret(read.session) : undefined;
    if (!session) return;
    presented.push({ ...session });
    coordination.expire(session.sessionId);
  };

  await emitChange(page, ["topology"], 1);
  // The read failed as a lost binding, not a lost login: a registry refusal hides the projects as retryably unavailable.
  const failure = page.locator("[data-refresh-failure]");
  await expect(failure).toHaveAttribute("data-refresh-failure", "unavailable");
  await expect(failure).toContainText(en("dashboard.refresh.unavailable"));
  await expect(card(page)).toHaveCount(0);
  const failed = lists(coordination.reads.slice(mark.reads));
  expect(failed.map(read => read.outcome)).toEqual(["coordination_session_not_live", "coordination_session_not_live"]);
  // The tab's handle, then one fresh handle from scratch, and never a list without one.
  const reopened = coordination.calls.slice(mark.calls);
  expect(reopened.map(call => call.operation)).toEqual(["coordination.open"]);
  expectFreshOpen(reopened[0]!, BEARER);
  // The copies name the tab's handle and then exactly the session the reopen created, which the store has since forgotten.
  expect(presented.map(row => [row.sessionId, row.state])).toEqual([[first.sessionId, "live"], [reopened[0]!.sessionId, "live"]]);
  const replacement = presented[1]!;
  expect(replacement.secret).toMatch(COORDINATION_SECRET);
  expect(replacement.secret).not.toBe(first.secret);
  expect([coordination.bySecret(first.secret), coordination.bySecret(replacement.secret)]).toEqual([undefined, undefined]);
  expect(failed.map(read => [read.body, read.session])).toEqual([
    [{ limit: 100 }, first.secret], [{ limit: 100 }, replacement.secret],
  ]);
  await expect(page.getByRole("heading", { name: SIGN_IN })).toHaveCount(0);
  expect(await storedToken(page)).toBe(FIXTURE_INSTALLATION_TOKEN);
  // Neither refused handle stays in the tab.
  expect(Object.keys((await tabState(page)).session)).not.toContain(COORDINATION_STORAGE_KEY);

  coordination.beforeRead = null;
  const retry = { reads: coordination.reads.length, calls: coordination.calls.length };
  await emitChange(page, ["topology"], 2);
  await expect(card(page)).toBeVisible();
  await expect(failure).toHaveCount(0);
  // Exactly one new handle, presented by exactly one list.
  const recovered = coordination.calls.slice(retry.calls);
  expect(recovered.map(call => call.operation)).toEqual(["coordination.open"]);
  expectFreshOpen(recovered[0]!, BEARER);
  const next = opened(coordination, recovered[0]!);
  expect(lists(coordination.reads.slice(retry.reads)).map(presentation)).toEqual([[next.secret, "bound"]]);
  expect(lists(coordination.reads).some(read => read.session === null)).toBe(false);
  await expectKept(page, next.secret);
  await expect(page.getByRole("heading", { name: SIGN_IN })).toHaveCount(0);
  expect(await storedToken(page)).toBe(FIXTURE_INSTALLATION_TOKEN);
  expect(errors).toEqual([]);
});

test("no room for a first binding leaves the unbound project reads working", async ({ page }) => {
  const coordination = createCoordination();
  coordination.capacity = 0;
  const { errors } = await mountSecure(page, dashboardFixture(), { coordination });
  await expect(card(page)).toBeVisible();
  const opens = coordination.lifecycle("coordination.open");
  expect(opens.length).toBeGreaterThanOrEqual(1);
  for (const call of opens) {
    expectFreshOpen(call, BEARER);
    expect([call.status, call.reason]).toEqual([503, "coordination_capacity"]);
  }
  expect(lists(coordination.reads).length).toBeGreaterThanOrEqual(1);
  expect(lists(coordination.reads).map(presentation)).toEqual(Array(lists(coordination.reads).length).fill([null, "unbound"]));
  expect(coordination.sessions).toEqual([]);
  expect(Object.keys((await tabState(page)).session)).toEqual([TOKEN_KEY]);
  expect(errors).toEqual([]);
});

test("a credential lost while a reopen is pending ends the login, and the late handle is never adopted", async ({ page }) => {
  const accepted = [FIXTURE_INSTALLATION_TOKEN];
  const { coordination, errors, configuration, tests } = await mountSecure(page, dashboardFixture(), { acceptedTokens: accepted });
  await expect(card(page)).toBeVisible();
  await discovered(configuration, tests);
  const first = coordination.sessions[0]!;
  await expectKept(page, first.secret);
  // The refresh reads the registry and the aggregate together; the aggregate is held until the token is rotated.
  const aggregate: { route: Route | null; answered: boolean } = { route: null, answered: false };
  await page.route("**/api/dashboard", route => {
    if (aggregate.route !== null || accepted.length === 0) return route.fallback();
    aggregate.route = route;
  });
  coordination.expire(first.sessionId);
  coordination.holds.add("coordination.open");
  let late = "";
  try {
    await emitChange(page, ["topology"], 1);
    // The stale list was refused and its replacement is held at the store, beside the held aggregate.
    await expect.poll(() => coordination.lifecycle("coordination.open").length).toBe(2);
    await expect.poll(() => aggregate.route !== null).toBe(true);
    expect(lists(coordination.reads).at(-1)!.outcome).toBe("coordination_session_not_live");

    // The installation token is rotated meanwhile: the sibling read is refused and ends the login at once.
    accepted.length = 0;
    aggregate.answered = true;
    await aggregate.route!.fallback();
    await expect(page.getByRole("heading", { name: SIGN_IN })).toBeVisible();
    expect(await storedToken(page)).toBeNull();
  } finally {
    if (!aggregate.answered) await aggregate.route?.fallback().catch(() => undefined);
    coordination.holds.clear();
    // The open had committed before the rotation; its answer arrives only now.
    await coordination.releaseHeld("coordination.open", "answer");
    late = coordination.sessions.find(session => session.sessionId === coordination.lifecycle("coordination.open")[1]?.sessionId)?.secret ?? "";
  }
  expect(late).toMatch(COORDINATION_SECRET);

  accepted.push(FIXTURE_INSTALLATION_TOKEN);
  const signedIn = { reads: coordination.reads.length, calls: coordination.calls.length };
  await page.getByLabel("Access token", { exact: true }).fill(FIXTURE_INSTALLATION_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(card(page)).toBeVisible();
  const opens = coordination.calls.slice(signedIn.calls).filter(call => call.operation === "coordination.open");
  expect(opens).toHaveLength(1);
  const next = opened(coordination, opens[0]!);
  expectListsBound(coordination.reads.slice(signedIn.reads), next.secret);
  // A later refresh runs after any reconciliation the new session's stream started: still the one new binding.
  const checkpoint = coordination.reads.length;
  await emitChange(page, ["topology"], 2);
  await expect.poll(() => lists(coordination.reads.slice(checkpoint)).length).toBeGreaterThanOrEqual(1);
  expect(coordination.calls.slice(signedIn.calls).filter(call => call.operation === "coordination.open")).toHaveLength(1);
  expectListsBound(coordination.reads.slice(signedIn.reads), next.secret);
  // Neither the stale nor the late handle was ever presented again or renewed, and the tab keeps neither.
  for (const secret of [first.secret, late]) {
    expect(coordination.reads.slice(signedIn.reads).some(read => read.session === secret)).toBe(false);
    expect(coordination.lifecycle("coordination.renew").some(call => call.session === secret)).toBe(false);
    expect((await secretPlacement(page, secret)).holders).toEqual([]);
  }
  expect(coordination.reads.some(read => read.session === late)).toBe(false);
  await expectKept(page, next.secret);
  expect(errors).toEqual([]);
});

// The account dashboard: the cookie is the only credential, and a binding belongs to one cookie session.

const projectHeading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true, level: 2 });
const refreshProjects = (page: Page) => page.getByRole("button", { name: en("accountProjects.refresh"), exact: true }).first().click();
const requestIndex = (requests: Array<{ path: string }>, path: string) => requests.findIndex(request => request.path === path);

async function signInWithPassword(page: Page) {
  await page.getByLabel("Email address").fill("user@example.com");
  await page.getByLabel("Password", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

test("an account tab binds with the cookie alone after the session probe and presents it on list, status and worktrees", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  const { coordination } = fixture;
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  await expect.poll(() => coordination.reads.filter(read => read.operation === "project.status").length).toBeGreaterThanOrEqual(1);
  const opens = coordination.lifecycle("coordination.open");
  expect(opens).toHaveLength(1);
  expectFreshOpen(opens[0]!, null);
  expect(opens[0]!.status).toBe(200);
  const { secret } = opened(coordination, opens[0]!);
  // The cookie session is proven before the binding opens, and the first list presents it.
  const openIndex = requestIndex(fixture.requests, `${OPERATIONS}coordination.open`);
  expect(requestIndex(fixture.requests, "/api/auth/get-session")).toBeLessThan(openIndex);
  expect(openIndex).toBeLessThan(requestIndex(fixture.requests, `${OPERATIONS}project.list`));

  await page.getByRole("button", { name: en("accountProjects.loadWorktrees"), exact: true }).click();
  await expect.poll(() => coordination.reads.filter(read => read.operation === "project.worktrees").length).toBe(1);
  for (const read of coordination.reads) {
    // A fresh session description may present the binding to check the cookie's actor; the project reads must.
    if (read.operation === "session.describe") expect([[null, "unbound"], [secret, "bound"]]).toContainEqual(presentation(read));
    else expect([read.operation, ...presentation(read)]).toEqual([read.operation, secret, "bound"]);
  }
  expect(coordination.calls.filter(call => call.operation !== "coordination.renew")).toHaveLength(1);
  for (const call of coordination.lifecycle("coordination.renew")) expectPresented(call, null, secret);
  expect(fixture.requests.every(request => request.authorization === null)).toBe(true);
  const { state, holders } = await secretPlacement(page, secret);
  expect([Object.keys(state.local), Object.keys(state.session), holders]).toEqual([[], [COORDINATION_STORAGE_KEY], [`session:${COORDINATION_STORAGE_KEY}`]]);
  expect(fixture.errors).toEqual([]);
});

test("an account reload renews the same binding, and a copied account tab opens its own under the same cookie", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  const shared = fixture.coordination;
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  const { secret, sessionId } = shared.sessions[0]!;

  let mark = { reads: shared.reads.length, calls: shared.calls.length };
  await page.reload();
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  await expect.poll(() => lists(shared.reads.slice(mark.reads)).length).toBeGreaterThanOrEqual(1);
  const renewals = shared.calls.slice(mark.calls);
  expect(renewals.length).toBeGreaterThanOrEqual(1);
  for (const call of renewals) {
    expect(call.operation).toBe("coordination.renew");
    expectPresented(call, null, secret);
    expect(call).toMatchObject({ status: 200, sessionId });
  }
  expect(lists(shared.reads.slice(mark.reads)).every(read => read.session === secret && read.outcome === "bound")).toBe(true);

  const copied = (await tabState(page)).session;
  mark = { reads: shared.reads.length, calls: shared.calls.length };
  const copy = await page.context().newPage();
  const sent = outgoing(copy);
  await copy.addInitScript(entries => { for (const [key, value] of Object.entries(entries)) sessionStorage.setItem(key, value); }, copied);
  const second = await mountAccount(copy, { session: fixture.session, coordination: shared });
  await expect(projectHeading(copy, "Fixture Web")).toBeVisible();
  const calls = shared.calls.slice(mark.calls);
  expect(calls.map(call => call.operation)).toEqual(["coordination.open"]);
  expectFreshOpen(calls[0]!, null);
  const own = opened(shared, calls[0]!);
  // Same cookie, so the same identity: only the tab's ownership tells the two bindings apart.
  expect(own.identity).toBe(shared.sessions.find(session => session.sessionId === sessionId)!.identity);
  expect(lists(shared.reads.slice(mark.reads)).map(presentation)).toEqual([[own.secret, "bound"]]);
  expect(sent.filter(request => request.includes(secret))).toEqual([]);
  expect((await secretPlacement(copy, secret)).holders).toEqual([]);
  expect(shared.bySecret(secret)?.state).toBe("live");
  expect([...fixture.errors, ...second.errors]).toEqual([]);
});

test("an account handle refused on the second page restarts the list from the first page with one fresh binding", async ({ page }) => {
  const id = (index: number) => `p-${String(index).padStart(3, "0")}`;
  const projects: FixtureProject[] = Array.from({ length: 101 }, (_, index) => ({ projectId: id(index), name: `Project ${id(index)}`, status: "active", registrations: [] }));
  const fixture = await mountAccount(page, { preAuthenticated: true, projects });
  const { coordination } = fixture;
  await expect(projectHeading(page, `Project ${id(0)}`)).toBeVisible();
  await expect.poll(() => lists(coordination.reads).length).toBe(2);
  const stale = coordination.sessions[0]!;
  const mark = { reads: coordination.reads.length, calls: coordination.calls.length };
  // The handle expires between the two pages of the refresh.
  let expired = false;
  coordination.beforeRead = read => {
    if (expired || read.operation !== "project.list" || (read.body as { cursor?: unknown }).cursor === undefined) return;
    expired = true;
    coordination.expire(stale.sessionId);
  };

  await refreshProjects(page);
  await expect.poll(() => lists(coordination.reads.slice(mark.reads)).length).toBe(4);
  const reopened = coordination.calls.slice(mark.calls).filter(call => call.operation === "coordination.open");
  expect(reopened).toHaveLength(1);
  expectFreshOpen(reopened[0]!, null);
  const fresh = opened(coordination, reopened[0]!);
  expect(lists(coordination.reads.slice(mark.reads)).map(read => [read.body, ...presentation(read)])).toEqual([
    [{ limit: 100 }, stale.secret, "bound"],
    [{ limit: 100, cursor: `p:${id(99)}` }, stale.secret, "coordination_session_not_live"],
    [{ limit: 100 }, fresh.secret, "bound"],
    [{ limit: 100, cursor: `p:${id(99)}` }, fresh.secret, "bound"],
  ]);
  await expect(page.getByLabel(en("account.projects"), { exact: true }).locator("option")).toHaveCount(101);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  expect((await secretPlacement(page, fresh.secret)).holders).toEqual([`session:${COORDINATION_STORAGE_KEY}`]);
  expect(fixture.errors).toEqual([]);
});

test("a second account refusal shows the list failure, keeps the login and never reads unbound", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  const { coordination } = fixture;
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  const mark = { reads: coordination.reads.length, calls: coordination.calls.length };
  coordination.beforeRead = read => {
    const session = read.operation === "project.list" ? coordination.bySecret(read.session) : undefined;
    if (session) coordination.expire(session.sessionId);
  };

  await refreshProjects(page);
  // A lost binding is a retryable failure; the last projects stay beside it.
  await expect(page.getByText(`${en("accountProjects.listFailed")} ${en("account.unavailable")} ${en("accountProjects.stale")}`)).toBeVisible();
  const failed = lists(coordination.reads.slice(mark.reads));
  expect(failed.map(read => read.outcome)).toEqual(["coordination_session_not_live", "coordination_session_not_live"]);
  expect(failed.every(read => read.session !== null && JSON.stringify(read.body) === JSON.stringify({ limit: 100 }))).toBe(true);
  expect(coordination.calls.slice(mark.calls).filter(call => call.operation !== "coordination.close").map(call => call.operation)).toEqual(["coordination.open"]);
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  expect(fixture.errors).toEqual([]);
});

const PROJECT_READ_PATHS = ["session.describe", "project.list", "project.status", "project.worktrees"].map(operation => `${OPERATIONS}${operation}`);

test("an account tab without room for a binding fails its project reads closed: nothing is read unbound and the login stays", async ({ page }) => {
  const coordination = createCoordination();
  coordination.capacity = 0;
  const fixture = await mountAccount(page, { preAuthenticated: true, coordination });
  // A retryable failure of the list, not a lost login.
  await expect(page.getByText(`${en("accountProjects.listFailed")} ${en("account.unavailable")}`)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expect(projectHeading(page, "Fixture Web")).toHaveCount(0);

  const opens = coordination.lifecycle("coordination.open");
  expect(opens.length).toBeGreaterThanOrEqual(1);
  for (const call of opens) {
    expectFreshOpen(call, null);
    expect([call.status, call.reason]).toEqual([503, "coordination_capacity"]);
  }
  // No project read and no session description reached the host, so no project data was released unbound.
  expect(coordination.reads).toEqual([]);
  expect(fixture.requests.filter(request => PROJECT_READ_PATHS.includes(request.path))).toEqual([]);
  expect(coordination.sessions).toEqual([]);
  expect(Object.keys((await tabState(page)).session)).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("an account tab whose binding expires while capacity is exhausted keeps the login and never reads unbound", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  const { coordination } = fixture;
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  await expect.poll(() => coordination.reads.filter(read => read.operation === "project.status").length).toBeGreaterThanOrEqual(1);
  const first = coordination.sessions[0]!;
  const mark = { reads: coordination.reads.length, calls: coordination.calls.length };
  coordination.expire(first.sessionId);
  coordination.capacity = 0;

  await refreshProjects(page);
  await expect(page.getByText(`${en("accountProjects.listFailed")} ${en("account.unavailable")} ${en("accountProjects.stale")}`)).toBeVisible();
  // The refused handle was replaced by one refused open; nothing was then read without a binding.
  const reopened = coordination.calls.slice(mark.calls).filter(call => call.operation === "coordination.open");
  expect(reopened.length).toBeGreaterThanOrEqual(1);
  for (const call of reopened) {
    expectFreshOpen(call, null);
    expect([call.status, call.reason]).toEqual([503, "coordination_capacity"]);
  }
  // The concurrent status read may observe the expiry first, after which the store no longer knows the handle.
  const refused = lists(coordination.reads.slice(mark.reads));
  expect(refused.map(read => read.session)).toEqual([first.secret]);
  expect(["coordination_session_not_live", "invalid_coordination_session"]).toContain(refused[0]!.outcome);
  expect(coordination.reads.every(read => read.session !== null)).toBe(true);
  // The last projects stay with the failure, and the login is untouched.
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  expect(coordination.lifecycle("coordination.close")).toEqual([]);
  expect((await secretPlacement(page, first.secret)).holders).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("account sign-out discards the handle and closes it with the cookie before signing out; the next cookie opens a new binding", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  const { coordination } = fixture;
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  const first = coordination.sessions[0]!;
  coordination.holds.add("coordination.close");
  try {
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect.poll(() => coordination.lifecycle("coordination.close").length).toBe(1);
    expect((await secretPlacement(page, first.secret)).holders).toEqual([]);
    expectPresented(coordination.lifecycle("coordination.close")[0]!, null, first.secret);
  } finally {
    coordination.holds.clear();
    await coordination.releaseHeld("coordination.close", "answer");
  }
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  expect(first.state).toBe("closed");
  // The close still had the cookie: it reached the controller before the sign-out request.
  const closeIndex = requestIndex(fixture.requests, `${OPERATIONS}coordination.close`);
  expect(closeIndex).toBeGreaterThanOrEqual(0);
  expect(closeIndex).toBeLessThan(requestIndex(fixture.requests, "/api/auth/sign-out"));
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);

  const signedOut = { reads: coordination.reads.length, calls: coordination.calls.length };
  await signInWithPassword(page);
  await expect(projectHeading(page, "Fixture Web")).toBeVisible();
  const opens = coordination.calls.slice(signedOut.calls).filter(call => call.operation === "coordination.open");
  expect(opens).toHaveLength(1);
  const next = opened(coordination, opens[0]!);
  // A new cookie session is a new credential identity; the old handle was never presented under it.
  expect(next.identity).not.toBe(first.identity);
  expect(coordination.reads.slice(signedOut.reads).every(read => read.session !== first.secret)).toBe(true);
  expect(coordination.calls.slice(signedOut.calls).every(call => call.session !== first.secret)).toBe(true);
  expect(lists(coordination.reads.slice(signedOut.reads)).map(presentation)).toEqual([[next.secret, "bound"]]);
  expect((await secretPlacement(page, next.secret)).holders).toEqual([`session:${COORDINATION_STORAGE_KEY}`]);
  expect(fixture.errors).toEqual([]);
});

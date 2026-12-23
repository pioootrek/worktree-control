import { expect, test, type Page, type Route } from "@playwright/test";
import { COORDINATION_STORAGE_KEY, isCoordinationOperation, secretPlacement } from "./coordination-fixture";
import {
  dashboardFixture, FIXTURE_INSTALLATION_TOKEN as INSTALLATION_TOKEN, installationSessionDescription, isConfigurationOperation, mountDashboard, releasedDashboard,
  type FixtureDashboard,
} from "./dashboard-fixture";
import { answerOnce, createKnowledgeOperations, knowledgeRefusal, knowledgeRegistryProject, mountKnowledgeDashboard, type KnowledgeOperationsFixture } from "./knowledge-operations-fixture";
import { openPreferences } from "./shell-actions";
import { historyPage } from "./test-run-fixture";
import { translate, type TranslationKey } from "../../src/i18n/messages";

// Knowledge runs on the dashboard session (D3-2b): it describes the session as the shell does, discovers its projects
// in the registry (`project.list`, `project.status`) and reads its content on `/api/operations/knowledge.*`. Its
// discovery reads are the shell's operations, so a test refuses one of them only once, right before Knowledge reads.

/** An empty backlog for the one shared Knowledge project; any other content read is a fixture violation. */
function sharedKnowledge(): KnowledgeOperationsFixture {
  const knowledge = createKnowledgeOperations();
  knowledge.handle(({ name }) => name === "tasks"
    ? { result: { items: [], nextOffset: null, total: 0, counts: { active: 0, now: 0, next: 0, blocked: 0, done: 0, all: 0 } } }
    : undefined);
  return knowledge;
}
const sharedRegistry = () => ({ projects: [knowledgeRegistryProject("shared", "Shared knowledge")] });

test("signs in with the installation token once for the dashboard and knowledge", async ({ page }) => {
  const f = await mountKnowledgeDashboard(page, dashboardFixture(), { accessToken: INSTALLATION_TOKEN, openWithToken: false, registry: sharedRegistry() }, sharedKnowledge());
  const retired: string[] = [];
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/identity") retired.push(request.url()); });

  await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toBeVisible();
  await page.getByLabel("Access token", { exact: true }).fill(`${INSTALLATION_TOKEN.slice(0, -1)}b`);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("The token is invalid or has been rotated.", { exact: false })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();

  const signedIn = f.operations.length;
  await page.getByLabel("Access token", { exact: true }).fill(INSTALLATION_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Fixture Web").first()).toBeVisible();
  const shellDescribes = f.operations.slice(signedIn).filter(call => call.operation === "session.describe").length;

  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue("shared");
  await expect(page.getByRole("button", { name: "Sign in to knowledge", exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Knowledge credential", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign out of knowledge" })).toHaveCount(0);
  // Knowledge described the same session with the same bearer, and no cookie or product header, beside the shell's own reads.
  const describes = f.operations.slice(signedIn).filter(call => call.operation === "session.describe");
  expect(describes.length).toBeGreaterThan(shellDescribes);
  expect(describes.every(call => call.authorization === `Bearer ${INSTALLATION_TOKEN}` && call.cookie === null && call.productToken === null)).toBe(true);
  // Its content went to the operations surface with the same bearer and the tab's binding; nothing used the legacy route.
  expect(f.knowledge.calls.map(call => call.name)).toContain("tasks");
  expect(f.knowledge.calls.every(call => call.authorization === `Bearer ${INSTALLATION_TOKEN}` && call.cookie === null && call.productToken === null && call.coordination !== null)).toBe(true);
  expect(f.knowledge.calls.find(call => call.name === "tasks")!.input).toMatchObject({ projectId: "shared" });
  expect(f.knowledge.legacy).toEqual([]);
  expect(retired).toEqual([]);

  await openPreferences(page);
  await expect(page.getByRole("menuitem", { name: "Disconnect Knowledge access" })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toBeVisible();
  expect(await page.evaluate(() => [sessionStorage.getItem("worktree-control-token"), sessionStorage.getItem("worktree-control-knowledge-token")])).toEqual([null, null]);
  expect(f.errors).toEqual([]);
});

test("open mode needs no sign-in and shows that authentication is off", async ({ page }) => {
  const data = dashboardFixture();
  data.authentication = { mode: "open", listen: "0.0.0.0:47831" };
  const f = await mountKnowledgeDashboard(page, data, { openMode: true, openWithToken: false, registry: sharedRegistry() }, sharedKnowledge());

  await expect(page.getByText("Open mode — no authentication (0.0.0.0:47831)")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toHaveCount(0);
  await openPreferences(page);
  await expect(page.getByRole("menuitem", { name: "Sign out", exact: true })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Disconnect Knowledge access" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue("shared");
  // In open mode every description, the shell's and Knowledge's, is read with no credential at all.
  const describes = f.operations.filter(call => call.operation === "session.describe");
  expect(describes.length).toBeGreaterThanOrEqual(2);
  expect(describes.every(call => call.authorization === null && call.cookie === null && call.productToken === null)).toBe(true);
  expect(f.knowledge.calls.length).toBeGreaterThan(0);
  expect(f.knowledge.calls.every(call => call.authorization === null && call.cookie === null && call.productToken === null && call.coordination !== null)).toBe(true);
  // A 401 of Knowledge's discovery reports a lost login; the dashboard's new bootstrap finds the open session still there.
  const before = describes.length;
  const refusal = answerOnce(f.knowledge, "project.list", knowledgeRefusal.unauthenticated("credential_required"));
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText("Could not access Knowledge in the current open session.", { exact: false })).toBeVisible();
  expect(refusal.consumed()).toBe(true);
  await expect.poll(() => f.operations.filter(call => call.operation === "session.describe").length).toBeGreaterThanOrEqual(before + 2);
  await expect(page.getByText("Open mode — no authentication (0.0.0.0:47831)")).toBeVisible();
  await expect(page.getByLabel("Knowledge credential", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue("shared");
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
  expect(f.errors).toEqual([]);
});

test("rejected shared Knowledge access keeps the Worktree Control session and offers retry", async ({ page }) => {
  const f = await mountKnowledgeDashboard(page, dashboardFixture(), { accessToken: INSTALLATION_TOKEN, openWithToken: false, registry: sharedRegistry() }, sharedKnowledge());
  await page.getByLabel("Access token", { exact: true }).fill(INSTALLATION_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Fixture Web").first()).toBeVisible();
  // The shell has read the registry; Knowledge's own discovery read is refused once.
  const refusal = answerOnce(f.knowledge, "project.list", knowledgeRefusal.forbidden());
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await expect(page.getByText("Knowledge rejected the current Worktree Control session.", { exact: false })).toBeVisible();
  expect(refusal.consumed()).toBe(true);
  await expect(page.getByLabel("Knowledge credential", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBe(INSTALLATION_TOKEN);
  await openPreferences(page);
  await expect(page.getByRole("menuitem", { name: "Sign out", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Disconnect Knowledge access" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue("shared");
  expect(f.errors).toEqual([]);
});

// One credential refusal of the two parallel bootstrap reads ends the session at once (#45). The
// registry and the aggregate are read together; the session ends on the refusal of either one
// without waiting for the other, which the test holds, and what the held read returns afterwards
// reaches neither the next session nor the screen. A refusal that arrives after an ordinary
// failure of the other read still ends the session, and the failure leaves nothing behind. Each
// hold is answered in `finally`, and every step waits on an observed request, an observed state
// of the page or a rendered state, never on a delay.

const SECOND_TOKEN = `wsi_22222222-2222-4222-8222-222222222222_${"b".repeat(64)}`;
/** The dashboard's in-memory open-mode marker: its event stream and aggregate carry it, its operations never do. */
const OPEN_MARKER = "open-mode";
const SIGN_IN = "Sign in to Worktree Control";
const unauthenticated = (reason: string) => ({ status: 401, json: { error: { category: "unauthenticated", status: 401, reason, retry: "reauthenticate", effect: null } } });
/** An ordinary, retryable registry failure as the controller releases it. */
const registryUnavailable = () => ({ status: 503, json: { error: { category: "unavailable", status: 503, reason: "temporarily_unavailable", retry: "retry", effect: null } } });
/** An ordinary aggregate failure; its message is never shown. */
const AGGREGATE_FAILURE = "Fixture dashboard unavailable";
const emitChange = (page: Page, kinds: string[], revision: number) => page.evaluate(({ kinds, revision }) => {
  (window as unknown as { fixtureEvents: { emit(type: string, data: unknown): void } }).fixtureEvents.emit(
    "changed", { epoch: "fixture", revision, kinds, projectIds: ["web"], allProjects: false, at: "2026-01-01T12:00:01.000Z" },
  );
}, { kinds, revision });
const storedToken = (page: Page) => page.evaluate(() => sessionStorage.getItem("worktree-control-token"));
const activeStreams = (page: Page) => page.evaluate(() => (window as unknown as { fixtureEvents: { active: number } }).fixtureEvents.active);

/** The default fixture's one parentless registration as `project.list` releases it to full authority. */
const registryAnswer = (name: string) => ({
  items: [{ projectId: null, name, status: null, registrations: [{ registrationId: "web", name, port: 3000, phase: "stopped", worktreePath: "/fixture/web", claim: "none", mappingVersion: 1 }], registrationsTruncated: false }],
  nextCursor: null,
});
/** The description of an open installation (the default fixture has no Knowledge project). */
const openDescription = () => installationSessionDescription("open", []);
/** An aggregate of the ended token session, distinguishable on screen from every answer of the current one, as released. */
const staleAggregate = () => {
  const stale = dashboardFixture();
  stale.projects[0].project.name = "Stale Web";
  stale.authentication = { mode: "token", listen: "127.0.0.1:47831" };
  return releasedDashboard(stale);
};

/**
 * One request the test holds: `present` settles once it is held; `release` answers it once, waits
 * until the browser received the whole answer, records its `status`, and resolves whether the
 * answer was sent. With `"headers"` it waits for the status and headers only, for an answer whose
 * body the page cancels unread: the browser never finishes such a body.
 */
function hold() {
  let signal!: () => void;
  const state = {
    route: null as Route | null,
    taken: false,
    status: null as number | null,
    present: new Promise<void>(resolve => { signal = resolve; }),
    capture(route: Route) { state.taken = true; state.route = route; signal(); },
    async release(answer: (route: Route) => Promise<void>, until: "body" | "headers" = "body"): Promise<boolean> {
      const route = state.route;
      if (!route) return false;
      state.route = null;
      // Settles with the status and headers received, or with null at once when the request was aborted first.
      const received = route.request().response();
      // With "body", settles only once the whole answer was received as well.
      const delivered = until === "body" ? received.then(response => response?.finished()) : received;
      // Only the cleanup in `finally` may meet an aborted request; the tests check the result.
      const sent = await answer(route).then(() => true, () => false);
      await delivered;
      state.status = (await received)?.status() ?? null;
      return sent;
    },
  };
  return state;
}

/** One bootstrap read the fetch probe watches: its path and the credential header that identifies it. */
interface ProbeTarget { path: string; header: string; value: string; ignoreAbort: boolean }
/** What the probe observed of its read, from the page's side of `fetch`. */
interface ProbeState { matched: boolean; callerAborted: boolean; status: number | null; consumed: boolean }
const REGISTRY_READ = { path: "/api/operations/project.list", header: "Authorization", value: `Bearer ${INSTALLATION_TOKEN}` };
const AGGREGATE_READ = { path: "/api/dashboard", header: "X-Worktree-Control-Token", value: INSTALLATION_TOKEN };

/**
 * A test-only wrapper of the page's `fetch`, installed before the fixture mounts. Every request
 * passes through unchanged except the first one that matches the armed target. For that one it
 * records whether the caller aborted it and hands the caller the complete answer (status,
 * headers and body, buffered first), marking `consumed` once the caller has read the body to its
 * end. With `ignoreAbort` the network request does not carry the caller's signal, so the held
 * answer really reaches the page after the session that sent it ended, as a fetch that lost the
 * race with its abort would; the page's own checks are what must then discard it. The fixture
 * wraps `fetch` for its event stream only, so the two wrappers compose in either order.
 */
async function installFetchProbe(page: Page) {
  await page.addInitScript(() => {
    const previous = window.fetch.bind(window);
    const probe = { armed: null as ProbeTarget | null, matched: false, callerAborted: false, status: null as number | null, consumed: false };
    Object.assign(window, { fetchProbe: probe });
    window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const armed = probe.armed;
      if (!armed || probe.matched || typeof input !== "string") return previous(input, init);
      if (new URL(input, window.location.href).pathname !== armed.path || new Headers(init?.headers).get(armed.header) !== armed.value) return previous(input, init);
      probe.matched = true;
      init?.signal?.addEventListener("abort", () => { probe.callerAborted = true; }, { once: true });
      const response = await previous(input, armed.ignoreAbort ? { ...init, signal: null } : init);
      const bytes = new Uint8Array(await response.arrayBuffer());
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) { sent = true; controller.enqueue(bytes); return; }
          controller.close();
          probe.consumed = true;
        },
      }, { highWaterMark: 0 });
      probe.status = response.status;
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    }) as typeof fetch;
  });
}
const armProbe = (page: Page, target: ProbeTarget) => page.evaluate((target) => {
  Object.assign((window as unknown as { fetchProbe: object }).fetchProbe, { armed: target, matched: false, callerAborted: false, status: null, consumed: false });
}, target);
const probeState = (page: Page) => page.evaluate((): ProbeState => {
  const { matched, callerAborted, status, consumed } = (window as unknown as { fetchProbe: ProbeState }).fetchProbe;
  return { matched, callerAborted, status, consumed };
});

/** The refused session is gone: sign-in, no token, no stream, and nothing of its projects or failures on screen. */
async function expectEndedSession(page: Page) {
  await expect(page.getByRole("heading", { name: SIGN_IN })).toBeVisible();
  await expect(page.getByText("The token is invalid or has been rotated.", { exact: false })).toBeVisible();
  await expect(page.locator('[data-project-id="web"]')).toHaveCount(0);
  await expect(page.getByText("Fixture Web")).toHaveCount(0);
  await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
  expect(await storedToken(page)).toBeNull();
  await expect.poll(() => activeStreams(page)).toBe(0);
}

/**
 * A live update sent after the held answer arrived. React applies one state's queued updates in
 * order, so once the update is on screen, anything the stale answer changed or cleared is too.
 */
async function applyLiveUpdate(page: Page, data: FixtureDashboard, revision: number) {
  const card = page.locator('[data-project-id="web"]');
  data.projects[0].runtime = { ...data.projects[0].runtime, phase: "failed", worktreePath: "/fixture/web", error: "fixture failure" };
  await expect(card.getByText("Failed", { exact: true })).toHaveCount(0);
  await emitChange(page, ["runtime"], revision);
  await expect(card.getByText("Failed", { exact: true })).toHaveCount(1);
  await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
  await expect(page.getByText("Stale Web")).toHaveCount(0);
  await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: SIGN_IN })).toHaveCount(0);
}

test("a registry refusal ends the session while the parallel aggregate read is still held", async ({ page }) => {
  await installFetchProbe(page);
  const data = dashboardFixture();
  const f = await mountDashboard(page, data, { acceptedTokens: [INSTALLATION_TOKEN, SECOND_TOKEN] });
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  const aggregate = hold();
  try {
    await armProbe(page, { ...AGGREGATE_READ, ignoreAbort: true });
    await page.route("**/api/dashboard", route => {
      if (!aggregate.taken && route.request().headers()["x-worktree-control-token"] === INSTALLATION_TOKEN) return aggregate.capture(route);
      return route.fallback();
    });
    await page.route("**/api/operations/project.list", async route => {
      if (route.request().headers().authorization !== `Bearer ${INSTALLATION_TOKEN}`) return route.fallback();
      // Refused only once the sibling aggregate request is present and held.
      await aggregate.present;
      return route.fulfill(unauthenticated("invalid_credential")).catch(() => undefined);
    });
    await emitChange(page, ["topology"], 1);
    await aggregate.present;

    // Before the held aggregate is answered: the card, the stored token and the session's stream are gone.
    await expect(page.getByRole("heading", { name: SIGN_IN })).toBeVisible();
    await expect(page.getByText("The token is invalid or has been rotated.", { exact: false })).toBeVisible();
    await expect(card).toHaveCount(0);
    expect(await storedToken(page)).toBeNull();
    await expect.poll(() => activeStreams(page)).toBe(0);
    // The page aborted the held read when the session ended; the probe kept its network request open.
    await expect.poll(() => probeState(page)).toEqual({ matched: true, callerAborted: true, status: null, consumed: false });

    await page.getByLabel("Access token", { exact: true }).fill(SECOND_TOKEN);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
    await expect.poll(() => activeStreams(page)).toBe(1);

    // The ended session's aggregate arrives late and the page reads all of it; it neither replaces nor clears the new session's data.
    expect(await aggregate.release(route => route.fulfill({ json: staleAggregate() }))).toBe(true);
    await expect.poll(() => probeState(page)).toEqual({ matched: true, callerAborted: true, status: 200, consumed: true });
    await applyLiveUpdate(page, data, 2);
    expect(await storedToken(page)).toBe(SECOND_TOKEN);
    expect(await activeStreams(page)).toBe(1);
  } finally {
    await aggregate.release(route => route.fulfill({ json: staleAggregate() }));
  }
  expect(f.errors).toEqual([]);
});

test("an aggregate refusal ends the session while the parallel registry read is still held", async ({ page }) => {
  await installFetchProbe(page);
  const data = dashboardFixture();
  const f = await mountDashboard(page, data, { acceptedTokens: [INSTALLATION_TOKEN, SECOND_TOKEN] });
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  const registry = hold();
  try {
    await armProbe(page, { ...REGISTRY_READ, ignoreAbort: true });
    await page.route("**/api/operations/project.list", route => {
      if (!registry.taken && route.request().headers().authorization === `Bearer ${INSTALLATION_TOKEN}`) return registry.capture(route);
      return route.fallback();
    });
    await page.route("**/api/dashboard", async route => {
      if (route.request().headers()["x-worktree-control-token"] !== INSTALLATION_TOKEN) return route.fallback();
      // Refused only once the sibling registry request is present and held.
      await registry.present;
      return route.fulfill({ status: 401, json: { error: "Missing fixture session" } }).catch(() => undefined);
    });
    await emitChange(page, ["topology"], 1);
    await registry.present;

    // Before the held registry read is answered: the card, the stored token and the session's stream are gone.
    await expect(page.getByRole("heading", { name: SIGN_IN })).toBeVisible();
    await expect(page.getByText("The token is invalid or has been rotated.", { exact: false })).toBeVisible();
    await expect(card).toHaveCount(0);
    expect(await storedToken(page)).toBeNull();
    await expect.poll(() => activeStreams(page)).toBe(0);
    // The page aborted the held read when the session ended; the probe kept its network request open.
    await expect.poll(() => probeState(page)).toEqual({ matched: true, callerAborted: true, status: null, consumed: false });

    await page.getByLabel("Access token", { exact: true }).fill(SECOND_TOKEN);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
    await expect.poll(() => activeStreams(page)).toBe(1);

    // The ended session's registry answer arrives late and reaches the page whole (whether the page then reads the
    // body is its own choice); it neither renames nor clears the new session's projects.
    expect(await registry.release(route => route.fulfill({ json: registryAnswer("Stale Web") }))).toBe(true);
    await expect.poll(() => probeState(page)).toMatchObject({ matched: true, callerAborted: true, status: 200 });
    await applyLiveUpdate(page, data, 2);
    expect(await storedToken(page)).toBe(SECOND_TOKEN);
    expect(await activeStreams(page)).toBe(1);
  } finally {
    await registry.release(route => route.fulfill({ json: registryAnswer("Stale Web") }));
  }
  expect(f.errors).toEqual([]);
});

test("a registry refusal for open mode discards the token and starts an open session while the aggregate is held", async ({ page }) => {
  await installFetchProbe(page);
  const data = dashboardFixture();
  // The fixture's catch-all accepts the open session's marker for the event stream and the aggregate only;
  // this test answers its operations, which must carry no credential. The page loads from a fully intercepted
  // loopback origin, a secure context, so both sessions have Web Locks and may keep their binding in the tab.
  const f = await mountDashboard(page, data, { acceptedTokens: [INSTALLATION_TOKEN, OPEN_MARKER], origin: "http://localhost" });
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  // The token session's tab binding, opened with the bearer before the switch.
  expect(f.coordination.sessions.map(session => session.identity)).toEqual([`bearer:${INSTALLATION_TOKEN}`]);
  const tokenSecret = f.coordination.sessions[0]!.secret;
  // The entry is written once the binding's lock is held; it is there before the switch.
  await expect.poll(async () => (await secretPlacement(page, tokenSecret)).holders).toEqual([`session:${COORDINATION_STORAGE_KEY}`]);
  const aggregate = hold();
  const openCalls: Array<{ operation: string; authorization: string | null; cookie: string | null; productToken: string | null }> = [];
  /**
   * The open session's lists, at least one: the new session's event stream may reconcile once more. Each presented
   * the open handle and was admitted; none was unbound or presented another handle, and there was one open alone.
   */
  const expectOpenListsBound = (secret: string) => {
    const presented = f.coordination.reads.filter(read => read.identity === "open" && read.operation === "project.list").map(read => [read.session, read.outcome]);
    expect(presented.length).toBeGreaterThanOrEqual(1);
    expect(presented).toEqual(Array(presented.length).fill([secret, "bound"]));
    expect(f.coordination.lifecycle("coordination.open").filter(call => call.identity === "open")).toHaveLength(1);
  };
  try {
    await armProbe(page, { ...AGGREGATE_READ, ignoreAbort: true });
    await page.route("**/api/dashboard", route => {
      if (!aggregate.taken && route.request().headers()["x-worktree-control-token"] === INSTALLATION_TOKEN) return aggregate.capture(route);
      return route.fallback();
    });
    await page.route("**/api/operations/*", async route => {
      const headers = route.request().headers();
      const operation = new URL(route.request().url()).pathname.slice("/api/operations/".length);
      const credentialed = headers.authorization !== undefined || headers.cookie !== undefined || headers["x-worktree-control-token"] !== undefined;
      // The installation is open now: a lifecycle call with any credential is refused as such, one without is the open installation's.
      if (isCoordinationOperation(operation)) {
        return f.coordination.answer(route, operation, credentialed ? { refusal: unauthenticated("credential_in_open_mode") } : { identity: "open" });
      }
      if (headers.authorization === `Bearer ${INSTALLATION_TOKEN}`) {
        if (operation !== "project.list") return route.fallback();
        // The installation switched to open mode; refused only once the sibling aggregate request is present and held.
        await aggregate.present;
        return route.fulfill(unauthenticated("credential_in_open_mode")).catch(() => undefined);
      }
      const call = { operation, authorization: headers.authorization ?? null, cookie: headers.cookie ?? null, productToken: headers["x-worktree-control-token"] ?? null };
      openCalls.push(call);
      if (credentialed) return route.fulfill(unauthenticated("credential_in_open_mode"));
      // An open read may present only a handle the open installation issued.
      const refused = f.coordination.admit(route.request(), operation, { identity: "open" });
      if (refused) return route.fulfill(refused);
      if (operation === "session.describe") return route.fulfill({ json: openDescription() });
      if (operation === "project.list") return route.fulfill({ json: registryAnswer("Fixture Web") });
      // The open installation's configuration of the same registration (D3-6), from the fixture's store.
      if (isConfigurationOperation(operation)) return f.configuration.answer(route, operation);
      // Its runs and queue (D3-7): none yet.
      if (operation === "test_run.history_list") {
        const { limit: _limit, cursor: _cursor, ...filter } = route.request().postDataJSON() as Parameters<typeof historyPage>[1] & { limit?: number; cursor?: string };
        return route.fulfill({ json: historyPage([], filter) });
      }
      if (operation === "test_queue.read") return route.fulfill({ json: { limit: 1, running: 0, queued: 0, available: 1, admissionAvailable: true } });
      return route.fallback();
    });
    data.authentication = { mode: "open", listen: "127.0.0.1:47831" };
    await emitChange(page, ["topology"], 1);
    await aggregate.present;

    // Before the held aggregate is answered: the token is gone and a fresh open session shows the installation.
    await expect(page.getByText("Open mode — no authentication (127.0.0.1:47831)")).toBeVisible();
    await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: SIGN_IN })).toHaveCount(0);
    expect(await storedToken(page)).toBeNull();
    expect(openCalls.slice(0, 2).map(call => call.operation)).toEqual(["session.describe", "project.list"]);
    expect(openCalls.every(call => call.authorization === null && call.cookie === null && call.productToken === null)).toBe(true);
    // The open session opened its own binding without any credential and presented it on its list; the token
    // session's handle never reached the open installation, and only the open handle is kept in the tab.
    const opens = f.coordination.lifecycle("coordination.open").filter(call => call.identity === "open");
    expect(opens.map(call => [call.authorization, call.cookie, call.productToken, call.session, call.body, call.status])).toEqual([[null, null, null, null, {}, 200]]);
    const openSession = f.coordination.sessions.find(session => session.sessionId === opens[0]!.sessionId)!;
    expectOpenListsBound(openSession.secret);
    expect(f.coordination.calls.filter(call => call.identity === "open").every(call => call.session !== tokenSecret)).toBe(true);
    expect(f.coordination.reads.filter(read => read.identity === "open").every(read => read.session !== tokenSecret)).toBe(true);
    await expect.poll(async () => (await secretPlacement(page, openSession.secret)).holders).toEqual([`session:${COORDINATION_STORAGE_KEY}`]);
    expect((await secretPlacement(page, tokenSecret)).holders).toEqual([]);
    await expect.poll(() => activeStreams(page)).toBe(1);
    // The page aborted the held read when the token session ended; the probe kept its network request open.
    await expect.poll(() => probeState(page)).toEqual({ matched: true, callerAborted: true, status: null, consumed: false });
    await openPreferences(page);
    await expect(page.getByRole("menuitem", { name: "Sign out", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");

    // The token session's aggregate arrives late and the page reads all of it; it neither replaces the open session's data nor its mode.
    expect(await aggregate.release(route => route.fulfill({ json: staleAggregate() }))).toBe(true);
    await expect.poll(() => probeState(page)).toEqual({ matched: true, callerAborted: true, status: 200, consumed: true });
    await applyLiveUpdate(page, data, 2);
    await expect(page.getByText("Open mode — no authentication (127.0.0.1:47831)")).toBeVisible();
    expect(await storedToken(page)).toBeNull();
    expect(openCalls.every(call => call.authorization === null && call.cookie === null && call.productToken === null)).toBe(true);
    // The live update ran after every reconciliation the open session started: still its one binding.
    expectOpenListsBound(openSession.secret);
  } finally {
    await aggregate.release(route => route.fulfill({ json: staleAggregate() }));
  }
  expect(f.errors).toEqual([]);
});

test("an aggregate refusal that arrives after a registry failure ends the session and leaves no warning", async ({ page }) => {
  await installFetchProbe(page);
  const f = await mountDashboard(page, dashboardFixture(), { acceptedTokens: [INSTALLATION_TOKEN, SECOND_TOKEN] });
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  const aggregate = hold();
  let failed = false;
  try {
    await armProbe(page, { ...REGISTRY_READ, ignoreAbort: false });
    await page.route("**/api/dashboard", route => {
      if (!aggregate.taken && route.request().headers()["x-worktree-control-token"] === INSTALLATION_TOKEN) return aggregate.capture(route);
      return route.fallback();
    });
    await page.route("**/api/operations/project.list", async route => {
      if (failed || route.request().headers().authorization !== `Bearer ${INSTALLATION_TOKEN}`) return route.fallback();
      failed = true;
      // Fails only once the sibling aggregate request is present and held, so both reads are in flight.
      await aggregate.present;
      return route.fulfill(registryUnavailable());
    });
    await emitChange(page, ["topology"], 1);
    await aggregate.present;

    // The registry's failure reached the page and was read to its end while the aggregate is still held;
    // nothing aborted it, and it is not reported before the other read settles.
    await expect.poll(() => probeState(page)).toEqual({ matched: true, callerAborted: false, status: 503, consumed: true });
    await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
    await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);

    // Only then does the aggregate refuse the credential: the refusal outranks the earlier failure. The page
    // cancels the refusal's body unread and ends the session on its status, so only the headers are awaited.
    expect(await aggregate.release(route => route.fulfill({ status: 401, json: { error: "Missing fixture session" } }), "headers")).toBe(true);
    expect(aggregate.status).toBe(401);
    await expectEndedSession(page);

    // The next session starts clean, without the ended session's failure.
    await page.getByLabel("Access token", { exact: true }).fill(SECOND_TOKEN);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
    await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
    expect(await storedToken(page)).toBe(SECOND_TOKEN);
  } finally {
    await aggregate.release(route => route.fulfill({ status: 401, json: { error: "Missing fixture session" } }), "headers");
  }
  expect(f.errors).toEqual([]);
});

test("a registry refusal that arrives after an aggregate failure ends the session and leaves no warning", async ({ page }) => {
  await installFetchProbe(page);
  const f = await mountDashboard(page, dashboardFixture(), { acceptedTokens: [INSTALLATION_TOKEN, SECOND_TOKEN] });
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  const registry = hold();
  let failed = false;
  try {
    await armProbe(page, { ...AGGREGATE_READ, ignoreAbort: false });
    await page.route("**/api/operations/project.list", route => {
      if (!registry.taken && route.request().headers().authorization === `Bearer ${INSTALLATION_TOKEN}`) return registry.capture(route);
      return route.fallback();
    });
    await page.route("**/api/dashboard", async route => {
      if (failed || route.request().headers()["x-worktree-control-token"] !== INSTALLATION_TOKEN) return route.fallback();
      failed = true;
      // Fails only once the sibling registry request is present and held, so both reads are in flight.
      await registry.present;
      return route.fulfill({ status: 503, json: { error: AGGREGATE_FAILURE } });
    });
    await emitChange(page, ["topology"], 1);
    await registry.present;

    // The aggregate's failure reached the page and was read to its end while the registry read is still held;
    // nothing aborted it, and it is not reported before the other read settles.
    await expect.poll(() => probeState(page)).toEqual({ matched: true, callerAborted: false, status: 503, consumed: true });
    await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
    await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);

    // Only then does the registry refuse the credential: the refusal outranks the earlier failure.
    expect(await registry.release(route => route.fulfill(unauthenticated("invalid_credential")))).toBe(true);
    await expectEndedSession(page);
    await expect(page.getByText(AGGREGATE_FAILURE)).toHaveCount(0);

    // The next session starts clean, without the ended session's failure.
    await page.getByLabel("Access token", { exact: true }).fill(SECOND_TOKEN);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
    await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
    expect(await storedToken(page)).toBe(SECOND_TOKEN);
  } finally {
    await registry.release(route => route.fulfill(unauthenticated("invalid_credential")));
  }
  expect(f.errors).toEqual([]);
});

// A refused open session ends its installation draft session and the separate credentials stored with it (#68).
// The markers are synthetic session-storage values of the shapes the dashboard writes: the opaque draft scope with
// one of its entries, and the scoped schedule and Knowledge credentials under the current and the pre-rename prefix.
// An account-principal draft and a credential-bound schedule retry record are not part of that session and stay.
// Each step waits on a rendered state or on the stored values themselves, never on a delay.

const DRAFT_SCOPE = "0123456789abcdef0123456789abcdef";
const OPEN_BANNER = "Open mode — no authentication (0.0.0.0:47831)";
const SCHEDULE_CREDENTIAL = `wts_00000000-0000-4000-8000-000000000001_${"a".repeat(64)}`;
/** The values one installation dashboard session leaves behind; the access names its draft entry's mode. */
const sessionMarkers = (access: "open" | "installation"): Record<string, string> => ({
  "knowledge:installation-draft-scope:v1": DRAFT_SCOPE,
  [`knowledge:installation-draft:v1:${DRAFT_SCOPE}:${access}:record:installation:shared:task:new`]: JSON.stringify({ title: "Session draft", idempotencyKey: "session-draft" }),
  "worktree-control-user-schedule-token": SCHEDULE_CREDENTIAL,
  "worktree-switcher-user-schedule-token": `wts_00000000-0000-4000-8000-000000000005_${"e".repeat(64)}`,
  "worktree-control-knowledge-token": "fixture-scoped-knowledge",
  "worktree-switcher-knowledge-token": "fixture-legacy-knowledge",
});
/** Values outside the installation draft session: an account draft and a schedule retry bound to its own credential. */
const keptMarkers: Record<string, string> = {
  "knowledge:draft:account-1:shared:task:new": JSON.stringify({ title: "Account draft", idempotencyKey: "account-draft" }),
  "worktree-control-user-schedule-request": JSON.stringify({ credential: SCHEDULE_CREDENTIAL.slice(0, 40), input: null }),
};
const seedMarkers = (page: Page, values: Record<string, string>) => page.evaluate(values => {
  for (const [key, value] of Object.entries(values)) sessionStorage.setItem(key, value);
}, values);
const readMarkers = (page: Page, keys: string[]) => page.evaluate(keys => Object.fromEntries(keys.map(key => [key, sessionStorage.getItem(key)])), keys);
/** The obsolete separate Knowledge credential under both prefixes: every start of the dashboard removes it, whatever happens next. */
const OBSOLETE_KNOWLEDGE_CREDENTIALS = { "worktree-control-knowledge-token": null, "worktree-switcher-knowledge-token": null };
/** The session's markers removed, every kept marker unchanged. */
const endedMarkers = (access: "open" | "installation") => ({
  ...Object.fromEntries(Object.keys(sessionMarkers(access)).map(key => [key, null])),
  ...keptMarkers,
});

test("an open reload keeps the session through a 503 and ends it on a 401, and a later open reload restores nothing", async ({ page }) => {
  const data = dashboardFixture();
  data.authentication = { mode: "open", listen: "0.0.0.0:47831" };
  const f = await mountDashboard(page, data, { openMode: true, openWithToken: false });
  let describe: "fixture" | "unavailable" | "refused" = "fixture";
  await page.route("**/api/operations/session.describe", route => {
    if (describe === "unavailable") return route.fulfill(registryUnavailable());
    if (describe === "refused") return route.fulfill(unauthenticated("credential_required"));
    return route.fallback();
  });
  await expect(page.getByText(OPEN_BANNER)).toBeVisible();
  const seeded = { ...sessionMarkers("open"), ...keptMarkers };
  const keys = Object.keys(seeded);
  await seedMarkers(page, seeded);

  // A temporary failure of the initial description proves nothing about the credential: the session's drafts and
  // schedule credentials stay. The obsolete Knowledge credential is gone all the same; no session uses it any more.
  describe = "unavailable";
  await page.reload();
  await expect(page.getByRole("heading", { name: SIGN_IN })).toBeVisible();
  expect(await readMarkers(page, keys)).toEqual({ ...seeded, ...OBSOLETE_KNOWLEDGE_CREDENTIALS });

  // The controller now requires sign-in: the open session's drafts and separate credentials end, under both prefixes.
  describe = "refused";
  await page.reload();
  await expect(page.getByRole("heading", { name: SIGN_IN })).toBeVisible();
  await expect.poll(() => readMarkers(page, keys)).toEqual(endedMarkers("open"));

  // Open mode again: the new open session starts without any of them.
  describe = "fixture";
  await page.reload();
  await expect(page.getByText(OPEN_BANNER)).toBeVisible();
  expect(await readMarkers(page, keys)).toEqual(endedMarkers("open"));
  expect(await storedToken(page)).toBeNull();
  expect(f.errors).toEqual([]);
});

test("a fresh sign-in link ends the previous session's drafts and separate credentials", async ({ page }) => {
  const f = await mountDashboard(page, undefined, { accessToken: INSTALLATION_TOKEN });
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  const seeded = { ...sessionMarkers("installation"), ...keptMarkers };
  const keys = Object.keys(seeded);
  await seedMarkers(page, seeded);

  // The same token arrives in a new link, loaded as a new document of this tab.
  const origin = new URL(page.url()).origin;
  await page.goto("about:blank");
  await page.goto(`${origin}/#token=${INSTALLATION_TOKEN}`);
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await expect.poll(() => readMarkers(page, keys)).toEqual(endedMarkers("installation"));
  expect(await storedToken(page)).toBe(INSTALLATION_TOKEN);
  expect(f.errors).toEqual([]);
});

// An open installation browses the controller's directories as a token one does (#34 review): the same legacy
// `GET /api/directories`, with no credential at all. The open-mode marker, a bearer and a cookie are never sent.
test("open mode browses the controller's directories with no credential and creates the project it chose", async ({ page }) => {
  const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
  const data = dashboardFixture();
  data.authentication = { mode: "open", listen: "0.0.0.0:47831" };
  const f = await mountDashboard(page, data, { openMode: true, openWithToken: false });
  await expect(page.getByText(OPEN_BANNER)).toBeVisible();
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  // A same-origin cookie the page can see, so its absence from the listings is the picker's own choice.
  await page.context().addCookies([{ name: "fixture-probe", value: "1", url: new URL(page.url()).origin }]);
  expect(await page.evaluate(() => document.cookie)).toContain("fixture-probe=1");
  const listings: Array<{ method: string; path: string | null; productToken: string | null; authorization: string | null; cookie: string | null }> = [];
  await page.route(url => url.pathname === "/api/directories", async route => {
    const request = route.request();
    // `allHeaders`, not `headers`: only it reports the cookie the browser attached.
    const headers = await request.allHeaders();
    const path = new URL(request.url()).searchParams.get("path");
    listings.push({ method: request.method(), path, productToken: headers["x-worktree-control-token"] ?? null, authorization: headers.authorization ?? null, cookie: headers.cookie ?? null });
    const current = path ?? "/fixture";
    return route.fulfill({ json: {
      root: "/fixture", current, parent: path ? "/fixture" : null, files: [],
      directories: path ? [] : [{ name: "app", path: "/fixture/app" }],
    } });
  });

  await page.getByRole("combobox", { name: "Choose project" }).click();
  await page.getByRole("button", { name: en("add.trigger"), exact: true }).click();
  const dialog = page.getByRole("dialog", { name: en("project.manage") });
  await expect(dialog.getByRole("heading", { name: en("add.trigger"), exact: true, level: 3 })).toBeFocused();
  // The installation's picker, with its fixed input ID and the browse hint, not the typed field of an account.
  const path = dialog.getByLabel(en("add.repositoryPath"), { exact: true });
  await expect(path).toHaveAttribute("id", "repositoryPath");
  await expect(dialog.getByText(en("projectManage.pathHintBrowse"), { exact: true })).toBeVisible();
  const browse = dialog.getByRole("button", { name: en("common.browse"), exact: true });
  await expect(browse).toBeEnabled();
  await browse.click();
  await dialog.getByRole("button", { name: "app", exact: true }).click();
  await expect(dialog.getByText(en("picker.noDirectories"), { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: en("picker.selectDirectory"), exact: true }).click();
  await expect(path).toHaveValue("/fixture/app");
  expect(listings).toEqual([
    { method: "GET", path: null, productToken: null, authorization: null, cookie: null },
    { method: "GET", path: "/fixture/app", productToken: null, authorization: null, cookie: null },
  ]);

  // The chosen path registers through the operations surface, which also sends no credential in open mode.
  await dialog.getByLabel(en("add.name"), { exact: true }).fill("Open app");
  await dialog.getByRole("button", { name: en("add.submit"), exact: true }).click();
  await expect(dialog.getByRole("status").filter({ hasText: en("projectManage.done.createdWithRegistration", { name: "Open app", port: 3001 }) })).toBeVisible();
  const creates = f.operations.filter(call => call.operation === "project.create");
  expect(creates).toHaveLength(1);
  expect(creates[0]).toMatchObject({ authorization: null, productToken: null, body: { name: "Open app", registration: { repositoryPath: "/fixture/app", launchPreset: "auto" } } });
  expect(JSON.stringify(listings)).not.toContain(OPEN_MARKER);
  expect(f.errors).toEqual([]);
});

import { expect, test, type Page, type Route } from "@playwright/test";
import { discoveredWorktrees } from "./configuration-fixture";
import { COORDINATION_STORAGE_KEY, secretPlacement } from "./coordination-fixture";
import {
  dashboardFixture, emitChange, FIXTURE_INSTALLATION_TOKEN as INSTALLATION_TOKEN, mountDashboard, openStreams, quiet, type FixtureDashboard,
} from "./dashboard-fixture";
import { answerOnce, createKnowledgeOperations, knowledgeRefusal, knowledgeRegistryProject, mountKnowledgeDashboard, type KnowledgeOperationsFixture } from "./knowledge-operations-fixture";
import { knowledgeProject, openAddProject, openPreferences } from "./shell-actions";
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
  await expect(knowledgeProject(page)).toHaveText("Shared knowledge");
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
  data.listen = "0.0.0.0:47831";
  const f = await mountKnowledgeDashboard(page, data, { openMode: true, openWithToken: false, registry: sharedRegistry() }, sharedKnowledge());

  await expect(page.getByText("Open mode — no authentication (0.0.0.0:47831)")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toHaveCount(0);
  await openPreferences(page);
  await expect(page.getByRole("menuitem", { name: "Sign out", exact: true })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Disconnect Knowledge access" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await expect(knowledgeProject(page)).toHaveText("Shared knowledge");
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
  await expect(knowledgeProject(page)).toHaveText("Shared knowledge");
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
  expect(f.errors).toEqual([]);
});

test("rejected shared Knowledge access keeps the Worktree Control session and offers retry", async ({ page }) => {
  const f = await mountKnowledgeDashboard(page, dashboardFixture(), { accessToken: INSTALLATION_TOKEN, openWithToken: false, registry: sharedRegistry() }, sharedKnowledge());
  await page.getByLabel("Access token", { exact: true }).fill(INSTALLATION_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Fixture Web").first()).toBeVisible();
  // The shell has read the registry; Knowledge's own discovery read is refused once.
  await quiet(page);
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
  await expect(knowledgeProject(page)).toHaveText("Shared knowledge");
  expect(f.errors).toEqual([]);
});

// One refused credential ends the session at once (#45). The registry and the Git scans are read in lanes of their own,
// so a refusal of either one ends the session without waiting for the other, which the test holds, and what the held
// read returns afterwards reaches neither the next session nor the screen. A refusal that arrives after an ordinary
// failure of another read still ends the session, and the failure leaves nothing behind. Each hold is answered in
// `finally`, and every step waits on an observed request, an observed state of the page or a rendered state, never on
// a delay.

const SECOND_TOKEN = `wsi_22222222-2222-4222-8222-222222222222_${"b".repeat(64)}`;
/** A word that is no token, which earlier versions used for open mode; no request carries it. */
const OPEN_MARKER = "open-mode";
const SIGN_IN = "Sign in to Worktree Control";
const unauthenticated = (reason: string) => ({ status: 401, json: { error: { category: "unauthenticated", status: 401, reason, retry: "reauthenticate", effect: null } } });
/** An ordinary, retryable failure as the controller releases it. */
const unavailable = () => ({ status: 503, json: { error: { category: "unavailable", status: 503, reason: "temporarily_unavailable", retry: "retry", effect: null } } });
const storedToken = (page: Page) => page.evaluate(() => sessionStorage.getItem("worktree-control-token"));
const LIST = "**/api/operations/project.list";
const SCAN = "**/api/operations/project.worktrees";

/** The default fixture's one parentless registration as `project.list` releases it to full authority. */
const registryAnswer = (name: string) => ({
  items: [{ projectId: null, name, status: null, registrations: [{
    registrationId: "web", name, port: 3000, phase: "stopped", worktreePath: "/fixture/web", claim: "none", mappingVersion: 1,
    selectedWorktreePath: "/fixture/web", startedAt: null, managedServer: true, failure: null, repositoryPath: "/fixture/web",
  }], registrationsTruncated: false }],
  nextCursor: null,
});
const STALE_BRANCH = "stale-branch";
/** A scan of the ended session, distinguishable on screen from every answer of the current one. */
const staleScan = () => {
  const stale = dashboardFixture().projects[0]!;
  stale.worktrees[0]!.branch = STALE_BRANCH;
  return {
    projectId: null, registrationsTruncated: false,
    registrations: [{ registrationId: "web", discovery: "complete", worktrees: discoveredWorktrees(stale), worktreesTruncated: false }],
  };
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

/** One read the fetch probe watches: its path and the credential header that identifies it. */
interface ProbeTarget { path: string; header: string; value: string; ignoreAbort: boolean }
/** What the probe observed of its read, from the page's side of `fetch`. */
interface ProbeState { matched: boolean; callerAborted: boolean; status: number | null; consumed: boolean }
const REGISTRY_READ = { path: "/api/operations/project.list", header: "Authorization", value: `Bearer ${INSTALLATION_TOKEN}` };
const SCAN_READ = { ...REGISTRY_READ, path: "/api/operations/project.worktrees" };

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
  await expect.poll(() => openStreams(page)).toBe(0);
}

/**
 * A live update sent after the held answer arrived. React applies one state's queued updates in
 * order, so once the update is on screen, anything the stale answer changed or cleared is too.
 */
async function applyLiveUpdate(page: Page, data: FixtureDashboard) {
  const card = page.locator('[data-project-id="web"]');
  // The server's own line; the worktree's row says the same.
  const failed = card.locator("[data-strip-server]").getByText("Failed", { exact: true });
  data.projects[0].runtime = { ...data.projects[0].runtime, phase: "failed", worktreePath: "/fixture/web", failure: { code: "startup_timeout" } };
  await expect(failed).toHaveCount(0);
  await emitChange(page, ["runtime"], ["web"]);
  await expect(failed).toHaveCount(1);
  await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
  await expect(page.getByText("Stale Web")).toHaveCount(0);
  await expect(page.getByText(STALE_BRANCH)).toHaveCount(0);
  await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: SIGN_IN })).toHaveCount(0);
}

/** The dashboard with the Git scans of its first reads finished, so the next one is the one a test holds. */
async function mountScanned(page: Page, data: FixtureDashboard, options: Parameters<typeof mountDashboard>[2]) {
  await installFetchProbe(page);
  const f = await mountDashboard(page, data, options);
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await expect.poll(() => f.system.calls.filter(call => call.operation === "storage.read").length).toBe(1);
  expect(f.scans).toHaveLength(1);
  return f;
}
/** The user's own refresh of the worktree list: the scan a topology change would start waits for its minute. */
const requestScan = (page: Page) => page.getByRole("button", { name: translate("en", "discovery.refresh"), exact: true }).click();
/** Captures the token session's next request to `url`; every other one reaches the fixture. */
const captureNext = (page: Page, url: string, held: ReturnType<typeof hold>) => page.route(url, route => {
  if (!held.taken && route.request().headers().authorization === `Bearer ${INSTALLATION_TOKEN}`) return held.capture(route);
  return route.fallback();
});
/** Refuses every request of the token session to `url`. */
const refuseSession = (page: Page, url: string) => page.route(url, route => route.request().headers().authorization === `Bearer ${INSTALLATION_TOKEN}`
  ? route.fulfill(unauthenticated("invalid_credential")).catch(() => undefined) : route.fallback());

for (const { title, refusedUrl, heldUrl, read, heldKind, refusingKind, stale } of [
  { title: "a registry refusal ends the session while a Git scan is still held", refusedUrl: LIST, heldUrl: SCAN, read: SCAN_READ, heldKind: null, refusingKind: "reservation", stale: staleScan },
  { title: "a refused Git scan ends the session while the registry read is still held", refusedUrl: SCAN, heldUrl: LIST, read: REGISTRY_READ, heldKind: "reservation", refusingKind: null, stale: () => registryAnswer("Stale Web") },
] as const) test(title, async ({ page }) => {
  const data = dashboardFixture();
  const f = await mountScanned(page, data, { acceptedTokens: [INSTALLATION_TOKEN, SECOND_TOKEN] });
  const card = page.locator('[data-project-id="web"]');
  const held = hold();
  const scan = hold();
  try {
    if (refusingKind === null) {
      // The scan is on its way before the registry is read again; it is refused once that read is held.
      await captureNext(page, SCAN, scan);
      await requestScan(page);
      await scan.present;
    }
    await armProbe(page, { ...read, ignoreAbort: true });
    await captureNext(page, heldUrl, held);
    if (heldKind === null) await requestScan(page);
    else await emitChange(page, [heldKind], ["web"]);
    await held.present;
    if (refusingKind === null) expect(await scan.release(route => route.fulfill(unauthenticated("invalid_credential")), "headers")).toBe(true);
    else {
      await refuseSession(page, refusedUrl);
      await emitChange(page, [refusingKind], ["web"]);
    }

    // Before the held read is answered: the card, the stored token and the session's stream are gone.
    await expectEndedSession(page);
    // The page aborted the held read when the session ended; the probe kept its network request open.
    await expect.poll(() => probeState(page)).toEqual({ matched: true, callerAborted: true, status: null, consumed: false });

    await page.getByLabel("Access token", { exact: true }).fill(SECOND_TOKEN);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
    await expect.poll(() => openStreams(page)).toBe(1);

    // The ended session's answer arrives late and reaches the page whole (whether the page then reads the body is its
    // own choice); it neither replaces nor clears the new session's data.
    expect(await held.release(route => route.fulfill({ json: stale() }))).toBe(true);
    await expect.poll(() => probeState(page)).toMatchObject({ matched: true, callerAborted: true, status: 200 });
    await applyLiveUpdate(page, data);
    expect(await storedToken(page)).toBe(SECOND_TOKEN);
    expect(await openStreams(page)).toBe(1);
  } finally {
    await scan.release(route => route.fulfill(unauthenticated("invalid_credential")), "headers");
    await held.release(route => route.fulfill({ json: stale() }));
  }
  expect(f.errors).toEqual([]);
});

test("a registry refusal for open mode discards the token and starts an open session while a Git scan is held", async ({ page }) => {
  const data = dashboardFixture();
  // The page loads from a fully intercepted loopback origin, a secure context, so both sessions have Web Locks and may
  // keep their binding in the tab.
  const f = await mountScanned(page, data, { origin: "http://localhost" });
  const card = page.locator('[data-project-id="web"]');
  // The token session's tab binding, opened with the bearer before the switch.
  expect(f.coordination.sessions.map(session => session.identity)).toEqual([`bearer:${INSTALLATION_TOKEN}`]);
  const tokenSecret = f.coordination.sessions[0]!.secret;
  // The entry is written once the binding's lock is held; it is there before the switch.
  await expect.poll(async () => (await secretPlacement(page, tokenSecret)).holders).toEqual([`session:${COORDINATION_STORAGE_KEY}`]);
  const scan = hold();
  /**
   * The open session's lists, at least one. Each presented the open handle and was admitted; none was unbound or
   * presented another handle, and there was one open alone.
   */
  const expectOpenListsBound = (secret: string) => {
    const presented = f.coordination.reads.filter(read => read.identity === "open" && read.operation === "project.list").map(read => [read.session, read.outcome]);
    expect(presented.length).toBeGreaterThanOrEqual(1);
    expect(presented).toEqual(Array(presented.length).fill([secret, "bound"]));
    expect(f.coordination.lifecycle("coordination.open").filter(call => call.identity === "open")).toHaveLength(1);
  };
  /** Every request to the operations after the switch, the event stream's included, but the token session's last ones. */
  const openCalls = (since: number) => [...f.operations.slice(since), ...f.events.calls.slice(1)].filter(call => call.authorization !== `Bearer ${INSTALLATION_TOKEN}`);
  try {
    await armProbe(page, { ...SCAN_READ, ignoreAbort: true });
    await captureNext(page, SCAN, scan);
    await requestScan(page);
    await scan.present;
    // The installation switched to open mode; the next read of the token session is refused as such.
    const before = f.operations.length;
    f.openInstallation();
    await emitChange(page, ["reservation"], ["web"]);

    // Before the held scan is answered: the token is gone and a fresh open session shows the installation.
    await expect(page.getByText("Open mode — no authentication (127.0.0.1:47831)")).toBeVisible();
    await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: SIGN_IN })).toHaveCount(0);
    expect(await storedToken(page)).toBeNull();
    // The refused read, then the open session's own; none of these carries a credential or the marker.
    expect(f.operations[before]).toMatchObject({ operation: "session.describe", authorization: `Bearer ${INSTALLATION_TOKEN}` });
    expect(f.operations.slice(before + 1, before + 3).map(call => call.operation)).toEqual(["session.describe", "project.list"]);
    expect(f.operations.slice(before + 1).every(call => call.authorization === null)).toBe(true);
    expect(openCalls(before).every(call => call.authorization === null && call.cookie === null && call.productToken === null)).toBe(true);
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
    await expect.poll(() => openStreams(page)).toBe(1);
    // The page aborted the held read when the token session ended; the probe kept its network request open.
    await expect.poll(() => probeState(page)).toEqual({ matched: true, callerAborted: true, status: null, consumed: false });
    await openPreferences(page);
    await expect(page.getByRole("menuitem", { name: "Sign out", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");

    // The token session's scan arrives late and reaches the page whole; it replaces neither the open session's data nor its mode.
    expect(await scan.release(route => route.fulfill({ json: staleScan() }))).toBe(true);
    await expect.poll(() => probeState(page)).toMatchObject({ matched: true, callerAborted: true, status: 200 });
    await applyLiveUpdate(page, data);
    await expect(page.getByText("Open mode — no authentication (127.0.0.1:47831)")).toBeVisible();
    expect(await storedToken(page)).toBeNull();
    expect(openCalls(before).every(call => call.authorization === null && call.cookie === null && call.productToken === null)).toBe(true);
    // The live update ran after every read the open session started: still its one binding.
    expectOpenListsBound(openSession.secret);
  } finally {
    await scan.release(route => route.fulfill({ json: staleScan() }));
  }
  expect(f.errors).toEqual([]);
});

test("a refused Git scan that arrives after a registry failure ends the session and leaves no warning", async ({ page }) => {
  const f = await mountScanned(page, dashboardFixture(), { acceptedTokens: [INSTALLATION_TOKEN, SECOND_TOKEN] });
  const card = page.locator('[data-project-id="web"]');
  const scan = hold();
  let failed = false;
  try {
    await captureNext(page, SCAN, scan);
    await requestScan(page);
    await scan.present;
    await page.route(LIST, route => {
      if (failed || route.request().headers().authorization !== `Bearer ${INSTALLATION_TOKEN}`) return route.fallback();
      failed = true;
      return route.fulfill(unavailable());
    });
    await emitChange(page, ["reservation"], ["web"]);
    await expect(page.locator('[data-refresh-failure="unavailable"]')).toBeVisible();
    await expect(page.getByRole("heading", { name: SIGN_IN })).toHaveCount(0);

    // The scan refuses the credential: the refusal outranks the earlier failure. The page cancels the refusal's body
    // unread and ends the session on its status, so only the headers are awaited.
    expect(await scan.release(route => route.fulfill(unauthenticated("invalid_credential")), "headers")).toBe(true);
    expect(scan.status).toBe(401);
    await expectEndedSession(page);

    // The next session starts clean, without the ended session's failure.
    await page.getByLabel("Access token", { exact: true }).fill(SECOND_TOKEN);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
    await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
    expect(await storedToken(page)).toBe(SECOND_TOKEN);
  } finally {
    await scan.release(route => route.fulfill(unauthenticated("invalid_credential")), "headers");
  }
  expect(f.errors).toEqual([]);
});

test("a registry refusal that arrives after a failed read of the installation's status ends the session and leaves no warning", async ({ page }) => {
  const f = await mountScanned(page, dashboardFixture(), { acceptedTokens: [INSTALLATION_TOKEN, SECOND_TOKEN] });
  const card = page.locator('[data-project-id="web"]');
  f.system.override = ({ operation }) => (operation === "capacity.detail_read" ? unavailable() : null);
  await emitChange(page, ["controller"]);
  // The projects stay: only the installation's own status is not current.
  await expect(page.locator('[data-refresh-failure="stale"]')).toBeVisible();
  await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
  f.system.override = null;

  await refuseSession(page, LIST);
  await emitChange(page, ["reservation"], ["web"]);
  await expectEndedSession(page);

  await page.getByLabel("Access token", { exact: true }).fill(SECOND_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
  await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
  expect(await storedToken(page)).toBe(SECOND_TOKEN);
  expect(f.errors).toEqual([]);
});

// A refused open session ends its installation draft session and the separate credentials stored with it (#68).
// The markers are synthetic session-storage values of the shapes the dashboard writes: the opaque draft scope with
// one of its entries, and what earlier versions kept of the separate schedule and Knowledge credentials under the
// current and the pre-rename prefix. An account-principal draft is not part of that session and stays.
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
  "worktree-control-user-schedule-request": JSON.stringify({ credential: SCHEDULE_CREDENTIAL.slice(0, 40), input: null }),
  "worktree-control-knowledge-token": "fixture-scoped-knowledge",
  "worktree-switcher-knowledge-token": "fixture-legacy-knowledge",
});
/** A value outside the installation draft session: an account draft. */
const keptMarkers: Record<string, string> = {
  "knowledge:draft:account-1:shared:task:new": JSON.stringify({ title: "Account draft", idempotencyKey: "account-draft" }),
};
const seedMarkers = (page: Page, values: Record<string, string>) => page.evaluate(values => {
  for (const [key, value] of Object.entries(values)) sessionStorage.setItem(key, value);
}, values);
const readMarkers = (page: Page, keys: string[]) => page.evaluate(keys => Object.fromEntries(keys.map(key => [key, sessionStorage.getItem(key)])), keys);
/** The obsolete separate credentials: every start of the dashboard removes them, whatever happens next. */
const OBSOLETE_CREDENTIALS = {
  "worktree-control-user-schedule-token": null, "worktree-switcher-user-schedule-token": null, "worktree-control-user-schedule-request": null,
  "worktree-control-knowledge-token": null, "worktree-switcher-knowledge-token": null,
};
/** The session's markers removed, every kept marker unchanged. */
const endedMarkers = (access: "open" | "installation") => ({
  ...Object.fromEntries(Object.keys(sessionMarkers(access)).map(key => [key, null])),
  ...keptMarkers,
});

for (const [next, answer] of [["opens", null], ["asks for the token", "refused"]] as const) {
  test(`a dashboard opened while the installation cannot answer says so, then ${next} by itself`, async ({ page }) => {
    const data = dashboardFixture();
    data.listen = "0.0.0.0:47831";
    let describe: "unavailable" | "refused" | null = "unavailable";
    const f = await mountDashboard(page, data, { openMode: true, openWithToken: false });
    await page.route("**/api/operations/session.describe", route => {
      if (describe === "unavailable") return route.fulfill(unavailable());
      if (describe === "refused") return route.fulfill(unauthenticated("credential_required"));
      return route.fallback();
    });
    await page.reload();
    const notice = page.getByText(translate("en", "access.unavailable"));
    await expect(notice).toBeVisible();
    describe = answer;
    // Nothing is clicked or reloaded: the page asks again after five seconds.
    await expect(notice).toHaveCount(0, { timeout: 15_000 });
    if (answer === null) await expect(page.getByText(OPEN_BANNER)).toBeVisible();
    else await expect(page.getByRole("heading", { name: SIGN_IN })).toBeVisible();
    expect(f.errors).toEqual([]);
  });
}

test("an open reload keeps the session through a 503 and ends it on a 401, and a later open reload restores nothing", async ({ page }) => {
  const data = dashboardFixture();
  data.listen = "0.0.0.0:47831";
  const f = await mountDashboard(page, data, { openMode: true, openWithToken: false });
  let describe: "fixture" | "unavailable" | "refused" = "fixture";
  await page.route("**/api/operations/session.describe", route => {
    if (describe === "unavailable") return route.fulfill(unavailable());
    if (describe === "refused") return route.fulfill(unauthenticated("credential_required"));
    return route.fallback();
  });
  await expect(page.getByText(OPEN_BANNER)).toBeVisible();
  const seeded = { ...sessionMarkers("open"), ...keptMarkers };
  const keys = Object.keys(seeded);
  await seedMarkers(page, seeded);

  // A temporary failure of the initial description proves nothing about the credential: the session's drafts
  // stay. The obsolete credentials are gone all the same; no session uses them any more.
  describe = "unavailable";
  await page.reload();
  await expect(page.getByRole("heading", { name: SIGN_IN })).toBeVisible();
  expect(await readMarkers(page, keys)).toEqual({ ...seeded, ...OBSOLETE_CREDENTIALS });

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

test("an old sign-in link neither replaces nor ends the session its tab keeps", async ({ page }) => {
  const f = await mountDashboard(page, undefined, { accessToken: INSTALLATION_TOKEN, acceptedTokens: [INSTALLATION_TOKEN, SECOND_TOKEN] });
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  const seeded = { ...sessionMarkers("installation"), ...keptMarkers };
  const keys = Object.keys(seeded);
  await seedMarkers(page, seeded);

  // Another token the installation accepts arrives in a link, loaded as a new document of this tab.
  const origin = new URL(page.url()).origin;
  await page.goto("about:blank");
  await page.goto(`${origin}/#token=${SECOND_TOKEN}`);
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await quiet(page);
  // The session continues as after a reload: its drafts stay, and only the obsolete credentials go.
  expect(await readMarkers(page, keys)).toEqual({ ...seeded, ...OBSOLETE_CREDENTIALS });
  expect(await storedToken(page)).toBe(INSTALLATION_TOKEN);
  expect(f.operations.every(call => call.authorization === `Bearer ${INSTALLATION_TOKEN}`)).toBe(true);
  expect((await secretPlacement(page, SECOND_TOKEN)).holders).toEqual([]);
  expect(f.errors).toEqual([]);
});

test("a typed sign-in ends what an earlier session of the tab left", async ({ page }) => {
  const f = await mountDashboard(page, undefined, { accessToken: INSTALLATION_TOKEN });
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  const seeded = { ...sessionMarkers("installation"), ...keptMarkers };
  const keys = Object.keys(seeded);
  await seedMarkers(page, seeded);
  // The tab has no token any more, and the installation cannot say whether it asks for one: nothing has ended yet.
  await page.evaluate(() => sessionStorage.removeItem("worktree-control-token"));
  await page.route("**/api/operations/session.describe", route => route.request().headers().authorization ? route.fallback() : route.fulfill(unavailable()));
  await page.reload();
  await expect(page.getByText(translate("en", "access.unavailable"))).toBeVisible();
  expect(await readMarkers(page, keys)).toEqual({ ...seeded, ...OBSOLETE_CREDENTIALS });

  await page.getByLabel("Access token", { exact: true }).fill(INSTALLATION_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  expect(await readMarkers(page, keys)).toEqual(endedMarkers("installation"));
  expect(await storedToken(page)).toBe(INSTALLATION_TOKEN);
  expect(f.errors).toEqual([]);
});

// An open installation browses the controller's directories as a token one does (#34 review): the same
// `directory.browse` (D3-8a), with no credential at all. The open-mode marker, a bearer and a cookie are never sent.
test("open mode browses the controller's directories with no credential and creates the project it chose", async ({ page }) => {
  const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
  const data = dashboardFixture();
  data.listen = "0.0.0.0:47831";
  const f = await mountDashboard(page, data, { openMode: true, openWithToken: false });
  await expect(page.getByText(OPEN_BANNER)).toBeVisible();
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  // A same-origin cookie the page can see, so its absence from the listings is the picker's own choice.
  await page.context().addCookies([{ name: "fixture-probe", value: "1", url: new URL(page.url()).origin }]);
  expect(await page.evaluate(() => document.cookie)).toContain("fixture-probe=1");
  const listings: Array<{ body: unknown; productToken: string | null; authorization: string | null; cookie: string | null }> = [];
  await page.route("**/api/operations/directory.browse", async route => {
    const request = route.request();
    // `allHeaders`, not `headers`: only it reports the cookie the browser attached.
    const headers = await request.allHeaders();
    listings.push({ body: request.postDataJSON(), productToken: headers["x-worktree-control-token"] ?? null, authorization: headers.authorization ?? null, cookie: headers.cookie ?? null });
    // The fixture's own listing: `/fixture` holds `app`, which is empty.
    return route.fallback();
  });

  const dialog = await openAddProject(page);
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
  await expect(path).toBeFocused();
  expect(listings).toEqual([
    { body: {}, productToken: null, authorization: null, cookie: null },
    { body: { path: "/fixture/app" }, productToken: null, authorization: null, cookie: null },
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

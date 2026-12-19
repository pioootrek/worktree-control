import { expect, test, type Page, type Route } from "@playwright/test";
import type { ControllerDashboardResponse } from "../../src/shared/contracts";
import { installationPermissions } from "../../src/shared/contracts/operations";
import { dashboardFixture, FIXTURE_INSTALLATION_TOKEN as INSTALLATION_TOKEN, mountDashboard } from "./dashboard-fixture";
import { openPreferences } from "./shell-actions";

// Knowledge reads its actor from the fixture's `session.describe`, as the shell does. These tests never refuse
// that operation (the shell would end the session); Knowledge denials come from `/api/knowledge` itself.

test("signs in with the installation token once for the dashboard and knowledge", async ({ page }) => {
  // Routes registered after the fixture take precedence over its catch-all API handler.
  const f = await mountDashboard(page, undefined, { accessToken: INSTALLATION_TOKEN, openWithToken: false });
  const retired: string[] = [];
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/identity") retired.push(request.url()); });
  const knowledgeHeaders: string[] = [];
  await page.route("**/api/knowledge", route => {
    knowledgeHeaders.push(route.request().headers().authorization ?? "");
    const { operation } = route.request().postDataJSON();
    const project = { id: "shared", name: "Shared knowledge", status: "active", writable: true, revision: 1, createdAt: "2026-01-01", updatedAt: "2026-01-01" };
    if (operation === "projects") return route.fulfill({ json: { items: [project], nextOffset: null } });
    if (operation === "project") return route.fulfill({ json: project });
    return route.fulfill({ json: { items: [], nextOffset: null, total: 0, counts: { active: 0, now: 0, next: 0, blocked: 0, done: 0, all: 0 } } });
  });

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
  expect(knowledgeHeaders.length).toBeGreaterThan(0);
  expect(knowledgeHeaders.every(header => header === `Bearer ${INSTALLATION_TOKEN}`)).toBe(true);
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
  const f = await mountDashboard(page, data, { openMode: true, openWithToken: false });
  let denied = false;
  await page.route("**/api/knowledge", route => {
    const project = { id: "shared", name: "Shared knowledge", status: "active", writable: true, revision: 1, createdAt: "2026-01-01", updatedAt: "2026-01-01" };
    const { operation } = route.request().postDataJSON();
    if (denied && operation === "projects") return route.fulfill({ status: 401, json: { code: "invalid_credential", error: "Denied" } });
    if (operation === "projects") return route.fulfill({ json: { items: [project], nextOffset: null } });
    if (operation === "project") return route.fulfill({ json: project });
    return route.fulfill({ json: { items: [], nextOffset: null, total: 0, counts: { active: 0, now: 0, next: 0, blocked: 0, done: 0, all: 0 } } });
  });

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
  denied = true;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText("Could not access Knowledge in the current open session.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("Knowledge credential", { exact: true })).toHaveCount(0);
  denied = false;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue("shared");
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
  expect(f.errors).toEqual([]);
});

test("rejected shared Knowledge access keeps the Worktree Control session and offers retry", async ({ page }) => {
  const f = await mountDashboard(page, undefined, { accessToken: INSTALLATION_TOKEN, openWithToken: false });
  let denied = true;
  await page.route("**/api/knowledge", route => {
    const project = { id: "shared", name: "Shared knowledge", status: "active", writable: true, revision: 1, createdAt: "2026-01-01", updatedAt: "2026-01-01" };
    const { operation } = route.request().postDataJSON();
    if (denied && operation === "projects") return route.fulfill({ status: 403, json: { code: "knowledge_forbidden", error: "Denied" } });
    if (operation === "projects") return route.fulfill({ json: { items: [project], nextOffset: null } });
    if (operation === "project") return route.fulfill({ json: project });
    return route.fulfill({ json: { items: [], nextOffset: null, total: 0, counts: { active: 0, now: 0, next: 0, blocked: 0, done: 0, all: 0 } } });
  });
  await page.getByLabel("Access token", { exact: true }).fill(INSTALLATION_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await expect(page.getByText("Knowledge rejected the current Worktree Control session.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("Knowledge credential", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBe(INSTALLATION_TOKEN);
  await openPreferences(page);
  await expect(page.getByRole("menuitem", { name: "Sign out", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Disconnect Knowledge access" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  denied = false;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue("shared");
  expect(f.errors).toEqual([]);
});

// One credential refusal of the two parallel bootstrap reads ends the session at once (#45). The
// registry and the aggregate are read together; the session ends on the refusal of either one
// without waiting for the other, which the test holds, and what the held read returns afterwards
// reaches neither the next session nor the screen. Each hold is answered in `finally`, and every
// step waits on an observed request or a rendered state, never on a delay.

const SECOND_TOKEN = `wsi_22222222-2222-4222-8222-222222222222_${"b".repeat(64)}`;
/** The dashboard's in-memory open-mode marker: its event stream and aggregate carry it, its operations never do. */
const OPEN_MARKER = "open-mode";
const SIGN_IN = "Sign in to Worktree Control";
const unauthenticated = (reason: string) => ({ status: 401, json: { error: { category: "unauthenticated", status: 401, reason, retry: "reauthenticate", effect: null } } });
const emitChange = (page: Page, kinds: string[], revision: number) => page.evaluate(({ kinds, revision }) => {
  (window as unknown as { fixtureEvents: { emit(type: string, data: unknown): void } }).fixtureEvents.emit(
    "changed", { epoch: "fixture", revision, kinds, projectIds: ["web"], allProjects: false, at: "2026-01-01T12:00:01.000Z" },
  );
}, { kinds, revision });
const storedToken = (page: Page) => page.evaluate(() => sessionStorage.getItem("worktree-control-token"));
const activeStreams = (page: Page) => page.evaluate(() => (window as unknown as { fixtureEvents: { active: number } }).fixtureEvents.active);

/** The default fixture's one parentless registration as `project.list` releases it to full authority. */
const registryAnswer = (name: string) => ({
  items: [{ projectId: null, name, status: null, registrations: [{ registrationId: "web", name, port: 3000, phase: "stopped", worktreePath: "/fixture/web", claim: "none" }], registrationsTruncated: false }],
  nextCursor: null,
});
/** The description of an open installation (the default fixture has no Knowledge project). */
const openDescription = () => ({
  actor: { kind: "installation", accountId: null }, mode: "open", listener: "api", fullAuthority: true, installationPermissions: [...installationPermissions],
  projects: [], projectsTruncated: false, freshLogin: { state: "exempt", validUntil: null },
});
/** An aggregate of the ended token session, distinguishable on screen from every answer of the current one. */
const staleAggregate = () => {
  const stale = dashboardFixture();
  stale.projects[0].project.name = "Stale Web";
  stale.authentication = { mode: "token", listen: "127.0.0.1:47831" };
  return stale;
};

/** One request the test holds: `present` settles once it is held; `release` answers it once and waits until the page received the answer. */
function hold() {
  let signal!: () => void;
  const state = {
    route: null as Route | null,
    taken: false,
    present: new Promise<void>(resolve => { signal = resolve; }),
    capture(route: Route) { state.taken = true; state.route = route; signal(); },
    async release(answer: (route: Route) => Promise<void>) {
      const route = state.route;
      if (!route) return;
      state.route = null;
      // Settles with the whole answer received, or at once when the page aborted the request first.
      const delivered = route.request().response().then(response => response?.finished());
      // A request the page aborted cannot be answered; that is not what these tests check.
      await answer(route).catch(() => undefined);
      await delivered;
    },
  };
  return state;
}

/**
 * A live update sent after the held answer arrived. React applies one state's queued updates in
 * order, so once the update is on screen, anything the stale answer changed or cleared is too.
 */
async function applyLiveUpdate(page: Page, data: ControllerDashboardResponse, revision: number) {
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
  const data = dashboardFixture();
  const f = await mountDashboard(page, data, { acceptedTokens: [INSTALLATION_TOKEN, SECOND_TOKEN] });
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  const aggregate = hold();
  try {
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

    await page.getByLabel("Access token", { exact: true }).fill(SECOND_TOKEN);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
    await expect.poll(() => activeStreams(page)).toBe(1);

    // The ended session's aggregate arrives late; it neither replaces nor clears the new session's data.
    await aggregate.release(route => route.fulfill({ json: staleAggregate() }));
    await applyLiveUpdate(page, data, 2);
    expect(await storedToken(page)).toBe(SECOND_TOKEN);
    expect(await activeStreams(page)).toBe(1);
  } finally {
    await aggregate.release(route => route.fulfill({ json: staleAggregate() }));
  }
  expect(f.errors).toEqual([]);
});

test("an aggregate refusal ends the session while the parallel registry read is still held", async ({ page }) => {
  const data = dashboardFixture();
  const f = await mountDashboard(page, data, { acceptedTokens: [INSTALLATION_TOKEN, SECOND_TOKEN] });
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  const registry = hold();
  try {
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

    await page.getByLabel("Access token", { exact: true }).fill(SECOND_TOKEN);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(card.getByText("Fixture Web", { exact: true })).toBeVisible();
    await expect.poll(() => activeStreams(page)).toBe(1);

    // The ended session's registry answer arrives late; it neither renames nor clears the new session's projects.
    await registry.release(route => route.fulfill({ json: registryAnswer("Stale Web") }));
    await applyLiveUpdate(page, data, 2);
    expect(await storedToken(page)).toBe(SECOND_TOKEN);
    expect(await activeStreams(page)).toBe(1);
  } finally {
    await registry.release(route => route.fulfill({ json: registryAnswer("Stale Web") }));
  }
  expect(f.errors).toEqual([]);
});

test("a registry refusal for open mode discards the token and starts an open session while the aggregate is held", async ({ page }) => {
  const data = dashboardFixture();
  // The fixture's catch-all accepts the open session's marker for the event stream and the aggregate only;
  // this test answers its operations, which must carry no credential.
  const f = await mountDashboard(page, data, { acceptedTokens: [INSTALLATION_TOKEN, OPEN_MARKER] });
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  const aggregate = hold();
  const openCalls: Array<{ operation: string; authorization: string | null; cookie: string | null; productToken: string | null }> = [];
  try {
    await page.route("**/api/dashboard", route => {
      if (!aggregate.taken && route.request().headers()["x-worktree-control-token"] === INSTALLATION_TOKEN) return aggregate.capture(route);
      return route.fallback();
    });
    await page.route("**/api/operations/*", async route => {
      const headers = route.request().headers();
      const operation = new URL(route.request().url()).pathname.slice("/api/operations/".length);
      if (headers.authorization === `Bearer ${INSTALLATION_TOKEN}`) {
        if (operation !== "project.list") return route.fallback();
        // The installation switched to open mode; refused only once the sibling aggregate request is present and held.
        await aggregate.present;
        return route.fulfill(unauthenticated("credential_in_open_mode")).catch(() => undefined);
      }
      const call = { operation, authorization: headers.authorization ?? null, cookie: headers.cookie ?? null, productToken: headers["x-worktree-control-token"] ?? null };
      openCalls.push(call);
      if (call.authorization !== null || call.cookie !== null || call.productToken !== null) return route.fulfill(unauthenticated("credential_in_open_mode"));
      if (operation === "session.describe") return route.fulfill({ json: openDescription() });
      if (operation === "project.list") return route.fulfill({ json: registryAnswer("Fixture Web") });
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
    await expect.poll(() => activeStreams(page)).toBe(1);
    await openPreferences(page);
    await expect(page.getByRole("menuitem", { name: "Sign out", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");

    // The token session's aggregate arrives late; it neither replaces the open session's data nor its mode.
    await aggregate.release(route => route.fulfill({ json: staleAggregate() }));
    await applyLiveUpdate(page, data, 2);
    await expect(page.getByText("Open mode — no authentication (127.0.0.1:47831)")).toBeVisible();
    expect(await storedToken(page)).toBeNull();
    expect(openCalls.every(call => call.authorization === null && call.cookie === null && call.productToken === null)).toBe(true);
  } finally {
    await aggregate.release(route => route.fulfill({ json: staleAggregate() }));
  }
  expect(f.errors).toEqual([]);
});

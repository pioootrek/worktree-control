import { expect, test, type Locator, type Page } from "@playwright/test";
import { dashboardFixture, emitChange, FIXTURE_INSTALLATION_TOKEN, mountDashboard, openStreams, type FixtureDashboard } from "./dashboard-fixture";
import { mcpCoordinationFixture, mcpDiagnosticsFixture } from "./mcp-sessions-fixture";
import { openPreferences, openView, selectLanguage } from "./shell-actions";
import { disabledDiagnostics, systemRefusal } from "./system-fixture";
import { translate } from "../../src/i18n/messages";

const DENIED = systemRefusal("forbidden", 403, "permission_denied", null);

/** The dashboard after its own first reads of the diagnostics, so a test counts the System view's reads alone. */
async function mountStarted(page: Page, data: FixtureDashboard) {
  const f = await mountDashboard(page, data);
  await expect.poll(() => f.system.calls.filter(call => call.operation === "diagnostics.mcp").length).toBe(2);
  return f;
}

/** The System view holds the MCP state; on a phone the sidebar opens first. */
async function openSystem(page: Page, width = 1280) {
  if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
  await openView(page, "layout.system");
  return page.locator("[data-mcp-sessions]");
}

/** The first value of the term whose text is exactly `label` within `scope`. */
const term = (scope: Locator, label: string) => scope.locator("dl > div").filter({ has: scope.page().getByText(label, { exact: true }) }).locator("dd").first();

for (const width of [320, 390, 1366, 1440]) {
  test(`System shows where agents connect and how many places they take at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const { requests, errors } = await mountDashboard(page);
    let reads = 0;
    await page.route("**/api/operations/diagnostics.mcp", route => { reads++; return route.fulfill({ json: mcpDiagnosticsFixture() }); });
    const panel = await openSystem(page, width);
    const places = panel.locator("[data-mcp-places]");
    const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await expect(page.locator("[data-system-view]")).toContainText("Agents can connect.");
    await expect(panel).toContainText("Address for agents");
    await expect(panel).toContainText("http://127.0.0.1:47832/mcp/operations");
    // Nobody used the removed address, so nothing is said about it.
    await expect(panel.locator("[data-mcp-removed-address]")).toHaveCount(0);
    // The occupancy is readable without opening anything; the rest waits behind its title.
    await expect(places).toHaveAttribute("data-mcp-places", "reported");
    await expect(places).toContainText("14 / 64");
    await expect(places.getByText("Being opened", { exact: true })).toHaveCount(0);
    const title = places.getByRole("button", { name: "Places for agents", exact: true });
    await title.focus();
    await page.keyboard.press("Enter");
    await expect(title).toHaveAttribute("aria-expanded", "true");
    for (const [label, value] of [
      ["Open sessions", "10"], ["Of these, not used yet", "2"], ["Being opened", "3"], ["Finishing their last requests", "1"], ["Most places of one account / limit", "9 / 32"],
      ["Let in", "23"], ["Refused: no free place", "0"], ["Refused: account limit", "5"], ["Refused: attempts too frequent", "4"],
      ["One account", "8 at once · then 1 every 10 s"], ["Everyone together", "16 at once · then 1 every 5 s"],
    ] as const) await expect(term(places, label)).toHaveText(value);
    await expect(places).toContainText("Oldest waiting 45 s; an unused one frees its place after 120 s");
    await expect(panel).toContainText("CPU Unknown");
    await panel.getByRole("button", { name: "Controller resources", exact: true }).click();
    await expect(term(panel, "Open network connections to MCP")).toHaveText("6");
    const before = reads;
    await panel.getByRole("button", { name: "Refresh the MCP state", exact: true }).click();
    await expect.poll(() => reads).toBeGreaterThan(before);
    await fits();
    await page.screenshot({ path: test.info().outputPath("mcp-places.png"), fullPage: true, animations: "disabled" });
    await selectLanguage(page);
    await expect(panel.getByRole("heading", { name: translate("pl", "mcpSessions.title"), exact: true })).toBeVisible();
    await expect(places.getByRole("heading", { name: translate("pl", "mcpSessions.places.title"), exact: true })).toBeVisible();
    await expect(places).toContainText("14 / 64");
    await expect(term(places, translate("pl", "mcpSessions.places.ownerBurst"))).toHaveText(translate("pl", "mcpSessions.places.burst", { count: 8, seconds: 10 }));
    await fits();
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("MCP polling is active-only, non-overlapping, stale on error and clears denied observations", async ({ page }) => {
  await page.clock.install();
  const data = dashboardFixture();
  const { errors } = await mountStarted(page, data);
  let reads = 0;
  let outcome: "ok" | "error" | "denied" = "ok";
  await page.route("**/api/operations/diagnostics.mcp", route => { reads++; return route.fulfill(outcome === "ok" ? { json: mcpDiagnosticsFixture() } : outcome === "denied" ? DENIED : systemRefusal("unavailable", 503, "diagnostics_unavailable", null, "retry")); });
  await openView(page, "dashboard.navResources");
  await page.clock.runFor(10_000);
  expect(reads).toBe(0);
  const panel = await openSystem(page);
  await expect(panel).toContainText("14 / 64");
  const visibleReads = reads;
  await page.evaluate(() => Object.defineProperty(document, "hidden", { configurable: true, value: true }));
  await page.clock.runFor(5000);
  expect(reads).toBe(visibleReads);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => reads).toBeGreaterThan(visibleReads);
  outcome = "error";
  await page.clock.runFor(5000);
  await expect(panel).toContainText("The MCP state could not be read");
  await expect(panel).toContainText("Stale data");
  await expect(panel).toContainText("14 / 64");
  outcome = "denied";
  await panel.getByRole("button", { name: "Refresh the MCP state" }).click();
  await expect(panel).toContainText("This view requires owner or installation authority");
  await expect(panel).not.toContainText("14 / 64");
  const deniedReads = reads;
  await page.clock.runFor(10_000);
  expect(reads).toBe(deniedReads);
  await openView(page, "dashboard.navWorktrees");
  await expect(panel).toHaveCount(0);
  await page.clock.runFor(10_000);
  expect(reads).toBe(deniedReads);
  await openSystem(page);
  await expect(panel).toContainText("This view requires owner or installation authority");
  await page.clock.runFor(10_000);
  expect(reads).toBe(deniedReads);
  await selectLanguage(page);
  await expect(panel.getByRole("heading", { name: translate("pl", "mcpSessions.title"), exact: true })).toBeVisible();
  await page.clock.runFor(10_000);
  expect(reads).toBe(deniedReads);
  data.projects[0].runtime.phase = "running";
  // The list alone carries the state of a registration of no project.
  const started = page.waitForResponse("**/api/operations/project.list");
  await emitChange(page, ["runtime"], ["web"]);
  await started;
  await page.clock.runFor(10_000);
  expect(reads).toBe(deniedReads);
  outcome = "ok";
  await panel.getByRole("button", { name: translate("pl", "mcpSessions.refresh") }).click();
  await expect(panel).toContainText("14 / 64");
  expect(reads).toBe(deniedReads + 1);
  expect(errors).toEqual([]);
});

test("MCP loading read is cancelled when leaving System; empty and disabled remain distinct", async ({ page }) => {
  await page.clock.install();
  const data = dashboardFixture();
  data.projects = [];
  await mountStarted(page, data);
  let release = () => {};
  let reads = 0;
  await page.route("**/api/operations/diagnostics.mcp", async route => {
    reads++;
    await new Promise<void>(resolve => { release = resolve; });
    await route.fulfill({ json: disabledDiagnostics() }).catch(() => {});
  });
  const panel = await openSystem(page);
  await expect(panel).toContainText("Reading the MCP state");
  await expect.poll(() => reads).toBe(1);
  await page.clock.runFor(5000);
  expect(reads).toBe(1);
  await openView(page, "dashboard.navWorktrees");
  await expect(panel).toHaveCount(0);
  release();
  await page.unroute("**/api/operations/diagnostics.mcp");
  const fixture = mcpDiagnosticsFixture();
  Object.assign(fixture.mcp!.coordination!, { slots: 0, pending: 0, live: 0, unused: 0, draining: 0, oldestUnusedSeconds: null });
  await page.route("**/api/operations/diagnostics.mcp", route => route.fulfill({ json: fixture }));
  await openSystem(page);
  await expect(panel).toContainText("0 / 64");
  await page.route("**/api/operations/diagnostics.mcp", route => route.fulfill({ json: { ...fixture, mcp: null, status: "disabled" } }));
  await page.getByRole("button", { name: "Refresh the MCP state" }).click();
  await expect(panel).toContainText("The MCP server is disabled.");
});

test("held diagnostics time out in System, and Resources updates its runtime metrics without them", async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    // Make the browser's native timeout signal follow Playwright's controlled clock.
    AbortSignal.timeout = milliseconds => {
      const controller = new AbortController();
      window.setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), milliseconds);
      return controller.signal;
    };
  });
  const data = dashboardFixture();
  data.projects[0].runtime.phase = "running";
  const { errors } = await mountStarted(page, data);
  let metricsReads = 0;
  let diagnosticsReads = 0;
  let release = () => {};
  await page.route("**/api/operations/runtime.metrics", route => {
    metricsReads++;
    return route.fulfill({ json: { items: [{ registrationId: "web", resources: {
      ...data.projects[0].runtime.resources, status: "available", currentRssBytes: metricsReads * 1024 * 1024,
      cpuPercent: metricsReads, processCount: 1, sampledAt: new Date(Date.now() + metricsReads * 1000).toISOString(), sampleAgeSeconds: 0,
    } }], nextCursor: null } });
  });
  await page.route("**/api/operations/diagnostics.mcp", async route => {
    diagnosticsReads++;
    await new Promise<void>(resolve => { release = resolve; });
    await route.fulfill({ json: mcpDiagnosticsFixture() }).catch(() => {});
  });
  const panel = await openSystem(page);
  await expect(panel).toContainText("Reading the MCP state");
  await expect.poll(() => diagnosticsReads).toBe(1);
  await page.clock.runFor(5000);
  expect(diagnosticsReads).toBe(1);
  await page.clock.runFor(5001);
  await expect(panel).toContainText("The MCP state could not be read");
  // Only Resources shows the servers' figures, so System polled none.
  expect(metricsReads).toBe(0);
  // The next diagnostics read is held again when the user leaves for Resources.
  await page.clock.runFor(5000);
  await expect.poll(() => diagnosticsReads).toBe(2);
  await openView(page, "dashboard.navResources");
  await expect.poll(() => metricsReads).toBeGreaterThan(0);
  const readsBefore = metricsReads;
  await page.clock.runFor(5000);
  await expect.poll(() => metricsReads).toBeGreaterThan(readsBefore);
  await expect(page.locator("[data-resource-metrics]")).toContainText(`${metricsReads.toFixed(1)} MiB`);
  expect(diagnosticsReads).toBe(2);
  await expect.poll(() => openStreams(page)).toBe(1);
  release();
  expect(errors).toEqual([]);
});

test("a runtime metrics request outlives the next polls instead of being sent again", async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => {
    AbortSignal.timeout = milliseconds => {
      const controller = new AbortController();
      window.setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), milliseconds);
      return controller.signal;
    };
  });
  const data = dashboardFixture();
  data.projects[0].runtime.phase = "running";
  let reads = 0;
  // Register before mounting so the first metrics read is also held.
  await page.addInitScript(() => {
    const nativeFetch = window.fetch.bind(window);
    Object.assign(window, { fixtureMetricsRelease: null });
    window.fetch = (async (input, init) => {
      if (input !== "/api/operations/runtime.metrics") return nativeFetch(input, init);
      await new Promise<void>((resolve, reject) => {
        Object.assign(window, { fixtureMetricsRelease: resolve });
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
      return nativeFetch(input, init);
    }) as typeof fetch;
  });
  const { errors } = await mountDashboard(page, data);
  await page.route("**/api/operations/runtime.metrics", route => {
    reads++;
    return route.fulfill({ json: { items: [{ registrationId: "web", resources: {
      ...data.projects[0].runtime.resources, status: "available", currentRssBytes: 42 * 1024 * 1024,
      cpuPercent: 12, sampledAt: new Date().toISOString(), sampleAgeSeconds: 0,
    } }], nextCursor: null } });
  });
  await openView(page, "dashboard.navResources");
  await expect.poll(() => page.evaluate(() => typeof (window as unknown as { fixtureMetricsRelease: unknown }).fixtureMetricsRelease)).toBe("function");
  await page.clock.runFor(12_000);
  await page.evaluate(() => (window as unknown as { fixtureMetricsRelease(): void }).fixtureMetricsRelease());
  await expect(page.locator("[data-resource-metrics]")).toContainText("42.0 MiB");
  expect(reads).toBe(1);
  expect(errors).toEqual([]);
});

test("a new credential can read diagnostics after the previous credential was denied", async ({ page }) => {
  await page.clock.install();
  const denied = FIXTURE_INSTALLATION_TOKEN;
  const allowed = `wsi_22222222-2222-4222-8222-222222222222_${"b".repeat(64)}`;
  const { errors, operations } = await mountDashboard(page, dashboardFixture(), { accessToken: denied, acceptedTokens: [denied, allowed] });
  await page.route("**/api/operations/diagnostics.mcp", route => route.fulfill(route.request().headers().authorization === `Bearer ${denied}`
    ? DENIED : { json: mcpDiagnosticsFixture() }));
  const panel = await openSystem(page);
  await expect(panel).toContainText("This view requires owner or installation authority");
  await openPreferences(page);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await page.getByLabel("Access token", { exact: true }).fill(allowed);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(panel).toContainText("14 / 64");
  // The new session is described with the new bearer alone.
  const firstAllowed = operations.findIndex(call => call.authorization === `Bearer ${allowed}`);
  expect(firstAllowed).toBeGreaterThan(0);
  expect(operations.slice(0, firstAllowed).every(call => call.authorization === `Bearer ${denied}`)).toBe(true);
  expect(operations.slice(firstAllowed).every(call => call.authorization === `Bearer ${allowed}` && call.productToken === null)).toBe(true);
  expect(errors).toEqual([]);
});

for (const width of [320, 1440]) {
  test(`System without a project can return to onboarding and open registration at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const data = dashboardFixture();
    data.projects = [];
    const { requests, errors } = await mountDashboard(page, data);
    await page.route("**/api/operations/diagnostics.mcp", route => route.fulfill({ json: mcpDiagnosticsFixture() }));
    await expect(page.getByRole("button", { name: "Add repository", exact: true })).toBeVisible();
    const panel = await openSystem(page, width);
    await expect(panel).toContainText("14 / 64");
    if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await openView(page, "dashboard.navWorktrees");
    const add = page.getByRole("button", { name: "Add repository", exact: true });
    await add.click();
    // Registration opens project management on its create form (D3-3b); its view heading takes focus once read.
    const dialog = page.getByRole("dialog", { name: "Manage projects", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "Add project", exact: true, level: 3 })).toBeFocused();
    await expect(dialog.getByLabel("Name", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Add", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(add).toBeFocused();
    await openSystem(page, width);
    await expect(panel).toContainText("14 / 64");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("places for agents: unread stays unknown, zero is a reading, limits come from data, denial hides it", async ({ page }) => {
  const { errors } = await mountDashboard(page);
  let variant: "unread" | "zero" | "unknown-age" | "denied" = "unread";
  await page.route("**/api/operations/diagnostics.mcp", route => {
    if (variant === "denied") return route.fulfill(DENIED);
    const body = mcpDiagnosticsFixture();
    const mcp = body.mcp!;
    if (variant === "unread") mcp.coordination = null;
    else if (variant === "unknown-age") mcp.coordination = { ...mcpCoordinationFixture(mcp.observedAt), oldestUnusedSeconds: null };
    else mcp.coordination = {
      ...mcpCoordinationFixture(mcp.observedAt), slots: 0, limit: 40, ownerLimit: 10, largestOwnerSlots: 0,
      pending: 0, live: 0, unused: 0, draining: 0, oldestUnusedSeconds: null,
      limiter: { trackedOwners: 0, maxOwners: 100, ownerBurst: 4, ownerRefillMs: 2500, globalBurst: 6, globalRefillMs: 1500 },
      attempts: { admitted: 0, rateRefused: 0, ownerRefused: 0, globalRefused: 0 },
    };
    return route.fulfill({ json: body });
  });
  const panel = await openSystem(page);
  const places = panel.locator("[data-mcp-places]");
  const refresh = panel.getByRole("button", { name: "Refresh the MCP state", exact: true });
  const openPlaces = async () => {
    const title = places.getByRole("button", { name: "Places for agents", exact: true });
    if (await title.getAttribute("aria-expanded") === "false") await title.click();
  };
  await expect(places).toHaveAttribute("data-mcp-places", "unavailable");
  await expect(places).toContainText("Unknown");
  await openPlaces();
  await expect(places).toContainText("The number of taken places could not be read");
  await expect(places.locator("dl")).toHaveCount(0);
  await expect(page.locator("[data-system-view]")).toContainText("its free places are unknown");
  variant = "zero";
  await refresh.click();
  await expect(places).toHaveAttribute("data-mcp-places", "reported");
  await expect(places).toContainText("0 / 40");
  await openPlaces();
  await expect(term(places, "Most places of one account / limit")).toHaveText("0 / 10");
  await expect(term(places, "One account")).toHaveText("4 at once · then 1 every 2.5 s");
  await expect(places).not.toContainText("The age of the oldest is unknown");
  variant = "unknown-age";
  await refresh.click();
  await expect(places).toContainText("The age of the oldest is unknown");
  await expect(places).toContainText("14 / 64");
  variant = "denied";
  await refresh.click();
  await expect(panel).toContainText("This view requires owner or installation authority");
  await expect(places).toHaveCount(0);
  await expect(panel).not.toContainText("/mcp/operations");
  expect(errors).toEqual([]);
});

for (const width of [320, 1440]) {
  test(`System says what to do once a client used the removed address at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const { errors } = await mountDashboard(page);
    await page.route("**/api/operations/diagnostics.mcp", route => {
      const body = mcpDiagnosticsFixture();
      body.mcp!.removedAddressRequests = 1234;
      return route.fulfill({ json: body });
    });
    const panel = await openSystem(page, width);
    const notice = panel.locator("[data-mcp-removed-address]");
    await expect(notice).toHaveText(translate("en", "mcpSessions.removedAddress", { count: "1,234" }));
    await expect(panel).toContainText("http://127.0.0.1:47832/mcp/operations");
    // A count since the start does not say that the client is still wrong, so the verdict stays.
    await expect(page.locator("[data-system-view]")).toContainText("Agents can connect.");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: test.info().outputPath("mcp-removed-address.png"), fullPage: true, animations: "disabled" });
    await selectLanguage(page);
    await expect(notice).toContainText("Zmień go w konfiguracji tego klienta");
    expect(errors).toEqual([]);
  });
}

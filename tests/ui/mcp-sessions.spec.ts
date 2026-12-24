import { expect, test, type Locator, type Page } from "@playwright/test";
import { dashboardFixture, emitChange, FIXTURE_INSTALLATION_TOKEN, mountDashboard, openStreams, type FixtureDashboard } from "./dashboard-fixture";
import { mcpCoordinationFixture, mcpDiagnosticsFixture } from "./mcp-sessions-fixture";
import { openPreferences, selectLanguage } from "./shell-actions";
import { disabledDiagnostics, systemRefusal } from "./system-fixture";
import { translate } from "../../src/i18n/messages";

const DENIED = systemRefusal("forbidden", 403, "permission_denied", null);

/** The dashboard after its own first reads of the diagnostics, so a test counts the Sessions view's reads alone. */
async function mountStarted(page: Page, data: FixtureDashboard) {
  const f = await mountDashboard(page, data);
  await expect.poll(() => f.system.calls.filter(call => call.operation === "diagnostics.mcp").length).toBe(2);
  return f;
}

/** The first value of the term whose text is exactly `label` within `scope`. */
const term = (scope: Locator, label: string) => scope.locator("dl > div").filter({ has: scope.page().getByText(label, { exact: true }) }).locator("dd").first();

for (const width of [320, 390, 1366, 1440]) {
  test(`MCP sessions observations and accessible sorting at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const { requests, errors } = await mountDashboard(page);
    let reads = 0;
    await page.route("**/api/operations/diagnostics.mcp", route => { reads++; return route.fulfill({ json: mcpDiagnosticsFixture() }); });
    if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await page.getByRole("navigation").getByRole("button", { name: "Resources", exact: true }).click();
    await page.getByRole("tab", { name: "Sessions", exact: true }).click();
    const panel = page.locator("[data-mcp-sessions]");
    await expect(panel).toContainText("5 / 128");
    await expect(panel).toContainText("Details are incomplete");
    await expect(panel).toContainText("CPU Unknown");
    await expect(panel).toContainText("No qualifying activity");
    // One table at every width; the rest of the figures wait behind their titles.
    await expect(panel.locator("table")).toHaveCount(1);
    await expect(panel.getByText("History has no session labels.")).toHaveCount(0);
    await panel.getByRole("button", { name: "Recent closures and refusals", exact: true }).click();
    await expect(panel).toContainText("History has no session labels.");
    const visibleRows = panel.locator("[data-session-label]");
    await expect(visibleRows.first()).toHaveAttribute("data-session-label", "1");
    const sort = panel.getByRole("button", { name: "Sort by idle time", exact: true });
    await sort.focus();
    await page.keyboard.press("Enter");
    await expect(visibleRows.first()).toHaveAttribute("data-session-label", "4");
    await expect(panel.locator('th[aria-sort="descending"]')).toContainText("Idle time");
    await page.keyboard.press("Enter");
    await expect(visibleRows.first()).toHaveAttribute("data-session-label", "1");
    const details = panel.getByRole("button", { name: "Details of session #1", exact: true });
    await details.click();
    await expect(details).toHaveAttribute("aria-expanded", "true");
    await expect(term(panel, "Lifetime remaining")).toHaveText(/^(7 h|6 h 59 min)$/);
    await expect(term(panel, "Renewal policy / timers")).toHaveText("Renewing · 1");
    await details.click();
    await expect(panel.getByText("Lifetime remaining", { exact: true })).toHaveCount(0);
    const search = panel.getByRole("searchbox", { name: "Search sessions", exact: true });
    await search.fill("stopped: idle");
    await expect(visibleRows).toHaveCount(1);
    await expect(visibleRows).toHaveAttribute("data-session-label", "4");
    await search.fill("#9");
    await expect(panel).toContainText("No session matches.");
    await panel.getByRole("button", { name: "Clear search", exact: true }).click();
    await expect(visibleRows).toHaveCount(4);
    await panel.getByRole("button", { name: "Effective policy", exact: true }).click();
    await expect(term(panel, "Absolute lifetime")).toHaveText("8 h");
    await expect(term(panel, "Idle after transport interruption")).toHaveText("15 min");
    const before = reads;
    await panel.getByRole("button", { name: "Refresh sessions" }).click();
    await expect.poll(() => reads).toBeGreaterThan(before);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: test.info().outputPath("mcp-sessions.png"), fullPage: true, animations: "disabled" });
    await selectLanguage(page);
    await expect(page.getByRole("tab", { name: "Sesje", exact: true })).toBeVisible();
    await expect(panel).toContainText("Zasoby kontrolera");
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
  await page.getByRole("navigation").getByRole("button", { name: "Resources", exact: true }).click();
  expect(reads).toBe(0);
  await page.getByRole("tab", { name: "Sessions", exact: true }).click();
  const panel = page.locator("[data-mcp-sessions]");
  await expect(panel).toContainText("5 / 128");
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
  await expect(panel).toContainText("Could not refresh sessions");
  await expect(panel).toContainText("Stale data");
  await expect(panel).toContainText("5 / 128");
  outcome = "denied";
  await panel.getByRole("button", { name: "Refresh sessions" }).click();
  await expect(panel).toContainText("This view requires owner or installation authority");
  await expect(panel).not.toContainText("5 / 128");
  const deniedReads = reads;
  await page.clock.runFor(10_000);
  expect(reads).toBe(deniedReads);
  await page.getByRole("tab", { name: /^Storage/ }).click();
  await page.clock.runFor(10_000);
  expect(reads).toBe(deniedReads);
  await page.getByRole("tab", { name: "Sessions", exact: true }).click();
  await expect(panel).toContainText("This view requires owner or installation authority");
  await page.clock.runFor(10_000);
  expect(reads).toBe(deniedReads);
  await selectLanguage(page);
  await expect(page.getByRole("tab", { name: "Sesje", exact: true })).toBeVisible();
  await page.clock.runFor(10_000);
  expect(reads).toBe(deniedReads);
  data.projects[0].runtime.phase = "running";
  await emitChange(page, ["runtime"], ["web"]);
  await expect(page.locator("[data-resources-dashboard]")).toContainText(translate("pl", "resourceView.activeServers", { count: 1 }));
  await page.clock.runFor(10_000);
  expect(reads).toBe(deniedReads);
  outcome = "ok";
  await panel.getByRole("button", { name: translate("pl", "mcpSessions.refresh") }).click();
  await expect(panel).toContainText("5 / 128");
  expect(reads).toBe(deniedReads + 1);
  expect(errors).toEqual([]);
});

test("MCP loading read is cancelled when leaving Sessions; empty and disabled remain distinct", async ({ page }) => {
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
  await page.getByRole("navigation").getByRole("button", { name: "Resources", exact: true }).click();
  await page.getByRole("tab", { name: "Sessions", exact: true }).click();
  await expect(page.locator("[data-mcp-sessions]")).toContainText("Loading sessions");
  await expect.poll(() => reads).toBe(1);
  await page.clock.runFor(5000);
  expect(reads).toBe(1);
  await page.getByRole("tab", { name: /^Storage/ }).click();
  release();
  await page.unroute("**/api/operations/diagnostics.mcp");
  const fixture = mcpDiagnosticsFixture();
  fixture.mcp!.sessions = []; fixture.mcp!.truncated = 0; fixture.mcp!.omittedSessions = 0;
  await page.route("**/api/operations/diagnostics.mcp", route => route.fulfill({ json: fixture }));
  await page.getByRole("tab", { name: "Sessions", exact: true }).click();
  await expect(page.locator("[data-mcp-sessions]")).toContainText("No retained sessions.");
  await page.route("**/api/operations/diagnostics.mcp", route => route.fulfill({ json: { ...fixture, mcp: null, status: "disabled" } }));
  await page.getByRole("button", { name: "Refresh sessions" }).click();
  await expect(page.locator("[data-mcp-sessions]")).toContainText("The MCP server is disabled.");
});


test("held and timed-out diagnostics leave runtime metrics updating independently", async ({ page }) => {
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
  await page.getByRole("navigation").getByRole("button", { name: "Resources", exact: true }).click();
  await page.getByRole("tab", { name: "Sessions", exact: true }).click();
  const panel = page.locator("[data-mcp-sessions]");
  await expect(panel).toContainText("Loading sessions");
  await expect.poll(() => diagnosticsReads).toBe(1);
  await expect.poll(() => metricsReads).toBeGreaterThan(0);
  const readsBefore = metricsReads;
  await page.clock.runFor(5000);
  await expect.poll(() => metricsReads).toBeGreaterThan(readsBefore);
  expect(diagnosticsReads).toBe(1);
  const heldReads = metricsReads;
  await expect(page.locator("[data-resource-metrics]")).toContainText(`${heldReads.toFixed(1)} MiB`);
  await page.clock.runFor(5001);
  await expect(panel).toContainText("Could not refresh sessions");
  await expect.poll(() => metricsReads).toBeGreaterThan(heldReads);
  await expect(page.locator("[data-resource-metrics]")).toContainText(`${metricsReads.toFixed(1)} MiB`);
  await expect.poll(() => openStreams(page)).toBe(1);
  release();
  expect(errors).toEqual([]);
});

test("runtime metrics keep their request lifetime outside Sessions", async ({ page }) => {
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
  await page.getByRole("navigation").getByRole("button", { name: "Resources", exact: true }).click();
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
  await page.getByRole("navigation").getByRole("button", { name: "Resources", exact: true }).click();
  await page.getByRole("tab", { name: "Sessions", exact: true }).click();
  await expect(page.locator("[data-mcp-sessions]")).toContainText("This view requires owner or installation authority");
  await openPreferences(page);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await page.getByLabel("Access token", { exact: true }).fill(allowed);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator("[data-mcp-sessions]")).toContainText("5 / 128");
  // The new session is described with the new bearer alone.
  const firstAllowed = operations.findIndex(call => call.authorization === `Bearer ${allowed}`);
  expect(firstAllowed).toBeGreaterThan(0);
  expect(operations.slice(0, firstAllowed).every(call => call.authorization === `Bearer ${denied}`)).toBe(true);
  expect(operations.slice(firstAllowed).every(call => call.authorization === `Bearer ${allowed}` && call.productToken === null)).toBe(true);
  expect(errors).toEqual([]);
});

for (const width of [320, 1440]) {
  test(`zero-project Sessions can return to onboarding and open registration at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const data = dashboardFixture();
    data.projects = [];
    const { requests, errors } = await mountDashboard(page, data);
    await page.route("**/api/operations/diagnostics.mcp", route => route.fulfill({ json: mcpDiagnosticsFixture() }));
    const navigate = async (name: string) => {
      if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
      await page.getByRole("navigation").getByRole("button", { name, exact: true }).click();
    };
    await expect(page.getByRole("button", { name: "Add repository", exact: true })).toBeVisible();
    await navigate("Resources");
    await page.getByRole("tab", { name: "Sessions", exact: true }).click();
    await expect(page.locator("[data-mcp-sessions]")).toContainText("5 / 128");
    await navigate("Worktrees");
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
    await navigate("Resources");
    await expect(page.getByRole("tab", { name: "Sessions", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("[data-mcp-sessions]")).toContainText("5 / 128");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

async function openSessions(page: Page, width: number) {
  if (width < 768) await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
  await page.getByRole("navigation").getByRole("button", { name: "Resources", exact: true }).click();
  await page.getByRole("tab", { name: "Sessions", exact: true }).click();
  const panel = page.locator("[data-mcp-sessions]");
  return { panel, shared: panel.locator("[data-mcp-coordination]"), legacy: panel.locator("[data-mcp-legacy]") };
}

for (const width of [320, 390, 1366, 1440]) {
  test(`shared MCP capacity stays distinct from legacy /mcp counts at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const { requests, errors } = await mountDashboard(page);
    await page.route("**/api/operations/diagnostics.mcp", route => route.fulfill({ json: mcpDiagnosticsFixture() }));
    const { shared, legacy } = await openSessions(page, width);
    await expect(shared).toHaveAttribute("data-mcp-coordination", "reported");
    await expect(shared.getByRole("heading", { name: "Shared MCP capacity", exact: true })).toBeVisible();
    // The occupancy is readable without opening anything; the rest is progressive disclosure.
    await expect(shared).toContainText("14 / 64");
    await expect(shared.getByText("Pending initializations", { exact: true })).toHaveCount(0);
    await shared.getByRole("button", { name: "Shared MCP capacity", exact: true }).click();
    await expect(term(shared, "Busiest owner / limit")).toHaveText("9 / 32");
    await expect(term(shared, "Awaiting first use")).toHaveText("2");
    await expect(shared).toContainText("Oldest waiting 45 s; first use due within 120 s");
    await expect(shared).toContainText("Free places do not guarantee admission");
    await expect(shared).not.toContainText("128");
    await expect(shared).not.toContainText("Unknown");
    await expect(legacy.getByRole("heading", { name: "Legacy /mcp sessions", exact: true })).toBeVisible();
    await expect(legacy).toContainText("5 / 128");
    await expect(legacy).not.toContainText("14 / 64");
    for (const [label, value] of [["Legacy /mcp", "5"], ["Pending initializations", "1"], ["Live /mcp/operations sessions", "7"], ["Draining", "1"]] as const) {
      await expect(term(shared, label)).toHaveText(value);
    }
    for (const [label, value] of [
      ["Admitted by the budget", "23"], ["Refused: initialize rate", "2"], ["Refused: owner limit", "1"], ["Refused: pool full", "0"],
      ["Per owner", "burst 8 · +1 every 10 s"], ["Global", "burst 16 · +1 every 5 s"], ["Tracked owner buckets / limit", "3 / 256"],
    ] as const) await expect(term(shared, label)).toHaveText(value);
    await expect(term(shared, "Refused: pool full")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: test.info().outputPath("mcp-shared-capacity.png"), fullPage: true, animations: "disabled" });
    await selectLanguage(page);
    await expect(shared.getByRole("heading", { name: translate("pl", "mcpSessions.shared.title"), exact: true })).toBeVisible();
    await expect(legacy.getByRole("heading", { name: translate("pl", "mcpSessions.legacy.title"), exact: true })).toBeVisible();
    await expect(shared).toContainText("14 / 64");
    await expect(shared).toContainText(translate("pl", "mcpSessions.shared.caveat"));
    await expect(term(shared, translate("pl", "mcpSessions.shared.ownerBurst"))).toHaveText(translate("pl", "mcpSessions.shared.burst", { count: 8, seconds: 10 }));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("shared MCP capacity: absent and null stay unknown, zero is a reading, limits come from data, denial hides it", async ({ page }) => {
  const { errors } = await mountDashboard(page);
  let variant: "absent" | "null" | "zero" | "unknown-age" | "denied" = "absent";
  await page.route("**/api/operations/diagnostics.mcp", route => {
    if (variant === "denied") return route.fulfill(DENIED);
    const body = mcpDiagnosticsFixture();
    const mcp = body.mcp!;
    if (variant === "absent") delete mcp.coordination;
    else if (variant === "null") mcp.coordination = null;
    else if (variant === "unknown-age") mcp.coordination = { ...mcpCoordinationFixture(mcp.observedAt), oldestUnusedSeconds: null };
    else mcp.coordination = {
      ...mcpCoordinationFixture(mcp.observedAt), slots: 0, limit: 40, ownerLimit: 10, largestOwnerSlots: 0,
      legacy: 0, pending: 0, live: 0, unused: 0, draining: 0, oldestUnusedSeconds: null, firstUseSeconds: 90,
      limiter: { trackedOwners: 0, maxOwners: 100, ownerBurst: 4, ownerRefillMs: 2500, globalBurst: 6, globalRefillMs: 1500 },
      attempts: { admitted: 0, rateRefused: 0, ownerRefused: 0, globalRefused: 0 },
    };
    return route.fulfill({ json: body });
  });
  const { panel, shared, legacy } = await openSessions(page, 1280);
  const refresh = panel.getByRole("button", { name: "Refresh sessions", exact: true });
  const openShared = async () => {
    const title = shared.getByRole("button", { name: "Shared MCP capacity", exact: true });
    if (await title.getAttribute("aria-expanded") === "false") await title.click();
  };
  // An older controller: unknown, never a zero reading; the legacy view is unchanged.
  await expect(shared).toHaveAttribute("data-mcp-coordination", "absent");
  await openShared();
  await expect(shared).toContainText("Unknown — this controller does not report the shared capacity.");
  await expect(shared.locator("dl")).toHaveCount(0);
  await expect(shared).not.toContainText(/\d/);
  await expect(legacy).toContainText("5 / 128");
  await expect(panel.locator("tbody tr")).toHaveCount(4);
  await panel.getByRole("button", { name: "Recent closures and refusals", exact: true }).click();
  await expect(panel).toContainText("Cumulative closure and refusal counters");
  variant = "null";
  await refresh.click();
  await expect(shared).toHaveAttribute("data-mcp-coordination", "unavailable");
  await expect(shared).toContainText("Unknown — the shared capacity could not be read");
  await expect(shared).not.toContainText(/\d/);
  await expect(legacy).toContainText("5 / 128");
  // A known zero with limits other than the defaults.
  variant = "zero";
  await refresh.click();
  await expect(shared).toHaveAttribute("data-mcp-coordination", "reported");
  await expect(shared).toContainText("0 / 40");
  await openShared();
  await expect(term(shared, "Busiest owner / limit")).toHaveText("0 / 10");
  await expect(shared).toContainText("None waiting");
  await expect(shared).not.toContainText("Unknown");
  await expect(shared).not.toContainText("64");
  await expect(term(shared, "Per owner")).toHaveText("burst 4 · +1 every 2.5 s");
  await expect(term(shared, "Global")).toHaveText("burst 6 · +1 every 1.5 s");
  await expect(term(shared, "Tracked owner buckets / limit")).toHaveText("0 / 100");
  await expect(term(shared, "Refused: pool full")).toHaveText("0");
  await expect(legacy).toContainText("5 / 128");
  // Unused sessions whose age the controller did not report.
  variant = "unknown-age";
  await refresh.click();
  await expect(shared).toContainText("Oldest age unknown");
  await expect(shared).toContainText("14 / 64");
  // Loss of authority clears both the shared and the legacy readings.
  variant = "denied";
  await refresh.click();
  await expect(panel).toContainText("This view requires owner or installation authority");
  await expect(shared).toHaveCount(0);
  await expect(legacy).toHaveCount(0);
  expect(errors).toEqual([]);
});

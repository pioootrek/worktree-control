import { expect, test, type Page, type Route } from "@playwright/test";
import { translate, type Locale } from "../../src/i18n/messages";
import { storageKey } from "../../src/lib/browser-storage";
import { secretPlacement } from "./coordination-fixture";
import { dashboardFixture, emitChange, endStreams, FIXTURE_INSTALLATION_TOKEN, mountDashboard, openedStreams, openStreams, quiet } from "./dashboard-fixture";
import { publicError } from "./account-operations-fixture";
import { openPreferences, openView, selectLanguage, shellNotice } from "./shell-actions";
import { en, lifecycleCalls, settle, refusal, extraSnapshot } from "./dashboard-support";
import { accessibilityFaults, keptByBrowser } from "./view-checks";

test("rapid changes keep one registry read in flight and one coalesced follow-up", async ({ page }) => {
  await mountDashboard(page);
  await expect(page.locator('[data-project-id="web"]').getByText("Fixture Web", { exact: true })).toBeVisible();
  await expect.poll(() => openStreams(page)).toBe(1);
  const held: Route[] = [];
  let active = 0;
  let maximumActive = 0;
  await page.route("**/api/operations/project.list", route => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    held.push(route);
  });
  const answer = (index: number) => { active -= 1; return held[index]!.fallback(); };
  await emitChange(page, ["runtime"], ["web"]);
  await expect.poll(() => held.length).toBe(1);
  for (let index = 0; index < 3; index += 1) await emitChange(page, ["runtime"], ["web"]);
  await answer(0);
  await expect.poll(() => held.length).toBe(2);
  await answer(1);
  await settle();
  expect([held.length, maximumActive]).toEqual([2, 1]);
});

// Installation session and project registry (D3-1e). The fixture answers the
// shared operations with the acceptance table's credential rules.

const SECOND_INSTALLATION_TOKEN = `wsi_22222222-2222-4222-8222-222222222222_${"b".repeat(64)}`;

test("a token session reads with its bearer and one binding, and its refreshes repeat only what they are for", async ({ page }) => {
  const { operations, requests, errors, coordination, configuration, tests, system, scans } = await mountDashboard(page);
  await expect(page.locator('[data-project-id="web"]').getByText("Fixture Web", { exact: true })).toBeVisible();
  await expect.poll(() => openStreams(page)).toBe(1);
  // The session's lists, and once more for the stream's first `ready`.
  expect(operations.map(call => [call.operation, call.body])).toEqual(Array(2).fill([["session.describe", {}], ["project.list", { limit: 100 }]]).flat());
  /** Reads of the registration's structure (D3-6), of its test presets, which Worktrees does not show, and the Git scans. */
  const registrationReads = () => [...["config.read", "test_preset.list"].map(operation => configuration.calls.filter(call => call.operation === operation).length), scans.length];
  await expect.poll(registrationReads).toEqual([2, 0, 1]);

  // A regained focus reads the structure again and never repeats a discovery; a runtime event reads neither.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => operations.length).toBe(6);
  await expect.poll(registrationReads).toEqual([3, 0, 1]);
  await emitChange(page, ["runtime"], ["web"]);
  await expect.poll(() => operations.length).toBe(8);
  expect(registrationReads()).toEqual([3, 0, 1]);
  // A topology change may change the worktrees, which are not scanned again within a minute of the last scan.
  await emitChange(page, ["topology"], ["web"]);
  await expect.poll(() => operations.length).toBe(10);
  await expect.poll(registrationReads).toEqual([4, 0, 1]);
  expect(configuration.calls.every(call => JSON.stringify(call.body) === JSON.stringify({ registrationId: "web" }))).toBe(true);
  expect(scans.map(call => call.body)).toEqual([{ registrationId: "web", insights: true }]);

  // A parentless registration has no status of its own: its placement comes with the list.
  expect(operations.map(call => call.operation)).toEqual(Array(5).fill(["session.describe", "project.list"]).flat());
  for (const call of operations) {
    expect(call).toMatchObject({
      method: "POST", authorization: `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, productToken: null, cookie: null, contentType: "application/json", accept: "application/json",
    });
  }
  // One tab binding, opened with the bearer alone and never closed; every read presents it, any renewal
  // presents it with the same bearer, and the identity probe stays unbound.
  expect(coordination.lifecycle("coordination.open").map(call => [call.authorization, call.productToken, call.cookie, call.session, call.body, call.status])).toEqual([
    [`Bearer ${FIXTURE_INSTALLATION_TOKEN}`, null, null, null, {}, 200],
  ]);
  const [binding] = coordination.sessions;
  expect(coordination.lifecycle("coordination.close")).toEqual([]);
  for (const call of coordination.lifecycle("coordination.renew")) {
    expect([call.authorization, call.productToken, call.cookie, call.session, call.idempotencyKey, call.body, call.status]).toEqual([
      `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, null, null, binding!.secret, null, {}, 200,
    ]);
  }
  for (const read of coordination.reads) {
    expect([read.operation, read.session, read.outcome]).toEqual([read.operation, ...read.operation === "session.describe" ? [null, "unbound"] : [binding!.secret, "bound"]]);
  }
  expect(new Set(coordination.reads.map(read => read.operation))).toEqual(new Set([
    "session.describe", "project.list", "config.read", "project.worktrees", "storage.read", "test_queue.read", "capacity.detail_read", "diagnostics.mcp",
  ]));
  // Every read carried the bearer and the binding, and no idempotency key.
  for (const call of [...configuration.calls, ...tests.calls, ...system.calls, ...scans]) {
    expect([call.authorization, call.productToken, call.coordination, call.idempotencyKey]).toEqual([`Bearer ${FIXTURE_INSTALLATION_TOKEN}`, null, binding!.secret, null]);
  }
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});

test("open mode describes and lists without any credential and keeps the listen address banner", async ({ page }) => {
  const data = dashboardFixture();
  data.listen = "0.0.0.0:47831";
  const { operations, errors, coordination } = await mountDashboard(page, data, { openMode: true, openWithToken: false });
  await expect(page.getByText("Open mode — no authentication (0.0.0.0:47831)")).toBeVisible();
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  // The probe's description authenticates the first bootstrap, which describes nothing; the second pair is the stream's first `ready`.
  expect(operations.map(call => call.operation)).toEqual(Array(2).fill(["session.describe", "project.list"]).flat());
  for (const call of operations) expect(call).toMatchObject({ authorization: null, productToken: null, cookie: null });
  expect(JSON.stringify(operations)).not.toContain("open-mode");
  // The open installation's tab binding is opened without any credential, the open-mode marker included.
  expect(coordination.lifecycle("coordination.open").map(call => [call.identity, call.authorization, call.productToken, call.cookie, call.session, call.status])).toEqual([
    ["open", null, null, null, null, 200],
  ]);
  expect(coordination.calls.every(call => call.identity === "open" && call.authorization === null && call.productToken === null && call.cookie === null)).toBe(true);
  expect(coordination.reads.filter(read => read.operation === "project.list").map(read => [read.session, read.outcome])).toEqual(Array(2).fill([coordination.sessions[0]!.secret, "bound"]));
  expect(errors).toEqual([]);
});

test("a token refused because the installation is open is discarded before an open session starts", async ({ page }) => {
  const data = dashboardFixture();
  data.listen = "127.0.0.1:47831";
  const { operations, errors } = await mountDashboard(page, data, { openMode: true });
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  expect(operations.map(call => [call.operation, call.authorization])).toEqual([
    ["session.describe", `Bearer ${FIXTURE_INSTALLATION_TOKEN}`], ["session.describe", null], ["project.list", null], ["session.describe", null], ["project.list", null],
  ]);
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
  await openPreferences(page);
  await expect(page.getByRole("menuitem", { name: "Sign out", exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const [label, token] of [
  ["a pairing token", "ui-fixture-token"],
  ["the open-mode marker", "open-mode"],
  ["an agent token", `wts_00000000-0000-4000-8000-000000000001_${"a".repeat(64)}`],
  ["an overlong installation token", `${FIXTURE_INSTALLATION_TOKEN}0`],
] as const) {
  test(`${label} the tab keeps is refused locally and never sent`, async ({ page }) => {
    const sent: string[] = [];
    page.on("request", request => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/") && pathname !== "/api/auth/status") sent.push(pathname);
    });
    const { operations, errors } = await mountDashboard(page, undefined, { accessToken: token, acceptedTokens: [FIXTURE_INSTALLATION_TOKEN] });
    await expect(page.getByText("The token is invalid or has been rotated.", { exact: false })).toBeVisible();
    expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
    expect(await openedStreams(page)).toBe(0);
    expect(operations).toEqual([]);
    expect(sent).toEqual([]);
    await page.getByLabel("Access token", { exact: true }).fill(FIXTURE_INSTALLATION_TOKEN);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.locator('[data-project-id="web"]')).toBeVisible();
    expect(operations.length).toBeGreaterThanOrEqual(2);
    expect(operations.every(call => call.authorization === `Bearer ${FIXTURE_INSTALLATION_TOKEN}`)).toBe(true);
    expect(errors).toEqual([]);
  });
}

/** What the page's API requests carried: address, headers and body. The document's own request never carries a fragment. */
function apiTraffic(page: Page): string[] {
  const sent: string[] = [];
  page.on("request", request => { if (new URL(request.url()).pathname.startsWith("/api/")) sent.push(JSON.stringify([request.url(), request.headers(), request.postData()])); });
  return sent;
}
/** The secret of a link is nowhere: not in the address, the tab's storage, the page or a request. */
async function expectUnused(page: Page, secret: string, sent: string[]) {
  expect((await secretPlacement(page, secret)).holders).toEqual([]);
  expect(await page.content()).not.toContain(secret);
  expect(sent.filter(request => request.includes(secret))).toEqual([]);
}
const signInHeading = (page: Page, locale: Locale = "en") => page.getByRole("heading", { name: translate(locale, "access.title"), exact: true });
const linkNotice = (page: Page) => page.locator("[data-retired-link]");
/** The query and the fragment on screen, as written. */
const addressEnd = (page: Page) => page.evaluate(() => window.location.search + window.location.hash);
const entryNote = (page: Page) => page.evaluate(() => (window.history.state as { note?: string } | null)?.note);

for (const [label, secret, locale] of [
  ["a pairing token", "ui-fixture-token", "pl"],
  ["the installation token itself", FIXTURE_INSTALLATION_TOKEN, "en"],
] as const) {
  test(`a sign-in link with ${label} signs nobody in, loses its secret and says what to do (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await page.addInitScript(([key, value]) => localStorage.setItem(key!, value!), [storageKey("locale"), locale]);
    const sent = apiTraffic(page);
    const { operations, errors } = await mountDashboard(page, undefined, { openWithToken: false, address: `?session=earlier-run#token=${secret}` });
    await expect(signInHeading(page, locale)).toBeVisible();
    await expect(linkNotice(page)).toHaveText(translate(locale, "access.retiredLink"));
    // The link was not tried, so nothing says that its token is wrong.
    await expect(page.getByText(translate(locale, "access.invalid"))).toHaveCount(0);
    // Only the fragment leaves the address.
    expect(new URL(page.url()).search + new URL(page.url()).hash).toBe("?session=earlier-run");
    // The one operation asks whether the installation is open, without any credential.
    expect(operations.map(call => [call.operation, call.authorization, call.productToken])).toEqual([["session.describe", null, null]]);
    expect(await openedStreams(page)).toBe(0);
    await expectUnused(page, secret, sent);
    // The notice describes the field that has the focus.
    const field = page.getByLabel(translate(locale, "access.token"), { exact: true });
    await expect(field).toBeFocused();
    await expect(field).toHaveAccessibleDescription(translate(locale, "access.retiredLink"));
    expect(await accessibilityFaults(page.locator("main"))).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await page.setViewportSize({ width: 1280, height: 800 });
    await field.fill(FIXTURE_INSTALLATION_TOKEN);
    await page.getByRole("button", { name: translate(locale, "access.submit"), exact: true }).click();
    await expect(page.locator('[data-project-id="web"]')).toBeVisible();
    // The notice belonged to the link: a sign-out later does not repeat it.
    await openPreferences(page, locale);
    await page.getByRole("menuitem", { name: translate(locale, "access.signOut"), exact: true }).click();
    await expect(signInHeading(page, locale)).toBeVisible();
    await expect(linkNotice(page)).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test("a sign-in link opened in the page already loaded is cleared too, before and during a session", async ({ page }) => {
  const sent = apiTraffic(page);
  const { errors } = await mountDashboard(page, undefined, { openWithToken: false });
  await expect(signInHeading(page)).toBeVisible();
  await expect(linkNotice(page)).toHaveCount(0);
  // The same document: only the fragment changes, as when the link is pasted into this tab's address.
  const follow = (secret: string) => page.evaluate(value => { window.location.hash = `token=${value}`; }, secret);
  await follow("ui-fixture-token");
  await expect(linkNotice(page)).toBeVisible();
  await expect.poll(() => new URL(page.url()).hash).toBe("");
  await expectUnused(page, "ui-fixture-token", sent);

  await page.getByLabel(en("access.token"), { exact: true }).fill(FIXTURE_INSTALLATION_TOKEN);
  await page.getByRole("button", { name: en("access.submit"), exact: true }).click();
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  await quiet(page);
  // Another installation token: the session goes on with its own.
  await follow(SECOND_INSTALLATION_TOKEN);
  await expect.poll(() => new URL(page.url()).hash).toBe("");
  await expect(card).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBe(FIXTURE_INSTALLATION_TOKEN);
  // Neither does the history bring the secret back.
  await page.goBack();
  await expect(card).toBeVisible();
  await expectUnused(page, SECOND_INSTALLATION_TOKEN, sent);
  expect(errors).toEqual([]);
});

test("a sign-in link among other parts of the first address loses its secrets alone", async ({ page }) => {
  await page.addInitScript(() => window.history.replaceState({ note: "kept" }, ""));
  const sent = apiTraffic(page);
  const { operations, errors } = await mountDashboard(page, undefined, {
    openWithToken: false, address: `?keep=a%20b#section=a%20b&token=${FIXTURE_INSTALLATION_TOKEN}&token=&%74oken=${FIXTURE_INSTALLATION_TOKEN}&token`,
  });
  await expect(signInHeading(page)).toBeVisible();
  await expect(linkNotice(page)).toBeVisible();
  await settle();
  expect(await addressEnd(page)).toBe("?keep=a%20b#section=a%20b&token");
  expect(await entryNote(page)).toBe("kept");
  await expect(page.getByLabel(en("access.token"), { exact: true })).toHaveValue("");
  expect(operations.map(call => [call.operation, call.authorization, call.productToken])).toEqual([["session.describe", null, null]]);
  await expectUnused(page, FIXTURE_INSTALLATION_TOKEN, sent);
  expect(await keptByBrowser(page)).not.toContain(FIXTURE_INSTALLATION_TOKEN);
  expect(errors).toEqual([]);
});

test("a sign-in link among other parts loses its secrets alone in a loaded page and in its history", async ({ page }) => {
  const sent = apiTraffic(page);
  const { operations, errors } = await mountDashboard(page, undefined, { openWithToken: false, address: "?keep=a%20b#token" });
  await expect(signInHeading(page)).toBeVisible();
  await expect.poll(() => addressEnd(page)).toBe("?keep=a%20b#token");
  await expect(linkNotice(page)).toHaveCount(0);
  // An entry with a state of its own, met again through the history. Its state carries the router's mark, so the router leaves it as written.
  await page.evaluate(value => {
    window.history.pushState({ ...window.history.state, note: "kept" }, "", `#token=${value}&section=3`);
    window.history.pushState({ ...window.history.state, note: "after" }, "", "#after");
  }, FIXTURE_INSTALLATION_TOKEN);
  await page.goBack();
  await expect.poll(() => addressEnd(page)).toBe("?keep=a%20b#section=3");
  expect(await entryNote(page)).toBe("kept");
  await expect(linkNotice(page)).toBeVisible();
  await page.goForward();
  await expect.poll(() => addressEnd(page)).toBe("?keep=a%20b#after");
  await page.goBack();
  await expect.poll(() => addressEnd(page)).toBe("?keep=a%20b#section=3");
  // The same document: only the fragment changes, as when a link is pasted into this tab's address.
  for (const [fragment, kept] of [
    [`section=a%20b&token=${FIXTURE_INSTALLATION_TOKEN}`, "#section=a%20b"],
    [`token=${FIXTURE_INSTALLATION_TOKEN}&section=2`, "#section=2"],
    [`token&token=${FIXTURE_INSTALLATION_TOKEN}&&%74oken=${FIXTURE_INSTALLATION_TOKEN}&a=%2F&token=`, "#token&&a=%2F"],
  ] as const) {
    await page.evaluate(value => { window.location.hash = value; }, fragment);
    await expect.poll(() => addressEnd(page)).toBe(`?keep=a%20b${kept}`);
    // The router has taken the entry over; coming back to one it does not know would load the page again.
    await expect.poll(() => page.evaluate(() => Boolean(window.history.state?.__NA))).toBe(true);
  }
  await page.goBack();
  await expect.poll(() => addressEnd(page)).toBe("?keep=a%20b#section=2");
  // What the router writes later brings no secret back.
  await settle();
  expect(await addressEnd(page)).toBe("?keep=a%20b#section=2");
  await expect(signInHeading(page)).toBeVisible();
  expect(operations.every(call => call.authorization === null && call.productToken === null)).toBe(true);
  await expectUnused(page, FIXTURE_INSTALLATION_TOKEN, sent);
  expect(await keptByBrowser(page)).not.toContain(FIXTURE_INSTALLATION_TOKEN);
  expect(errors).toEqual([]);
});

test("an open installation opens from an old sign-in link without its secret", async ({ page }) => {
  const sent = apiTraffic(page);
  const { operations, errors } = await mountDashboard(page, undefined, { openMode: true, openWithToken: false, address: "?view=tests#token=ui-fixture-token" });
  await expect(page.locator("[data-tests-dashboard]")).toBeVisible();
  await expect(linkNotice(page)).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get("view")).toBe("tests");
  expect(operations.every(call => call.authorization === null && call.productToken === null)).toBe(true);
  await expectUnused(page, "ui-fixture-token", sent);
  expect(errors).toEqual([]);
});

// The anchor of a heading "Token" looks almost like the fragment of a link.
for (const hash of ["#overview", "#token"]) {
  test(`the address keeps ${hash}, which is no sign-in link`, async ({ page }) => {
    const { errors } = await mountDashboard(page, undefined, { address: `?view=tests${hash}` });
    await expect(page.locator("[data-tests-dashboard]")).toBeVisible();
    expect(new URL(page.url()).search + new URL(page.url()).hash).toContain(hash);
    expect(errors).toEqual([]);
  });
}

test("a credential refused by one read of a refresh ends the session without keeping its projects", async ({ page }) => {
  const { errors } = await mountDashboard(page);
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await expect.poll(() => openStreams(page)).toBe(1);
  await page.route("**/api/operations/capacity.detail_read", route => route.fulfill(refusal("unauthenticated", 401, "invalid_credential", "reauthenticate")));
  await emitChange(page, ["runtime"], ["web"]);
  await expect(page.getByText("The token is invalid or has been rotated.", { exact: false })).toBeVisible();
  await expect(page.locator('[data-project-id="web"]')).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
  await expect.poll(() => openStreams(page)).toBe(0);
  expect(errors).toEqual([]);
});

test("a credential refused by the identity probe of a refresh ends the session without keeping its projects", async ({ page }) => {
  const { errors } = await mountDashboard(page);
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  await page.route("**/api/operations/session.describe", route => route.fulfill(refusal("unauthenticated", 401, "invalid_credential", "reauthenticate")));
  await emitChange(page, ["topology"], ["web"]);
  await expect(page.getByText("The token is invalid or has been rotated.", { exact: false })).toBeVisible();
  await expect(page.locator('[data-project-id="web"]')).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Choose project" })).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
  expect(errors).toEqual([]);
});

test("a registry refusal hides the projects and is not shown as an empty installation", async ({ page }) => {
  const { errors } = await mountDashboard(page);
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  let refuse = true;
  await page.route("**/api/operations/project.list", route => refuse ? route.fulfill(refusal("forbidden", 403, "forbidden")) : route.fallback());
  await emitChange(page, ["topology"], ["web"]);
  const failure = page.locator("[data-refresh-failure]");
  await expect(failure).toHaveAttribute("data-refresh-failure", "refused");
  await expect(failure).toContainText(translate("en", "dashboard.refresh.refused"));
  await expect(card).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add repository", exact: true })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Choose project" })).toHaveCount(0);
  refuse = false;
  await emitChange(page, ["topology"], ["web"]);
  await expect(card).toBeVisible();
  await expect(failure).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a database outage hides holder names across live updates until the registry returns", async ({ page }) => {
  const data = dashboardFixture();
  data.capacity = { enabled: true, limit: 3, used: 1, available: 2, holders: [
    { projectId: "web", projectName: "Fixture Web", phase: "running" },
  ] };
  const { errors } = await mountDashboard(page, data);
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  let unavailable = true;
  await page.route("**/api/operations/project.list", route => unavailable
    ? route.fulfill(refusal("unavailable", 503, "database_unavailable", "none")) : route.fallback());
  await emitChange(page, ["topology"], ["web"]);
  const failure = page.locator("[data-refresh-failure]");
  await expect(failure).toHaveAttribute("data-refresh-failure", "unavailable");
  await expect(failure).toContainText(translate("en", "dashboard.refresh.unavailable"));
  await expect(card).toHaveCount(0);
  await openView(page, "layout.system");
  const capacity = page.locator("[data-system-capacity]");
  data.capacity.limit = 4;
  data.capacity.available = 3;
  await emitChange(page, ["controller"], ["web"]);
  await expect(capacity).toContainText(translate("en", "capacity.usage", { used: 1, limit: 4 }));
  await expect(capacity).not.toContainText("Fixture Web");
  unavailable = false;
  await emitChange(page, ["topology"], ["web"]);
  await expect(capacity).toContainText("Fixture Web");
  await expect(failure).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("the dashboard shows the registrations of parented, parentless and empty projects", async ({ page }) => {
  const data = dashboardFixture();
  data.projects.push(extraSnapshot(data, "api", "Fixture API", 3001), extraSnapshot(data, "solo", "Fixture Solo", 3002),
    extraSnapshot(data, "ghost", "Fixture Ghost", 3003));
  const { operations, errors } = await mountDashboard(page, data, { registry: {
    projects: [{ projectId: "k-web", name: "Web knowledge", registrationIds: ["web", "api"] }, { projectId: "k-empty", name: "Empty knowledge", registrationIds: [] }],
    names: { web: "Registry Web" }, ports: { web: 3100 }, unlisted: ["ghost"],
  } });
  const switcher = page.getByRole("combobox", { name: "Choose project" });
  // The entries are ordered by name, and the first one is shown.
  await expect(switcher).toContainText("Fixture API");
  await switcher.click();
  const options = page.getByRole("listbox").getByRole("option");
  for (const name of ["Registry Web", "Fixture API", "Fixture Solo"]) await expect(options.filter({ hasText: name })).toHaveCount(1);
  // Not listed, a name the registry replaced, or a Knowledge project name: never a runtime entry.
  for (const name of ["Fixture Web", "Fixture Ghost", "Web knowledge", "Empty knowledge"]) await expect(options.filter({ hasText: name })).toHaveCount(0);
  await options.filter({ hasText: "Registry Web" }).click();
  await expect(switcher).toContainText("Registry Web");
  await expect(page.locator("[data-projects-incomplete]")).toHaveCount(0);

  // The registry's port is the one the row actions use.
  await page.evaluate(() => { window.open = (...args) => { (window as unknown as { opened: unknown }).opened = args; return null; }; });
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await page.getByRole("button", { name: "Open", exact: true }).click();
  expect(await page.evaluate(() => (window as unknown as { opened: unknown }).opened)).toEqual(["http://switcher.test:3100/", "_blank", "noopener,noreferrer"]);
  // The registry reads, and the one start the user asked for: a runtime operation, for the registration the row belongs to.
  expect(new Set(operations.map(call => call.operation))).toEqual(new Set(["session.describe", "project.list", "project.status", "runtime.start"]));
  expect(lifecycleCalls(operations).map(([operation, body]) => [operation, (body as { registrationId: string }).registrationId])).toEqual([["runtime.start", "web"]]);
  expect(errors).toEqual([]);
});

test("a registry page refused as too large is asked again smaller and every page is followed", async ({ page }) => {
  const data = dashboardFixture();
  data.projects.push(extraSnapshot(data, "api", "Fixture API", 3001), extraSnapshot(data, "more", "Fixture More", 3002), extraSnapshot(data, "solo", "Fixture Solo", 3003));
  const { operations, errors } = await mountDashboard(page, data, { registry: { maxPageItems: 3 } });
  await expect(page.getByRole("combobox", { name: "Choose project" })).toBeVisible();
  expect(operations.filter(call => call.operation === "project.list").map(call => call.body)).toEqual(Array(2).fill([
    { limit: 100 }, { limit: 50 }, { limit: 25 }, { limit: 12 }, { limit: 6 }, { limit: 3 }, { limit: 3, cursor: "after:r:solo" },
  ]).flat());
  await page.getByRole("combobox", { name: "Choose project" }).click();
  for (const name of ["Fixture Web", "Fixture API", "Fixture More", "Fixture Solo"]) await expect(page.getByRole("listbox").getByRole("option").filter({ hasText: name })).toHaveCount(1);
  expect(errors).toEqual([]);
});

test("registrations beyond the first 16 of a registry project are read page by page with the session's binding", async ({ page }) => {
  const data = dashboardFixture();
  data.projects = Array.from({ length: 17 }, (_, index) => extraSnapshot(data, `reg-${String(index).padStart(2, "0")}`, `Registration ${index}`, 3000 + index));
  const ids = data.projects.map(snapshot => snapshot.project.id);
  const { operations, coordination, errors } = await mountDashboard(page, data, { registry: { projects: [{ projectId: "k-many", name: "Many knowledge", registrationIds: ids }] } });
  await page.getByRole("combobox", { name: "Choose project" }).click();
  await expect(page.getByRole("listbox").getByRole("option").filter({ hasText: /^Registration 15/ })).toHaveCount(1);
  await expect(page.getByRole("listbox").getByRole("option").filter({ hasText: /^Registration 16/ })).toHaveCount(1);
  await expect(page.locator("[data-projects-incomplete]")).toHaveCount(0);
  // The project's detail completes the list: pages on the exclusive keyset, past the list's 16th entry.
  const status = operations.filter(call => call.operation === "project.status");
  expect(status.map(call => call.body)).toEqual(Array(2).fill([{ projectId: "k-many", compact: false }, { projectId: "k-many", compact: false, afterRegistrationId: "reg-15" }]).flat());
  const [binding] = coordination.sessions;
  for (const call of status) expect(call).toMatchObject({ authorization: `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, productToken: null, cookie: null, coordination: binding!.secret });
  expect(errors).toEqual([]);
});

test("a truncated registry project whose expansion fails is reported as incomplete", async ({ page }) => {
  const data = dashboardFixture();
  data.projects = Array.from({ length: 17 }, (_, index) => extraSnapshot(data, `reg-${String(index).padStart(2, "0")}`, `Registration ${index}`, 3000 + index));
  const ids = data.projects.map(snapshot => snapshot.project.id);
  const { errors } = await mountDashboard(page, data, {
    registry: { projects: [{ projectId: "k-many", name: "Many knowledge", registrationIds: ids }] },
    operationApi: (_request, operation) => operation === "project.status" ? refusal("unavailable", 503, "temporarily_unavailable", "retry") : null,
  });
  await expect(page.locator("[data-projects-incomplete]")).toContainText("Many knowledge");
  await page.getByRole("combobox", { name: "Choose project" }).click();
  await expect(page.getByRole("listbox").getByRole("option").filter({ hasText: /^Registration 15/ })).toHaveCount(1);
  await expect(page.getByRole("listbox").getByRole("option").filter({ hasText: /^Registration 16/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a registry answer for a signed-out session never reaches the next session", async ({ page }) => {
  const { errors } = await mountDashboard(page, undefined, { acceptedTokens: [FIXTURE_INSTALLATION_TOKEN, SECOND_INSTALLATION_TOKEN] });
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  const held: Route[] = [];
  await page.route("**/api/operations/project.list", route => {
    if (route.request().headers().authorization === `Bearer ${FIXTURE_INSTALLATION_TOKEN}`) { held.push(route); return; }
    return route.fulfill(refusal("forbidden", 403, "forbidden"));
  });
  await emitChange(page, ["topology"], ["web"]);
  await expect.poll(() => held.length).toBe(1);
  await openPreferences(page);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(card).toHaveCount(0);
  await page.getByLabel("Access token", { exact: true }).fill(SECOND_INSTALLATION_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const failure = page.locator("[data-refresh-failure]");
  await expect(failure).toHaveAttribute("data-refresh-failure", "refused");
  // The first session's registry answer arrives late; it is neither applied nor shown.
  await held[0].fallback().catch(() => undefined);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(failure).toHaveAttribute("data-refresh-failure", "refused");
  await expect(card).toHaveCount(0);
  expect(errors).toEqual([]);
});

// Refresh failures show fixed, localized text per kind: whether projects are hidden or
// the last successful read stays, and how to retry. No reason code, status or cause message.
const RAW_FAILURE = /Project read failed|forbidden|registry_unavailable|malformed|mismatched|transport_failed|Failed to fetch|\b40[13]\b|\b503\b/;

for (const [kind, answer] of [
  ["refused", refusal("forbidden", 403, "forbidden")],
  ["unavailable", refusal("unavailable", 503, "registry_unavailable", "retry")],
  ["untrusted", { status: 200, json: { unexpected: true } }],
] as const) {
  for (const locale of ["en", "pl"] as const) {
    test(`a ${kind} registry answer hides projects with guidance that follows the language (${locale})`, async ({ page }) => {
      const { errors } = await mountDashboard(page);
      const card = page.locator('[data-project-id="web"]');
      await expect(card).toBeVisible();
      await page.route("**/api/operations/project.list", route => route.fulfill(answer));
      await emitChange(page, ["topology"], ["web"]);
      const failure = page.locator("[data-refresh-failure]");
      await expect(failure).toHaveAttribute("data-refresh-failure", kind);
      await expect(failure).toContainText(translate("en", "dashboard.refresh.hiddenTitle"));
      await expect(failure).toContainText(translate("en", `dashboard.refresh.${kind}`));
      await expect(card).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Add repository", exact: true })).toHaveCount(0);
      // The next update, refused the same way, neither restores the hidden projects nor clears their explanation.
      const live = page.waitForResponse(response => new URL(response.url()).pathname === "/api/operations/project.list");
      await emitChange(page, ["runtime"], ["web"]);
      await live;
      await expect(failure).toHaveAttribute("data-refresh-failure", kind);
      await expect(card).toHaveCount(0);
      if (locale === "pl") {
        await selectLanguage(page);
        await expect(page.locator("html")).toHaveAttribute("lang", "pl");
        await expect(failure).toContainText(translate("pl", "dashboard.refresh.hiddenTitle"));
        await expect(failure).toContainText(translate("pl", `dashboard.refresh.${kind}`));
      }
      await expect(failure).not.toContainText(RAW_FAILURE);
      expect(errors).toEqual([]);
    });
  }
}

for (const locale of ["en", "pl"] as const) {
  test(`a controller without room for its data keeps the projects shown, says why and recovers by itself (${locale})`, async ({ page }) => {
    const { events, errors } = await mountDashboard(page, undefined, { beforeGoto: () => page.clock.install() });
    const card = page.locator('[data-project-id="web"]');
    await expect(card).toBeVisible();
    if (locale === "pl") await selectLanguage(page);
    await quiet(page);
    const full = refusal("unavailable", 503, "database_unavailable", "retry");
    let refuse = true;
    await page.route("**/api/operations/project.list", route => refuse ? route.fulfill(full) : route.fallback());

    // The read alone says it first; the stream is still open.
    await emitChange(page, ["topology"], ["web"]);
    const failure = page.locator("[data-refresh-failure]");
    await expect(failure).toHaveAttribute("data-refresh-failure", "dataUnavailable");
    await expect(failure).toContainText(translate(locale, "dashboard.refresh.staleTitle"));
    await expect(failure).toContainText(translate(locale, "dashboard.refresh.dataUnavailable"));
    await expect(page.locator("header").getByText(translate(locale, "shell.outOfDate"), { exact: true })).toBeVisible();
    await expect(card).toBeVisible();

    // The stream goes too, and is asked for every five seconds.
    events.refusal = publicError("unavailable", 503, "database_unavailable", "retry", null);
    const before = events.calls.length;
    await endStreams(page);
    await page.clock.runFor(1_000);
    await expect.poll(() => events.calls.length).toBeGreaterThanOrEqual(before + 1);
    await quiet(page);
    await page.clock.runFor(5_000);
    await expect.poll(() => events.calls.length).toBeGreaterThanOrEqual(before + 2);
    await expect(failure).toHaveAttribute("data-refresh-failure", "dataUnavailable");
    await expect(card).toBeVisible();

    refuse = false;
    events.refusal = null;
    await quiet(page);
    await page.clock.runFor(5_000);
    await expect(failure).toHaveCount(0);
    await expect(card).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test("a transport failure keeps the last read as stale, a session without any read shows none, and no message outlives its credential", async ({ page }) => {
  const { errors } = await mountDashboard(page, undefined, { acceptedTokens: [FIXTURE_INSTALLATION_TOKEN, SECOND_INSTALLATION_TOKEN] });
  const card = page.locator('[data-project-id="web"]');
  await expect(card).toBeVisible();
  await page.route("**/api/operations/project.list", route => route.abort("failed"));
  await emitChange(page, ["topology"], ["web"]);
  const failure = page.locator("[data-refresh-failure]");
  await expect(failure).toHaveAttribute("data-refresh-failure", "stale");
  await expect(failure).toContainText(translate("en", "dashboard.refresh.staleTitle"));
  await expect(failure).toContainText(translate("en", "dashboard.refresh.stale"));
  await expect(card).toBeVisible();
  await expect(failure).not.toContainText(RAW_FAILURE);

  await openPreferences(page);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(page.getByLabel("Access token", { exact: true })).toBeVisible();
  await expect(failure).toHaveCount(0);

  await page.getByLabel("Access token", { exact: true }).fill(SECOND_INSTALLATION_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  // Nothing of the new session was read: no project is shown, and not as an empty installation.
  await expect(failure).toHaveAttribute("data-refresh-failure", "notLoaded");
  await expect(failure).toContainText(translate("en", "dashboard.refresh.hiddenTitle"));
  await expect(failure).toContainText(translate("en", "dashboard.refresh.notLoaded"));
  await expect(card).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add repository", exact: true })).toHaveCount(0);
  await selectLanguage(page);
  await expect(failure).toContainText(translate("pl", "dashboard.refresh.notLoaded"));
  await expect(failure).not.toContainText(RAW_FAILURE);

  await page.unroute("**/api/operations/project.list");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(card).toBeVisible();
  await expect(failure).toHaveCount(0);
  expect(errors).toEqual([]);
});

// An action of one session can settle after a sign-out and the next sign-in. Its result stays what the server
// answered, but it shows no notice or error and reads nothing for the next session, even one with the same token.
const STALE_ACTION_FAILURE = "fixture-stale-action-refusal-sentinel";

for (const outcome of ["success", "refusal"] as const) {
  for (const next of ["the same token", "another token"] as const) {
    test(`a held action's late ${outcome} after signing in again with ${next} reaches nothing of the new session`, async ({ page }) => {
      const nextToken = next === "the same token" ? FIXTURE_INSTALLATION_TOKEN : SECOND_INSTALLATION_TOKEN;
      const oldBearer = `Bearer ${FIXTURE_INSTALLATION_TOKEN}`;
      const sent: Array<{ path: string; credentials: string[] }> = [];
      page.on("request", request => {
        const { pathname } = new URL(request.url());
        const headers = request.headers();
        if (pathname.startsWith("/api/")) sent.push({ path: pathname, credentials: [headers["x-worktree-control-token"], headers.authorization].filter((value): value is string => typeof value === "string") });
      });
      // A late success is an accepted start whose answer is late: the request reaches the controller while the session
      // lives, the store applies it, and only the response is held back. A late refusal is held as a request, then refused.
      let releaseAnswer: () => void = () => undefined;
      const answerGate = new Promise<void>(resolve => { releaseAnswer = resolve; });
      let decidedStatus: number | null = null;
      const { operations, requests, errors, scans } = await mountDashboard(page, undefined, {
        acceptedTokens: [FIXTURE_INSTALLATION_TOKEN, SECOND_INSTALLATION_TOKEN],
        holdLifecycleAnswer: async (call, decided) => {
          if (outcome !== "success" || call.operation !== "runtime.start") return;
          decidedStatus = decided.status;
          await answerGate;
        },
      });
      const card = page.locator('[data-project-id="web"]');
      await expect(card).toBeVisible();
      const held: Route[] = [];
      if (outcome === "refusal") {
        await page.route("**/api/operations/runtime.start", route => {
          if (held.length > 0) return route.fallback();
          held.push(route);
        });
      }
      const startCalls = () => operations.filter(call => call.operation === "runtime.start");
      await page.getByRole("button", { name: "Start", exact: true }).click();
      if (outcome === "success") {
        // The controller received, admitted and applied the start under the live session, and has not answered.
        await expect.poll(() => decidedStatus).toBe(200);
        expect(startCalls().map(call => call.authorization)).toEqual([oldBearer]);
      } else {
        await expect.poll(() => held.length).toBe(1);
        expect(held[0].request().headers().authorization).toBe(oldBearer);
      }

      await openPreferences(page);
      await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
      await expect(card).toHaveCount(0);
      const signedOut = { operations: operations.length, sent: sent.length };
      // The request of the old session was counted before it ended, and it is the only start there will be.
      expect(startCalls()).toHaveLength(outcome === "success" ? 1 : 0);
      await page.getByLabel("Access token", { exact: true }).fill(nextToken);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(card).toBeVisible();
      await quiet(page);

      // The old session's answer arrives only now: the controller's 200 for the start it applied, or its refusal.
      const answered = page.waitForResponse(response => new URL(response.url()).pathname === "/api/operations/runtime.start");
      if (outcome === "success") releaseAnswer();
      else await held[0].fulfill({ status: 409, json: { error: { category: "conflict", status: 409, reason: "capacity_exhausted", retry: "none", effect: "not_started", detail: STALE_ACTION_FAILURE } } });
      expect((await answered).status()).toBe(outcome === "success" ? 200 : 409);
      // A refresh of the new session that starts after the old answer arrived; whatever that answer caused precedes it.
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const after = () => operations.slice(signedOut.operations);
      await expect.poll(() => after().length).toBe(6);

      // Only the new session's bootstrap, its stream's first `ready` and its focus refresh: the late answer made no read and sent nothing, with either token.
      const bearer = `Bearer ${nextToken}`;
      expect(after().map(call => [call.operation, call.authorization])).toEqual(
        Array(3).fill([["session.describe", bearer], ["project.list", bearer]]).flat(),
      );
      // No second start, and none under the new session; the old session's binding is not one the new session presents.
      expect(startCalls()).toHaveLength(outcome === "success" ? 1 : 0);
      if (outcome === "success") {
        const early = startCalls()[0]!;
        expect(operations.indexOf(early)).toBeLessThan(signedOut.operations);
        expect(early.coordination).not.toBeNull();
        expect(after().map(call => call.coordination)).not.toContain(early.coordination);
        expect(after().every(call => call.coordination !== early.coordination)).toBe(true);
      }
      if (nextToken !== FIXTURE_INSTALLATION_TOKEN) {
        expect(sent.slice(signedOut.sent).filter(request => request.credentials.some(value => value.includes(FIXTURE_INSTALLATION_TOKEN)))).toEqual([]);
      }
      const discover = page.getByRole("button", { name: en("discovery.refresh"), exact: true });
      await expect(discover).toBeEnabled();
      // Neither the old success notice nor the old refusal is shown to the new session.
      await expect(shellNotice(page)).toBeEmpty();
      await expect(page.getByText(STALE_ACTION_FAILURE)).toHaveCount(0);
      await expect(page.getByText(translate("en", "dashboard.operationError"), { exact: true })).toHaveCount(0);
      await expect(page.locator("[data-refresh-failure]")).toHaveCount(0);
      // The server's own outcome stands: the new session reads the server the accepted start began, and only then.
      await expect(page.getByRole("button", { name: outcome === "success" ? "Open" : "Start", exact: true })).toBeVisible();
      if (outcome === "success") await expect(page.getByRole("button", { name: "Start", exact: true })).toHaveCount(0);

      // The new session acts with its own credential.
      const discovered = scans.length;
      await discover.click();
      await expect.poll(() => scans.length).toBe(discovered + 1);
      expect(scans.at(-1)).toMatchObject({ body: { registrationId: "web", insights: true }, authorization: bearer });
      expect(requests).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
}

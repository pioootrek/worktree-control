import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { dashboardFixture, FIXTURE_INSTALLATION_TOKEN, mountDashboard } from "./dashboard-fixture";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import { openPreferences, openSystemDialog, selectLanguage } from "./shell-actions";

test("system settings and project creation return focus to their visible menu triggers", async ({ page }) => {
  const { errors } = await mountDashboard(page);
  const system = page.getByRole("button", { name: "System", exact: true });
  await openSystemDialog(page, "capacity.openSettings");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Server capacity" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(system).toBeFocused();

  await openSystemDialog(page, "tests.openSettings");
  await expect(dialog.getByRole("heading", { name: "Test queue" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(system).toBeFocused();

  await openSystemDialog(page, "mcp.openStatus");
  await expect(dialog.getByRole("heading", { name: "MCP status" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(system).toBeFocused();

  const project = page.getByRole("combobox", { name: "Choose project" });
  await project.click();
  await page.getByRole("button", { name: "Add project", exact: true }).click();
  // Add project opens project management on its create form (D3-3b).
  await expect(page.getByRole("dialog", { name: "Manage projects" }).getByRole("heading", { name: "Add project", exact: true, level: 3 })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(project).toBeFocused();
  expect(errors).toEqual([]);
});

test("system settings discard cancelled drafts and reopen from the latest snapshot", async ({ page }) => {
  const data = dashboardFixture();
  const t = (key: Parameters<typeof translate>[1]) => translate("en", key);
  await mountDashboard(page, data);
  await openSystemDialog(page, "capacity.openSettings");
  let dialog = page.getByRole("dialog");
  await dialog.getByRole("switch", { name: t("capacity.enabled") }).click();
  await dialog.getByLabel(t("capacity.limit")).fill("9");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  data.capacity.enabled = true;
  data.capacity.limit = 4;
  data.testQueue.limit = 3;
  await page.evaluate(() => (window as unknown as { fixtureEvents: { emit(type: string, data: unknown): void } }).fixtureEvents.emit("changed", { kinds: ["controller"], projectIds: [], allProjects: true }));
  await page.getByRole("button", { name: "System", exact: true }).click();
  const capacityAction = page.getByRole("menuitem").filter({ hasText: t("capacity.openSettings") });
  await expect(capacityAction).toContainText("0/4");
  await capacityAction.click();
  dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("switch", { name: t("capacity.enabled") })).toBeChecked();
  await expect(dialog.getByLabel(t("capacity.limit"))).toHaveValue("4");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await openSystemDialog(page, "tests.openSettings");
  await expect(page.getByRole("dialog").getByLabel(t("tests.limit"))).toHaveValue("3");
  await page.getByRole("dialog").getByLabel(t("tests.limit")).fill("8");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await openSystemDialog(page, "tests.openSettings");
  await expect(page.getByRole("dialog").getByLabel(t("tests.limit"))).toHaveValue("3");
});

test("preferences change locale and theme without changing runtime or knowledge scope", async ({ page }) => {
  const { errors } = await mountDashboard(page);
  await openPreferences(page);
  await page.getByRole("menuitem", { name: "Use light theme" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await selectLanguage(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "pl");
  await expect(page.getByRole("combobox", { name: "Wybierz projekt" })).toBeVisible();
  await page.getByRole("navigation").getByRole("button", { name: "Wiedza" }).click();
  await expect(page.getByRole("combobox", { name: "Wybierz projekt" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Wiedza" })).toBeVisible();
  expect(errors).toEqual([]);
});

for (const width of [320, 390]) {
  test(`mobile shell keeps navigation, runtime scope and section visible at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 640 });
    const data = dashboardFixture();
    data.authentication = { mode: "open", listen: "127.0.0.1:47831" };
    const { errors } = await mountDashboard(page, data, { openMode: true, openWithToken: false });
    const header = page.locator("main > header");
    await expect(header.getByRole("button", { name: "Toggle navigation" })).toBeVisible();
    await expect(header.getByRole("combobox", { name: "Choose project" })).toBeVisible();
    await expect(header.locator("p").getByText("Worktrees", { exact: true })).toBeVisible();
    await expect(page.getByText(/Open mode — no authentication/)).toBeVisible();
    expect((await header.boundingBox())!.height).toBeLessThan(100);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(errors).toEqual([]);
  });
}

// Project management, opened by Add project, belongs to one session. A refused credential closes it at once, and a
// held directory listing or `project.create` of that session settles into nothing of the next one.
const NEXT_INSTALLATION_TOKEN = `wsi_33333333-3333-4333-8333-333333333333_${"c".repeat(64)}`;
/** A machine-readable reason, so the dialog would show it as a reason code if the stale refusal reached it. */
const STALE_ADD_FAILURE = "fixture_stale_add_refusal_sentinel";
const en = (key: TranslationKey) => translate("en", key);
const directoryListing = (current: string, names: string[]) => ({
  root: "/fixture", current, parent: "/fixture", files: [],
  directories: names.map(name => ({ name, path: `${current}/${name}` })),
});
const emitTopologyChange = (page: Page, revision: number) => page.evaluate(revision => {
  (window as unknown as { fixtureEvents: { emit(type: string, data: unknown): void } }).fixtureEvents.emit(
    "changed", { epoch: "fixture", revision, kinds: ["topology"], projectIds: ["web"], allProjects: false, at: "2026-01-01T12:00:01.000Z" },
  );
}, revision);

/** Refuses the next session description as an invalid credential; later descriptions reach the fixture. */
async function refuseNextDescription(page: Page) {
  let refused = false;
  await page.route("**/api/operations/session.describe", route => {
    if (refused) return route.fallback();
    refused = true;
    return route.fulfill({ status: 401, json: { error: { category: "unauthenticated", status: 401, reason: "invalid_credential", retry: "reauthenticate", effect: null } } });
  });
}

async function openAddProject(page: Page) {
  await page.getByRole("combobox", { name: "Choose project" }).click();
  await page.getByRole("button", { name: en("add.trigger"), exact: true }).click();
  const dialog = page.getByRole("dialog", { name: en("project.manage") });
  await expect(dialog.getByRole("heading", { name: en("add.trigger"), exact: true, level: 3 })).toBeFocused();
  return dialog;
}

/** Records every `project.create` the page sends, then answers it with `answer`. */
function recordCreates(page: Page, answer: (route: Route, index: number) => Promise<void> | void) {
  const sent: Array<{ authorization: string | undefined; productToken: string | undefined; idempotencyKey: string | undefined; body: unknown }> = [];
  const routed = page.route(url => url.pathname === "/api/operations/project.create", route => {
    const headers = route.request().headers();
    sent.push({ authorization: headers.authorization, productToken: headers["x-worktree-control-token"], idempotencyKey: headers["idempotency-key"], body: route.request().postDataJSON() });
    return answer(route, sent.length - 1);
  });
  return { sent, routed };
}

/** Every request the page sends to the retired project add route. */
function recordRetiredAdds(page: Page) {
  const retired: string[] = [];
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/projects" && request.method() === "POST") retired.push(request.url()); });
  return retired;
}

/** A topology change whose refresh is refused ends the session while the dialog is open; then a sign-in starts the next one. */
async function refuseAndSignIn(page: Page, dialog: Locator, token: string) {
  await refuseNextDescription(page);
  await emitTopologyChange(page, 1);
  const tokenField = page.getByLabel(en("access.token"), { exact: true });
  await expect(tokenField).toBeVisible();
  // The old session's dialog closes with it, and focus stays in the sign-in field that replaced it.
  await expect(dialog).toHaveCount(0);
  await expect(tokenField).toBeFocused();
  await page.keyboard.type(token);
  await expect(tokenField).toHaveValue(token);
  await page.getByRole("button", { name: en("access.submit"), exact: true }).click();
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
}

function recordRequests(page: Page, pathname: string, answer: (route: Route, index: number) => Promise<void> | void) {
  const sent: Array<{ path: string | null; token: string | undefined; body: unknown }> = [];
  const routed = page.route(url => url.pathname === pathname, route => {
    const request = route.request();
    sent.push({ path: new URL(request.url()).searchParams.get("path"), token: request.headers()["x-worktree-control-token"], body: request.postDataJSON() });
    return answer(route, sent.length - 1);
  });
  return { sent, routed };
}

test("a directory listing held across a refused credential and a new sign-in never reaches the next session's dialog", async ({ page }) => {
  const retired = recordRetiredAdds(page);
  const { errors } = await mountDashboard(page, undefined, { acceptedTokens: [FIXTURE_INSTALLATION_TOKEN, NEXT_INSTALLATION_TOKEN] });
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  const held: Route[] = [];
  const listings = recordRequests(page, "/api/directories", (route, index) => {
    if (index === 0) { held.push(route); return; }
    return route.fulfill({ json: directoryListing("/fixture/next", ["next-app"]) });
  });
  await listings.routed;
  const added = recordCreates(page, route => route.fallback());
  await added.routed;

  const dialog = await openAddProject(page);
  await dialog.getByLabel(en("add.name"), { exact: true }).fill("Old draft");
  await dialog.getByLabel(en("add.repositoryPath"), { exact: true }).fill("/fixture/old-draft");
  await dialog.getByRole("button", { name: en("common.browse"), exact: true }).click();
  await expect.poll(() => held.length).toBe(1);
  await expect(dialog.getByText(en("picker.readingDirectories"))).toBeVisible();
  expect(listings.sent).toEqual([{ path: "/fixture/old-draft", token: FIXTURE_INSTALLATION_TOKEN, body: null }]);

  await refuseAndSignIn(page, dialog, NEXT_INSTALLATION_TOKEN);

  // A new dialog starts empty: no draft, path, listing or error of the old session.
  await openAddProject(page);
  await expect(dialog.getByLabel(en("add.name"), { exact: true })).toHaveValue("");
  await expect(dialog.getByLabel(en("add.repositoryPath"), { exact: true })).toHaveValue("");
  await expect(dialog.getByText(en("picker.readingDirectories"))).toHaveCount(0);
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  // The old session's listing answers only now, with directories the next session never asked for.
  const settled = page.waitForEvent("requestfinished", request => new URL(request.url()).pathname === "/api/directories");
  await held[0].fulfill({ json: directoryListing("/fixture/stale", ["stale-app"]) });
  await settled;
  // The new dialog browses with its own credential, after the stale answer arrived; that answer shows nowhere.
  await dialog.getByRole("button", { name: en("common.browse"), exact: true }).click();
  await expect(dialog.getByRole("button", { name: "next-app", exact: true })).toBeVisible();
  expect(listings.sent.slice(1)).toEqual([{ path: null, token: NEXT_INSTALLATION_TOKEN, body: null }]);
  await expect(page.getByText("/fixture/stale")).toHaveCount(0);
  await expect(page.getByText("stale-app")).toHaveCount(0);

  // The new dialog registers with the new credential; the controller picks the port. Focus returns as usual.
  await dialog.getByRole("button", { name: en("picker.selectDirectory"), exact: true }).click();
  await expect(dialog.getByLabel(en("add.repositoryPath"), { exact: true })).toHaveValue("/fixture/next");
  await dialog.getByLabel(en("add.name"), { exact: true }).fill("Next project");
  await dialog.getByRole("button", { name: en("add.submit"), exact: true }).click();
  await expect(dialog.getByRole("status").filter({ hasText: translate("en", "projectManage.done.createdWithRegistration", { name: "Next project", port: 3001 }) })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Choose project" })).toBeFocused();
  expect(added.sent).toEqual([{
    authorization: `Bearer ${NEXT_INSTALLATION_TOKEN}`, productToken: undefined, idempotencyKey: expect.stringMatching(/^[0-9a-f]{48}$/),
    body: { name: "Next project", registration: { repositoryPath: "/fixture/next", launchPreset: "auto" } },
  }]);
  expect(retired).toEqual([]);
  expect(errors).toEqual([]);
});

for (const outcome of ["success", "refusal"] as const) {
  test(`a held project.create's late ${outcome} after a refused credential and signing in again with the same token leaves the new dialog alone`, async ({ page }) => {
    const retired = recordRetiredAdds(page);
    const { errors } = await mountDashboard(page);
    await expect(page.locator('[data-project-id="web"]')).toBeVisible();
    const held: Route[] = [];
    const added = recordCreates(page, (route, index) => {
      if (index === 0) { held.push(route); return; }
      return route.fallback();
    });
    await added.routed;
    const listings = recordRequests(page, "/api/directories", route => route.fulfill({ json: directoryListing("/fixture/next", ["next-app"]) }));
    await listings.routed;

    const dialog = await openAddProject(page);
    await dialog.getByLabel(en("add.name"), { exact: true }).fill("Old draft");
    await dialog.getByLabel(en("add.repositoryPath"), { exact: true }).fill("/fixture/old-draft");
    await dialog.getByRole("button", { name: en("add.submit"), exact: true }).click();
    await expect.poll(() => held.length).toBe(1);
    await expect(dialog.getByRole("button", { name: en("add.submit"), exact: true })).toBeDisabled();

    await refuseAndSignIn(page, dialog, FIXTURE_INSTALLATION_TOKEN);

    // The next session's dialog is open with its own draft when the old action settles.
    await openAddProject(page);
    await expect(dialog.getByLabel(en("add.repositoryPath"), { exact: true })).toHaveValue("");
    await expect(dialog.getByRole("button", { name: en("add.submit"), exact: true })).toBeEnabled();
    await dialog.getByLabel(en("add.name"), { exact: true }).fill("Next draft");
    const settled = page.waitForEvent("requestfinished", request => new URL(request.url()).pathname === "/api/operations/project.create");
    // A well-formed answer of the old request: a project the store never made, so nothing of it may appear.
    if (outcome === "success") {
      await held[0].fulfill({ json: {
        project: { projectId: "stale-project", name: "Old draft", status: "active", revision: 1 },
        registration: { registrationId: "stale-registration", projectId: "stale-project", name: "Old draft", port: 3009, mappingVersion: 7 },
      } });
    } else {
      await held[0].fulfill({ status: 409, json: { error: { category: "conflict", status: 409, reason: STALE_ADD_FAILURE, retry: "none", effect: "not_started" } } });
    }
    await settled;

    // A listing of the new dialog read after the late answer arrived: the dialog is still open, with its own draft only.
    await dialog.getByRole("button", { name: en("common.browse"), exact: true }).click();
    await expect(dialog.getByRole("button", { name: "next-app", exact: true })).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel(en("add.name"), { exact: true })).toHaveValue("Next draft");
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(page.getByText(STALE_ADD_FAILURE)).toHaveCount(0);
    await expect(page.getByText("Old draft")).toHaveCount(0);
    await expect(page.getByText(en("projectManage.failure.conflict"))).toHaveCount(0);

    await dialog.getByRole("button", { name: en("picker.selectDirectory"), exact: true }).click();
    await dialog.getByRole("button", { name: en("add.submit"), exact: true }).click();
    // Only the next session's change is reported, on the port the store chose next to the existing registration.
    await expect(dialog.getByRole("status").filter({ hasText: translate("en", "projectManage.done.createdWithRegistration", { name: "Next draft", port: 3001 }) })).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "Next draft", exact: true, level: 3 })).toBeVisible();
    expect(added.sent.map(({ authorization, body }) => ({ authorization, body }))).toEqual([
      { authorization: `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, body: { name: "Old draft", registration: { repositoryPath: "/fixture/old-draft", launchPreset: "auto" } } },
      { authorization: `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, body: { name: "Next draft", registration: { repositoryPath: "/fixture/next", launchPreset: "auto" } } },
    ]);
    // Two dialog sessions, two intents: the next one never reuses the old key.
    expect(added.sent[0]!.idempotencyKey).not.toBe(added.sent[1]!.idempotencyKey);
    expect(retired).toEqual([]);
    expect(errors).toEqual([]);
  });
}

// A system dialog belongs to one session too. A capacity save held across a refused credential and a new sign-in
// settles while the next session's queue dialog is open with its own draft: it neither closes that dialog, nor moves
// its focus, nor shows the old session's notice or error.
const STALE_CAPACITY_FAILURE = "fixture-stale-capacity-refusal-sentinel";

/** A page round trip begun after the held answer arrived, so the old save's continuation has run when it ends. */
async function afterHeldAnswer(page: Page) {
  await page.route(url => url.pathname === "/__fixture-sync", route => route.fulfill({ status: 204 }));
  await page.evaluate(async () => {
    await fetch("/__fixture-sync", { cache: "no-store" });
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

for (const outcome of ["success", "refusal"] as const) {
  test(`a held capacity save's late ${outcome} after a refused credential and a new sign-in leaves the next session's queue dialog alone`, async ({ page }) => {
    const initial = dashboardFixture();
    const { errors, tests } = await mountDashboard(page, initial);
    await expect(page.locator('[data-project-id="web"]')).toBeVisible();
    const held: Route[] = [];
    const capacity = recordRequests(page, "/api/settings/capacity", (route, index) => {
      if (index === 0) { held.push(route); return; }
      return route.fallback();
    });
    await capacity.routed;
    const system = page.getByRole("button", { name: en("layout.system"), exact: true });

    await openSystemDialog(page, "capacity.openSettings");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: en("capacity.title") })).toBeVisible();
    await dialog.getByLabel(en("capacity.limit")).fill("9");
    await dialog.getByRole("button", { name: en("common.save"), exact: true }).click();
    await expect.poll(() => held.length).toBe(1);
    await expect(dialog.getByRole("button", { name: en("common.save"), exact: true })).toBeDisabled();

    await refuseAndSignIn(page, dialog, FIXTURE_INSTALLATION_TOKEN);

    // The next session's capacity dialog starts from its own snapshot, not from the old draft or its pending save.
    await openSystemDialog(page, "capacity.openSettings");
    await expect(dialog.getByLabel(en("capacity.limit"))).toHaveValue(String(initial.capacity.limit));
    await expect(dialog.getByRole("button", { name: en("common.save"), exact: true })).toBeEnabled();
    await dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
    await expect(system).toBeFocused();

    await openSystemDialog(page, "tests.openSettings");
    await expect(dialog.getByRole("heading", { name: en("tests.queueTitle") })).toBeVisible();
    const limit = dialog.getByLabel(en("tests.limit"));
    await limit.fill("7");
    await expect(limit).toBeFocused();

    const settled = page.waitForEvent("requestfinished", request => new URL(request.url()).pathname === "/api/settings/capacity");
    if (outcome === "success") await held[0].fulfill({ json: {} });
    else await held[0].fulfill({ status: 409, json: { error: STALE_CAPACITY_FAILURE } });
    await settled;
    await afterHeldAnswer(page);

    await expect(dialog.getByRole("heading", { name: en("tests.queueTitle") })).toBeVisible();
    await expect(limit).toHaveValue("7");
    await expect(limit).toBeFocused();
    await expect(page.getByText(STALE_CAPACITY_FAILURE)).toHaveCount(0);
    await expect(page.getByText(en("capacity.saved"))).toHaveCount(0);
    await expect(page.getByText(en("dashboard.operationError"))).toHaveCount(0);

    // The queue dialog saves with the new session as usual and returns focus to the System menu.
    await dialog.getByRole("button", { name: en("common.save"), exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("status")).toContainText(en("tests.queueSaved"));
    await expect(system).toBeFocused();
    expect(capacity.sent.map(({ token, body }) => ({ token, body }))).toEqual([
      { token: FIXTURE_INSTALLATION_TOKEN, body: { enabled: initial.capacity.enabled, limit: 9 } },
    ]);
    // The queue limit is `test_queue.set` (D3-7), once, with the next session's bearer.
    expect(tests.calls.filter(call => call.operation === "test_queue.set").map(({ authorization, body }) => ({ authorization, body })))
      .toEqual([{ authorization: `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, body: { limit: 7 } }]);
    expect(errors).toEqual([]);
  });
}

test("User backups opened from the sign-in form after a transient probe failure offers no stored credential and keeps it", async ({ page }) => {
  const data = dashboardFixture();
  data.authentication = { mode: "open", listen: "0.0.0.0:47831" };
  const { errors } = await mountDashboard(page, data, { openMode: true, openWithToken: false });
  let unavailable = false;
  await page.route("**/api/operations/session.describe", route => unavailable
    ? route.fulfill({ status: 503, json: { error: { category: "unavailable", status: 503, reason: "temporarily_unavailable", retry: "retry", effect: null } } })
    : route.fallback());
  const authorization: string[] = [];
  await page.route("**/api/user-backups", route => {
    authorization.push(route.request().headers().authorization ?? "");
    return route.fulfill({ status: 403, json: { code: "forbidden" } });
  });
  await expect(page.locator('[data-project-id="web"]')).toBeVisible();
  // Synthetic values of the shapes the dialog writes: a valid-looking schedule credential and its retry record.
  const stored = `wts_00000000-0000-4000-8000-000000000001_${"a".repeat(64)}`;
  const seeded = {
    "worktree-control-user-schedule-token": stored,
    "worktree-control-user-schedule-request": JSON.stringify({ credential: stored.slice(0, 40), input: null }),
  };
  const readStorage = () => page.evaluate(keys => Object.fromEntries(keys.map(key => [key, sessionStorage.getItem(key)])), Object.keys(seeded));
  await page.evaluate(values => { for (const [key, value] of Object.entries(values)) sessionStorage.setItem(key, value); }, seeded);

  // The no-credential probe fails temporarily: the sign-in form shows and the stored values stay.
  unavailable = true;
  await page.reload();
  await expect(page.getByRole("heading", { name: en("access.title") })).toBeVisible();

  await openSystemDialog(page, "userBackups.title");
  const dialog = page.getByRole("dialog");
  const credential = dialog.getByLabel(en("userBackups.credential"), { exact: true });
  await expect(credential).toBeVisible();
  // The dialog restores a stored credential on the frame after it opens; two frames later it still asks for one.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(credential).toHaveValue("");
  await expect(dialog.getByRole("button", { name: en("userBackups.disconnect"), exact: true })).toHaveCount(0);
  expect(authorization).toEqual([]);
  expect(await readStorage()).toEqual(seeded);

  // A separately typed schedule credential still connects, and only it is sent.
  const typed = `wts_00000000-0000-4000-8000-000000000006_${"f".repeat(64)}`;
  await credential.fill(typed);
  await dialog.getByRole("button", { name: en("userBackups.connect"), exact: true }).click();
  await expect(dialog.getByRole("button", { name: en("userBackups.disconnect"), exact: true })).toBeVisible();
  await expect.poll(() => authorization).toEqual([`Bearer ${typed}`]);
  expect(errors).toEqual([]);
});

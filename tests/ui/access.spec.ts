import { expect, test } from "@playwright/test";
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

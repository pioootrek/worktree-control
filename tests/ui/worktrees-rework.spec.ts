import { expect, test } from "@playwright/test";
import { translate } from "../../src/i18n/messages";
import { dashboardFixture, fixtureClaimId, mountDashboard } from "./dashboard-fixture";
import { en, refusal } from "./dashboard-support";
import { selectLanguage } from "./shell-actions";

async function selectAllProjects(page: import("@playwright/test").Page) {
  const picker = page.locator('header [role="combobox"]');
  await picker.click();
  await page.getByRole("option", { name: /All projects/ }).click();
}

test("aggregate worktree actions fit the desktop work area", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const data = dashboardFixture();
  const second = structuredClone(data.projects[0]);
  second.project.id = "api";
  second.project.name = "API integration project with a long but readable name";
  second.worktrees[0].branch = "feature/integration-with-a-very-long-branch-name";
  data.projects.push(second);
  await mountDashboard(page, data);
  await selectAllProjects(page);

  const overview = page.locator("[data-all-projects]");
  const row = overview.locator("[data-worktree-row]").filter({ hasText: second.project.name });
  const action = row.getByRole("button", { name: "Start", exact: true });
  await expect(row).toContainText(second.worktrees[0].branch);
  await expect(action).toBeVisible();
  const bounds = await action.boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(1440);
  expect(await overview.locator("[data-worktree-list]").evaluate(list => list.scrollWidth > list.clientWidth)).toBe(false);
  // One line per worktree on a wide screen.
  expect((await row.boundingBox())!.height).toBeLessThanOrEqual(48);
});

for (const width of [320, 390]) {
  test(`mobile worktree shows full identity, state and action at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const data = dashboardFixture();
    const first = data.projects[0];
    first.project.name = "Long project identity for integration checks";
    first.worktrees[0].branch = "feature/long-branch-name-that-must-stay-readable-on-a-phone";
    first.worktrees[0].dirty = true;
    await mountDashboard(page, data);
    await selectAllProjects(page);

    const row = page.locator("[data-all-projects] [data-worktree-row]");
    await expect(page.locator("[data-all-projects]").getByRole("columnheader", { name: "Branch", exact: true })).toHaveCount(1);
    const action = row.getByRole("button", { name: "Start", exact: true });
    await expect(row).toContainText(first.project.name);
    await expect(row).toContainText(first.worktrees[0].branch);
    await expect(row).toContainText("Stopped");
    await expect(row).toContainText(translate("en", "project.dirty"));
    await expect(action).toBeVisible();
    const bounds = await action.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(844);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await row.getByRole("button", { name: /Actions for/ }).click();
    await page.getByRole("menuitem", { name: "Details" }).click();
    await expect(page.getByRole("dialog")).toContainText(first.worktrees[0].head);
    await expect(page.getByRole("dialog")).toContainText(first.worktrees[0].path);
    await page.keyboard.press("Escape");
    await page.getByRole("combobox", { name: "Show", exact: true }).click();
    await page.getByRole("option", { name: "Active server", exact: true }).click();
    await expect(page.getByRole("combobox", { name: "Show", exact: true })).toContainText("Active server");
    await expect(page.getByText("No matching worktrees.")).toBeVisible();
    await page.getByRole("button", { name: "Clear filters", exact: true }).click();
    await expect(row).toBeVisible();
  });
}

test("the aggregate server figure includes transitions without calling them running", async ({ page }) => {
  const data = dashboardFixture();
  data.projects[0].runtime.phase = "starting";
  data.projects[0].runtime.worktreePath = data.projects[0].worktrees[0].path;
  await mountDashboard(page, data);
  await selectAllProjects(page);
  const overview = page.locator("[data-all-projects]");
  const servers = overview.getByRole("button", { name: /^Servers/ });
  await expect(servers).toContainText("1");
  await expect(servers).not.toContainText("Ready");
  await expect(overview.locator("[data-worktree-row]")).toContainText("Starting");
});

test("a failed startup belongs to its attempted worktree and a foreign claim blocks actions", async ({ page }) => {
  const data = dashboardFixture();
  const snapshot = data.projects[0];
  snapshot.worktrees.push({ ...snapshot.worktrees[0], path: "/fixture/alternate", branch: "feature/alternate" });
  // A start selects the worktree it launches, so the released path of a failed start is the attempted one.
  snapshot.runtime.phase = "failed";
  snapshot.project.selectedWorktreePath = "/fixture/alternate";
  snapshot.runtime.failure = { code: "process_exit" };
  // The registry releases the relation, the pinned worktree and the holder's kind: never an owner string or a reason.
  const claims = { web: { relation: "other" as const, claimId: fixtureClaimId(1), worktreePath: "/fixture/alternate", expiresAt: "2026-01-01T12:15:00.000Z", holder: "agent" as const } };
  // The holder is in the detail of the registration's project, which the page reads with the list.
  const { requests } = await mountDashboard(page, data, { registry: { claims, projects: [{ projectId: "p-web", name: "Web project", registrationIds: ["web"] }] } });
  const rows = page.locator("[data-worktree-overview] [data-worktree-row]");
  await expect(rows.filter({ hasText: "main" })).toContainText("Stopped");
  await expect(rows.filter({ hasText: "main" })).not.toContainText("Failed");
  const failed = rows.filter({ hasText: "feature/alternate" });
  await expect(failed).toContainText("Failed");
  await expect(failed.getByRole("button", { name: "Start", exact: true })).toBeDisabled();
  await expect(failed.getByText("Reserved", { exact: true })).toBeVisible();
  const claim = page.locator('[data-registration-strip="web"] [data-claim="other"]');
  await expect(claim).toContainText(translate("en", "strip.claimOther"));
  // The claim is for the tree the strip already names, so it is not named again.
  await expect(page.locator('[data-registration-strip="web"] [data-strip-server]')).toContainText("feature/alternate");
  await expect(claim).not.toContainText("feature/alternate");
  await expect(claim).toContainText("Held by: an agent.");
  await expect(claim.getByRole("button", { name: translate("en", "strip.readClaim"), exact: true })).toHaveCount(0);
  expect(requests).toEqual([]);
});

test("a claim whose detail could not be read says so little, and reads the holder when asked", async ({ page }) => {
  let failing = true;
  const claims = { web: { relation: "other" as const, claimId: fixtureClaimId(1), worktreePath: "/fixture/web", expiresAt: "2026-01-01T12:15:00.000Z", holder: "operator" as const } };
  await mountDashboard(page, dashboardFixture(), {
    registry: { claims, projects: [{ projectId: "p-web", name: "Web project", registrationIds: ["web"] }] },
    operationApi: (_request, operation) => (failing && operation === "project.status" ? refusal("unavailable", 503, "temporarily_unavailable", "retry") : null),
  });
  const claim = page.locator('[data-registration-strip="web"] [data-claim="other"]');
  await expect(claim).toContainText(translate("en", "strip.claimOther"));
  await expect(claim).not.toContainText("Held by:");
  failing = false;
  await claim.getByRole("button", { name: translate("en", "strip.readClaim"), exact: true }).click();
  await expect(claim).toContainText(translate("en", "registration.heldBy", { holder: translate("en", "registration.holder.operator") }));
});

const LONG_BRANCH = "feature/checkout-redesign-with-saved-payment-methods";
/** A running server on a long branch, and a second tree to switch to. `pin` is the tree this tab has claimed. */
function busyProject(pin = "/fixture/web") {
  const data = dashboardFixture();
  const [snapshot] = data.projects;
  snapshot.worktrees[0].branch = LONG_BRANCH;
  snapshot.worktrees.push({ ...snapshot.worktrees[0], path: "/fixture/alternate", branch: "feature/alternate" });
  Object.assign(snapshot.runtime, { phase: "running", worktreePath: "/fixture/web", startedAt: "2026-01-01T11:00:00.000Z" });
  return { data, registry: { claims: { web: { relation: "own" as const, claimId: fixtureClaimId(5), worktreePath: pin, expiresAt: "2099-01-01T12:15:00.000Z" } } } };
}

test("on a phone the first worktree is on the first screen, under a running server and an own claim", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  const { data, registry } = busyProject();
  const { errors } = await mountDashboard(page, data, { registry });
  const row = page.locator("[data-worktree-row]").first();
  for (const locale of ["en", "pl"] as const) {
    if (locale === "pl") await selectLanguage(page);
    await expect(row.getByRole("button", { name: translate(locale, "row.open"), exact: true })).toBeVisible();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    const box = await row.boundingBox();
    expect(box!.y + box!.height, `the first row ends on the screen (${locale})`).toBeLessThanOrEqual(700);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  }
  expect(errors).toEqual([]);
});

test("the strip names the tree of the server and its claim once, with every action", async ({ page }) => {
  const { data, registry } = busyProject();
  await mountDashboard(page, data, { registry });
  const strip = page.locator('[data-registration-strip="web"]');
  const claim = strip.locator('[data-claim="own"]');
  await expect(claim).toContainText(en("strip.claimOwn"));
  await expect(strip.getByText(LONG_BRANCH, { exact: true })).toHaveCount(1);
  for (const action of ["row.open", "row.restart", "row.stop", "registration.renew", "project.release"] as const) {
    await expect(strip.getByRole("button", { name: en("strip.actionFor", { action: en(action), branch: LONG_BRANCH }), exact: true })).toBeEnabled();
  }
  // The strip and the row say the branch; the figure says how the server is.
  const server = page.locator("[data-worktree-overview]").getByRole("button", { name: /^Server/ });
  await expect(server).toContainText(en("phase.running"));
  await expect(server).not.toContainText(LONG_BRANCH);
});

test("a claim on another tree than the server's names its own", async ({ page }) => {
  const { data, registry } = busyProject("/fixture/alternate");
  await mountDashboard(page, data, { registry });
  const strip = page.locator('[data-registration-strip="web"]');
  await expect(strip.locator("[data-strip-server]")).toContainText(LONG_BRANCH);
  await expect(strip.locator('[data-claim="own"]')).toContainText("feature/alternate");
  await expect(strip.getByRole("button", { name: en("strip.actionFor", { action: en("project.release"), branch: "feature/alternate" }), exact: true })).toBeEnabled();
});

test("on a phone the figures are small filter buttons, without the server the strip names", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  const { data } = busyProject();
  await mountDashboard(page, data);
  const figures = page.getByRole("group", { name: en("worktreeLayout.summary"), exact: true });
  const all = figures.getByRole("button", { name: /^Worktrees/ });
  const review = figures.getByRole("button", { name: /^To review/ });
  await expect(figures.getByRole("button", { name: /^Server/ })).toHaveCount(0);
  await expect(all).toHaveAttribute("aria-pressed", "true");
  for (const figure of [all, review, figures.getByRole("button", { name: /^Disk usage/ })]) {
    const { height } = (await figure.boundingBox())!;
    expect(height).toBeGreaterThanOrEqual(24);
    expect(height).toBeLessThanOrEqual(32);
  }
  await review.click();
  await expect(review).toHaveAttribute("aria-pressed", "true");
  await expect(all).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByText(en("project.noMatchingWorktrees"), { exact: true })).toBeVisible();
  await all.click();
  await expect(page.locator("[data-worktree-row]")).toHaveCount(2);
  // What the wide figure says under its value is in the help.
  await figures.getByRole("button", { name: en("overview.definitions"), exact: true }).click();
  await expect(page.getByRole("dialog", { name: en("overview.definitions"), exact: true })).toContainText(en("overview.measured", { count: 0, total: 2 }));
});

import { expect, test } from "@playwright/test";
import { translate } from "../../src/i18n/messages";
import { dashboardFixture, fixtureClaimId, mountDashboard } from "./dashboard-fixture";
import { refusal } from "./dashboard-support";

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
  await expect(claim).toContainText("feature/alternate");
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

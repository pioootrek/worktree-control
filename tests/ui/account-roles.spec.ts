import { expect, test, type Locator, type Page } from "@playwright/test";

import { translate, type TranslationKey } from "../../src/i18n/messages";
import { mountAccount } from "./account-fixture";
import {
  accountOperationsFixture, nextRevision, OTHER_PROJECT, PROJECT, SELF_ID, setProjectRoles, type AccountOperationCall, type AccountOperationsFixture,
} from "./account-operations-fixture";

// ---------------------------------------------------------------------------
// Role administration (D3-1b): the account-mode Roles view for project roles
// and the administrator role in the Accounts detail. One typed client, the
// session cookie only, no automatic retry, and nothing private left behind a
// refusal, a project change or a revocation.
// ---------------------------------------------------------------------------

const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const rows = (page: Page) => page.locator("[data-roles-row]");
const roleRow = (page: Page, id: string) => page.locator(`[data-roles-row="${id}"]`);
const projectHeading = (page: Page, id: string) => page.getByRole("heading", { name: en("accountRoles.project.heading", { id }), exact: true });
const notice = (page: Page) => page.locator("[data-roles-notice]");
const revokeButton = (page: Page, role: "reader" | "operator" | "maintainer" | "secrets" | "executor", id: string) =>
  page.getByRole("button", { name: en("accountRoles.revoke.label", { role: en(`accountRoles.role.${role}`), id }), exact: true });
const roleRadio = (dialog: Locator, role: "reader" | "operator" | "maintainer" | "secrets" | "executor") =>
  dialog.getByRole("radio", { name: new RegExp(`^${en(`accountRoles.role.${role}`)}`) });
const calls = (ops: AccountOperationsFixture, operation: string) => ops.calls.filter(call => call.operation === operation);
const rolesUrl = (projectId: string) => `?view=roles&rolesProject=${projectId}`;

/** Every call rides the session cookie only: never a bearer or a product token. */
function expectCookieOnly(list: AccountOperationCall[]) {
  for (const call of list) expect(call).toMatchObject({ authorization: null, productToken: null });
}

/** The signed-in account manages roles only as `fixture-web`'s maintainer: no `accounts:manage`. */
function maintainerFixture(): AccountOperationsFixture {
  const ops = accountOperationsFixture();
  ops.mode = "denied";
  const self = ops.accounts.get(SELF_ID)!;
  ops.accounts.set(SELF_ID, { ...self, roles: { installation: [], projects: [] } });
  setProjectRoles(ops, SELF_ID, PROJECT, ["maintainer"]);
  return ops;
}

async function openGrant(page: Page) {
  await page.getByRole("button", { name: en("accountRoles.grant.open"), exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator('[data-role-target="project"]')).toHaveText(PROJECT);
  return dialog;
}

test("a maintainer without account.list pages through every grantee, Back and Forward switch projects, and Accounts stays denied", async ({ page }) => {
  const ops = maintainerFixture();
  for (let index = 1; index <= 19; index += 1) setProjectRoles(ops, `user-${String(index).padStart(2, "0")}`, PROJECT, ["reader"]);
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: rolesUrl(PROJECT) });
  await expect(projectHeading(page, PROJECT)).toBeFocused();
  await expect(rows(page)).toHaveCount(20);
  await expect(roleRow(page, SELF_ID)).toContainText(en("accountRoles.you"));
  await expect(roleRow(page, SELF_ID)).toContainText(en("accountRoles.role.maintainer"));
  await expect(roleRow(page, "agent-ci")).toContainText(en("accountRoles.role.executor"));
  expect(ops.calls.map(call => [call.operation, call.body])).toEqual([["role.list", { projectId: PROJECT }]]);

  // The second page continues after the last account ID; nothing else is read.
  await page.getByRole("button", { name: en("accountAdmin.nextPage"), exact: true }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(roleRow(page, "user-19")).toBeVisible();
  expect(ops.calls.at(-1)!.body).toEqual({ projectId: PROJECT, cursor: "user-17" });
  await expect(page.getByRole("button", { name: en("accountAdmin.nextPage"), exact: true })).toBeDisabled();
  await page.getByRole("button", { name: en("accountAdmin.previousPage"), exact: true }).click();
  await expect(rows(page)).toHaveCount(20);

  // A project this account does not manage is refused, and its refusal shows no rows.
  const projectInput = page.getByLabel(en("accountRoles.project.label"), { exact: true });
  await projectInput.fill(OTHER_PROJECT);
  await page.getByRole("button", { name: en("accountRoles.project.open"), exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`\\?view=roles&rolesProject=${OTHER_PROJECT}$`));
  await expect(page.locator('[data-account-refusal="denied"]')).toContainText(en("accountRoles.refusal.denied"));
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: en("accountRoles.grant.open"), exact: true })).toBeDisabled();

  // Back returns to the managed project with a fresh first page; Forward to the refusal again.
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`rolesProject=${PROJECT}$`));
  await expect(rows(page)).toHaveCount(20);
  await expect(page.locator("[data-account-refusal]")).toHaveCount(0);
  await page.goForward();
  await expect(page.locator('[data-account-refusal="denied"]')).toBeVisible();
  await expect(rows(page)).toHaveCount(0);

  // The Accounts view needs accounts:manage, which a maintainer does not hold.
  await page.getByRole("tab", { name: en("account.tab.accounts"), exact: true }).click();
  await expect(page.locator('[data-account-refusal="denied"]')).toContainText(en("accountAdmin.refusal.denied"));
  await expect(page).not.toHaveURL(/rolesProject/);
  // An invalid project in the URL is explained without any request.
  const listed = calls(ops, "role.list").length;
  await page.goto(`${new URL(page.url()).origin}/${rolesUrl("bad%20id")}`);
  await expect(page.locator("[data-roles-invalid-project]")).toContainText(en("accountRoles.project.invalid"));
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
  expect(calls(ops, "role.list")).toHaveLength(listed);

  expectCookieOnly(ops.calls);
  for (const call of calls(ops, "role.list")) expect(call.key).toBeNull();
  expect(fixture.errors).toEqual([]);
});

test("a project change discards the previous project's late answer", async ({ page }) => {
  const ops = accountOperationsFixture();
  setProjectRoles(ops, "agent-ci", OTHER_PROJECT, ["executor"]);
  let hold = true;
  ops.override = call => {
    if (call.operation !== "role.list" || call.body.projectId !== PROJECT || !hold) return null;
    hold = false;
    return "hold";
  };
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: rolesUrl(PROJECT) });
  try {
    await expect.poll(() => calls(ops, "role.list").length).toBe(1);
    await expect(page.getByText(en("accountRoles.loading"))).toBeVisible();
    await page.getByLabel(en("accountRoles.project.label"), { exact: true }).fill(OTHER_PROJECT);
    await page.getByRole("button", { name: en("accountRoles.project.open"), exact: true }).click();
    await expect(projectHeading(page, OTHER_PROJECT)).toBeFocused();
    await expect(rows(page)).toHaveCount(1);
    await expect(roleRow(page, "agent-ci")).toContainText(en("accountRoles.role.executor"));
    // The held answer for the first project arrives late: it has nowhere to go.
    await fixture.releaseHeld("/api/operations/role.list", {
      status: 200,
      json: { projectId: PROJECT, revision: "0", items: [{ accountId: "human-reader", kind: "human", status: "active", roles: ["reader"] }], nextCursor: null },
    });
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
    await expect(rows(page)).toHaveCount(1);
    await expect(roleRow(page, "human-reader")).toHaveCount(0);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("grant: exact account ID, a sensitive role needs the typed ID, one key per intent and an explicit retry reuses it", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: rolesUrl(PROJECT) });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(2);
  const trigger = page.getByRole("button", { name: en("accountRoles.grant.open"), exact: true });

  // An unknown account and a kind that cannot hold the role are refused in place.
  let dialog = await openGrant(page);
  const submit = dialog.getByRole("button", { name: en("accountRoles.grant.submit"), exact: true });
  const account = dialog.getByLabel(en("accountRoles.grant.account"), { exact: true });
  await account.fill(" user-05");
  await submit.click();
  await expect(dialog).toContainText(en("accountRoles.grant.invalidAccount"));
  expect(calls(ops, "role.grant")).toHaveLength(0);
  await account.fill("nobody");
  await submit.click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountRoles.error.noAccount"));
  await account.fill("agent-ci");
  await roleRadio(dialog, "maintainer").check();
  await expect(dialog).toContainText(en("accountRoles.grant.sensitive.maintainer"));
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill("agent-ci");
  await submit.click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountRoles.error.invalid", { reason: "role_recipient_kind" }));
  const refused = calls(ops, "role.grant");
  expect(refused.map(call => call.body)).toEqual([
    { projectId: PROJECT, accountId: "nobody", role: "reader", expectedRevision: "0" },
    { projectId: PROJECT, accountId: "agent-ci", role: "maintainer", expectedRevision: "0" },
  ]);
  // A different account or role is a different request with its own key.
  expect(refused[0]!.key).toMatch(UUID);
  expect(refused[1]!.key).not.toBe(refused[0]!.key);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  // A sensitive grant whose answer is lost: the outcome is unknown and only an explicit retry resends it, with the same key.
  ops.dropAnswers.add("role.grant");
  dialog = await openGrant(page);
  await dialog.getByLabel(en("accountRoles.grant.account"), { exact: true }).fill("user-05");
  await roleRadio(dialog, "secrets").check();
  await expect(submit).toBeDisabled();
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill("user-0");
  await expect(submit).toBeDisabled();
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill("user-05");
  await submit.click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.error.outcomeUnknown"));
  expect(calls(ops, "role.grant")).toHaveLength(3);
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(notice(page)).toHaveText(en("accountRoles.grant.done", { id: "user-05", role: en("accountRoles.role.secrets") }));
  await expect(roleRow(page, "user-05")).toContainText(en("accountRoles.role.secrets"));
  const sent = calls(ops, "role.grant").slice(2);
  expect(sent).toHaveLength(2);
  expect(sent[1]!.key).toBe(sent[0]!.key);
  expect(sent.map(call => call.body)).toEqual([
    { projectId: PROJECT, accountId: "user-05", role: "secrets", expectedRevision: "0" },
    { projectId: PROJECT, accountId: "user-05", role: "secrets", expectedRevision: "0" },
  ]);
  // The success re-read the first page.
  await expect.poll(() => calls(ops, "role.list").at(-1)!.body).toEqual({ projectId: PROJECT });

  // The next grant is decided on the new revision; a stale login offers the explicit fresh sign-in.
  ops.loginStale = true;
  dialog = await openGrant(page);
  await dialog.getByLabel(en("accountRoles.grant.account"), { exact: true }).fill("user-06");
  await dialog.getByRole("button", { name: en("accountRoles.grant.submit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.error.loginStale"));
  await expect(dialog.getByRole("button", { name: en("accountAdmin.reauthenticate"), exact: true })).toBeVisible();
  expect(calls(ops, "role.grant").at(-1)!.body).toMatchObject({ accountId: "user-06", expectedRevision: ops.projectRevisions.get(PROJECT) });
  expect(calls(ops, "role.grant").at(-1)!.key).not.toBe(sent[0]!.key);
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("revoke: a revision conflict changes nothing, an explicit refresh shows the current roles, and the retry is a new decision", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: rolesUrl(PROJECT) });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(2);

  // Another administrator changes the project's roles after this page was read.
  setProjectRoles(ops, "user-03", PROJECT, ["operator"]);
  ops.projectRevisions.set(PROJECT, nextRevision(ops));
  await revokeButton(page, "reader", "human-reader").click();
  let dialog = page.getByRole("alertdialog");
  await expect(dialog.locator('[data-role-target="account"]')).toHaveText("human-reader");
  await expect(dialog.locator('[data-role-target="role"]')).toHaveText(en("accountRoles.role.reader"));
  const submit = dialog.getByRole("button", { name: en("accountRoles.revoke.submit"), exact: true });
  await submit.click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountRoles.conflict"));
  await expect(submit).toBeDisabled();
  expect(calls(ops, "role.revoke")).toHaveLength(1);
  expect(calls(ops, "role.revoke")[0]!.body).toEqual({ projectId: PROJECT, accountId: "human-reader", role: "reader", expectedRevision: "0" });
  await expect(roleRow(page, "human-reader")).toContainText(en("accountRoles.role.reader"));
  await dialog.getByRole("button", { name: en("accountRoles.conflictRefresh"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(roleRow(page, "user-03")).toContainText(en("accountRoles.role.operator"));

  // A new decision on the current revision, with a new key.
  const current = ops.projectRevisions.get(PROJECT);
  await revokeButton(page, "reader", "human-reader").click();
  dialog = page.getByRole("alertdialog");
  await dialog.getByRole("button", { name: en("accountRoles.revoke.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountRoles.revoke.done", { id: "human-reader", role: en("accountRoles.role.reader") }));
  await expect(roleRow(page, "human-reader")).toHaveCount(0);
  // The revoked control is gone; focus lands on the list heading.
  await expect(page.getByRole("heading", { name: en("accountRoles.listHeading"), exact: true })).toBeFocused();
  const revokes = calls(ops, "role.revoke");
  expect(revokes).toHaveLength(2);
  expect(revokes[1]!.body).toEqual({ projectId: PROJECT, accountId: "human-reader", role: "reader", expectedRevision: current });
  expect(current).toMatch(/^[0-9a-f]{32}$/);
  expect(revokes[1]!.key).not.toBe(revokes[0]!.key);
  expect(ops.accounts.get("human-reader")!.roles.projects).toEqual([]);

  // Polish labels.
  await page.getByRole("button", { name: en("language.label") }).click();
  await expect(page.getByRole("tab", { name: translate("pl", "account.tab.roles"), exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: translate("pl", "accountRoles.project.heading", { id: PROJECT }), exact: true })).toBeVisible();
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("self-demotion: taking one's own maintainer role needs the typed ID, then the refusal clears every row and explains it", async ({ page }) => {
  const ops = maintainerFixture();
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: rolesUrl(PROJECT) });
  await expect(rows(page)).toHaveCount(3);
  await revokeButton(page, "maintainer", SELF_ID).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText(en("accountRoles.revoke.self"));
  const submit = dialog.getByRole("button", { name: en("accountRoles.revoke.submit"), exact: true });
  await expect(submit).toBeDisabled();
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill(SELF_ID);
  await submit.click();
  await expect(dialog).toHaveCount(0);
  const refusal = page.locator('[data-account-refusal="denied"]');
  await expect(refusal).toContainText(en("accountRoles.selfDemoted"));
  await expect(refusal).toContainText(en("accountRoles.refusal.denied"));
  await expect(rows(page)).toHaveCount(0);
  // The success notice named another account's row set; it went with the authority.
  await expect(notice(page)).toHaveCount(0);
  await expect(page.getByText("agent-ci")).toHaveCount(0);
  expect(calls(ops, "role.revoke").map(call => call.body)).toEqual([{ projectId: PROJECT, accountId: SELF_ID, role: "maintainer", expectedRevision: "0" }]);
  // Checking again re-proves access from scratch; the demotion note belongs to the earlier attempt.
  await refusal.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
  await expect.poll(() => calls(ops, "role.list").length).toBe(3);
  await expect(page.locator('[data-account-refusal="denied"]')).toBeVisible();
  await expect(page.getByText(en("accountRoles.selfDemoted"))).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("administrator role from the account detail: typed confirmation, last-admin refusal, stale revision, and self-revocation ends account administration", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  await expect(page.locator("[data-account-row]")).toHaveCount(20);
  const openDetail = async (id: string) => {
    await page.locator(`[data-account-row="${id}"]`).click();
    await expect(page.getByRole("heading", { name: en("accountAdmin.detailHeading", { id }), exact: true })).toBeFocused();
  };

  // An agent cannot hold the role.
  await openDetail("agent-ci");
  await expect(page.locator("[data-admin-role-note]")).toHaveText(en("accountAdmin.admin.humanOnly"));
  await expect(page.getByRole("button", { name: en("accountAdmin.admin.grant"), exact: true })).toHaveCount(0);

  // The sole administrator cannot lose the role here.
  await openDetail(SELF_ID);
  await page.getByRole("button", { name: en("accountAdmin.admin.revoke"), exact: true }).click();
  let dialog = page.getByRole("alertdialog");
  await expect(dialog.locator("[data-admin-role-target]")).toHaveText(SELF_ID);
  await expect(dialog).toContainText(en("accountAdmin.admin.self"));
  const revokeSubmit = dialog.getByRole("button", { name: en("accountAdmin.admin.revokeSubmit"), exact: true });
  await expect(revokeSubmit).toBeDisabled();
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill(SELF_ID);
  await revokeSubmit.click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountAdmin.admin.lastAdmin"));
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: en("accountAdmin.admin.revoke"), exact: true })).toBeFocused();

  // A grant decided on a stale admin revision changes nothing until an explicit refresh.
  await openDetail("user-01");
  const stale = nextRevision(ops);
  ops.adminRevisions.set("user-01", stale);
  await page.getByRole("button", { name: en("accountAdmin.admin.grant"), exact: true }).click();
  dialog = page.getByRole("alertdialog");
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill("user-01");
  await dialog.getByRole("button", { name: en("accountAdmin.admin.grantSubmit"), exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText(en("accountRoles.conflict"));
  await dialog.getByRole("button", { name: en("accountRoles.conflictRefresh"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => calls(ops, "account.get").filter(call => call.body.accountId === "user-01").length).toBe(2);
  await page.getByRole("button", { name: en("accountAdmin.admin.grant"), exact: true }).click();
  dialog = page.getByRole("alertdialog");
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill("user-01");
  await dialog.getByRole("button", { name: en("accountAdmin.admin.grantSubmit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("[data-account-notice]")).toHaveText(en("accountAdmin.admin.granted", { id: "user-01" }));
  await expect(page.locator('[data-account-detail="user-01"]')).toContainText(en("accountAdmin.detail.installationAdmin"));
  const grants = calls(ops, "admin_role.grant");
  expect(grants.map(call => call.body)).toEqual([
    { accountId: "user-01", expectedRevision: "0" },
    { accountId: "user-01", expectedRevision: stale },
  ]);
  expect(grants[1]!.key).not.toBe(grants[0]!.key);

  // With a second administrator, revoking one's own role succeeds and the next read proves the lost authority.
  await openDetail(SELF_ID);
  await page.getByRole("button", { name: en("accountAdmin.admin.revoke"), exact: true }).click();
  dialog = page.getByRole("alertdialog");
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill(SELF_ID);
  await dialog.getByRole("button", { name: en("accountAdmin.admin.revokeSubmit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const refusal = page.locator('[data-account-refusal="denied"]');
  await expect(refusal).toContainText(en("accountAdmin.admin.selfRevoked"));
  await expect(page.locator("[data-account-row]")).toHaveCount(0);
  await expect(page.locator("[data-account-detail]")).toHaveCount(0);
  await expect(page.locator("[data-account-notice]")).toHaveCount(0);
  expect(ops.accounts.get(SELF_ID)!.roles.installation).toEqual([]);
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("a project named in an account's roles opens in the Roles view", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=accounts" });
  await page.locator('[data-account-row="agent-ci"]').click();
  await page.getByRole("button", { name: en("accountAdmin.detail.manageRoles", { id: PROJECT }), exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`\\?view=roles&rolesProject=${PROJECT}$`));
  await expect(page.getByRole("tab", { name: en("account.tab.roles"), exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(projectHeading(page, PROJECT)).toBeFocused();
  await expect(roleRow(page, "agent-ci")).toBeVisible();
  // Leaving the view drops the project from the URL.
  await page.getByRole("tab", { name: en("account.tab.projects"), exact: true }).click();
  await expect(page).not.toHaveURL(/rolesProject|view=/);
  expect(fixture.errors).toEqual([]);
});

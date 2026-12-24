import { expect, test, type Locator, type Page } from "@playwright/test";

import { rolePermissions, type ProjectRole } from "../../src/features/account-admin/account-admin-client";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import { FIXTURE_PROJECT_ID, mountAccount } from "./account-fixture";
import {
  accountOperationsFixture, nextRevision, OTHER_PROJECT, PROJECT, publicError, SELF_ID, setProjectRoles, type AccountOperationCall, type AccountOperationsFixture,
} from "./account-operations-fixture";
import { administrator } from "./account-support";
import { mainNavigation, openView, selectLanguage } from "./shell-actions";

// ---------------------------------------------------------------------------
// Role administration (D3-1b): the Roles view of an account for project roles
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
const rolesFocus = (page: Page) => page.locator("[data-roles-focus]");
const accountsFocus = (page: Page) => page.locator("[data-accounts-focus]");
const savedBeforeLoss = (page: Page) => page.getByText(en("accountRoles.savedBeforeLoss"));
const ineffective = (scope: Page | Locator) => scope.getByText(en("accountRoles.ineffective"));
/** Warnings a dialog shows before any attempt. Each is an alert of its own, apart from the answer to an attempt. */
const DIALOG_WARNINGS: readonly TranslationKey[] = [
  "accountRoles.grant.sensitive.maintainer", "accountRoles.grant.sensitive.secrets", "accountRoles.revoke.self", "accountAdmin.admin.self",
];
const warningAlert = (dialog: Locator, key: TranslationKey) => dialog.getByRole("alert").filter({ hasText: en(key) });
/** The alert that answers this dialog's attempt: every alert that is not one of its warnings. */
const answerAlert = (dialog: Locator) => DIALOG_WARNINGS.reduce((alerts, key) => alerts.filter({ hasNotText: en(key) }), dialog.getByRole("alert"));

/** Every call rides the session cookie only: never a bearer or a product token. */
function expectCookieOnly(list: AccountOperationCall[]) {
  for (const call of list) expect(call).toMatchObject({ authorization: null, productToken: null });
}

/**
 * Keyboard focus survives: a connected, rendered element outside any dialog
 * that names something (a heading or a labelled control), never the body.
 */
async function expectMeaningfulFocus(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || active === document.body || !active.isConnected) return "lost";
    if (active.closest('[role="dialog"], [role="alertdialog"]')) return "in a dialog";
    if (active.getClientRects().length === 0) return "not rendered";
    const name = (active.getAttribute("aria-label") ?? active.textContent ?? "").trim();
    return name ? "ok" : "unnamed";
  })).toBe("ok");
}

/** One answer of one operation replaced; every other call gets the default. */
function answerOnce(ops: AccountOperationsFixture, operation: string, answer: { status: number; json: unknown }) {
  let used = false;
  ops.override = call => {
    if (used || call.operation !== operation) return null;
    used = true;
    return answer;
  };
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

  // A project this account holds no role on is not visible: the same neutral refusal as a missing one, and no rows.
  const projectInput = page.getByLabel(en("accountRoles.project.label"), { exact: true });
  await projectInput.fill(OTHER_PROJECT);
  await page.getByRole("button", { name: en("accountRoles.project.open"), exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`\\?view=roles&rolesProject=${OTHER_PROJECT}$`));
  await expect(page.locator('[data-account-refusal="hidden"]')).toContainText(en("accountRoles.refusal.hidden"));
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: en("accountRoles.grant.open"), exact: true })).toBeDisabled();

  // Back returns to the managed project with a fresh first page; Forward to the refusal again.
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`rolesProject=${PROJECT}$`));
  await expect(rows(page)).toHaveCount(20);
  await expect(page.locator("[data-account-refusal]")).toHaveCount(0);
  await page.goForward();
  await expect(page.locator('[data-account-refusal="hidden"]')).toBeVisible();
  await expect(rows(page)).toHaveCount(0);

  // Leaving the view drops the project from the address.
  await openView(page, "dashboard.navWorktrees");
  await expect(page).not.toHaveURL(/rolesProject/);
  // The Accounts view needs accounts:manage, which a maintainer does not hold: it is not offered, and its address says
  // so without asking for an account.
  await expect(mainNavigation(page).getByRole("button", { name: en("accountAdmin.title"), exact: true })).toHaveCount(0);
  await page.goto(`${new URL(page.url()).origin}/?view=accounts`);
  await expect(page.getByText(en("shell.viewDenied", { view: en("accountAdmin.title"), permission: "accounts:manage" }), { exact: true })).toBeVisible();
  expect(calls(ops, "account.list")).toEqual([]);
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

test("a listed project opens by its name, which then stands above its roles with its ID to copy", async ({ page }) => {
  const ops = accountOperationsFixture();
  setProjectRoles(ops, "agent-ci", FIXTURE_PROJECT_ID, ["executor"]);
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: "?view=roles" });
  const choice = page.getByRole("combobox", { name: new RegExp(`^${en("aggregate.project")} (?!ID)`) });
  await choice.click();
  await page.getByRole("option", { name: /^Fixture Web/ }).click();
  await expect(page).toHaveURL(new RegExp(`rolesProject=${FIXTURE_PROJECT_ID}$`));
  await expect(page.getByRole("heading", { name: "Fixture Web", exact: true })).toBeVisible();
  await expect(roleRow(page, "agent-ci")).toContainText(en("accountRoles.role.executor"));
  await expect(page.locator("[data-roles-project]").getByRole("button", { name: en("copy.id"), exact: true }).first()).toBeAttached();
  await expect(choice).toHaveAccessibleName(`${en("aggregate.project")} Fixture Web`);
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
  // Text that is not an account ID is marked as it is typed; neither the button nor Enter sends it.
  await account.fill(" user-05");
  await expect(account).toHaveAttribute("aria-invalid", "true");
  await expect(account).toHaveAccessibleDescription(en("accountRoles.grant.invalidAccount"));
  await expect(dialog).toContainText(en("accountRoles.grant.invalidAccount"));
  await expect(submit).toBeDisabled();
  await account.press("Enter");
  await expect(dialog).toBeVisible();
  await expect(account).toHaveAttribute("aria-invalid", "true");
  await expect(answerAlert(dialog)).toHaveCount(0);
  expect(calls(ops, "role.grant")).toHaveLength(0);
  // The corrected ID clears the mark and can be sent.
  await account.fill("nobody");
  await expect(account).not.toHaveAttribute("aria-invalid");
  await expect(account).toHaveAccessibleDescription(en("accountRoles.grant.accountHelp"));
  await expect(dialog.getByText(en("accountRoles.grant.invalidAccount"))).toHaveCount(0);
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(answerAlert(dialog)).toHaveCount(1);
  await expect(answerAlert(dialog)).toContainText(en("accountRoles.error.noAccount"));
  await account.fill("agent-ci");
  await roleRadio(dialog, "maintainer").check();
  // The sensitive-role warning is an alert of its own; the new request cleared the earlier answer.
  await expect(warningAlert(dialog, "accountRoles.grant.sensitive.maintainer")).toHaveText(en("accountRoles.grant.sensitive.maintainer"));
  await expect(answerAlert(dialog)).toHaveCount(0);
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill("agent-ci");
  await submit.click();
  await expect(answerAlert(dialog)).toHaveCount(1);
  await expect(answerAlert(dialog)).toContainText(en("accountRoles.error.recipient"));
  await expect(warningAlert(dialog, "accountRoles.grant.sensitive.maintainer")).toHaveCount(1);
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
  await expect(warningAlert(dialog, "accountRoles.grant.sensitive.secrets")).toHaveText(en("accountRoles.grant.sensitive.secrets"));
  await expect(answerAlert(dialog)).toHaveCount(0);
  await submit.click();
  await expect(answerAlert(dialog)).toHaveCount(1);
  await expect(answerAlert(dialog)).toContainText(en("accountAdmin.error.outcomeUnknown"));
  await expect(warningAlert(dialog, "accountRoles.grant.sensitive.secrets")).toHaveCount(1);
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
  await expect(answerAlert(dialog)).toContainText(en("accountAdmin.error.loginStale"));
  await expect(dialog.getByRole("button", { name: en("accountAdmin.reauthenticate"), exact: true })).toBeVisible();
  expect(calls(ops, "role.grant").at(-1)!.body).toMatchObject({ accountId: "user-06", expectedRevision: ops.projectRevisions.get(PROJECT) });
  expect(calls(ops, "role.grant").at(-1)!.key).not.toBe(sent[0]!.key);
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

const grantCell = (page: Page, role: ProjectRole, id: string) =>
  page.getByRole("button", { name: en("accountRoles.grant.label", { role: en(`accountRoles.role.${role}`), id }), exact: true });
const permissionLines = (role: ProjectRole) => rolePermissions([role], "human").map(permission => en(`accountRoles.permission.${permission}`)).join("\n");

test("the matrix gives a role in place, and a revoke shows first which permissions it takes away", async ({ page }) => {
  await page.addInitScript(() => {
    const record = window as unknown as { __clipboardWrites: string[] };
    record.__clipboardWrites = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (text: string) => { record.__clipboardWrites.push(text); return Promise.resolve(); } } });
  });
  const fixture = await mountAccount(page, { preAuthenticated: true, search: rolesUrl(PROJECT) });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(2);

  // A role the account's kind cannot hold is not offered; a held one offers only its revoke.
  await expect(grantCell(page, "maintainer", "agent-ci")).toHaveCount(0);
  await expect(grantCell(page, "executor", "human-reader")).toHaveCount(0);
  await expect(grantCell(page, "reader", "human-reader")).toHaveCount(0);

  // The control opens the same dialog filled in, and sends nothing on its own.
  await grantCell(page, "operator", "human-reader").click();
  let dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel(en("accountRoles.grant.account"), { exact: true })).toHaveValue("human-reader");
  await expect(roleRadio(dialog, "operator")).toBeChecked();
  await dialog.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(grantCell(page, "operator", "human-reader")).toBeFocused();
  expect(calls(ops, "role.grant")).toHaveLength(0);
  await grantCell(page, "operator", "human-reader").click();
  await dialog.getByRole("button", { name: en("accountRoles.grant.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountRoles.grant.done", { id: "human-reader", role: en("accountRoles.role.operator") }));
  // The revoke stands where the grant was, and takes the focus.
  await expect(revokeButton(page, "operator", "human-reader")).toBeFocused();
  expect(calls(ops, "role.grant").map(call => call.body)).toEqual([{ projectId: PROJECT, accountId: "human-reader", role: "operator", expectedRevision: "0" }]);

  // The operator role includes everything the reader role gives: revoking reader takes nothing away.
  await revokeButton(page, "reader", "human-reader").click();
  dialog = page.getByRole("alertdialog");
  await expect(dialog.locator("[data-role-nothing-lost]")).toHaveText(en("accountRoles.revoke.nothingLost"));
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // Revoking operator shows what goes and copies what stays; nothing is sent before the confirmation.
  await revokeButton(page, "operator", "human-reader").click();
  const lost = dialog.getByRole("group", { name: en("accountRoles.revoke.permissions"), exact: true });
  await expect(lost).toContainText(en("accountRoles.permission.runtime:control"));
  await expect(answerAlert(dialog)).toHaveCount(0);
  await lost.getByRole("button", { name: en("diff.copySide", { side: en("accountRoles.revoke.after") }), exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __clipboardWrites: string[] }).__clipboardWrites)).toEqual([permissionLines("reader")]);
  expect(calls(ops, "role.revoke")).toHaveLength(0);
  await dialog.getByRole("button", { name: en("accountRoles.revoke.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(revokeButton(page, "operator", "human-reader")).toHaveCount(0);
  await expect(revokeButton(page, "reader", "human-reader")).toBeVisible();
  expect(calls(ops, "account.list")).toHaveLength(0);
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("the matrix is searched by account ID, and at 320 px shows each account's roles without scrolling sideways", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: rolesUrl(PROJECT) });
  await expect(rows(page)).toHaveCount(2);
  await expect(page.getByRole("columnheader", { name: new RegExp(`^${en("accountRoles.role.maintainer")}`) })).toBeVisible();
  const search = page.getByRole("searchbox", { name: en("accountRoles.search"), exact: true });
  await search.fill("READER");
  await expect(rows(page)).toHaveCount(1);
  await expect(roleRow(page, "human-reader")).toBeVisible();
  await search.fill("nobody");
  await expect(page.getByText(en("accountAdmin.noMatch"), { exact: true })).toBeVisible();
  await page.getByRole("button", { name: en("accountRoles.clearSearch"), exact: true }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(search).toBeFocused();
  expect(calls(fixture.accountOperations, "role.list")).toHaveLength(1);

  await page.setViewportSize({ width: 320, height: 800 });
  const list = page.locator("[data-roles-list]");
  expect(await list.evaluate(element => [...element.querySelectorAll("*")].every(child => child.getBoundingClientRect().right <= element.getBoundingClientRect().right + 1))).toBe(true);
  await expect(revokeButton(page, "executor", "agent-ci")).toBeVisible();
  await expect(grantCell(page, "operator", "human-reader")).toBeHidden();
  // One control per account opens the dialog with the account filled in; the role is chosen there.
  await page.getByRole("button", { name: en("accountRoles.grant.labelAny", { id: "human-reader" }), exact: true }).click();
  await expect(page.getByRole("dialog").getByLabel(en("accountRoles.grant.account"), { exact: true })).toHaveValue("human-reader");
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
  await expect(answerAlert(dialog)).toContainText(en("accountRoles.conflict"));
  await expect(submit).toBeDisabled();
  expect(calls(ops, "role.revoke")).toHaveLength(1);
  expect(calls(ops, "role.revoke")[0]!.body).toEqual({ projectId: PROJECT, accountId: "human-reader", role: "reader", expectedRevision: "0" });
  await expect(roleRow(page, "human-reader")).toContainText(en("accountRoles.role.reader"));
  await dialog.getByRole("button", { name: en("accountRoles.conflictRefresh"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(roleRow(page, "user-03")).toContainText(en("accountRoles.role.operator"));
  await expectMeaningfulFocus(page);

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
  await selectLanguage(page);
  await expect(mainNavigation(page, "pl").getByRole("button", { name: translate("pl", "account.tab.roles"), exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: translate("pl", "accountRoles.project.heading", { id: PROJECT }), exact: true })).toBeVisible();
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("a conflict refresh that removes the role being revoked leaves keyboard focus on a connected, visible target", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: rolesUrl(PROJECT) });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(2);

  // Another administrator already took the role this dialog is about to revoke.
  setProjectRoles(ops, "human-reader", PROJECT, []);
  ops.projectRevisions.set(PROJECT, nextRevision(ops));
  await revokeButton(page, "reader", "human-reader").click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByRole("button", { name: en("accountRoles.revoke.submit"), exact: true }).click();
  await expect(answerAlert(dialog)).toContainText(en("accountRoles.conflict"));
  await dialog.getByRole("button", { name: en("accountRoles.conflictRefresh"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  // The refreshed page no longer has the row or its revoke control; focus did not go with them.
  await expect(roleRow(page, "human-reader")).toHaveCount(0);
  await expect(page.locator('[data-revoke-role="human-reader:reader"]')).toHaveCount(0);
  await expectMeaningfulFocus(page);
  expect(calls(ops, "role.revoke")).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test("a per-recipient role limit refuses only that recipient: the dialog stays, and other accounts can still be granted roles", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: rolesUrl(PROJECT) });
  const ops = fixture.accountOperations;
  await expect(rows(page)).toHaveCount(2);
  // `user-05` holds as many stored roles as one account may: a new grant to it is refused before any effect.
  ops.override = call => (call.operation === "role.grant" && call.body.accountId === "user-05"
    ? publicError("conflict", 409, "role_limit_reached", "none", "not_started") : null);

  const dialog = await openGrant(page);
  const account = dialog.getByLabel(en("accountRoles.grant.account"), { exact: true });
  const submit = dialog.getByRole("button", { name: en("accountRoles.grant.submit"), exact: true });
  await account.fill("user-05");
  await submit.click();
  await expect(answerAlert(dialog)).toContainText(en("accountRoles.error.limit"));
  // Only this request failed: no refusal, the rows stay, and the view may still write.
  await expect(page.locator("[data-account-refusal]")).toHaveCount(0);
  await expect(rows(page)).toHaveCount(2);
  await expect(roleRow(page, "human-reader")).toContainText(en("accountRoles.role.reader"));

  // Another recipient in the same dialog is a new request with its own key, and it succeeds.
  await account.fill("user-06");
  await submit.click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountRoles.grant.done", { id: "user-06", role: en("accountRoles.role.reader") }));
  await expect(roleRow(page, "user-06")).toContainText(en("accountRoles.role.reader"));
  await expect(roleRow(page, "user-05")).toHaveCount(0);
  const grants = calls(ops, "role.grant");
  expect(grants.map(call => call.body.accountId)).toEqual(["user-05", "user-06"]);
  expect(grants[1]!.key).not.toBe(grants[0]!.key);
  expect(ops.accounts.get("user-05")!.roles.projects).toEqual([]);
  expect(ops.accounts.get("human-reader")!.roles.projects).toEqual([{ projectId: PROJECT, roles: ["reader"] }]);
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("stored roles the holder's kind cannot hold are shown as ineffective, give no authority and can be revoked", async ({ page }) => {
  const ops = accountOperationsFixture();
  // Stored before the kind rules applied: an agent with the maintainer and administrator roles.
  setProjectRoles(ops, "agent-ci", PROJECT, ["operator", "maintainer", "executor"]);
  const agent = ops.accounts.get("agent-ci")!;
  ops.accounts.set("agent-ci", { ...agent, roles: { ...agent.roles, installation: ["admin"] } });
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: "?view=accounts" });
  await expect(page.locator("[data-account-row]")).toHaveCount(20);

  // The detail releases both roles so they can be revoked, each marked in words; the compatible roles are not.
  await page.locator('[data-account-row="agent-ci"]').click();
  const detail = page.locator('[data-account-detail="agent-ci"]');
  await expect(detail).toContainText(en("accountAdmin.detail.installationAdmin"));
  await expect(ineffective(detail)).toHaveCount(2);
  await expect(detail.locator('[data-role-ineffective="admin"]')).toHaveText(en("accountRoles.ineffective"));
  await expect(detail.locator(`[data-role-ineffective="${PROJECT}:maintainer"]`)).toHaveText(en("accountRoles.ineffective"));

  // The agent's stored administrator role does not count: this account is still the last administrator.
  await page.locator(`[data-account-row="${SELF_ID}"]`).click();
  await expect(ineffective(page.locator(`[data-account-detail="${SELF_ID}"]`))).toHaveCount(0);
  await page.getByRole("button", { name: en("accountAdmin.admin.revoke"), exact: true }).click();
  let dialog = page.getByRole("alertdialog");
  await expect(warningAlert(dialog, "accountAdmin.admin.self")).toHaveText(en("accountAdmin.admin.self"));
  await expect(answerAlert(dialog)).toHaveCount(0);
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill(SELF_ID);
  await dialog.getByRole("button", { name: en("accountAdmin.admin.revokeSubmit"), exact: true }).click();
  await expect(answerAlert(dialog)).toHaveCount(1);
  await expect(answerAlert(dialog)).toContainText(en("accountAdmin.admin.lastAdmin"));
  await expect(warningAlert(dialog, "accountAdmin.admin.self")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // The agent's administrator role is revoked like any other.
  await page.locator('[data-account-row="agent-ci"]').click();
  await page.getByRole("button", { name: en("accountAdmin.admin.revoke"), exact: true }).click();
  dialog = page.getByRole("alertdialog");
  await expect(dialog.locator("[data-admin-role-target]")).toHaveText("agent-ci");
  await expect(warningAlert(dialog, "accountAdmin.admin.self")).toHaveCount(0);
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill("agent-ci");
  await dialog.getByRole("button", { name: en("accountAdmin.admin.revokeSubmit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("[data-account-notice]")).toHaveText(en("accountAdmin.admin.revoked", { id: "agent-ci" }));
  await expect(page.locator("[data-admin-role-note]")).toHaveText(en("accountAdmin.admin.humanOnly"));
  await expect(detail.locator('[data-role-ineffective="admin"]')).toHaveCount(0);
  await expect(ineffective(detail)).toHaveCount(1);
  expect(ops.accounts.get("agent-ci")!.roles.installation).toEqual([]);
  expect(calls(ops, "admin_role.revoke").map(call => call.body.accountId)).toEqual([SELF_ID, "agent-ci"]);

  // The project's role list marks only the agent's maintainer role, which is revoked without a typed confirmation.
  await page.getByRole("button", { name: en("accountAdmin.detail.manageRoles", { id: PROJECT }), exact: true }).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(ineffective(rows(page))).toHaveCount(1);
  await expect(ineffective(roleRow(page, "agent-ci"))).toHaveCount(1);
  await expect(ineffective(roleRow(page, "human-reader"))).toHaveCount(0);
  await revokeButton(page, "maintainer", "agent-ci").click();
  dialog = page.getByRole("alertdialog");
  await expect(dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: en("accountRoles.revoke.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(notice(page)).toHaveText(en("accountRoles.revoke.done", { id: "agent-ci", role: en("accountRoles.role.maintainer") }));
  await expect(revokeButton(page, "maintainer", "agent-ci")).toHaveCount(0);
  await expect(roleRow(page, "agent-ci")).toContainText(en("accountRoles.role.executor"));
  await expect(ineffective(rows(page))).toHaveCount(0);
  expect(ops.accounts.get("agent-ci")!.roles.projects).toEqual([{ projectId: PROJECT, roles: ["operator", "executor"] }]);
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("self-demotion of the only role: the release is refused as hidden with the effect committed, which confirms it and clears every row", async ({ page }) => {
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
  const refusal = page.locator('[data-account-refusal="hidden"]');
  await expect(refusal).toContainText(en("accountRoles.selfDemoted"));
  await expect(refusal).toContainText(en("accountRoles.refusal.hidden"));
  // The dialog and its trigger are gone; keyboard focus lands on the surviving heading.
  await expect(rolesFocus(page)).toBeFocused();
  await expect(savedBeforeLoss(page)).toHaveCount(0);
  await expect(rows(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  await expect(page.getByText("agent-ci")).toHaveCount(0);
  await expect(page.getByRole("button", { name: en("accountRoles.grant.open"), exact: true })).toBeDisabled();
  // The change committed; the release, not the next read, refused it.
  expect(ops.accounts.get(SELF_ID)!.roles.projects).toEqual([]);
  expect(calls(ops, "role.revoke").map(call => call.body)).toEqual([{ projectId: PROJECT, accountId: SELF_ID, role: "maintainer", expectedRevision: "0" }]);
  expect(calls(ops, "role.list")).toHaveLength(1);
  // Checking again re-proves access from scratch; the demotion note belongs to the earlier attempt.
  await refusal.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
  await expect.poll(() => calls(ops, "role.list").length).toBe(2);
  await expect(page.locator('[data-account-refusal="hidden"]')).toBeVisible();
  await expect(page.getByText(en("accountRoles.selfDemoted"))).toHaveCount(0);
  expect(calls(ops, "account.list")).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});

test("self-demotion while still a reader: a committed 403 confirms it; a refusal that never started or an unknown outcome does not", async ({ page }) => {
  const ops = maintainerFixture();
  setProjectRoles(ops, SELF_ID, PROJECT, ["reader", "maintainer"]);
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: rolesUrl(PROJECT) });
  const denied = page.locator('[data-account-refusal="denied"]');
  const demote = async () => {
    await revokeButton(page, "maintainer", SELF_ID).click();
    const dialog = page.getByRole("alertdialog");
    await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill(SELF_ID);
    return dialog;
  };
  const readmit = async () => {
    setProjectRoles(ops, SELF_ID, PROJECT, ["reader", "maintainer"]);
    await denied.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(revokeButton(page, "maintainer", SELF_ID)).toBeEnabled();
  };
  await expect(rows(page)).toHaveCount(3);

  // The project stays visible through the reader role, so the refused release is a 403 with the effect committed.
  let dialog = await demote();
  await dialog.getByRole("button", { name: en("accountRoles.revoke.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(denied).toContainText(en("accountRoles.selfDemoted"));
  await expect(denied).toContainText(en("accountRoles.refusal.denied"));
  await expect(rolesFocus(page)).toBeFocused();
  // Only the specific explanation: the generic note is for another account's change.
  await expect(savedBeforeLoss(page)).toHaveCount(0);
  await expect(rows(page)).toHaveCount(0);
  expect(ops.accounts.get(SELF_ID)!.roles.projects).toEqual([{ projectId: PROJECT, roles: ["reader"] }]);

  // Another administrator took the role first: the refusal never started, so nothing confirms a demotion.
  await readmit();
  dialog = await demote();
  setProjectRoles(ops, SELF_ID, PROJECT, ["reader"]);
  await dialog.getByRole("button", { name: en("accountRoles.revoke.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(denied).toContainText(en("accountRoles.refusal.denied"));
  await expect(page.getByText(en("accountRoles.selfDemoted"))).toHaveCount(0);

  // The answer is lost after the commit: the outcome is unknown and the dialog stays; the explicit retry is refused before replay.
  await readmit();
  ops.dropAnswers.add("role.revoke");
  dialog = await demote();
  await expect(warningAlert(dialog, "accountRoles.revoke.self")).toHaveText(en("accountRoles.revoke.self"));
  await expect(answerAlert(dialog)).toHaveCount(0);
  await dialog.getByRole("button", { name: en("accountRoles.revoke.submit"), exact: true }).click();
  await expect(answerAlert(dialog)).toHaveCount(1);
  await expect(answerAlert(dialog)).toContainText(en("accountAdmin.error.outcomeUnknown"));
  await expect(warningAlert(dialog, "accountRoles.revoke.self")).toHaveCount(1);
  await expect(page.getByText(en("accountRoles.selfDemoted"))).toHaveCount(0);
  await expect(page.locator("[data-account-refusal]")).toHaveCount(0);
  await dialog.getByRole("button", { name: en("accountAdmin.retrySame"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(denied).toContainText(en("accountRoles.refusal.denied"));
  await expect(page.getByText(en("accountRoles.selfDemoted"))).toHaveCount(0);
  const retried = calls(ops, "role.revoke").slice(-2);
  expect(retried[1]!.key).toBe(retried[0]!.key);
  expect(calls(ops, "account.list")).toHaveLength(0);
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("control: a released 200 for one's own demotion proves the authority was kept, so the next read's 404 is not blamed on it", async ({ page }) => {
  // Simulated: the controller decides again before it releases, so a 200 already means this session still manages the project.
  const ops = maintainerFixture();
  ops.releaseChecks = false;
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: rolesUrl(PROJECT) });
  await expect(rows(page)).toHaveCount(3);
  await revokeButton(page, "maintainer", SELF_ID).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill(SELF_ID);
  await dialog.getByRole("button", { name: en("accountRoles.revoke.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const refusal = page.locator('[data-account-refusal="hidden"]');
  await expect(refusal).toContainText(en("accountRoles.refusal.hidden"));
  await expect.poll(() => calls(ops, "role.list").length).toBe(2);
  await expect(page.getByText(en("accountRoles.selfDemoted"))).toHaveCount(0);
  await expect(savedBeforeLoss(page)).toHaveCount(0);
  await expect(rows(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("a released self-demotion followed by a failed (503) re-read does not explain a later, unrelated refusal", async ({ page }) => {
  const ops = accountOperationsFixture();
  setProjectRoles(ops, SELF_ID, PROJECT, ["maintainer"]);
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: rolesUrl(PROJECT) });
  await expect(rows(page)).toHaveCount(3);
  await revokeButton(page, "maintainer", SELF_ID).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill(SELF_ID);
  // The administrator role keeps the authority, so the change is released; the re-read after it fails transiently.
  answerOnce(ops, "role.list", publicError("unavailable", 503, "controller_unavailable", "retry", null));
  await dialog.getByRole("button", { name: en("accountRoles.revoke.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(en("accountAdmin.error.unavailable"))).toBeVisible();
  await expect(page.locator("[data-account-refusal]")).toHaveCount(0);
  expect(ops.accounts.get(SELF_ID)!.roles.projects).toEqual([]);
  expect(calls(ops, "role.list")).toHaveLength(2);

  // Later another administrator removes this account's administrator role: that refusal has nothing to do with the demotion.
  const self = ops.accounts.get(SELF_ID)!;
  ops.accounts.set(SELF_ID, { ...self, roles: { ...self.roles, installation: [] } });
  await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
  const hidden = page.locator('[data-account-refusal="hidden"]');
  await expect(hidden).toContainText(en("accountRoles.refusal.hidden"));
  await expect(page.getByText(en("accountRoles.selfDemoted"))).toHaveCount(0);
  await expect(savedBeforeLoss(page)).toHaveCount(0);
  await expect(rows(page)).toHaveCount(0);
  expect(calls(ops, "role.list")).toHaveLength(3);
  expect(calls(ops, "role.revoke")).toHaveLength(1);
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("another account's change saved before this session lost access: a committed 403 or 404 says only that it was saved", async ({ page }) => {
  const ops = maintainerFixture();
  setProjectRoles(ops, SELF_ID, PROJECT, ["reader", "maintainer"]);
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: rolesUrl(PROJECT) });
  const refusal = page.locator("[data-account-refusal]");
  const readmit = async () => {
    setProjectRoles(ops, SELF_ID, PROJECT, ["reader", "maintainer"]);
    await refusal.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(page.getByRole("button", { name: en("accountRoles.grant.open"), exact: true })).toBeEnabled();
    // Checking again re-proves access from scratch; the note belonged to the earlier attempt.
    await expect(savedBeforeLoss(page)).toHaveCount(0);
  };
  await expect(rows(page)).toHaveCount(3);

  // A sensitive grant commits; before its release another administrator takes this account's maintainer role (the project stays visible).
  let dialog = await openGrant(page);
  await dialog.getByLabel(en("accountRoles.grant.account"), { exact: true }).fill("user-05");
  await roleRadio(dialog, "secrets").check();
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill("user-05");
  ops.beforeRelease = () => { ops.beforeRelease = null; setProjectRoles(ops, SELF_ID, PROJECT, ["reader"]); };
  await dialog.getByRole("button", { name: en("accountRoles.grant.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-account-refusal="denied"]')).toContainText(en("accountRoles.refusal.denied"));
  await expect(savedBeforeLoss(page)).toBeVisible();
  await expect(rolesFocus(page)).toBeFocused();
  // Generic: neither the recipient nor the role is named, and it is not the self-demotion explanation.
  await expect(page.getByText("user-05")).toHaveCount(0);
  await expect(page.getByText(en("accountRoles.role.secrets"), { exact: true })).toHaveCount(0);
  await expect(page.getByText(en("accountRoles.selfDemoted"))).toHaveCount(0);
  await expect(rows(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  expect(ops.accounts.get("user-05")!.roles.projects).toEqual([{ projectId: PROJECT, roles: ["secrets"] }]);

  // A revocation commits; before its release this account loses every role on the project, so the release is refused as hidden.
  await readmit();
  ops.beforeRelease = () => { ops.beforeRelease = null; setProjectRoles(ops, SELF_ID, PROJECT, []); };
  await revokeButton(page, "reader", "human-reader").click();
  dialog = page.getByRole("alertdialog");
  await dialog.getByRole("button", { name: en("accountRoles.revoke.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-account-refusal="hidden"]')).toContainText(en("accountRoles.refusal.hidden"));
  await expect(savedBeforeLoss(page)).toBeVisible();
  await expect(rolesFocus(page)).toBeFocused();
  await expect(page.getByText("human-reader")).toHaveCount(0);
  await expect(page.getByText(en("accountRoles.selfDemoted"))).toHaveCount(0);
  expect(ops.accounts.get("human-reader")!.roles.projects).toEqual([]);

  // A refusal that never started confirms nothing.
  await readmit();
  dialog = await openGrant(page);
  await dialog.getByLabel(en("accountRoles.grant.account"), { exact: true }).fill("user-06");
  setProjectRoles(ops, SELF_ID, PROJECT, ["reader"]);
  await dialog.getByRole("button", { name: en("accountRoles.grant.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-account-refusal="denied"]')).toContainText(en("accountRoles.refusal.denied"));
  await expect(rolesFocus(page)).toBeFocused();
  await expect(savedBeforeLoss(page)).toHaveCount(0);
  expect(ops.accounts.get("user-06")!.roles.projects).toEqual([]);

  // Neither does a refusal whose effect is unknown.
  await readmit();
  answerOnce(ops, "role.grant", publicError("forbidden", 403, "permission_denied", "none", "unknown"));
  dialog = await openGrant(page);
  await dialog.getByLabel(en("accountRoles.grant.account"), { exact: true }).fill("user-07");
  await dialog.getByRole("button", { name: en("accountRoles.grant.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-account-refusal="denied"]')).toBeVisible();
  await expect(savedBeforeLoss(page)).toHaveCount(0);
  await expect(page.getByText(en("accountRoles.selfDemoted"))).toHaveCount(0);

  // Nor a lost answer: the outcome is unknown and the dialog stays for an explicit decision.
  ops.override = null;
  await readmit();
  ops.dropAnswers.add("role.grant");
  dialog = await openGrant(page);
  await dialog.getByLabel(en("accountRoles.grant.account"), { exact: true }).fill("user-08");
  await dialog.getByRole("button", { name: en("accountRoles.grant.submit"), exact: true }).click();
  await expect(answerAlert(dialog)).toContainText(en("accountAdmin.error.outcomeUnknown"));
  await expect(refusal).toHaveCount(0);
  await expect(savedBeforeLoss(page)).toHaveCount(0);
  expect(calls(ops, "role.grant").map(call => call.body.accountId)).toEqual(["user-05", "user-06", "user-07", "user-08"]);
  expect(calls(ops, "account.list")).toHaveLength(0);
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("a released self-demotion that a later read survives (an installation administrator) does not explain an unrelated refusal", async ({ page }) => {
  const ops = accountOperationsFixture();
  setProjectRoles(ops, SELF_ID, PROJECT, ["maintainer"]);
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: rolesUrl(PROJECT) });
  await expect(rows(page)).toHaveCount(3);
  await revokeButton(page, "maintainer", SELF_ID).click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill(SELF_ID);
  await dialog.getByRole("button", { name: en("accountRoles.revoke.submit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  // The administrator role still manages the project: the release and the re-read both succeed.
  await expect(notice(page)).toHaveText(en("accountRoles.revoke.done", { id: SELF_ID, role: en("accountRoles.role.maintainer") }));
  await expect(rows(page)).toHaveCount(2);
  await expect(roleRow(page, SELF_ID)).toHaveCount(0);
  await expect.poll(() => calls(ops, "role.list").length).toBe(2);
  await expect(page.locator("[data-account-refusal]")).toHaveCount(0);
  expect(ops.accounts.get(SELF_ID)!.roles.projects).toEqual([]);

  // Later another administrator removes this account's administrator role: the refusal has nothing to do with the demotion.
  const self = ops.accounts.get(SELF_ID)!;
  ops.accounts.set(SELF_ID, { ...self, roles: { ...self.roles, installation: [] } });
  await page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true }).click();
  const hidden = page.locator('[data-account-refusal="hidden"]');
  await expect(hidden).toContainText(en("accountRoles.refusal.hidden"));
  await expect(rows(page)).toHaveCount(0);
  await expect(page.getByText(en("accountRoles.selfDemoted"))).toHaveCount(0);
  expect(calls(ops, "role.list")).toHaveLength(3);
  expect(calls(ops, "role.revoke")).toHaveLength(1);
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("a refresh answered 404 hides the project: rows, notice and writes go, and no late answer returns even after re-admission", async ({ page }) => {
  const ops = maintainerFixture();
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: rolesUrl(PROJECT) });
  try {
    await expect(rows(page)).toHaveCount(3);
    const grant = page.getByRole("button", { name: en("accountRoles.grant.open"), exact: true });
    const dialog = await openGrant(page);
    await dialog.getByLabel(en("accountRoles.grant.account"), { exact: true }).fill("user-05");
    await dialog.getByRole("button", { name: en("accountRoles.grant.submit"), exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(notice(page)).toHaveText(en("accountRoles.grant.done", { id: "user-05", role: en("accountRoles.role.reader") }));
    await expect(rows(page)).toHaveCount(4);

    // A refresh is held; meanwhile another administrator removes this account's only role on the project.
    let held = false;
    ops.override = call => {
      if (call.operation !== "role.list" || held) return null;
      held = true;
      return "hold";
    };
    const listed = calls(ops, "role.list").length;
    const refresh = page.getByRole("button", { name: en("accountAdmin.refresh"), exact: true });
    await refresh.click();
    await expect.poll(() => calls(ops, "role.list").length).toBe(listed + 1);
    await expect(grant).toBeDisabled();
    setProjectRoles(ops, SELF_ID, PROJECT, []);
    // The next refresh supersedes the held one and is answered 404: the project is no longer visible.
    await refresh.click();
    const hidden = page.locator('[data-account-refusal="hidden"]');
    await expect(hidden).toContainText(en("accountRoles.refusal.hidden"));
    await expect(rows(page)).toHaveCount(0);
    await expect(notice(page)).toHaveCount(0);
    await expect(page.locator("[data-revoke-role]")).toHaveCount(0);
    await expect(page.getByText("user-05")).toHaveCount(0);
    await expect(grant).toBeDisabled();
    await expect(page.getByText(en("accountRoles.selfDemoted"))).toHaveCount(0);

    // Checking again while still hidden stays closed; once the role is back, a fresh read re-admits the view.
    await hidden.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect.poll(() => calls(ops, "role.list").length).toBe(listed + 3);
    await expect(hidden).toBeVisible();
    setProjectRoles(ops, SELF_ID, PROJECT, ["maintainer"]);
    await hidden.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
    await expect(rows(page)).toHaveCount(4);
    await expect(grant).toBeEnabled();

    // The superseded refresh answers late with rows of its own: it has nowhere to go.
    await fixture.releaseHeld("/api/operations/role.list", {
      status: 200,
      json: { projectId: PROJECT, revision: "0", items: [{ accountId: "intruder", kind: "human", status: "active", roles: ["secrets"] }], nextCursor: null },
    });
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
    await expect(roleRow(page, "intruder")).toHaveCount(0);
    await expect(rows(page)).toHaveCount(4);
    await expect(notice(page)).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(calls(ops, "role.grant")).toHaveLength(1);
    expect(calls(ops, "account.list")).toHaveLength(0);
    expect(fixture.errors).toEqual([]);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("a grant answered 404 for the project fails closed; an unknown recipient stays in its dialog", async ({ page }) => {
  const ops = maintainerFixture();
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: rolesUrl(PROJECT) });
  await expect(rows(page)).toHaveCount(3);
  const grant = page.getByRole("button", { name: en("accountRoles.grant.open"), exact: true });

  // An unknown recipient concerns only this request: the dialog, the rows and the right to write stay.
  const dialog = await openGrant(page);
  const account = dialog.getByLabel(en("accountRoles.grant.account"), { exact: true });
  const submit = dialog.getByRole("button", { name: en("accountRoles.grant.submit"), exact: true });
  await account.fill("nobody");
  await submit.click();
  await expect(answerAlert(dialog)).toContainText(en("accountRoles.error.noAccount"));
  await expect(page.locator("[data-account-refusal]")).toHaveCount(0);
  await expect(rows(page)).toHaveCount(3);

  // The project stops being visible before the next attempt: the 404 closes the dialog and drops every row.
  setProjectRoles(ops, SELF_ID, PROJECT, []);
  await account.fill("user-05");
  await submit.click();
  await expect(dialog).toHaveCount(0);
  const hidden = page.locator('[data-account-refusal="hidden"]');
  await expect(hidden).toContainText(en("accountRoles.refusal.hidden"));
  // The dialog's trigger is disabled now: focus lands on the surviving heading instead.
  await expect(rolesFocus(page)).toBeFocused();
  // Refused before any effect: nothing was saved.
  await expect(savedBeforeLoss(page)).toHaveCount(0);
  await expect(rows(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  await expect(grant).toBeDisabled();
  expect(ops.accounts.get("user-05")!.roles.projects).toEqual([]);

  // Re-admission starts clean: no dialog, no notice, and the refused grant is not sent again.
  setProjectRoles(ops, SELF_ID, PROJECT, ["maintainer"]);
  await hidden.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
  await expect(rows(page)).toHaveCount(3);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  expect(calls(ops, "role.grant").map(call => call.body.accountId)).toEqual(["nobody", "user-05"]);
  expect(calls(ops, "account.list")).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});

test("administrator role from the account detail: typed confirmation, last-admin refusal, stale revision, and self-revocation ends account administration", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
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
  await expect(warningAlert(dialog, "accountAdmin.admin.self")).toHaveText(en("accountAdmin.admin.self"));
  await expect(answerAlert(dialog)).toHaveCount(0);
  const revokeSubmit = dialog.getByRole("button", { name: en("accountAdmin.admin.revokeSubmit"), exact: true });
  await expect(revokeSubmit).toBeDisabled();
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill(SELF_ID);
  await revokeSubmit.click();
  await expect(answerAlert(dialog)).toHaveCount(1);
  await expect(answerAlert(dialog)).toContainText(en("accountAdmin.admin.lastAdmin"));
  await expect(warningAlert(dialog, "accountAdmin.admin.self")).toHaveCount(1);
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
  await expect(answerAlert(dialog)).toHaveCount(1);
  await expect(answerAlert(dialog)).toContainText(en("accountRoles.conflict"));
  await expect(warningAlert(dialog, "accountAdmin.admin.self")).toHaveCount(0);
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

  // With a second administrator, revoking one's own role commits and its release is refused (403, effect committed): that refusal confirms it.
  await openDetail(SELF_ID);
  await page.getByRole("button", { name: en("accountAdmin.admin.revoke"), exact: true }).click();
  dialog = page.getByRole("alertdialog");
  await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill(SELF_ID);
  await dialog.getByRole("button", { name: en("accountAdmin.admin.revokeSubmit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const refusal = page.locator('[data-account-refusal="denied"]');
  await expect(refusal).toContainText(en("accountAdmin.admin.selfRevoked"));
  // The detail and its trigger are gone; keyboard focus lands on the surviving heading.
  await expect(accountsFocus(page)).toBeFocused();
  await expect(savedBeforeLoss(page)).toHaveCount(0);
  await expect(page.locator("[data-account-row]")).toHaveCount(0);
  await expect(page.locator("[data-account-detail]")).toHaveCount(0);
  await expect(page.locator("[data-account-notice]")).toHaveCount(0);
  expect(ops.accounts.get(SELF_ID)!.roles.installation).toEqual([]);
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("administrator self-revocation is confirmed only by its committed refusal: one that never started claims nothing, and a released 200 proved the authority was kept", async ({ page }) => {
  const ops = accountOperationsFixture();
  const second = ops.accounts.get("user-01")!;
  ops.accounts.set("user-01", { ...second, roles: { ...second.roles, installation: ["admin"] } });
  const fixture = await mountAccount(page, { preAuthenticated: true, accountOperations: ops, search: "?view=accounts" });
  const denied = page.locator('[data-account-refusal="denied"]');
  const revokeOwn = async () => {
    await page.locator(`[data-account-row="${SELF_ID}"]`).click();
    await page.getByRole("button", { name: en("accountAdmin.admin.revoke"), exact: true }).click();
    const dialog = page.getByRole("alertdialog");
    await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill(SELF_ID);
    return dialog;
  };
  await expect(page.locator("[data-account-row]")).toHaveCount(20);

  // Another administrator revoked this account's role first: the refusal never started, so no demotion is claimed.
  let dialog = await revokeOwn();
  const self = ops.accounts.get(SELF_ID)!;
  ops.accounts.set(SELF_ID, { ...self, roles: { ...self.roles, installation: [] } });
  await dialog.getByRole("button", { name: en("accountAdmin.admin.revokeSubmit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(denied).toContainText(en("accountAdmin.refusal.denied"));
  await expect(page.getByText(en("accountAdmin.admin.selfRevoked"))).toHaveCount(0);
  await expect(page.locator("[data-account-row]")).toHaveCount(0);

  // Control (simulated): the controller decides again before it releases, so a released 200 means the authority was kept;
  // the next read's denial has another cause and is not explained as this revocation.
  ops.accounts.set(SELF_ID, self);
  ops.releaseChecks = false;
  await denied.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
  await expect(page.locator("[data-account-row]")).toHaveCount(20);
  dialog = await revokeOwn();
  await dialog.getByRole("button", { name: en("accountAdmin.admin.revokeSubmit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(denied).toContainText(en("accountAdmin.refusal.denied"));
  await expect(page.getByText(en("accountAdmin.admin.selfRevoked"))).toHaveCount(0);
  await expect(savedBeforeLoss(page)).toHaveCount(0);
  await expect(page.locator("[data-account-row]")).toHaveCount(0);
  expect(ops.accounts.get(SELF_ID)!.roles.installation).toEqual([]);
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("an administrator change to another account saved before this session lost the role says only that it was saved", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  const ops = fixture.accountOperations;
  const denied = page.locator('[data-account-refusal="denied"]');
  const self = ops.accounts.get(SELF_ID)!;
  const grantTo = async (id: string) => {
    await page.locator(`[data-account-row="${id}"]`).click();
    await page.getByRole("button", { name: en("accountAdmin.admin.grant"), exact: true }).click();
    const dialog = page.getByRole("alertdialog");
    await dialog.getByLabel(en("accountRoles.confirmLabel"), { exact: true }).fill(id);
    return dialog;
  };
  await expect(page.locator("[data-account-row]")).toHaveCount(20);

  // The grant commits; before its release another administrator takes this account's role, so the release is refused.
  let dialog = await grantTo("user-01");
  ops.beforeRelease = () => { ops.beforeRelease = null; ops.accounts.set(SELF_ID, { ...self, roles: { ...self.roles, installation: [] } }); };
  await dialog.getByRole("button", { name: en("accountAdmin.admin.grantSubmit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(denied).toContainText(en("accountAdmin.refusal.denied"));
  await expect(savedBeforeLoss(page)).toBeVisible();
  await expect(accountsFocus(page)).toBeFocused();
  // Generic: the recipient is not named, and it is not this account's own revocation.
  await expect(page.getByText("user-01")).toHaveCount(0);
  await expect(page.getByText(en("accountAdmin.admin.selfRevoked"))).toHaveCount(0);
  await expect(page.locator("[data-account-row]")).toHaveCount(0);
  await expect(page.locator("[data-account-notice]")).toHaveCount(0);
  expect(ops.accounts.get("user-01")!.roles.installation).toEqual(["admin"]);

  // A refusal that never started confirms nothing; checking again first clears the earlier note.
  ops.accounts.set(SELF_ID, self);
  await denied.getByRole("button", { name: en("accountAdmin.refusal.retry"), exact: true }).click();
  await expect(page.locator("[data-account-row]")).toHaveCount(20);
  await expect(savedBeforeLoss(page)).toHaveCount(0);
  dialog = await grantTo("user-02");
  ops.accounts.set(SELF_ID, { ...self, roles: { ...self.roles, installation: [] } });
  await dialog.getByRole("button", { name: en("accountAdmin.admin.grantSubmit"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(denied).toContainText(en("accountAdmin.refusal.denied"));
  await expect(accountsFocus(page)).toBeFocused();
  await expect(savedBeforeLoss(page)).toHaveCount(0);
  expect(ops.accounts.get("user-02")!.roles.installation).toEqual([]);
  expect(calls(ops, "admin_role.grant").map(call => call.body.accountId)).toEqual(["user-01", "user-02"]);
  expectCookieOnly(ops.calls);
  expect(fixture.errors).toEqual([]);
});

test("a project named in an account's roles opens in the Roles view", async ({ page }) => {
  const fixture = await mountAccount(page, { ...administrator, search: "?view=accounts" });
  await page.locator('[data-account-row="agent-ci"]').click();
  await page.getByRole("button", { name: en("accountAdmin.detail.manageRoles", { id: PROJECT }), exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`\\?view=roles&rolesProject=${PROJECT}$`));
  await expect(mainNavigation(page).getByRole("button", { name: en("account.tab.roles"), exact: true })).toHaveAttribute("aria-current", "page");
  await expect(projectHeading(page, PROJECT)).toBeFocused();
  await expect(roleRow(page, "agent-ci")).toBeVisible();
  // Leaving the view drops the project from the URL.
  await openView(page, "dashboard.navWorktrees");
  await expect(page).not.toHaveURL(/rolesProject|view=(roles|accounts)/);
  expect(fixture.errors).toEqual([]);
});

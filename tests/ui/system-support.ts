import { expect, type Page } from "@playwright/test";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import { systemRefusal, type FixtureSystem } from "./system-fixture";

export const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
/** The dashboards' idempotency key: 24 random bytes in hex. */
export const KEY = /^[0-9a-f]{48}$/;
export const MIB = 1024 ** 2;
export const WORKTREE = "/fixture/web";
/** Real time for whatever the page would still send. */
export const settle = (ms = 400) => new Promise(resolve => setTimeout(resolve, ms));
export const sent = (system: FixtureSystem, operation: string) => system.calls.filter(call => call.operation === operation);

/** The deletion confirmation: a refusal, a lost answer and the same decision again, whichever dashboard shows it. */
export async function refusedThenUncertainDeletion(page: Page, system: FixtureSystem, name: string, meanwhile: () => Promise<void> = async () => undefined) {
  const open = page.locator("[data-storage-panel]").getByRole("button", { name: en("storage.deleteNext"), exact: true });
  const confirm = page.getByRole("alertdialog");
  const accept = confirm.getByRole("button", { name: en("storage.confirmDelete"), exact: true });
  const failure = confirm.locator("[data-storage-failure]");

  // Nothing is sent before the confirmation, which names the registration, the worktree and the directory; cancelling returns the focus.
  await open.click();
  await expect(confirm.locator("[data-delete-target]")).toHaveText(`${WORKTREE}/.next`);
  await expect(confirm.getByText(en("storage.deleteDescription", { project: name, worktree: WORKTREE }), { exact: true })).toBeVisible();
  // The dialog library hands Escape over to the top dialog shortly after it was painted; no person is faster than that.
  await settle();
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(open).toBeFocused();
  expect(sent(system, "storage.cache_delete")).toEqual([]);

  await open.click();
  system.override = () => systemRefusal("conflict", 409, "server_active");
  await accept.click();
  await expect(failure).toContainText(en("system.reason.serverActive"));
  await expect(failure).not.toContainText("server_active");

  // The controller deleted it and the answer was lost: unknown, never a success, and nothing is resent by itself.
  system.override = () => ({ commit: true, deliver: "abort" });
  await accept.click();
  await expect(failure).toContainText(en("projectManage.failure.unknown"));
  await expect(page.getByText(en("storage.deleted"), { exact: true })).toHaveCount(0);
  await settle();
  expect(sent(system, "storage.cache_delete")).toHaveLength(2);

  // The same decision again carries the same request and key, whatever changed meanwhile, and the retained answer ends it.
  await meanwhile();
  system.override = null;
  await accept.click();
  await expect(confirm).toHaveCount(0);
  await expect(page.getByText(en("storage.deleted"), { exact: true }).first()).toBeVisible();
  const [refused, lost, repeated] = sent(system, "storage.cache_delete");
  expect(sent(system, "storage.cache_delete")).toHaveLength(3);
  for (const call of [refused!, lost!, repeated!]) {
    expect(call.body).toEqual({ registrationId: "web", expectedMappingVersion: 1, worktreePath: WORKTREE, cache: "next" });
    expect(call.idempotencyKey).toMatch(KEY);
    expect(call.coordination).not.toBeNull();
  }
  expect(repeated!.idempotencyKey).toBe(lost!.idempotencyKey);
  expect(lost!.idempotencyKey).not.toBe(refused!.idempotencyKey);
  expect([...system.committed]).toEqual([[lost!.idempotencyKey, "storage.cache_delete"]]);
}

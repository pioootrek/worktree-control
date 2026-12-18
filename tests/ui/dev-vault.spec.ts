import { generateKeyPairSync } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { FAKE_DOTENV, vaultFixture } from "../../src/server/modules/dev-vault/test-fixture";
import { devVaultFailure, executeDevVault } from "../../src/server/transports/dev-vault";
import { DevVaultOperations } from "../../src/server/modules/dev-vault";
import { ProjectLifecycle } from "../../src/server/modules/lifecycle";
import { ProcessManager } from "../../src/server/process-manager";
import { resolveControllerAuthentication } from "../../src/server/modules/authentication/controller-authentication";
import type { AuthenticatedPrincipal } from "../../src/server/modules/identity";
import { translate } from "../../src/i18n/messages";
import { dashboardFixture, mountDashboard } from "./dashboard-fixture";
import { selectLanguage } from "./shell-actions";

/** Fake fixture values only; the controller service, SQLite state and Ed25519 verifier are real. */
const FAKE_VALUE = FAKE_DOTENV.split("=")[1];
const PATCH_VALUE = "FAKE_DEV_PATCH_VALUE_123";
const ORIGIN = "http://127.0.0.1:3410";
/**
 * Test-only sentinel for the synthetic historical owner session (`f.owner`).
 * Owner sessions were retired (D3-1a): no such credential is stored or
 * issued and the real identity service refuses this string. Only the
 * historical mock route admits it, for `f.vault` tests. It is not a login
 * and not a product path.
 */
const HISTORICAL_OWNER_SESSION = "wts_historical-owner-session-test-sentinel";
let fixture: ReturnType<typeof vaultFixture> | null = null;
test.afterEach(() => { fixture?.close(); fixture = null; });

/**
 * Mounts the dashboard and routes the Vault's requests to the controller service.
 *
 * - `product`: every bearer goes through the controller's own resolution
 *   (`resolveControllerAuthentication` over the real authentication and
 *   identity services) to `f.productVault`, the Vault as the controller
 *   composes it.
 * - `historical`: the explicit historical mock route. It admits exactly one
 *   extra bearer, {@link HISTORICAL_OWNER_SESSION}, as `f.owner`, describes it
 *   as the historical owner session the browser once saw, and sends every
 *   call to `f.vault`, the Vault with the fixture's isolated retired-owner
 *   stand-in. Every other bearer is resolved as in `product`.
 */
async function mount(page: Page, origin = ORIGIN, mode: "historical" | "product" = "historical") {
  const f = fixture = vaultFixture();
  const vault = new DevVaultOperations(mode === "historical" ? f.vault : f.productVault, new ProjectLifecycle(f.store, new ProcessManager()));
  // The browser signs with its own clock; align it with the fixture controller clock.
  await page.clock.setFixedTime(new Date(f.now));
  const data = dashboardFixture();
  data.projects[0].project.id = f.project.id;
  const shell = await mountDashboard(page, data, { origin });
  let expireNextProof = false;
  const calls: Array<{ path: string; headers: Record<string, string>; body: string }> = [];
  const json = (status: number, body: unknown) => ({ status, json: body, headers: { Date: new Date(f.now).toUTCString(), "Cache-Control": "no-store" } });
  await page.route(/\/api\/(dev-vault|identity(\/admin)?)$/, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = request.postData() ?? "";
    calls.push({ path, headers: request.headers(), body });
    const bearer = (request.headers().authorization ?? "").replace(/^Bearer /, "") || null;
    const historical = mode === "historical" && bearer === HISTORICAL_OWNER_SESSION;
    const resolved = historical ? null : resolveControllerAuthentication({ authentication: f.authentication, identity: f.identity }, { bearer, legacySecretValid: () => false });
    const actor: AuthenticatedPrincipal | null = historical ? f.owner : resolved?.kind === "legacy" ? null : resolved?.actor ?? null;
    if (!actor) return route.fulfill(json(401, { error: "fixture invalid credential" }));
    if (path === "/api/identity") {
      if (historical) {
        // What `/api/identity` once described for the historical owner session; built here, never by the identity service.
        return route.fulfill(json(200, {
          principal: { id: f.owner.principalId, kind: "owner", status: "active" },
          credential: { id: f.owner.credentialId, kind: "owner_session", label: "Historical owner session (test stand-in)", expiresAt: null },
          knowledgeGrants: [],
        }));
      }
      try { return route.fulfill(json(200, f.identity.describeIdentity(actor))); }
      catch { return route.fulfill(json(401, { error: "fixture invalid credential" })); }
    }
    // The vault reads no account administration (D3-1a); a call here is recorded and refused, and the tests assert none happens.
    if (path !== "/api/dev-vault") return route.fulfill(json(404, { error: "not a vault route" }));
    if (expireNextProof && JSON.parse(body).command.operation === "list") {
      expireNextProof = false; f.advance(61_000);
      await page.clock.setFixedTime(new Date(f.now));
    }
    try { return route.fulfill(json(200, await executeDevVault(vault, JSON.parse(body), actor))); }
    catch (error) { const failure = devVaultFailure(error); return route.fulfill(json(failure.status, failure.body)); }
  });
  const pem = f.pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  return { f, calls, pem, errors: shell.errors, expireNextProof: () => { expireNextProof = true; } };
}

/** Records every store read that lists or looks up accounts or their tokens; the Vault flow must make none. */
function accountLookups(f: ReturnType<typeof vaultFixture>) {
  const seen: string[] = [];
  const store = f.store as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["accountAdministration", "humanAccounts", "listPrincipals", "listPrincipalCredentials"]) {
    const original = store[name].bind(f.store);
    store[name] = (...args: unknown[]) => { seen.push(name); return original(...args); };
  }
  return seen;
}

async function openVault(page: Page, locale: "en" | "pl" = "en") {
  await page.getByRole("button", { name: translate(locale, "dashboard.navVault"), exact: true }).click();
  await expect(page.getByRole("heading", { name: translate(locale, "vault.title") })).toBeVisible();
}

async function unlock(page: Page, token: string, pem: string) {
  await page.getByLabel(translate("en", "vault.ownerToken")).fill(token);
  await page.getByLabel(translate("en", "vault.ownerKey")).setInputFiles({ name: "owner-fixture.pem", mimeType: "application/x-pem-file", buffer: Buffer.from(pem) });
  await page.getByRole("button", { name: translate("en", "vault.connect"), exact: true }).click();
}

async function persistedBrowserState(page: Page) {
  return page.evaluate(async () => {
    const storage = (store: Storage) => Array.from({ length: store.length }, (_, index) => `${store.key(index)}=${store.getItem(store.key(index)!)}`).join("\n");
    return {
      local: storage(localStorage), session: storage(sessionStorage),
      databases: (await indexedDB.databases()).map(database => database.name),
      caches: await caches.keys(),
    };
  });
}

test("insecure origins show signing as unavailable instead of an unprotected form", async ({ page }) => {
  await mount(page, "http://switcher.test");
  await openVault(page);
  await expect(page.getByText(translate("en", "vault.signingUnavailableTitle"))).toBeVisible();
  await expect(page.getByLabel(translate("en", "vault.ownerKey"))).toHaveCount(0);
  await expect(page.getByText(translate("en", "vault.disclaimerTitle"), { exact: true })).toBeVisible();
});

test("historical owner unlock (test-only stand-in) rejects agent tokens, signs every command and persists no secret material", async ({ page }) => {
  const { f, calls, pem, errors } = await mount(page);
  await openVault(page);
  await expect(page.getByText(translate("en", "vault.disclaimer"))).toBeVisible();
  await expect(page.getByText(translate("en", "vault.useUnavailable")).first()).toBeVisible();
  await unlock(page, f.first.token, pem);
  const vault = page.locator("[data-dev-vault]");
  await expect(vault.getByRole("alert")).toContainText(translate("en", "vault.error.not_owner_session"));
  await expect(page.getByLabel(translate("en", "vault.ownerKey"))).toHaveValue("");

  await unlock(page, HISTORICAL_OWNER_SESSION, pem);
  const profile = page.locator(`[data-vault-profile="${f.imported.profileId}"]`);
  await expect(profile).toContainText(f.imported.profileId);
  await expect(page.locator("body")).not.toContainText(FAKE_VALUE);
  const state = await persistedBrowserState(page);
  for (const value of [state.local, state.session]) {
    expect(value).not.toContain(HISTORICAL_OWNER_SESSION);
    expect(value).not.toContain("PRIVATE KEY");
  }
  expect(state.databases).toEqual([]);
  expect(state.caches).toEqual([]);

  const vaultCalls = calls.filter(call => call.path === "/api/dev-vault");
  expect(vaultCalls.length).toBeGreaterThanOrEqual(2);
  for (const call of calls) {
    expect(call.body).not.toContain("PRIVATE KEY");
    expect(call.headers["x-worktree-control-token"]).toBeUndefined();
  }
  for (const call of vaultCalls) {
    const body = JSON.parse(call.body);
    expect(call.headers.authorization).toBe(`Bearer ${HISTORICAL_OWNER_SESSION}`);
    expect(body.proof.signature).toMatch(/^[A-Za-z0-9+/]{86}==$/);
    expect(body.command.environment).toBe("DEV");
  }

  await page.getByRole("button", { name: translate("en", "vault.lock") }).click();
  await expect(page.getByText(translate("en", "vault.lockedManual"))).toBeVisible();
  await expect(page.getByLabel(translate("en", "vault.ownerToken"))).toHaveValue("");
  expect(errors).toEqual([]);
});

test("a key that does not match the controller verifier is denied without exposing anything", async ({ page }) => {
  const { f } = await mount(page);
  await openVault(page);
  await unlock(page, HISTORICAL_OWNER_SESSION, generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString());
  await expect(page.locator("[data-dev-vault]").getByRole("alert")).toContainText(translate("en", "vault.error.vault_denied"));
  await expect(page.locator("[data-vault-profile]")).toHaveCount(0);
});

test("expired refresh proof keeps signing unlocked and retries without reconnecting", async ({ page }) => {
  const { f, pem, calls, expireNextProof, errors } = await mount(page);
  await openVault(page);
  await unlock(page, HISTORICAL_OWNER_SESSION, pem);
  await expect(page.locator("[data-vault-profile]")).toHaveCount(1);
  const offset = calls.length;
  expireNextProof();
  await page.getByRole("button", { name: translate("en", "vault.refresh") }).click();
  await expect(page.locator("[data-dev-vault]").getByRole("alert")).toContainText(translate("en", "vault.error.vault_proof_expired"));
  await expect(page.getByRole("button", { name: translate("en", "vault.reconnect"), exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: translate("en", "vault.refresh") }).click();
  await expect(page.locator("[data-dev-vault]").getByRole("alert")).toHaveCount(0);
  await expect(page.locator("[data-vault-profile]")).toHaveCount(1);
  const lists = calls.slice(offset).filter(call => call.path === "/api/dev-vault").map(call => JSON.parse(call.body)).filter(body => body.command.operation === "list");
  expect(lists).toHaveLength(2);
  expect(lists[0].command.operationId).toBe(lists[1].command.operationId);
  expect(lists[0].proof.issuedAt).not.toBe(lists[1].proof.issuedAt);
  expect(errors).toEqual([]);
});

test("import, explicit reveal, write inspection and approval, rejection, stale revision and revocation", async ({ page }) => {
  const { f, pem, errors, calls } = await mount(page);
  const write = f.request("write", { dotenv: `FAKE_DEV_PATCH_NAME=${PATCH_VALUE}`, source: "inline-dotenv" });
  const read = f.request("read");
  const later = f.request("read", {}, f.second.actor);
  await openVault(page);
  await unlock(page, HISTORICAL_OWNER_SESSION, pem);

  // Import requires the DEV confirmation and never echoes the imported value afterwards.
  await page.getByRole("button", { name: translate("en", "vault.import") }).click();
  const importDialog = page.getByRole("dialog");
  await importDialog.getByLabel(translate("en", "vault.importText")).fill("FAKE_GUI_NAME=FAKE_GUI_VALUE_42");
  await importDialog.getByRole("button", { name: translate("en", "vault.importSubmit") }).click();
  await expect(importDialog.getByRole("alert")).toContainText(translate("en", "vault.importConfirmRequired"));
  await importDialog.getByRole("checkbox").check();
  await importDialog.getByRole("button", { name: translate("en", "vault.importSubmit") }).click();
  await expect(importDialog).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Imported profile" })).toBeVisible();
  await expect(page.locator("[data-vault-profile]")).toHaveCount(2);
  await expect(page.locator("body")).not.toContainText("FAKE_GUI_VALUE_42");

  // Reveal is explicit, signed and clearable.
  const profile = page.locator(`[data-vault-profile="${f.imported.profileId}"]`);
  await profile.getByRole("button", { name: translate("en", "vault.revealValues") }).click();
  await page.getByRole("dialog").getByRole("button", { name: translate("en", "vault.revealConfirm") }).click();
  await expect(profile.locator("[data-vault-values]")).toContainText(FAKE_VALUE);
  await expect(profile.getByRole("button", { name: translate("en", "vault.hideValues") })).toBeFocused();
  await profile.getByRole("button", { name: translate("en", "vault.hideValues") }).click();
  await expect(page.locator("body")).not.toContainText(FAKE_VALUE);

  // The write patch is hidden in the list; approval requires a signed inspection first.
  const writeRow = page.locator(`[data-vault-request="${write.id}"]`);
  await expect(writeRow).toContainText(f.first.actor.credentialId);
  // No credential label is looked up: the Vault view has no account administration read.
  await expect(writeRow).not.toContainText("Fake fixture token");
  expect(calls.filter(call => call.path !== "/api/identity" && call.path !== "/api/dev-vault")).toEqual([]);
  await expect(page.locator("body")).not.toContainText(PATCH_VALUE);
  await writeRow.getByRole("button", { name: translate("en", "vault.review") }).click();
  const approve = page.getByRole("dialog");
  const confirm = approve.getByRole("button", { name: /^Sign: approve/ });
  await expect(confirm).toBeDisabled();
  await approve.getByRole("button", { name: translate("en", "vault.inspect") }).click();
  await expect(approve.locator("[data-vault-proposal]")).toContainText(PATCH_VALUE);
  await approve.getByRole("radio", { name: new RegExp(translate("en", "vault.lifetime.15-minutes")) }).focus();
  await page.keyboard.press("Space");
  await expect(approve.getByText(translate("en", "vault.lifetimeEffect.write.15-minutes", { revision: 1 }))).toBeVisible();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(approve).toHaveCount(0);
  await expect(page.locator("[data-vault-grant]")).toHaveCount(1);

  // Rejection removes the row; focus falls back to a stable heading.
  await page.locator(`[data-vault-request="${read.id}"]`).getByRole("button", { name: translate("en", "vault.reject") }).click();
  await page.getByRole("dialog").getByRole("button", { name: translate("en", "vault.rejectConfirm") }).click();
  await expect(page.locator(`[data-vault-request="${read.id}"]`)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: translate("en", "vault.projectHeading") })).toBeFocused();

  // The agent applies its patch; the remaining read request is now stale and cannot be approved.
  const grantId = await page.locator("[data-vault-grant]").getAttribute("data-vault-grant");
  f.execute({ operation: "write", grantId }, f.first.actor);
  await page.getByRole("button", { name: translate("en", "vault.refresh") }).click();
  const laterRow = page.locator(`[data-vault-request="${later.id}"]`);
  await expect(laterRow).toContainText(translate("en", "vault.requestState.stale"));
  await expect(laterRow.getByRole("button", { name: translate("en", "vault.review") })).toBeDisabled();
  await expect(laterRow).toContainText(translate("en", "vault.requestReason.stale"));
  await expect(page.locator("[data-vault-grant]")).toContainText(translate("en", "vault.grantState.stale"));

  await page.locator("[data-vault-grant]").getByRole("button", { name: translate("en", "vault.revoke") }).click();
  await page.getByRole("dialog").getByRole("button", { name: translate("en", "vault.revokeConfirm") }).click();
  await expect(page.locator("[data-vault-grant]")).toHaveCount(0);
  expect(() => f.execute({ operation: "write", grantId }, f.first.actor)).toThrow("vault_denied");

  // Notices and audit events carry IDs only.
  await page.getByRole("button", { name: translate("en", "vault.auditLoad") }).click();
  await expect(page.getByRole("heading", { name: translate("en", "vault.audit") })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(FAKE_VALUE);
  await expect(page.locator("body")).not.toContainText("FAKE_GUI_VALUE_42");
  await expect(page.locator("body")).not.toContainText(PATCH_VALUE);
  expect(errors).toEqual([]);
});

test("a use approval is labelled as saved but not delivered, and an expired request cannot be approved", async ({ page }) => {
  const { f, pem } = await mount(page);
  const use = f.request("use", { binding: { commit: "a".repeat(40), presetId: "node:test", commandDigest: "b".repeat(64), workerId: "00000000-0000-4000-8000-0000000000aa" } });
  await openVault(page);
  await unlock(page, HISTORICAL_OWNER_SESSION, pem);
  const row = page.locator(`[data-vault-request="${use.id}"]`);
  await expect(row).toContainText("a".repeat(40));
  await row.getByRole("button", { name: translate("en", "vault.review") }).click();
  await expect(page.getByRole("dialog")).toContainText(translate("en", "vault.useUnavailable"));
  // While the dialog is open the request expires at the controller; the approval fails safely.
  f.advance(16 * 60_000);
  await page.clock.setFixedTime(new Date(f.now));
  const confirm = page.getByRole("dialog").getByRole("button", { name: /^Sign: approve/ });
  // The display clock may already mark it expired (approval disabled); otherwise the controller denies it.
  if (await confirm.isEnabled()) {
    await confirm.click();
    await expect(page.getByRole("dialog").getByRole("alert").first()).toContainText(translate("en", "vault.error.vault_denied"));
  } else {
    await expect(page.getByRole("dialog").getByRole("alert").first()).toContainText(translate("en", "vault.requestReason.expired"));
  }
  expect(() => f.execute({ operation: "use", ...f.imported, grantId: "00000000-0000-4000-8000-0000000000ff", binding: (use as unknown as { binding: unknown }).binding }, f.first.actor)).toThrow("vault_denied");
  await page.getByRole("dialog").getByRole("button", { name: translate("en", "common.cancel") }).click();
  await page.getByRole("button", { name: translate("en", "vault.refresh") }).click();
  await expect(row).toHaveCount(0);
});

test("Polish labels for the vault and its DEV-only disclaimer", async ({ page }) => {
  await mount(page);
  await selectLanguage(page);
  await openVault(page, "pl");
  await expect(page.getByText(translate("pl", "vault.disclaimerTitle"), { exact: true })).toBeVisible();
  await expect(page.getByLabel(translate("pl", "vault.ownerToken"))).toBeVisible();
  // The help says owner signing stays unavailable and names no removed owner command.
  await expect(page.getByText(translate("pl", "vault.ownerTokenHelp"))).toBeVisible();
  await expect(page.locator("[data-dev-vault]")).not.toContainText(/bootstrap-owner|renew-owner/);
  await expect(page.getByRole("button", { name: translate("pl", "vault.connect"), exact: true })).toBeVisible();
});

test("present-day credentials and the retired owner session cannot unlock signing in the controller's composition", async ({ page }) => {
  const { f, calls, pem, errors } = await mount(page, ORIGIN, "product");
  const lookups = accountLookups(f);
  await openVault(page);
  await expect(page.getByText(translate("en", "vault.ownerTokenHelp"))).toBeVisible();
  await expect(page.locator("[data-dev-vault]")).not.toContainText(/bootstrap-owner|renew-owner/);
  expect(() => f.identity.authenticateBearer(HISTORICAL_OWNER_SESSION)).toThrow();
  const alert = page.locator("[data-dev-vault]").getByRole("alert");
  // Alternate the expected refusal so each attempt's own answer is observed.
  const invalid = translate("en", "vault.error.session_invalid"), notOwner = translate("en", "vault.error.not_owner_session");
  const attempts: Array<[string, string]> = [
    [HISTORICAL_OWNER_SESSION, invalid], [f.first.token, notOwner],
    ["wts_retired-owner-session-never-issued", invalid], [f.installationToken, notOwner],
  ];
  for (const [index, [token, message]] of attempts.entries()) {
    await unlock(page, token, pem);
    await expect.poll(() => calls.length).toBe(index + 1);
    await expect(alert).toContainText(message);
    await expect(page.getByLabel(translate("en", "vault.ownerKey"))).toHaveValue("");
    await expect(page.getByRole("button", { name: translate("en", "vault.lock") })).toHaveCount(0);
  }
  // Only the bearer's identity was read: nothing was signed or sent to the Vault or account administration.
  expect(calls.map(call => call.path)).toEqual(attempts.map(() => "/api/identity"));
  for (const call of calls) expect(call.body).toBe("");
  await expect(page.locator("[data-vault-profile]")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(FAKE_VALUE);
  // Positive control: the same composition still serves an agent's own request.
  const own = f.productVault.execute({ command: f.command({ operation: "request", ...f.imported, permission: "read" }) }, f.first.actor).result as { agentId: string };
  expect(own.agentId).toBe(f.first.principalId);
  expect(() => f.productVault.execute({ command: f.command({ operation: "list" }) }, f.first.actor)).toThrow("vault_denied");
  expect(lookups).toEqual([]);
  expect(errors).toEqual([]);
});

import { expect, test, type Page } from "@playwright/test";
import { FAKE_DOTENV, vaultFixture } from "../../src/server/modules/dev-vault/test-fixture";
import { translate } from "../../src/i18n/messages";
import { dashboardFixture, FIXTURE_INSTALLATION_TOKEN, mountDashboard } from "./dashboard-fixture";
import { selectLanguage } from "./shell-actions";

/**
 * Fake fixture values only. Owner sessions were retired (D3-1a) and the browser refuses the old
 * owner flow locally (D3-1e): no route here admits an owner, so the historical signed flows are
 * covered by `src/features/dev-vault/vault-flow.test.ts` and the controller's own tests instead.
 */
const FAKE_VALUE = FAKE_DOTENV.split("=")[1];
const ORIGIN = "http://127.0.0.1:3410";
let fixture: ReturnType<typeof vaultFixture> | null = null;
test.afterEach(() => { fixture?.close(); fixture = null; });

interface VaultProbe { keyReads: number; importKey: number; sign: number }

/**
 * Mounts the dashboard with a probe that counts reads of chosen files and Web Crypto key imports
 * and signatures, and records every request the page sends. Vault and identity routes are refused:
 * the tests assert the Vault section sends none.
 */
async function mount(page: Page, origin = ORIGIN) {
  const f = fixture = vaultFixture();
  await page.addInitScript(() => {
    const probe = { keyReads: 0, importKey: 0, sign: 0 };
    Object.assign(window, { vaultProbe: probe });
    const blob = Blob.prototype as unknown as Record<string, unknown>;
    for (const name of ["text", "arrayBuffer", "bytes", "stream"]) {
      const original = blob[name];
      if (typeof original !== "function") continue;
      blob[name] = function (this: Blob, ...args: unknown[]) {
        if (this instanceof File) probe.keyReads += 1;
        return original.apply(this, args);
      };
    }
    const reader = FileReader.prototype as unknown as Record<string, unknown>;
    for (const name of ["readAsText", "readAsArrayBuffer", "readAsDataURL", "readAsBinaryString"]) {
      const original = reader[name];
      if (typeof original !== "function") continue;
      reader[name] = function (this: FileReader, ...args: unknown[]) {
        if (args[0] instanceof File) probe.keyReads += 1;
        return original.apply(this, args);
      };
    }
    if (typeof SubtleCrypto !== "undefined") {
      const subtle = SubtleCrypto.prototype as unknown as Record<string, unknown>;
      for (const name of ["importKey", "sign"] as const) {
        const original = subtle[name];
        if (typeof original !== "function") continue;
        subtle[name] = function (this: SubtleCrypto, ...args: unknown[]) {
          probe[name] += 1;
          return original.apply(this, args);
        };
      }
    }
  });
  const data = dashboardFixture();
  data.projects[0].project.id = f.project.id;
  const shell = await mountDashboard(page, data, { origin });
  const vaultCalls: string[] = [];
  await page.route(/\/api\/(dev-vault|identity)(\/.*)?$/, route => {
    vaultCalls.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 404, json: { error: "not a fixture route" } });
  });
  const sent: Array<{ path: string; headers: string; body: string }> = [];
  page.on("request", request => sent.push({ path: new URL(request.url()).pathname, headers: JSON.stringify(request.headers()), body: request.postData() ?? "" }));
  const pem = f.pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const probe = () => page.evaluate(() => (window as unknown as { vaultProbe: VaultProbe }).vaultProbe);
  return { f, vaultCalls, sent, pem, probe, errors: shell.errors };
}

async function openVault(page: Page, locale: "en" | "pl" = "en") {
  await page.getByRole("button", { name: translate(locale, "dashboard.navVault"), exact: true }).click();
  await expect(page.getByRole("heading", { name: translate(locale, "vault.title") })).toBeVisible();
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
  const { vaultCalls } = await mount(page, "http://switcher.test");
  await openVault(page);
  await expect(page.getByText(translate("en", "vault.signingUnavailableTitle"))).toBeVisible();
  await expect(page.getByLabel(translate("en", "vault.ownerKey"))).toHaveCount(0);
  await expect(page.getByText(translate("en", "vault.disclaimerTitle"), { exact: true })).toBeVisible();
  expect(vaultCalls).toEqual([]);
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

test("present-day credentials and the retired owner session are refused locally: no identity call, Vault command, key read, signature or storage", async ({ page }) => {
  const { f, vaultCalls, sent, pem, probe, errors } = await mount(page);
  await openVault(page);
  await expect(page.getByText(translate("en", "vault.ownerTokenHelp"))).toBeVisible();
  await expect(page.locator("[data-dev-vault]")).not.toContainText(/bootstrap-owner|renew-owner/);
  expect(() => f.identity.authenticateBearer("wts_historical-owner-session-test-sentinel")).toThrow();
  const tokenInput = page.getByLabel(translate("en", "vault.ownerToken"));
  const keyInput = page.getByLabel(translate("en", "vault.ownerKey"));
  const alert = page.locator("[data-dev-vault]").getByRole("alert");
  const before = sent.length, baseline = await probe();
  const attempts = [
    // Strings shaped like the retired owner session: no credential at all.
    "wts_historical-owner-session-test-sentinel", "wts_retired-owner-session-never-issued",
    // Real present-day credentials: an agent token, the Vault fixture's installation token and the dashboard's own bearer.
    f.first.token, f.installationToken, FIXTURE_INSTALLATION_TOKEN,
  ];
  for (const token of attempts) {
    await tokenInput.fill(token);
    await keyInput.setInputFiles({ name: "owner-fixture.pem", mimeType: "application/x-pem-file", buffer: Buffer.from(pem) });
    await expect(keyInput).not.toHaveValue("");
    await page.getByRole("button", { name: translate("en", "vault.connect"), exact: true }).click();
    // This attempt was refused: the handler cleared the chosen file, then returned focus to the token field.
    await expect(keyInput).toHaveValue("");
    await expect(tokenInput).toBeFocused();
    await expect(alert).toContainText(translate("en", "vault.error.session_invalid"));
    await expect(page.getByRole("button", { name: translate("en", "vault.lock") })).toHaveCount(0);
    await expect(page.getByRole("button", { name: translate("en", "vault.connect"), exact: true })).toBeEnabled();
  }
  // Nothing was read, imported, signed or sent for the owner flow.
  expect(await probe()).toEqual(baseline);
  expect(baseline.keyReads).toBe(0);
  expect(vaultCalls).toEqual([]);
  const pemBody = pem.split("\n").slice(1, -2).join("");
  for (const request of sent.slice(before)) {
    for (const value of [...attempts.filter(token => token !== FIXTURE_INSTALLATION_TOKEN), "PRIVATE KEY", pemBody]) {
      expect(request.headers).not.toContain(value);
      expect(request.body).not.toContain(value);
    }
  }
  const state = await persistedBrowserState(page);
  for (const value of [state.local, state.session]) {
    for (const secret of [...attempts.filter(token => token !== FIXTURE_INSTALLATION_TOKEN), "PRIVATE KEY", pemBody]) expect(value).not.toContain(secret);
  }
  expect(state.databases).toEqual([]);
  expect(state.caches).toEqual([]);
  await expect(page.locator("[data-vault-profile]")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText(FAKE_VALUE);
  // Positive control: the controller's composition still serves an agent's own request and refuses it owner listing.
  const own = f.productVault.execute({ command: f.command({ operation: "request", ...f.imported, permission: "read" }) }, f.first.actor).result as { agentId: string };
  expect(own.agentId).toBe(f.first.principalId);
  expect(() => f.productVault.execute({ command: f.command({ operation: "list" }) }, f.first.actor)).toThrow("vault_denied");
  expect(errors).toEqual([]);
});

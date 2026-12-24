import { expect, test, type Page } from "@playwright/test";
import { translate, type Locale } from "../../src/i18n/messages";
import { storageKey } from "../../src/lib/browser-storage";
import { dashboardFixture, mountDashboard, openStreams } from "./dashboard-fixture";
import { selectLanguage } from "./shell-actions";

/**
 * Owner sessions were retired (D3-1a) and no account can sign in to the vault yet, so the mounted
 * Vault section only explains that dashboard access is unavailable (D3-1e). It offers no credential
 * or key form. The historical signed flows and the refusals of present-day and retired tokens are
 * covered by `src/features/dev-vault/vault-flow.test.ts` and the controller's own tests.
 */
const SECURE_ORIGIN = "http://127.0.0.1:3410";
const INSECURE_ORIGIN = "http://switcher.test";

interface VaultProbe { fileReads: number; importKey: number; sign: number; pickers: number }

/**
 * Mounts the dashboard with a probe that counts file reads, file pickers and Web Crypto key
 * imports and signatures, and records every request the page sends. Vault and identity routes
 * are refused: the tests assert the Vault section sends none.
 */
async function mount(page: Page, origin: string) {
  await page.addInitScript(() => {
    const probe = { fileReads: 0, importKey: 0, sign: 0, pickers: 0 };
    Object.assign(window, { vaultProbe: probe });
    const blob = Blob.prototype as unknown as Record<string, unknown>;
    for (const name of ["text", "arrayBuffer", "bytes", "stream"]) {
      const original = blob[name];
      if (typeof original !== "function") continue;
      blob[name] = function (this: Blob, ...args: unknown[]) {
        if (this instanceof File) probe.fileReads += 1;
        return original.apply(this, args);
      };
    }
    const reader = FileReader.prototype as unknown as Record<string, unknown>;
    for (const name of ["readAsText", "readAsArrayBuffer", "readAsDataURL", "readAsBinaryString"]) {
      const original = reader[name];
      if (typeof original !== "function") continue;
      reader[name] = function (this: FileReader, ...args: unknown[]) {
        if (args[0] instanceof File) probe.fileReads += 1;
        return original.apply(this, args);
      };
    }
    const scope = window as unknown as Record<string, unknown>;
    for (const name of ["showOpenFilePicker", "showSaveFilePicker", "showDirectoryPicker"]) {
      const original = scope[name];
      if (typeof original !== "function") continue;
      scope[name] = function (...args: unknown[]) {
        probe.pickers += 1;
        return (original as (...values: unknown[]) => unknown).apply(window, args);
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
  const shell = await mountDashboard(page, data, { origin });
  const vaultCalls: string[] = [];
  await page.route(/\/api\/(dev-vault|identity)(\/.*)?$/, route => {
    vaultCalls.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 404, json: { error: "not a fixture route" } });
  });
  const sent: string[] = [];
  page.on("request", request => sent.push(new URL(request.url()).pathname));
  const project = data.projects[0].project;
  // The session has started and stored its bearer before any baseline is taken.
  await expect(page.locator(`[data-project-id="${project.id}"]`).getByText(project.name, { exact: true })).toBeVisible();
  await expect.poll(() => openStreams(page)).toBe(1);
  const probe = () => page.evaluate(() => (window as unknown as { vaultProbe: VaultProbe }).vaultProbe);
  return { project, vaultCalls, sent, probe, errors: shell.errors };
}

async function openSection(page: Page, label: "dashboard.navVault" | "dashboard.navWorktrees", locale: Locale) {
  await page.getByRole("button", { name: translate(locale, label), exact: true }).click();
}

async function persistedBrowserState(page: Page) {
  return page.evaluate(async () => {
    const entries = (store: Storage) => Array.from({ length: store.length }, (_, index) => `${store.key(index)}=${store.getItem(store.key(index)!)}`).sort();
    return {
      local: entries(localStorage), session: entries(sessionStorage),
      databases: (await indexedDB.databases()).map(database => database.name),
      caches: await caches.keys(),
    };
  });
}

/** The Vault section explains that access is unavailable and offers no form, field or action. */
async function expectRetiredNotice(page: Page, locale: Locale, projectName: string) {
  const section = page.locator("[data-dev-vault]");
  await expect(page.getByRole("heading", { name: translate(locale, "vault.title") })).toBeVisible();
  await expect(section.getByText(translate(locale, "vault.projectScope", { project: projectName }), { exact: true })).toBeVisible();
  const notice = section.getByRole("note", { name: translate(locale, "vault.dashboardUnavailableTitle") });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(translate(locale, "vault.dashboardUnavailable"));
  await expect(section.getByRole("note", { name: translate(locale, "vault.disclaimerTitle") })).toContainText(translate(locale, "vault.disclaimer"));
  await expect(section.getByText(translate(locale, "vault.agentContractTitle"), { exact: true })).toBeVisible();
  await expect(section.getByText(translate(locale, "vault.agentContract"), { exact: true })).toBeVisible();
  // No credential, key or file field, no form and no Vault action.
  await expect(section.locator("form, input, textarea, select, button, [contenteditable]")).toHaveCount(0);
  for (const key of ["vault.ownerToken", "vault.ownerKey"] as const) await expect(page.getByLabel(translate(locale, key))).toHaveCount(0);
  for (const key of ["vault.connect", "vault.lock"] as const) {
    await expect(page.getByRole("button", { name: translate(locale, key), exact: true })).toHaveCount(0);
  }
  for (const key of ["vault.connectTitle", "vault.signingUnavailableTitle", "vault.selectProject", "vault.useUnavailable"] as const) {
    await expect(section).not.toContainText(translate(locale, key));
  }
  await expect(section).not.toContainText(/bootstrap-owner|renew-owner/);
  await expect(page.locator("[data-vault-profile]")).toHaveCount(0);
  await expect(section.getByRole("alert")).toHaveCount(0);
}

for (const [name, origin] of [["secure", SECURE_ORIGIN], ["insecure", INSECURE_ORIGIN]] as const) {
  test(`the Vault section asks for no token or key on a ${name} origin`, async ({ page }) => {
    const { project, vaultCalls, errors } = await mount(page, origin);
    await openSection(page, "dashboard.navVault", "en");
    await expectRetiredNotice(page, "en", project.name);
    expect(vaultCalls).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("no storage, network, file or key access before and after navigation and a language change", async ({ page }) => {
  const { project, vaultCalls, sent, probe, errors } = await mount(page, SECURE_ORIGIN);
  const before = await persistedBrowserState(page);
  const baseline = await probe();
  expect(baseline).toEqual({ fileReads: 0, importKey: 0, sign: 0, pickers: 0 });

  await openSection(page, "dashboard.navVault", "en");
  await expectRetiredNotice(page, "en", project.name);
  expect(await persistedBrowserState(page)).toEqual(before);

  // The language change re-renders the mounted section in Polish without a form.
  await selectLanguage(page);
  await expectRetiredNotice(page, "pl", project.name);
  // Away and back: the section mounts again and still offers nothing.
  await openSection(page, "dashboard.navWorktrees", "pl");
  await expect(page.locator("[data-dev-vault]")).toHaveCount(0);
  await openSection(page, "dashboard.navVault", "pl");
  await expectRetiredNotice(page, "pl", project.name);

  // Nothing was read, picked, imported, signed or sent for the Vault.
  expect(await probe()).toEqual(baseline);
  expect(vaultCalls).toEqual([]);
  expect(sent.filter(path => /^\/api\/(dev-vault|identity)(\/|$)/.test(path))).toEqual([]);
  // The only stored change is the chosen language.
  const locale = `${storageKey("locale")}=`;
  const after = await persistedBrowserState(page);
  expect(after.local.filter(entry => !entry.startsWith(locale))).toEqual(before.local.filter(entry => !entry.startsWith(locale)));
  expect(after.local).toContain(`${locale}pl`);
  expect(after.session).toEqual(before.session);
  expect(after.databases).toEqual([]);
  expect(after.caches).toEqual([]);
  expect(errors).toEqual([]);
});

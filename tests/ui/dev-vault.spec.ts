import { expect, test, type Locator, type Page } from "@playwright/test";
import { translate, type Locale, type TranslationKey } from "../../src/i18n/messages";
import { LIMITS } from "../../src/features/dev-vault/vault-model";
import { storageKey } from "../../src/lib/browser-storage";
import { VAULT_MAX_ENTRIES, type VaultOperationId } from "../../src/shared/contracts/vault-operations";
import { FIXTURE_PROJECT_ID, fixtureRegistration, mountAccount, rolePermissions } from "./account-fixture";
import { signOut } from "./account-support";
import { dashboardFixture, emitChange, mountDashboard, quiet } from "./dashboard-fixture";
import { mainNavigation, openView, shellNotice } from "./shell-actions";
import { systemRefusal } from "./system-fixture";
import { vaultEntry, type FixtureVault, type FixtureVaultEntry } from "./vault-fixture";

/**
 * The DEV Vault (D3-9) in the built dashboard. Every value is synthetic. What a value may never reach is checked by
 * `exposed`; the values a test put on the page by an action of the user are named where it expects them.
 */

type Values = Record<string, string | number>;
const en = (key: TranslationKey, values?: Values) => translate("en", key, { ...LIMITS, ...values });

const LOCAL = {
  API_TOKEN: "FAKE_token_local", DATABASE_URL: "FAKE_postgres_local", EMPTY: "", GREETING: "FAKE it's \"$HOME\"", SESSION_SECRET: "FAKE_shared_secret",
};
const CI = { API_TOKEN: "FAKE_token_ci", CI_ONLY: "FAKE_ci_only", SESSION_SECRET: "FAKE_shared_secret" };
const SECRETS = [...new Set([...Object.values(LOCAL), ...Object.values(CI)])].filter(value => value !== "");
/** A secure context, where the browser has every storage a value could reach. */
const ORIGIN = "http://127.0.0.1:3410";
const seeded = (): FixtureVaultEntry[] => [vaultEntry("entry-local", "local", { ...LOCAL }, { revision: 3 }), vaultEntry("entry-ci", "ci", { ...CI })];

async function openVault(page: Page, { locale = "en", vault = {}, entries = seeded(), clock = false, status = "active", ids = ["web"] }: {
  locale?: Locale; vault?: Partial<FixtureVault>; entries?: FixtureVaultEntry[]; clock?: boolean; status?: "active" | "archived"; ids?: string[];
} = {}) {
  await page.addInitScript(([key, value]) => localStorage.setItem(key!, value!), [storageKey("locale"), locale]);
  await page.addInitScript(() => {
    const record = window as unknown as { copied: string[] };
    record.copied = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (text: string) => { record.copied.push(text); return Promise.resolve(); } } });
  });
  const data = dashboardFixture();
  data.projects = ids.map(id => {
    const snapshot = structuredClone(data.projects[0]!);
    if (id !== "web") Object.assign(snapshot.project, { id, name: `Fixture ${id}`, repositoryPath: `/fixture/${id}` });
    return snapshot;
  });
  const shell = await mountDashboard(page, data, {
    origin: ORIGIN,
    vault: { entries: { web: entries }, ...vault },
    registry: { projects: [{ projectId: "project-web", name: "Fixture Web", status, registrationIds: ids }] },
    beforeGoto: async () => { if (clock) await page.clock.install(); },
  });
  await openView(page, "dashboard.navVault", locale);
  await expect(page.locator("[data-vault-view]")).toBeVisible();
  await quiet(page);
  const t = (key: TranslationKey, values?: Values) => translate(locale, key, values);
  return { ...shell, t, sent: (operation: VaultOperationId) => shell.vault.calls.filter(call => call.operation === operation) };
}

const button = (within: Page | Locator, name: string) => within.getByRole("button", { name, exact: true });
const variable = (page: Page, name: string) => page.locator(`[data-vault-variable="${name}"]`);
const row = (page: Page, name: string) => page.locator(`[data-vault-draft-row="${name}"]`);
const shownValue = (page: Page, name: string) => variable(page, name).locator("[data-secret-value]");
const copied = (page: Page) => page.evaluate(() => (window as unknown as { copied: string[] }).copied.slice());

async function openEntry(page: Page, entryId = "entry-local") {
  await page.locator(`[data-vault-open="${entryId}"]`).click();
  await expect(page.locator(`[data-vault-entry="${entryId}"]`)).toBeVisible();
}

/** Pastes text as the clipboard would, without the text ever being typed. */
async function paste(field: Locator, text: string) {
  await field.evaluate((element, content) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", content);
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, text);
}

/** Everything the browser keeps beyond the page: storages, databases, caches, cookies, the address and the history state. */
const kept = (page: Page): Promise<string> => page.evaluate(async () => {
  const done = <T,>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  const stored: unknown[] = [];
  for (const { name } of await indexedDB.databases()) {
    const database = await done(indexedDB.open(name!));
    for (const store of database.objectStoreNames) stored.push(name, store, await done(database.transaction(store).objectStore(store).getAll()), await done(database.transaction(store).objectStore(store).getAllKeys()));
    database.close();
  }
  for (const cache of await caches.keys()) for (const request of await (await caches.open(cache)).keys()) stored.push(request.url, await (await caches.match(request))?.text());
  const entries = [localStorage, sessionStorage].map(store => Object.keys(store).map(key => [key, store.getItem(key)]));
  return JSON.stringify([entries, stored, location.href, history.state, document.title, document.cookie, window.name]);
});

/** The values found in what the browser keeps, or in the page with its fields and attributes. */
async function exposed(page: Page, secrets: readonly string[] = SECRETS): Promise<string[]> {
  const shown = await page.evaluate(() => {
    const fields = [...document.querySelectorAll<HTMLInputElement>("input, textarea")].map(field => field.value);
    const attributes = [...document.querySelectorAll("*")].flatMap(element => [...element.attributes].map(({ value }) => value));
    return [document.documentElement.textContent ?? "", ...fields, ...attributes].join("\n");
  });
  const persisted = await kept(page);
  return secrets.filter(secret => shown.includes(secret) || persisted.includes(JSON.stringify(secret).slice(1, -1)));
}

async function hideTab(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    Reflect.deleteProperty(document, "visibilityState");
  });
}

test("the check for exposed values finds one in every place it looks", async ({ page }) => {
  await openVault(page);
  const plant: Record<string, (secret: string) => unknown> = {
    localStorage: secret => localStorage.setItem("planted", secret),
    sessionStorage: secret => sessionStorage.setItem("planted", secret),
    address: secret => history.replaceState(null, "", `#${secret}`),
    history: secret => history.replaceState({ secret }, ""),
    title: secret => { document.title = secret; },
    cookie: secret => { document.cookie = `planted=${secret}`; },
    attribute: secret => document.body.setAttribute("data-planted", secret),
    field: secret => { document.querySelector("input")!.value = secret; },
    cache: async secret => (await caches.open("planted")).put("/planted", new Response(secret)),
    database: secret => new Promise((resolve, reject) => {
      const request = indexedDB.open("planted", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("values").put(secret, "key");
      request.onsuccess = () => { request.result.close(); resolve(null); };
      request.onerror = () => reject(request.error);
    }),
  };
  const secrets = Object.keys(plant).map(place => `FAKE_in_${place}`);
  expect(await exposed(page, secrets)).toEqual([]);
  for (const [place, put] of Object.entries(plant)) {
    await page.evaluate(put, `FAKE_in_${place}`);
    expect(await exposed(page, [`FAKE_in_${place}`]), place).toEqual([`FAKE_in_${place}`]);
  }
});

test("finds entries by name and variable, moves by keyboard, and reads no value to list them", async ({ page }) => {
  const { sent, vault, errors } = await openVault(page);
  const rows = page.locator("[data-vault-open]");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("ci");
  const search = page.getByRole("searchbox", { name: en("vault.search") });

  // A search finds variable names, and never values.
  await search.fill("database");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("DATABASE_URL");
  await search.fill("FAKE_postgres");
  await expect(rows).toHaveCount(0);
  await button(page, en("vault.clearSearch")).click();
  await expect(rows).toHaveCount(2);

  // From the search field: down to the second entry, open it, and back to where the user was.
  await page.keyboard.press("/");
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "local", exact: true })).toBeVisible();
  await expect(rows.nth(1)).toHaveAttribute("aria-current", "true");
  await button(page, en("vault.back")).press("Escape");
  await expect(page.locator("[data-vault-entry]")).toHaveCount(0);
  await expect(rows.nth(1)).toBeFocused();

  expect(vault.calls.every(({ operation, idempotencyKey }) => operation === "vault.list" && idempotencyKey === null)).toBe(true);
  expect(sent("vault.read")).toEqual([]);
  expect(await exposed(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("shows one value or all of them, and hides them by button, entry, project tab and time", async ({ page }) => {
  const { sent, errors } = await openVault(page, { clock: true });
  await openEntry(page);
  expect(await exposed(page)).toEqual([]);

  // One value: only that one is on the page, though the read gave them all.
  await button(page, en("vault.showValue", { variable: "API_TOKEN" })).click();
  await expect(shownValue(page, "API_TOKEN")).toHaveText(LOCAL.API_TOKEN);
  expect(await exposed(page)).toEqual([LOCAL.API_TOKEN]);
  expect(sent("vault.read").map(call => call.body)).toEqual([{ registrationId: "web", entryId: "entry-local" }]);
  await button(page, en("vault.hideValue", { variable: "API_TOKEN" })).click();
  expect(await exposed(page)).toEqual([]);

  // All of them, by shortcut; an empty value says so.
  await page.keyboard.press("x");
  await expect(shownValue(page, "DATABASE_URL")).toHaveText(LOCAL.DATABASE_URL);
  await expect(variable(page, "EMPTY")).toContainText(en("vault.value.empty"));
  await expect(button(page, en("vault.hideAll"))).toHaveAttribute("aria-pressed", "true");
  expect(await kept(page)).not.toContain("FAKE");
  await page.keyboard.press("x");
  await expect(page.locator("[data-secret-value]")).toHaveCount(0);

  const showAll = async () => {
    await button(page, en("vault.showAll")).click();
    await expect(page.locator("[data-secret-value]")).toHaveCount(4);
  };
  const expectHidden = async () => {
    await expect(page.locator("[data-secret-value]")).toHaveCount(0);
    expect(await exposed(page)).toEqual([]);
  };
  // Another entry.
  await showAll();
  await openEntry(page, "entry-ci");
  await expectHidden();
  await openEntry(page);
  await expectHidden();
  // Another view.
  await showAll();
  await openView(page, "layout.system");
  await expect(page.locator("[data-vault-view]")).toHaveCount(0);
  expect(await exposed(page)).toEqual([]);
  await openView(page, "dashboard.navVault");
  await openEntry(page);
  await expectHidden();
  // Another browser tab.
  await showAll();
  await hideTab(page);
  await expectHidden();
  // A minute without a touch; a touch starts it again.
  await showAll();
  await page.clock.fastForward(50_000);
  await page.keyboard.press("Shift");
  await page.clock.fastForward(50_000);
  await expect(page.locator("[data-secret-value]")).toHaveCount(4);
  await page.clock.fastForward(11_000);
  await expectHidden();
  expect(errors).toEqual([]);
});

test("a value that arrives after the tab was hidden stays off the page", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const { sent, errors } = await openVault(page, { vault: { override: async ({ operation }) => { if (operation === "vault.read") await held; return null; } } });
  await openEntry(page);
  await button(page, en("vault.showAll")).click();
  await expect.poll(() => sent("vault.read").length).toBe(1);
  await hideTab(page);
  release();
  await expect(button(page, en("vault.showAll"))).toBeEnabled();
  expect(await exposed(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("copies a name, a value and a .env without showing them, and says what a .env cannot carry", async ({ page }) => {
  const { sent, errors } = await openVault(page);
  await openEntry(page);
  await button(page, en("vault.copyName", { variable: "API_TOKEN" })).click();
  await expect(shellNotice(page)).toContainText(en("vault.copied.name", { variable: "API_TOKEN" }));
  expect(sent("vault.read")).toEqual([]);
  await button(page, en("vault.copyValue", { variable: "API_TOKEN" })).click();
  await expect(shellNotice(page)).toContainText(en("vault.copied.value", { variable: "API_TOKEN" }));
  await button(page, en("vault.copyDotenv")).click();
  await expect(shellNotice(page)).toContainText(en("vault.copied.dotenvPartly", { entry: "local", names: "GREETING" }));
  expect(await copied(page)).toEqual([
    "API_TOKEN", LOCAL.API_TOKEN, `API_TOKEN=${LOCAL.API_TOKEN}\nDATABASE_URL=${LOCAL.DATABASE_URL}\nEMPTY=\nSESSION_SECRET=${LOCAL.SESSION_SECRET}\n`,
  ]);
  expect(await exposed(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("without a clipboard the value to copy by hand leaves with the others", async ({ page }) => {
  await openVault(page);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
  await openEntry(page);
  await button(page, en("vault.copyValue", { variable: "API_TOKEN" })).click();
  await expect(page.getByLabel(en("copy.manualText"))).toHaveValue(LOCAL.API_TOKEN);
  await hideTab(page);
  await expect(page.getByLabel(en("copy.manualText"))).toHaveCount(0);
  expect(await exposed(page)).toEqual([]);
});

test("a value to copy by hand leaves when the entry changes, and stays when it is the current one", async ({ page }) => {
  const { vault, errors } = await openVault(page);
  const local = vault.entries.web!.find(({ entryId }) => entryId === "entry-local")!;
  const change = (token: string) => { local.values = { ...local.values, API_TOKEN: token }; local.revision += 1; };
  const facts = page.locator('[data-vault-entry="entry-local"]');
  const manual = page.getByLabel(en("copy.manualText"));
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
  await openEntry(page);
  await button(page, en("vault.copyValue", { variable: "API_TOKEN" })).click();
  await expect(manual).toHaveValue(LOCAL.API_TOKEN);
  change("FAKE_token_second");
  await emitChange(page, ["metadata"], ["web"]);
  await expect(facts).toContainText(en("vault.revision", { revision: 4 }));
  await expect(manual).toHaveCount(0);
  expect(await exposed(page, [...SECRETS, "FAKE_token_second"])).toEqual([]);

  // Here the read for the copy is the first to find the newer revision, and the list follows it.
  change("FAKE_token_third");
  await button(page, en("vault.copyValue", { variable: "API_TOKEN" })).click();
  await expect(facts).toContainText(en("vault.revision", { revision: 5 }));
  await expect(manual).toHaveValue("FAKE_token_third");
  expect(errors).toEqual([]);
});

for (const locale of ["en", "pl"] as const) {
  test(`edits by keyboard, reviews the difference and sends only what changed (${locale})`, async ({ page }) => {
    let lost = true;
    const { vault, sent, errors, t } = await openVault(page, {
      locale, vault: { override: ({ operation }) => { if (operation !== "vault.update" || !lost) return null; lost = false; return { commit: true, deliver: "abort" }; } },
    });
    await openEntry(page);
    await page.keyboard.press("e");
    const editor = page.locator('[data-vault-editor="entry-local"]');
    await expect(editor.getByRole("heading", { name: t("vault.editing", { entry: "local" }) })).toBeFocused();
    expect(await exposed(page)).toEqual([]);
    await expect(button(editor, t("vault.review.open"))).toBeDisabled();

    // Opening a value takes the focus into it.
    await button(row(page, "DATABASE_URL"), t("vault.openValue", { variable: "DATABASE_URL" })).press("Enter");
    const value = editor.getByLabel(t("vault.valueOf", { variable: "DATABASE_URL" }), { exact: true });
    await expect(value).toBeFocused();
    await expect(value).toHaveValue(LOCAL.DATABASE_URL);
    // The value is selected, so typing replaces it.
    await page.keyboard.type("FAKE_postgres_new");
    await expect(row(page, "DATABASE_URL")).toHaveAttribute("data-mark", "changed");
    // The last row's removal hands the focus to a neighbour.
    await button(row(page, "SESSION_SECRET"), t("vault.removeVariable", { variable: "SESSION_SECRET" })).press("Enter");
    await expect(row(page, "SESSION_SECRET")).toHaveAttribute("data-mark", "removed");
    await expect(editor.getByLabel(t("vault.nameOf", { variable: "GREETING" }), { exact: true })).toBeFocused();
    await button(editor, t("vault.addVariable")).press("Enter");
    await page.keyboard.type("PATH");
    await expect(row(page, "PATH")).toContainText(t("vault.problem.reservedName"));
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("NEW_FLAG");
    await page.keyboard.press("Tab");
    await page.keyboard.type("FAKE_flag");
    // Rename a variable without opening its value.
    await editor.getByLabel(t("vault.nameOf", { variable: "API_TOKEN" }), { exact: true }).fill("ACCESS_TOKEN");
    await page.keyboard.press("Enter");

    const review = page.locator("[data-vault-review]");
    await expect(review.getByRole("heading", { name: t("vault.review.title", { entry: "local" }) })).toBeFocused();
    await expect(review).toContainText(t("vault.review.renamedVariable", { from: "API_TOKEN", to: "ACCESS_TOKEN" }));
    await expect(review).toContainText(t("vault.review.same", { count: 2 }));
    expect(await exposed(page, [...SECRETS, "FAKE_postgres_new", "FAKE_flag"])).toEqual([]);
    await button(review, t("vault.showAll")).click();
    await expect(review).toContainText("FAKE_postgres_new");
    await expect(review).toContainText("FAKE_flag");

    // The answer is lost after the effect: the same draft sent again is the same request, not a conflict with itself.
    await button(review, t("vault.review.save")).click();
    await expect(review.getByRole("alert")).toBeVisible();
    await button(review, t("vault.review.save")).click();
    await expect(shellNotice(page)).toContainText(t("vault.saved.changed", { entry: "local", revision: 4 }));
    await expect(page.locator('[data-vault-entry="entry-local"]')).toContainText(t("vault.revision", { revision: 4 }));
    const updates = sent("vault.update");
    expect(updates).toHaveLength(2);
    expect(updates[1]!.idempotencyKey).toBe(updates[0]!.idempotencyKey);
    expect(updates[0]!.body).toEqual({
      registrationId: "web", expectedMappingVersion: 1, entryId: "entry-local", expectedRevision: 3,
      values: { DATABASE_URL: "FAKE_postgres_new", SESSION_SECRET: null, NEW_FLAG: "FAKE_flag", API_TOKEN: null, ACCESS_TOKEN: LOCAL.API_TOKEN },
    });
    expect(vault.entries.web![0]!.revision).toBe(4);
    expect(await exposed(page, [...SECRETS, "FAKE_postgres_new", "FAKE_flag"])).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("keeps the draft when someone saved the entry meanwhile, and puts it on top", async ({ page }) => {
  const { vault, sent, errors } = await openVault(page);
  await openEntry(page);
  await button(page, en("vault.edit")).click();
  for (const [name, value] of [["API_TOKEN", "FAKE_mine"], ["EMPTY", "FAKE_filled"]] as const) {
    await button(row(page, name), en("vault.openValue", { variable: name })).click();
    await page.getByLabel(en("vault.valueOf", { variable: name }), { exact: true }).fill(value);
  }
  const stored = vault.entries.web![0]!;
  Object.assign(stored, { revision: 4, values: { ...stored.values, API_TOKEN: "FAKE_theirs", THEIR_FLAG: "FAKE_their_flag" } });
  await button(page, en("vault.review.open")).click();
  await button(page, en("vault.review.save")).click();

  const conflict = page.locator("[data-vault-conflict]");
  await expect(conflict).toContainText(en("vault.conflict.meanwhile", { from: 3, to: 4 }));
  await expect(conflict.locator("[data-vault-overlap]")).toHaveText(en("vault.conflict.both", { names: "API_TOKEN" }));
  await expect(conflict).toContainText("THEIR_FLAG");
  const all = [...SECRETS, "FAKE_mine", "FAKE_filled", "FAKE_theirs", "FAKE_their_flag"];
  expect(await exposed(page, all)).toEqual([]);

  await button(conflict, en("vault.conflict.apply")).click();
  await expect(page.locator("[data-vault-review]")).toBeVisible();
  await button(page, en("vault.review.save")).click();
  await expect(shellNotice(page)).toContainText(en("vault.saved.changed", { entry: "local", revision: 5 }));
  expect(sent("vault.update").at(-1)!.body).toMatchObject({ expectedRevision: 4, values: { API_TOKEN: "FAKE_mine", EMPTY: "FAKE_filled" } });
  expect(stored.values).toMatchObject({ API_TOKEN: "FAKE_mine", THEIR_FLAG: "FAKE_their_flag" });
  expect(errors).toEqual([]);
});

test("a live change hides shown values and warns an open editor", async ({ page }) => {
  const { vault, errors } = await openVault(page);
  const stored = vault.entries.web![0]!;
  await openEntry(page);
  await button(page, en("vault.showAll")).click();
  await expect(shownValue(page, "API_TOKEN")).toBeVisible();
  Object.assign(stored, { revision: 4, values: { ...stored.values, API_TOKEN: "FAKE_theirs" } });
  await emitChange(page, ["metadata"], ["web"]);
  await expect(page.getByText(en("vault.changedWhileShown"))).toBeVisible();
  expect(await exposed(page, [...SECRETS, "FAKE_theirs"])).toEqual([]);

  await button(page, en("vault.edit")).click();
  await expect(page.locator("[data-vault-editor]")).toBeVisible();
  stored.revision = 5;
  await emitChange(page, ["metadata"], ["web"]);
  await button(page, en("vault.conflict.look")).click();
  await expect(page.locator("[data-vault-conflict]")).toContainText(en("vault.conflict.meanwhile", { from: 4, to: 5 }));
  expect(errors).toEqual([]);
});

test("makes an entry from a pasted .env, with every problem named by its line", async ({ page }) => {
  const { vault, sent, errors } = await openVault(page, { entries: [] });
  await expect(page.getByText(en("vault.none"), { exact: true })).toBeVisible();
  await page.keyboard.press("n");
  const editor = page.locator('[data-vault-editor="new"]');
  const field = editor.getByLabel(en("vault.dotenv.label"), { exact: true });
  await expect(field).toBeFocused();
  const pasted = ["FAKE_pasted", "FAKE a b"];
  await paste(field, `API_TOKEN=${pasted[0]}\nBROKEN=${pasted[1]}\nPORT=3000\nno assignment`);

  const problems = editor.locator("[data-vault-dotenv-problems]");
  await expect(problems.getByRole("listitem")).toHaveText([
    `${en("vault.dotenv.line", { line: 2 })}${en("vault.problem.needsQuotes")}`,
    `${en("vault.dotenv.line", { line: 3 })}${en("vault.problem.reservedName")}`,
    `${en("vault.dotenv.line", { line: 4 })}${en("vault.problem.notAnAssignment")}`,
  ]);
  await expect(field).toHaveValue("");
  expect(await exposed(page, pasted)).toEqual([]);

  // The line is a way into the text, which only then appears, with the line selected.
  await button(problems, en("vault.dotenv.line", { line: 2 })).click();
  await expect(field).toBeFocused();
  expect(await field.evaluate((area: HTMLTextAreaElement) => area.value.slice(area.selectionStart, area.selectionEnd))).toBe(`BROKEN=${pasted[1]}`);
  // It hides like any other value, and is not lost.
  await hideTab(page);
  await expect(field).toHaveValue("");
  await button(problems, en("vault.dotenv.correct")).click();
  await field.fill(`API_TOKEN=${pasted[0]}\nFIXED='${pasted[1]}'`);
  await button(editor, en("vault.dotenv.read")).click();
  await expect(editor.locator("[data-vault-merged]")).toContainText(en("vault.merged.text", { count: 2 }));
  await expect(row(page, "FIXED")).toBeVisible();
  expect(await exposed(page, pasted)).toEqual([]);

  // Saving without a name says so and leads to the field.
  await button(editor, en("vault.saveNew")).click();
  const name = editor.getByLabel(en("vault.name.label"), { exact: true });
  await expect(name).toBeFocused();
  await expect(editor).toContainText(en("vault.name.missing"));
  await name.fill("local");
  await name.press("Enter");
  await expect(shellNotice(page)).toContainText(en("vault.saved.new", { entry: "local" }));
  expect(sent("vault.import").map(call => call.body)).toEqual([{ registrationId: "web", expectedMappingVersion: 1, name: "local", values: { API_TOKEN: pasted[0], FIXED: pasted[1] } }]);
  await expect(page.locator("[data-vault-entry]")).toContainText("FIXED");
  expect(vault.entries.web).toHaveLength(1);
  expect(await exposed(page, pasted)).toEqual([]);
  expect(errors).toEqual([]);
});

test("takes a .env from a chosen and from a dropped file", async ({ page }) => {
  const { sent, errors } = await openVault(page);
  await button(page, en("vault.new")).click();
  const editor = page.locator('[data-vault-editor="new"]');
  await editor.locator('input[type="file"]').setInputFiles({ name: "big.env", mimeType: "text/plain", buffer: Buffer.alloc(33 * 1024, "#") });
  await expect(editor.locator("[data-vault-dotenv-problems]")).toContainText(en("vault.problem.textTooLong"));

  await editor.locator('input[type="file"]').setInputFiles({ name: ".env.local", mimeType: "text/plain", buffer: Buffer.from("FROM_FILE=FAKE_file\r\n") });
  await expect(editor.locator("[data-vault-merged]")).toContainText(en("vault.merged.file", { count: 1, file: ".env.local" }));
  // The name follows the file, beside the entry that already has it.
  await expect(editor.getByLabel(en("vault.name.label"), { exact: true })).toHaveValue("local-2");

  await button(editor, en("vault.addFrom")).click();
  const dataTransfer = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["FROM_DROP=FAKE_drop"], "extra.env", { type: "text/plain" }));
    return transfer;
  });
  await editor.getByLabel(en("vault.dotenv.label"), { exact: true }).dispatchEvent("drop", { dataTransfer });
  await expect(row(page, "FROM_DROP")).toBeVisible();
  expect(await exposed(page, ["FAKE_file", "FAKE_drop"])).toEqual([]);
  await button(editor, en("vault.saveNew")).click();
  await expect(shellNotice(page)).toContainText(en("vault.saved.new", { entry: "local-2" }));
  expect(sent("vault.import")[0]!.body).toMatchObject({ name: "local-2", values: { FROM_FILE: "FAKE_file", FROM_DROP: "FAKE_drop" } });
  expect(errors).toEqual([]);
});

test("updates an entry from a .env and removes a left out variable only on request", async ({ page }) => {
  const { sent, errors } = await openVault(page);
  await openEntry(page, "entry-ci");
  await button(page, en("vault.more", { entry: "ci" })).click();
  await page.getByRole("menuitem", { name: en("vault.updateFrom"), exact: true }).click();
  const editor = page.locator('[data-vault-editor="entry-ci"]');
  await paste(editor.getByLabel(en("vault.dotenv.label"), { exact: true }), "API_TOKEN=FAKE_rotated");
  const missing = editor.locator("[data-vault-missing]");
  await expect(missing).toContainText(en("vault.merged.missing", { count: 2 }));
  await missing.getByRole("checkbox", { name: "CI_ONLY", exact: true }).check();
  await expect(row(page, "CI_ONLY")).toHaveAttribute("data-mark", "removed");
  await expect(row(page, "SESSION_SECRET")).not.toHaveAttribute("data-mark");
  await button(editor, en("vault.review.open")).click();
  await button(page, en("vault.review.save")).click();
  await expect(shellNotice(page)).toContainText(en("vault.saved.changed", { entry: "ci", revision: 2 }));
  expect(sent("vault.update")[0]!.body).toMatchObject({ entryId: "entry-ci", expectedRevision: 1, values: { API_TOKEN: "FAKE_rotated", CI_ONLY: null } });
  expect(errors).toEqual([]);
});

test("compares two entries, first without their values", async ({ page }) => {
  const { vault, sent, errors } = await openVault(page);
  await openEntry(page);
  await button(page, en("vault.more", { entry: "local" })).click();
  await page.getByRole("menuitem", { name: en("vault.compare"), exact: true }).click();
  const compare = page.locator("[data-vault-compare]");
  await expect(compare.locator("[data-vault-compare-result]")).toHaveText(en("vault.compare.result", { changed: 1, left: "local", removed: 3, right: "ci", added: 1, same: 1 }));
  await expect(compare.locator('[data-vault-compared="API_TOKEN"]')).toHaveAttribute("data-kind", "changed");
  await expect(compare.locator('[data-vault-compared="CI_ONLY"]')).toHaveAttribute("data-kind", "added");
  await expect(compare.locator('[data-vault-compared="SESSION_SECRET"]')).toHaveCount(0);
  expect(await exposed(page)).toEqual([]);
  // Choosing to compare is what reads both.
  expect(sent("vault.read").map(call => (call.body as { entryId: string }).entryId).sort()).toEqual(["entry-ci", "entry-local"]);

  await button(compare, en("vault.showAll")).click();
  await expect(compare.locator('[data-vault-compared="API_TOKEN"]')).toContainText(CI.API_TOKEN);
  await expect(compare.locator('[data-vault-compared="API_TOKEN"]')).toContainText(LOCAL.API_TOKEN);
  await hideTab(page);
  await expect(compare.locator("[data-secret-value]")).toHaveCount(0);
  expect(await exposed(page)).toEqual([]);

  // A live change takes the values and the result away, and reads nothing until the user asks.
  await button(compare, en("vault.showAll")).click();
  await expect(compare.locator("[data-secret-value]").first()).toBeVisible();
  const before = sent("vault.read").length;
  const stored = vault.entries.web![1]!;
  Object.assign(stored, { revision: 2, values: { ...stored.values, API_TOKEN: LOCAL.API_TOKEN } });
  await emitChange(page, ["metadata"], ["web"]);
  await expect(compare).toContainText(en("vault.compare.outdated"));
  expect(await exposed(page)).toEqual([]);
  expect(sent("vault.read")).toHaveLength(before);
  await button(compare, en("vault.compare.again")).click();
  await expect(compare.locator("[data-vault-compare-result]")).toHaveText(en("vault.compare.result", { changed: 0, left: "local", removed: 3, right: "ci", added: 1, same: 2 }));
  await expect(compare.getByRole("heading", { name: en("vault.compare.title", { entry: "local" }) })).toBeFocused();
  expect(sent("vault.read")).toHaveLength(before + 2);
  await button(compare, en("vault.compare.back", { entry: "local" })).click();
  await expect(page.locator('[data-vault-entry="entry-local"]')).toBeVisible();
  expect(errors).toEqual([]);
});

test("project and session changes take shown values off the page", async ({ page }) => {
  const { errors } = await openVault(page, { ids: ["web", "api"] });
  const choose = async (name: RegExp) => {
    await page.getByRole("combobox", { name: en("projectSwitcher.label") }).click();
    await page.getByRole("option", { name }).click();
  };
  await choose(/^Fixture Web/);
  await openEntry(page);
  await button(page, en("vault.showAll")).click();
  await expect(page.locator("[data-secret-value]")).toHaveCount(4);
  await choose(/^Fixture api/);
  await expect(page.getByText(en("vault.none"), { exact: true })).toBeVisible();
  expect(await exposed(page)).toEqual([]);
  await choose(/^Fixture Web/);
  await openEntry(page);
  await expect(page.locator("[data-secret-value]")).toHaveCount(0);
  expect(await exposed(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test("signing out takes shown values off the page", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: [{
    projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", permissions: rolePermissions("reader", "secrets"), registrations: [fixtureRegistration("web")],
  }] });
  fixture.vault.entries.web = seeded();
  await openView(page, "dashboard.navVault");
  await openEntry(page);
  await button(page, en("vault.showAll")).click();
  await expect(page.locator("[data-secret-value]")).toHaveCount(4);
  await signOut(page);
  await expect(page.locator("[data-vault-view]")).toHaveCount(0);
  expect(await exposed(page)).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("the difference to copy by hand leaves with the shown values", async ({ page }) => {
  await openVault(page);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
  await openEntry(page);
  await button(page, en("vault.edit")).click();
  await button(row(page, "API_TOKEN"), en("vault.openValue", { variable: "API_TOKEN" })).click();
  await page.keyboard.type("FAKE_mine");
  await button(page, en("vault.review.open")).click();
  const review = page.locator("[data-vault-review]");
  await button(review, en("vault.showAll")).click();
  await button(review, en("diff.copySide", { side: en("vault.review.after") })).click();
  await expect(page.getByLabel(en("copy.manualText"))).toHaveValue("API_TOKEN: FAKE_mine");
  await hideTab(page);
  await expect(page.getByLabel(en("copy.manualText"))).toHaveCount(0);
  expect(await exposed(page, [...SECRETS, "FAKE_mine"])).toEqual([]);
});

test("a .env that is not read in yet is an unsaved change, and survives the review", async ({ page }) => {
  const { errors } = await openVault(page);
  await openEntry(page);
  await button(page, en("vault.more", { entry: "local" })).click();
  await page.getByRole("menuitem", { name: en("vault.updateFrom"), exact: true }).click();
  const editor = page.locator('[data-vault-editor="entry-local"]');
  const field = editor.getByLabel(en("vault.dotenv.label"), { exact: true });
  const dialog = page.getByRole("alertdialog", { name: en("shell.unsaved.title") });
  await field.fill("HALF_TYPED=FAKE_half");
  await page.locator('[data-vault-open="entry-ci"]').click();
  await button(dialog, en("common.cancel")).click();
  await expect(field).toHaveValue("HALF_TYPED=FAKE_half");
  // An emptied field holds nothing to lose.
  await field.fill("");
  await openEntry(page, "entry-ci");

  await openEntry(page);
  await button(page, en("vault.edit")).click();
  await editor.getByLabel(en("vault.name.label"), { exact: true }).fill("renamed");
  await button(editor, en("vault.updateFrom")).click();
  await paste(field, "BROKEN=FAKE a b");
  await button(editor, en("vault.review.open")).click();
  await button(page, en("vault.review.back")).click();
  await button(editor, en("vault.dotenv.line", { line: 1 })).click();
  await expect(field).toHaveValue("BROKEN=FAKE a b");
  expect(errors).toEqual([]);
});

test("a refused line pasted into a name goes to the .env field and stays hidden", async ({ page }) => {
  const { errors } = await openVault(page);
  await openEntry(page);
  await button(page, en("vault.edit")).click();
  await button(page, en("vault.addVariable")).click();
  const editor = page.locator("[data-vault-editor]");
  const name = editor.getByLabel(en("vault.nameOf", { variable: en("vault.newVariable") }), { exact: true });
  await paste(name, "PASTED=FAKE a b");
  await expect(name).toHaveValue("");
  await expect(editor.locator("[data-vault-dotenv-problems]")).toContainText(en("vault.problem.needsQuotes"));
  expect(await exposed(page, ["FAKE a b"])).toEqual([]);
  // A line without problems fills a row.
  await paste(name, "PASTED='FAKE a b'");
  await expect(row(page, "PASTED")).toHaveAttribute("data-mark", "added");
  expect(await exposed(page, ["FAKE a b"])).toEqual([]);
  expect(errors).toEqual([]);
});

test("a draft with a problem comes back to its form when it is put on a newer revision", async ({ page }) => {
  const { vault, sent, errors } = await openVault(page);
  await openEntry(page);
  await button(page, en("vault.edit")).click();
  await button(page, en("vault.addVariable")).click();
  await page.keyboard.type("1INVALID");
  vault.entries.web![0]!.revision = 4;
  await emitChange(page, ["metadata"], ["web"]);
  await button(page, en("vault.conflict.look")).click();
  await button(page, en("vault.conflict.apply")).click();
  await expect(page.locator("[data-vault-review]")).toHaveCount(0);
  await expect(row(page, "1INVALID")).toContainText(en("vault.problem.invalidName"));
  expect(sent("vault.update")).toEqual([]);
  expect(errors).toEqual([]);
});

test("a draft discarded while it is being saved does not call the user back", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const { sent, errors } = await openVault(page, { vault: { override: async ({ operation }) => { if (operation === "vault.update") await held; return null; } } });
  await openEntry(page);
  await button(page, en("vault.edit")).click();
  await page.getByLabel(en("vault.name.label"), { exact: true }).fill("renamed");
  await button(page, en("vault.review.open")).click();
  await button(page, en("vault.review.save")).click();
  await expect.poll(() => sent("vault.update").length).toBe(1);
  await page.locator('[data-vault-open="entry-ci"]').click();
  await button(page.getByRole("alertdialog"), en("shell.unsaved.discard")).click();
  await expect(page.locator('[data-vault-entry="entry-ci"]')).toBeVisible();
  release();
  await expect(shellNotice(page)).toContainText(en("vault.saved.changed", { entry: "renamed", revision: 4 }));
  await expect(page.locator('[data-vault-open="entry-local"]')).toContainText("renamed");
  await expect(page.locator('[data-vault-entry="entry-ci"]')).toBeVisible();
  expect(errors).toEqual([]);
});

/** Starts a new entry with one typed variable. */
async function typeEntry(page: Page, name: string, value: string) {
  await button(page, en("vault.new")).click();
  await page.getByLabel(en("vault.name.label"), { exact: true }).fill(name);
  await button(page, en("vault.addVariable")).click();
  await page.keyboard.type("TYPED");
  await page.keyboard.press("Tab");
  await page.keyboard.type(value);
}

test("Enter in a variable of a new entry does not save it, and in its name does", async ({ page }) => {
  const { sent, errors } = await openVault(page);
  await typeEntry(page, "typed", "FAKE_typed");
  await page.keyboard.press("Enter");
  await page.getByLabel(en("vault.nameOf", { variable: "TYPED" }), { exact: true }).press("Enter");
  await quiet(page);
  await expect(page.locator('[data-vault-editor="new"]')).toBeVisible();
  expect(sent("vault.import")).toEqual([]);
  await page.getByLabel(en("vault.name.label"), { exact: true }).press("Enter");
  await expect(shellNotice(page)).toContainText(en("vault.saved.new", { entry: "typed" }));
  expect(sent("vault.import")).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("a first entry whose save got no answer is found in the list, and offered", async ({ page }) => {
  const { sent, errors } = await openVault(page, { entries: [], vault: { override: ({ operation }) => (operation === "vault.import" ? { commit: true, deliver: "abort" } : null) } });
  await typeEntry(page, "typed", "FAKE_typed");
  await button(page, en("vault.saveNew")).click();
  const landed = page.locator("[data-vault-landed]");
  await expect(landed).toContainText(en("vault.landed.text", { entry: "typed" }));
  // The draft is still there, though the list appeared beside it.
  await expect(row(page, "TYPED")).toBeVisible();
  await expect(page.getByText(en("vault.name.taken"))).toHaveCount(0);
  await expect(button(page, en("vault.saveNew"))).toBeDisabled();
  // The stored entry is what the draft was, so nothing is lost and nothing is asked.
  await button(landed, en("vault.landed.open", { entry: "typed" })).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.locator("[data-vault-entry]")).toContainText("TYPED");
  expect(sent("vault.import")).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("the same draft keeps its idempotency key, and a changed one gets another", async ({ page }) => {
  let left = 2;
  const { sent, errors } = await openVault(page, { vault: { override: ({ operation }) => (operation === "vault.import" && left-- > 0 ? "abort" : null) } });
  await typeEntry(page, "typed", "FAKE_typed");
  const save = button(page, en("vault.saveNew"));
  for (const count of [1, 2]) {
    await save.click();
    await expect.poll(() => sent("vault.import").length).toBe(count);
    await expect(save).toBeEnabled();
    await expect(page.locator("[data-vault-editor]").getByRole("alert")).toBeVisible();
  }
  await button(row(page, "TYPED"), en("vault.openValue", { variable: "TYPED" })).click();
  await page.keyboard.type("FAKE_other");
  await save.click();
  await expect(shellNotice(page)).toContainText(en("vault.saved.new", { entry: "typed" }));
  const keys = sent("vault.import").map(({ idempotencyKey }) => idempotencyKey);
  expect(keys).toHaveLength(3);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
  expect(keys.join()).not.toContain("FAKE");
  expect(errors).toEqual([]);
});

test("a refused save says why and keeps the draft", async ({ page }) => {
  let reason = "";
  const { errors } = await openVault(page, { vault: { override: ({ operation }) => (operation === "vault.import" ? systemRefusal("conflict", 409, reason) : null) } });
  await typeEntry(page, "typed", "FAKE_typed");
  for (const [code, text] of [
    ["vault_name_taken", en("vault.name.taken")], ["vault_limit", en("vault.reason.limit")], ["project_archived", en("projectManage.reason.projectArchived")],
  ] as const) {
    reason = code;
    await button(page, en("vault.saveNew")).click();
    await expect(page.locator("[data-vault-editor]").getByRole("alert")).toContainText(text);
    await expect(row(page, "TYPED")).toBeVisible();
    expect(await exposed(page, ["FAKE_typed"])).toEqual([]);
  }
  expect(errors).toEqual([]);
});

test("the reason a long entry was not saved is in view, and never covers the focus", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await mountDashboard(page, dashboardFixture(), { vault: {
    entries: { web: [vaultEntry("entry-local", "local", { GREETING: "FAKE_hello" })] },
    override: ({ operation }) => (operation === "vault.import" ? systemRefusal("conflict", 409, "vault_limit") : null),
  } });
  await button(page, en("dashboard.toggleNavigation")).click();
  await openView(page, "dashboard.navVault");
  await button(page, en("vault.new")).click();
  const editor = page.locator('[data-vault-editor="new"]');
  await paste(editor.getByLabel(en("vault.dotenv.label"), { exact: true }), Array.from({ length: 14 }, (_, index) => `VARIABLE_${index}=FAKE_long`).join("\n"));
  await expect(row(page, "VARIABLE_13")).toHaveCount(1);
  const name = page.getByLabel(en("vault.name.label"), { exact: true });
  await name.fill("long");
  await name.press("Enter");
  const refusal = editor.getByRole("alert");
  await expect(refusal).toContainText(en("vault.reason.limit"));
  await expect(refusal).toBeInViewport({ ratio: 1 });
  await expect(button(page, en("vault.saveNew"))).toBeInViewport({ ratio: 1 });
  expect(await coveredByBar(page, name)).toEqual([]);
});

test("a file dropped beside the field does not leave the page while an entry is edited", async ({ page }) => {
  await openVault(page);
  const kept = () => page.evaluate(() => ["dragover", "drop"].map(type => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(["FROM_DROP=FAKE_drop"], ".env"));
    return !document.querySelector("h1")!.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
  }));
  expect(await kept()).toEqual([false, false]);
  await button(page, en("vault.new")).click();
  expect(await kept()).toEqual([true, true]);
});

/** Tabs from `first` to the bar at the end of the editor, and gives the controls it covered while they had the focus. */
async function coveredByBar(page: Page, first: Locator): Promise<string[]> {
  const covered: string[] = [];
  const last = button(page, en("common.cancel"));
  await first.focus();
  for (let step = 0; step < 100 && !await last.evaluate(element => element === document.activeElement); step += 1) {
    const found = await page.evaluate(() => {
      const focused = document.activeElement!;
      const [control, bar] = [focused, document.querySelector("[data-vault-actions]")!].map(element => element.getBoundingClientRect());
      return control!.bottom > bar!.top + 1 && !focused.closest("[data-vault-actions]") ? focused.getAttribute("aria-label") ?? focused.outerHTML.slice(0, 80) : null;
    });
    if (found) covered.push(found);
    await page.keyboard.press("Tab");
  }
  await expect(last).toBeFocused();
  return covered;
}

test("the way to the review stays in reach of a long entry and never covers the focus", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const values = Object.fromEntries(Array.from({ length: 14 }, (_, index) => [`VARIABLE_${index}`, "FAKE_long"]));
  await mountDashboard(page, dashboardFixture(), { vault: { entries: { web: [vaultEntry("entry-long", "long", values)] } } });
  await button(page, en("dashboard.toggleNavigation")).click();
  await openView(page, "dashboard.navVault");
  await openEntry(page, "entry-long");
  await button(page, en("vault.edit")).click();
  await expect(button(page, en("vault.review.open"))).toBeInViewport();
  expect(await coveredByBar(page, page.getByLabel(en("vault.name.label"), { exact: true }))).toEqual([]);
});

test("the history names who changed what, and says that reads are not recorded", async ({ page }) => {
  const at = "2026-01-02T08:00:00.000Z";
  const { errors } = await openVault(page, { vault: { events: { web: [
    { at, operation: "vault.update", actor: { kind: "account", accountId: "agent-ci" }, entryId: "entry-ci" },
    { at, operation: "vault.recover_key", actor: { kind: "operator" }, entryId: null },
    { at, operation: "vault.import", actor: { kind: "installation" }, entryId: "entry-gone" },
    { at, operation: "approve", actor: { kind: "account", accountId: "former-owner" }, entryId: null },
  ] } } });
  await page.getByRole("tab", { name: en("vault.history.title"), exact: true }).click();
  const events = page.locator("[data-vault-history]").getByRole("listitem");
  await expect(events).toHaveCount(4);
  await expect(events.nth(0)).toContainText(`${en("vault.history.update")}: ci`);
  await expect(events.nth(0)).toContainText("agent-ci");
  await expect(events.nth(1)).toContainText(en("vault.history.recover"));
  await expect(events.nth(1)).toContainText(en("vault.history.operator"));
  await expect(events.nth(2)).toContainText("entry-gone");
  await expect(events.nth(3)).toContainText(en("vault.history.former", { operation: "approve" }));
  await expect(page.locator("[data-vault-history]")).toContainText(en("vault.history.note"));
  expect(errors).toEqual([]);
});

test("a vault of another key leads to the recovery, which opens it and gives its three counts", async ({ page }) => {
  const { sent, errors } = await openVault(page, { vault: { key: "other", recovery: { recovered: 2, current: 1, unreadable: 0 } } });
  await expect(page.getByText(en("vault.unreadable.recover"))).toBeVisible();
  await button(page, en("vault.recovery.run")).click();
  const counts = page.locator("[data-vault-recovered]");
  await expect(counts).toContainText(en("vault.recovery.done"));
  await expect(counts.locator("dd")).toHaveText(["2", "1", "0"]);
  await expect(page.locator("[data-vault-open]")).toHaveCount(2);
  expect(sent("vault.recover_key").map(call => [call.body, call.idempotencyKey !== null])).toEqual([[{}, true]]);
  expect(errors).toEqual([]);
});

test("an account whose login is too old is sent to sign in again before the recovery", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: "?view=vault", installationPermissions: ["vault:recover"] });
  await button(page, en("vault.recovery.title")).click();
  await button(page, en("vault.recovery.run")).click();
  const recovery = page.locator("[data-vault-recovery]");
  await expect(recovery).toContainText(en("accountAdmin.error.loginStale"));
  await expect(button(recovery, en("accountAdmin.reauthenticate"))).toBeVisible();
  await expect(page.locator("[data-vault-recovered]")).toHaveCount(0);
  await button(recovery, en("accountAdmin.reauthenticate")).click();
  await expect(page.locator("[data-vault-view]")).toHaveCount(0);
  expect(fixture.vault.calls.filter(({ operation }) => operation === "vault.recover_key")).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test("without a key the view says how to make one, and opens once there is one", async ({ page }) => {
  const { vault, errors } = await openVault(page, { vault: { key: "missing" } });
  const setup = page.locator("[data-vault-setup]");
  await expect(setup).toContainText("WORKTREE_CONTROL_DEV_VAULT_KEY_FILE");
  await expect(page.locator("[data-vault-new]")).toHaveCount(0);
  await button(setup, en("vault.setup.copyCommand")).click();
  expect((await copied(page))[0]).toContain("set -C");
  await page.setViewportSize({ width: 320, height: 720 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  vault.key = "current";
  await button(setup, en("viewState.retry")).click();
  await expect(page.locator("[data-vault-open]")).toHaveCount(2);
  expect(errors).toEqual([]);
});

test("an archived project's vault can be read and not changed", async ({ page }) => {
  await openVault(page, { status: "archived" });
  await expect(page.getByText(en("vault.archived"))).toBeVisible();
  await expect(page.locator("[data-vault-new]")).toHaveCount(0);
  await openEntry(page);
  await expect(page.locator("[data-vault-edit]")).toHaveCount(0);
  await expect(button(page, en("vault.showAll"))).toBeEnabled();
});

test("at the limit of entries there is no new one, and the view says why", async ({ page }) => {
  await openVault(page, { entries: Array.from({ length: VAULT_MAX_ENTRIES }, (_, index) => vaultEntry(`entry-${index}`, `env-${index}`, {})) });
  await expect(page.locator("[data-vault-new]")).toBeDisabled();
  await expect(page.getByText(en("vault.limitReached", { limit: VAULT_MAX_ENTRIES }))).toBeVisible();
  await openEntry(page, "entry-0");
  await expect(page.locator("[data-vault-entry]")).toContainText(en("vault.entry.emptyHint"));
});

test("a refused read says why and keeps nothing on the page", async ({ page }) => {
  await openVault(page, { vault: { override: ({ operation }) => (operation === "vault.read" ? systemRefusal("not_found", 404, "vault_entry_not_found", null) : null) } });
  await openEntry(page);
  await button(page, en("vault.showAll")).click();
  await expect(page.locator("[data-vault-entry]").getByRole("alert")).toContainText(en("vault.reason.entryNotFound"));
  await expect(page.locator("[data-secret-value]")).toHaveCount(0);
});

test("asks before a draft is lost to another entry, view, tab or step back", async ({ page }) => {
  const { errors } = await openVault(page);
  await openEntry(page);
  await button(page, en("vault.edit")).click();
  const editor = page.locator("[data-vault-editor]");
  // Nothing changed: leaving asks nothing.
  await openEntry(page, "entry-ci");
  await openEntry(page);
  await button(page, en("vault.edit")).click();
  await editor.getByLabel(en("vault.name.label"), { exact: true }).fill("renamed");
  const dialog = page.getByRole("alertdialog", { name: en("shell.unsaved.title") });
  const stay = async (by: "button" | "Escape" = "button") => {
    await expect(dialog).toBeVisible();
    if (by === "Escape") await page.keyboard.press("Escape");
    else await button(dialog, en("common.cancel")).click();
    await expect(dialog).toHaveCount(0);
    await expect(editor.getByLabel(en("vault.name.label"), { exact: true })).toHaveValue("renamed");
  };
  // The question gives the focus back to what asked it.
  for (const by of ["button", "Escape"] as const) {
    await page.locator('[data-vault-open="entry-ci"]').press("Enter");
    await stay(by);
    await expect(page.locator('[data-vault-open="entry-ci"]')).toBeFocused();
  }
  await page.getByRole("tab", { name: en("vault.history.title"), exact: true }).click();
  await stay();
  await openView(page, "layout.system");
  await stay();
  await page.goBack();
  await stay();
  await expect(page).toHaveURL(/view=vault/);

  await openView(page, "layout.system");
  await button(dialog, en("shell.unsaved.discard")).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(en("layout.system"));
  // The draft is gone, so the way back is free.
  await page.goBack();
  await expect(page.locator("[data-vault-open]")).toHaveCount(2);
  await expect(dialog).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const locale of ["en", "pl"] as const) {
  test(`fits a narrow screen, gives every control a name and can be left by keyboard (${locale})`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.addInitScript(([key, value]) => localStorage.setItem(key!, value!), [storageKey("locale"), locale]);
    const t = (key: TranslationKey, values?: Values) => translate(locale, key, values);
    const { vault } = await mountDashboard(page, dashboardFixture(), { vault: { entries: { web: seeded() } } });
    await button(page, t("dashboard.toggleNavigation")).click();
    await mainNavigation(page, locale).getByRole("button", { name: t("dashboard.navVault"), exact: true }).click();
    const view = page.locator("[data-vault-view]");
    const sound = async () => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
      // No axe in this repository: the same rules for names, labels, references and IDs, on this view.
      expect(await view.evaluate(root => {
        const wrong: string[] = [];
        const ids = [...document.querySelectorAll("[id]")].map(({ id }) => id);
        for (const id of ids) if (ids.indexOf(id) !== ids.lastIndexOf(id)) wrong.push(`duplicate id ${id}`);
        const controls = "button, input:not([type=file]), textarea, [role=checkbox], [role=combobox], [role=menuitem], [role=tab]";
        const places = [root, ...document.querySelectorAll("[role=menu], [role=dialog], [role=alertdialog]")];
        for (const element of places.flatMap(place => [...place.querySelectorAll<HTMLElement>(`${controls}, [aria-labelledby]`)])) {
          const labels = (element as HTMLInputElement).labels;
          const labelled = element.getAttribute("aria-labelledby")?.split(/\s+/).map(id => { const target = document.getElementById(id); return target?.getAttribute("aria-label") ?? target?.textContent ?? ""; }).join(" ");
          const name = labelled ?? element.getAttribute("aria-label") ?? (labels?.length ? labels[0]!.textContent : element.textContent);
          if (!name?.trim()) wrong.push(`unnamed ${element.outerHTML.slice(0, 120)}`);
          for (const attribute of ["aria-describedby", "aria-labelledby"]) {
            for (const id of (element.getAttribute(attribute) ?? "").split(/\s+/).filter(Boolean)) if (!document.getElementById(id)) wrong.push(`${attribute} without target on ${element.outerHTML.slice(0, 120)}`);
          }
        }
        return wrong;
      })).toEqual([]);
    };
    await sound();
    await openEntry(page);
    // The entry stands in place of the list, and takes the focus.
    await expect(page.locator("[data-vault-entries]")).toBeHidden();
    await expect(page.getByRole("heading", { name: "local", exact: true })).toBeFocused();
    await button(page, t("vault.showAll")).click();
    await expect(page.locator("[data-secret-value]")).toHaveCount(4);
    await sound();
    await button(page, t("vault.edit")).click();
    await button(page, t("vault.addVariable")).click();
    await page.keyboard.type("1INVALID");
    await sound();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("NEW_FLAG");
    await button(page, t("vault.review.open")).click();
    await expect(page.locator("[data-vault-review]")).toBeVisible();
    await sound();
    Object.assign(vault.entries.web![0]!, { revision: 4 });
    vault.entries.web![0]!.values.THEIRS = "FAKE_theirs";
    await button(page, t("vault.review.save")).click();
    await expect(page.locator("[data-vault-conflict]")).toBeVisible();
    await sound();
    await button(page, t("vault.conflict.discard")).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await sound();
    await button(page.getByRole("alertdialog"), t("shell.unsaved.discard")).click();
    await button(page, t("vault.more", { entry: "local" })).click();
    await expect(page.getByRole("menu")).toBeVisible();
    await sound();
    await page.getByRole("menuitem", { name: t("vault.compare"), exact: true }).click();
    await expect(page.locator("[data-vault-compare-result]")).toBeVisible();
    await sound();
    await button(page, t("vault.compare.back", { entry: "local" })).click();
    await page.getByRole("tab", { name: t("vault.history.title"), exact: true }).click();
    await expect(page.locator("[data-vault-history]")).toBeVisible();
    await sound();
    await page.getByRole("tab", { name: t("vault.entries"), exact: true }).click();
    await button(page, t("vault.back")).click();
    await expect(page.locator('[data-vault-open="entry-local"]')).toBeFocused();
    await button(page, t("vault.new")).click();
    await sound();
    await button(page, t("common.cancel")).click();
    await button(page, t("vault.recovery.title")).click();
    await expect(button(page, t("vault.recovery.run"))).toBeVisible();
    await sound();
  });
}

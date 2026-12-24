import { expect, test, type Locator, type Page } from "@playwright/test";
import { translate, type TranslationKey } from "../../src/i18n/messages";
import {
  dashboardFixture, fixtureClaimId, FIXTURE_INSTALLATION_TOKEN, isClaimOperation, isConfigurationMutation, isRuntimeMutation, mountDashboard, mutationRefusal,
  storedLiterals, type FixtureConfiguration, type FixtureDashboard, type FixtureOperationCall, type FixtureRegistry, type FixtureSnapshot,
} from "./dashboard-fixture";

// Configuration, profiles and presets on the installation dashboard (D3-6). The aggregate carries no configuration:
// each registration's structure comes from `config.read`, its presets from `test_preset.list`, and literal values only
// from an explicit values read in the dialog that shows them. Every write is one of the twelve configuration
// mutations on `/api/operations/<id>` with its own idempotency key; none restarts anything. All data is synthetic.

const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
/** The runner's idempotency key grammar. */
const KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const settle = (ms = 400) => new Promise(resolve => setTimeout(resolve, ms));
const card = (page: Page, id = "web") => page.locator(`[data-project-id="${id}"]`);
const environmentDialog = (page: Page) => page.getByRole("dialog", { name: en("environment.title") });
const tlsDialog = (page: Page) => page.getByRole("dialog", { name: en("tls.title") });
const valueField = (dialog: Locator, name: string) => dialog.locator(`[data-environment-value="${name}"] input`);
const calls = (configuration: FixtureConfiguration, operation: string) => configuration.calls.filter(call => call.operation === operation);
const answered = (configuration: FixtureConfiguration, operation: string) => configuration.answered.filter(call => call.operation === operation);
const writes = (configuration: FixtureConfiguration) => configuration.calls.filter(call => isConfigurationMutation(call.operation));
const writeBodies = (configuration: FixtureConfiguration) => writes(configuration).map(call => [call.operation, call.body]);
const lifecycleCalls = (operations: FixtureOperationCall[]) => operations.filter(call => isClaimOperation(call.operation) || isRuntimeMutation(call.operation));
const OTHER_CLAIM = { relation: "other" as const, claimId: fixtureClaimId(7), worktreePath: "/fixture/web", expiresAt: "2099-01-01T12:15:00.000Z" };

// Synthetic literals, distinctive enough that any copy of one on the page or in tab storage is found.
const API_URL = "https://synthetic.invalid/fixture-api-2b9d";
const FLAG_ON = "fixture-flag-on-5c1e";
const FLAG_OFF = "fixture-flag-off-5c1e";
const STAGING_LITERAL = "fixture-staging-literal-81af";

/** The default fixture with two development profiles: `default` (active) and `staging`, with set, empty and unset names. */
function profilesFixture(): FixtureDashboard {
  const data = dashboardFixture();
  data.projects[0]!.project.environmentProfiles = [
    { name: "default", environment: { API_URL, EMPTY_ONE: "", FEATURE_FLAG: FLAG_ON, UNSET_ONE: null } },
    { name: "staging", environment: { STAGING_ONLY: STAGING_LITERAL } },
  ];
  return data;
}

/** A parentless, stopped registration of its own repository, from the default fixture's template. */
function registration(id: string, port: number): FixtureSnapshot {
  const snapshot = dashboardFixture().projects[0]!;
  const path = `/fixture/${id}`;
  snapshot.project = { ...snapshot.project, id, name: `Fixture ${id}`, repositoryPath: path, port, selectedWorktreePath: path };
  snapshot.worktrees = snapshot.worktrees.map(worktree => ({ ...worktree, path }));
  snapshot.testPresets = snapshot.testPresets.map(presets => ({ ...presets, worktreePath: path }));
  return snapshot;
}

/** Everything the page holds that a literal could hide in: the document, every field's value and both tab storages. */
async function exposed(page: Page, literals: readonly string[]): Promise<string[]> {
  const text = await page.evaluate(() => {
    const fields = [...document.querySelectorAll("input, textarea")].map(field => (field as HTMLInputElement).value);
    const storage = [sessionStorage, localStorage].flatMap(store => Object.keys(store).map(key => `${key}=${store.getItem(key)}`));
    return [document.documentElement.outerHTML, ...fields, ...storage].join("\n");
  });
  return literals.filter(literal => text.includes(literal));
}

/** Opens the card's project settings once, then one of its configuration dialogs, which waits for `config.read`. */
async function openSettings(page: Page, trigger: TranslationKey, id = "web") {
  const details = card(page, id).locator("details").filter({ has: page.locator("summary", { hasText: en("worktreeLayout.projectSettings") }) });
  if (await details.count() > 0 && (await details.first().getAttribute("open")) === null) {
    await details.first().locator("summary").click();
  }
  const button = card(page, id).getByRole("button", { name: en(trigger), exact: true });
  await expect(button).toBeEnabled();
  await button.click();
}

async function chooseProfile(page: Page, dialog: Locator, name: string) {
  await dialog.getByRole("combobox", { name: en("environment.profile"), exact: true }).click();
  await page.getByRole("option", { name: new RegExp(`^${name}( · |$)`) }).click();
}

/** Every write carried one key in the runner's grammar, the bearer and a binding; every read carried no key. */
function expectTransport(configuration: FixtureConfiguration) {
  for (const call of configuration.calls) {
    expect([call.method, call.authorization, call.productToken, call.cookie]).toEqual(["POST", `Bearer ${FIXTURE_INSTALLATION_TOKEN}`, null, null]);
    expect(call.coordination).not.toBeNull();
    if (isConfigurationMutation(call.operation)) expect(call.idempotencyKey).toMatch(KEY);
    else expect(call.idempotencyKey).toBeNull();
  }
}

test("the bootstrap reads each registration's structure two at a time and discovers presets only after the cards show", async ({ page }) => {
  const data = dashboardFixture();
  data.projects = ["alpha", "beta", "gamma", "delta"].map((id, index) => registration(id, 3001 + index));
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { configuration, errors } = await mountDashboard(page, data, {
    // Holds every structure read after the fixture recorded it, so the page's own limit shows in the store.
    operationApi: async (_request, operation) => { if (operation === "config.read") await gate; return null; },
  });
  await expect.poll(() => calls(configuration, "config.read").length).toBeGreaterThanOrEqual(1);
  await settle();
  // `config.read` is a large request: at most two are ever in flight, the cards wait for them and nothing is discovered yet.
  expect(calls(configuration, "config.read").length).toBeLessThanOrEqual(2);
  expect(calls(configuration, "test_preset.list")).toEqual([]);
  await expect(page.locator("[data-project-id]")).toHaveCount(0);

  release();
  await expect(page.locator("[data-project-id]").first()).toBeVisible();
  await expect.poll(() => calls(configuration, "test_preset.list").length).toBe(8);
  const structure = calls(configuration, "config.read").slice(0, 4);
  expect(structure.map(call => (call.body as { registrationId: string }).registrationId).sort()).toEqual(["alpha", "beta", "delta", "gamma"]);
  expect(configuration.peak.get("config.read")).toBeLessThanOrEqual(2);
  // Discovery follows every structure read of the bootstrap.
  const lastStructure = configuration.calls.indexOf(structure.at(-1)!);
  const firstDiscovery = configuration.calls.indexOf(calls(configuration, "test_preset.list")[0]!);
  expect(firstDiscovery).toBeGreaterThan(lastStructure);
  // Only the two structure reads: no literal value was read and nothing was written.
  expect([...new Set(configuration.calls.map(call => call.operation))].sort()).toEqual(["config.read", "test_preset.list"]);
  expectTransport(configuration);
  expect(errors).toEqual([]);
});

test("values are read only on request, only changed names are written, and no literal outlives the dialog", async ({ page }) => {
  const data = profilesFixture();
  const snapshot = data.projects[0]!;
  const { configuration, operations, errors } = await mountDashboard(page, data);
  await expect(card(page)).toBeVisible();
  await openSettings(page, "environment.settings");
  const dialog = environmentDialog(page);
  await expect(dialog).toBeVisible();
  // The dialog shows names from the structure read; no literal reached the page.
  await expect(dialog.getByLabel(en("environment.variables"), { exact: true })).toHaveValue("API_URL\nEMPTY_ONE\nFEATURE_FLAG\nUNSET_ONE");
  expect(await exposed(page, storedLiterals(snapshot))).toEqual([]);
  expect(calls(configuration, "profile.values_read")).toEqual([]);

  await dialog.getByRole("button", { name: en("environment.showValues"), exact: true }).click();
  await expect(valueField(dialog, "FEATURE_FLAG")).toHaveValue(FLAG_ON);
  expect(calls(configuration, "profile.values_read").map(call => call.body)).toEqual([{ registrationId: "web", name: "default" }]);
  await expect(valueField(dialog, "API_URL")).toHaveValue(API_URL);
  // An empty string is a literal; a name without one says so.
  await expect(valueField(dialog, "EMPTY_ONE")).toHaveValue("");
  await expect(valueField(dialog, "EMPTY_ONE")).toHaveAttribute("placeholder", en("environment.emptyValue"));
  await expect(valueField(dialog, "UNSET_ONE")).toHaveAttribute("placeholder", en("environment.noValue"));
  // Another profile's literals were never read.
  expect(await exposed(page, [STAGING_LITERAL])).toEqual([]);

  // One literal changes, one is removed explicitly, and a name without one gets the empty string by an edit that
  // leaves its field empty; the unchanged names, the untouched empty string included, are not sent.
  await valueField(dialog, "FEATURE_FLAG").fill(FLAG_OFF);
  await valueField(dialog, "UNSET_ONE").fill("x");
  await valueField(dialog, "UNSET_ONE").fill("");
  await dialog.getByRole("button", { name: en("environment.unsetValue", { variable: "API_URL" }), exact: true }).click();
  await expect(valueField(dialog, "API_URL")).toHaveAttribute("placeholder", en("environment.valueUnsetPending"));
  await dialog.getByRole("button", { name: en("environment.saveValues"), exact: true }).click();
  await expect.poll(() => writeBodies(configuration)).toEqual([
    ["profile.values_set", { registrationId: "web", expectedMappingVersion: 1, name: "default", values: { API_URL: null, FEATURE_FLAG: FLAG_OFF, UNSET_ONE: "" } }],
  ]);
  await expect.poll(() => snapshot.project.environmentProfiles[0]!.environment).toEqual({ API_URL: null, EMPTY_ONE: "", FEATURE_FLAG: FLAG_OFF, UNSET_ONE: "" });
  expect(configuration.revision("web")).toBe(2);
  await expect(valueField(dialog, "FEATURE_FLAG")).toHaveValue(FLAG_OFF);

  // Closed: the literals are gone from the page and the tab, and a reopened dialog shows none until asked again.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(await exposed(page, [API_URL, FLAG_ON, FLAG_OFF, STAGING_LITERAL])).toEqual([]);
  await openSettings(page, "environment.settings");
  await expect(dialog.getByRole("button", { name: en("environment.showValues"), exact: true })).toBeVisible();
  await expect(dialog.locator("[data-environment-value]")).toHaveCount(0);
  expect(await exposed(page, [FLAG_OFF])).toEqual([]);
  expect(calls(configuration, "profile.values_read")).toHaveLength(1);

  // Values went only to the values read and write; nothing restarted.
  expect(configuration.calls.filter(call => JSON.stringify(call.body).includes(FLAG_OFF)).map(call => call.operation)).toEqual(["profile.values_set"]);
  expect(lifecycleCalls(operations)).toEqual([]);
  expectTransport(configuration);
  expect(errors).toEqual([]);
});

test("names, activation and deletion are structure writes that keep values and protect the default and active profiles", async ({ page }) => {
  const data = profilesFixture();
  const snapshot = data.projects[0]!;
  const { configuration, operations, errors } = await mountDashboard(page, data);
  await expect(card(page)).toBeVisible();
  await openSettings(page, "environment.settings");
  const dialog = environmentDialog(page);
  const names = dialog.getByLabel(en("environment.variables"), { exact: true });
  const button = (key: TranslationKey) => dialog.getByRole("button", { name: en(key), exact: true });
  // The default profile is active: neither may be deleted, and it is active already.
  await expect(button("environment.delete")).toHaveCount(0);
  await expect(button("environment.activate")).toHaveCount(0);

  // Names alone: a kept name keeps its literal, a removed one loses it, a new one has none.
  await names.fill("API_URL\nNEW_NAME\nFEATURE_FLAG");
  await button("environment.saveNames").click();
  await expect.poll(() => writeBodies(configuration)).toEqual([
    ["profile.structure_save", { registrationId: "web", expectedMappingVersion: 1, name: "default", variableNames: ["API_URL", "NEW_NAME", "FEATURE_FLAG"], expectedRevision: 1 }],
  ]);
  await expect.poll(() => snapshot.project.environmentProfiles.find(profile => profile.name === "default")!.environment)
    .toEqual({ API_URL, NEW_NAME: null, FEATURE_FLAG: FLAG_ON });
  await expect(button("environment.saveNames")).toBeDisabled();

  // Another saved profile may be deleted and activated; activation carries the revision the dialog shows, as names do.
  await chooseProfile(page, dialog, "staging");
  await expect(names).toHaveValue("STAGING_ONLY");
  await expect(button("environment.delete")).toBeVisible();
  await button("environment.activate").click();
  await expect.poll(() => writeBodies(configuration).at(-1)).toEqual(["profile.select", { registrationId: "web", expectedMappingVersion: 1, name: "staging", expectedRevision: 2 }]);
  await expect.poll(() => snapshot.project.selectedEnvironmentProfile).toBe("staging");
  // Now staging is active and default is the default: neither is offered for deletion.
  await expect(button("environment.delete")).toHaveCount(0);
  await expect(button("environment.activate")).toHaveCount(0);
  await chooseProfile(page, dialog, "default");
  await expect(button("environment.delete")).toHaveCount(0);
  await expect(button("environment.activate")).toBeVisible();

  // A new profile is a structure save of its name; deleting it is confirmed and removes only it.
  await dialog.getByLabel(en("environment.profileName"), { exact: true }).fill("qa");
  await names.fill("QA_ONLY");
  await button("environment.saveNames").click();
  await expect.poll(() => writeBodies(configuration).at(-1)).toEqual(["profile.structure_save", { registrationId: "web", expectedMappingVersion: 1, name: "qa", variableNames: ["QA_ONLY"], expectedRevision: 3 }]);
  await chooseProfile(page, dialog, "qa");
  const confirmation = page.getByRole("alertdialog", { name: en("environment.deleteConfirm", { profile: "qa" }), exact: true });
  await button("environment.delete").click();
  await confirmation.getByRole("button", { name: en("common.cancel"), exact: true }).click();
  await expect(confirmation).toBeHidden();
  await expect(button("environment.delete")).toBeFocused();
  expect(calls(configuration, "profile.delete")).toEqual([]);
  await button("environment.delete").click();
  await confirmation.getByRole("button", { name: en("environment.delete"), exact: true }).click();
  await expect.poll(() => writeBodies(configuration).at(-1)).toEqual(["profile.delete", { registrationId: "web", expectedMappingVersion: 1, name: "qa" }]);
  await expect.poll(() => snapshot.project.environmentProfiles.map(profile => profile.name)).toEqual(["default", "staging"]);
  // The deleted profile's button is gone; the focus moves to the profile shown instead.
  await expect(dialog.getByRole("combobox", { name: en("environment.profile"), exact: true })).toBeFocused();

  // No write carried a literal and none read one; each write had its own key; nothing restarted or started.
  expect(calls(configuration, "profile.values_read")).toEqual([]);
  expect(configuration.calls.some(call => [API_URL, FLAG_ON, STAGING_LITERAL].some(literal => JSON.stringify(call.body).includes(literal)))).toBe(false);
  expect(new Set(writes(configuration).map(call => call.idempotencyKey)).size).toBe(writes(configuration).length);
  expect(await exposed(page, storedLiterals(snapshot))).toEqual([]);
  expect(lifecycleCalls(operations)).toEqual([]);
  expectTransport(configuration);
  expect(errors).toEqual([]);
});

test("a running server blocks the active profile, activation and HTTPS before the controller is asked", async ({ page }) => {
  const data = profilesFixture();
  const snapshot = data.projects[0]!;
  snapshot.runtime = { ...snapshot.runtime, phase: "running", worktreePath: "/fixture/web", startedAt: "2026-01-01T12:00:00.000Z" };
  const { configuration, operations, errors } = await mountDashboard(page, data);
  await expect(card(page)).toBeVisible();
  await openSettings(page, "environment.settings");
  const dialog = environmentDialog(page);
  const button = (key: TranslationKey) => dialog.getByRole("button", { name: en(key), exact: true });
  // Editing the active profile: saving waits for a stopped server, and the dialog says so.
  await dialog.getByLabel(en("environment.variables"), { exact: true }).fill("API_URL");
  await expect(dialog.getByText(en("environment.restartHint"), { exact: true })).toBeVisible();
  await expect(button("environment.saveNames")).toBeDisabled();
  // Another profile may be edited, but not activated while the server runs.
  await chooseProfile(page, dialog, "staging");
  await expect(button("environment.activate")).toBeDisabled();
  await expect(dialog.getByText(en("environment.stopBeforeActivate"), { exact: true })).toBeVisible();
  await dialog.getByLabel(en("environment.variables"), { exact: true }).fill("STAGING_ONLY\nSTAGING_EXTRA");
  await button("environment.saveNames").click();
  await expect.poll(() => writeBodies(configuration)).toEqual([
    ["profile.structure_save", { registrationId: "web", expectedMappingVersion: 1, name: "staging", variableNames: ["STAGING_ONLY", "STAGING_EXTRA"], expectedRevision: 1 }],
  ]);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // HTTPS cannot be saved while the server runs.
  await openSettings(page, "tls.settings");
  await expect(tlsDialog(page).getByText(en("tls.stopBeforeSave"), { exact: true })).toBeVisible();
  await expect(tlsDialog(page).getByRole("button", { name: en("common.save"), exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  expect(writes(configuration)).toHaveLength(1);
  expect(lifecycleCalls(operations)).toEqual([]);
  expect(errors).toEqual([]);
});

const REFUSALS: Array<[string, (data: FixtureDashboard, registry: FixtureRegistry) => void, TranslationKey]> = [
  ["a server started elsewhere", data => {
    data.projects[0]!.runtime = { ...data.projects[0]!.runtime, phase: "running", worktreePath: "/fixture/web", startedAt: "2026-01-01T12:00:00.000Z" };
  }, "configuration.reason.runtimeActive"],
  ["another session's claim", (_data, registry) => { registry.claims = { web: OTHER_CLAIM }; }, "registration.reason.claimHeld"],
  ["the pinned worktree no longer being available", (_data, registry) => {
    registry.claims = { web: { relation: "own", claimId: fixtureClaimId(8), worktreePath: "/fixture/web-alt", expiresAt: "2099-01-01T12:15:00.000Z" } };
  }, "registration.reason.worktreeUnavailable"],
  ["a remapped registration", (_data, registry) => { registry.mappingVersions = { web: 2 }; }, "projectManage.reason.mappingConflict"],
];
for (const [label, change, reason] of REFUSALS) {
  test(`a names write refused for ${label} shows fixed text in the dialog and reads the configuration again`, async ({ page }) => {
    const data = profilesFixture();
    const registry: FixtureRegistry = {};
    const { configuration, operations, errors } = await mountDashboard(page, data, { registry });
    await expect(card(page)).toBeVisible();
    await openSettings(page, "environment.settings");
    const dialog = environmentDialog(page);
    await expect.poll(() => calls(configuration, "test_preset.list").length).toBe(2);
    // The controller's state changes behind the page's back; the page still decides on what it read.
    change(data, registry);
    const reads = calls(configuration, "config.read").length;
    await dialog.getByLabel(en("environment.variables"), { exact: true }).fill("API_URL");
    await dialog.getByRole("button", { name: en("environment.saveNames"), exact: true }).click();
    const failure = dialog.locator("[data-dialog-failure]");
    await expect(failure).toContainText(`${en("projectManage.failure.conflict")} ${en(reason)}`);
    // A conflict reads the current state again; the dialog stays open and nothing changed in the store.
    await expect.poll(() => calls(configuration, "config.read").length).toBeGreaterThan(reads);
    await expect(dialog).toBeVisible();
    expect(configuration.revision("web")).toBe(1);
    expect(configuration.committed.size).toBe(0);
    expect(lifecycleCalls(operations)).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("an activation decided on an outdated configuration is refused, and a reload decides on the current one", async ({ page }) => {
  const data = profilesFixture();
  const { configuration, errors } = await mountDashboard(page, data);
  await expect(card(page)).toBeVisible();
  await openSettings(page, "environment.settings");
  const dialog = environmentDialog(page);
  await chooseProfile(page, dialog, "staging");
  // Another client changes the configuration meanwhile.
  configuration.touch("web");
  await dialog.getByRole("button", { name: en("environment.activate"), exact: true }).click();
  await expect(dialog.locator("[data-dialog-failure]")).toContainText(`${en("projectManage.failure.conflict")} ${en("configuration.reason.revisionConflict")}`);
  expect(writeBodies(configuration)).toEqual([["profile.select", { registrationId: "web", expectedMappingVersion: 1, name: "staging", expectedRevision: 1 }]]);
  // The refresh shows the dialog's state is past; reloading it decides again on the current revision.
  const changed = dialog.locator("[data-configuration-changed]");
  await expect(changed).toContainText(en("environment.changedElsewhere"));
  await changed.getByRole("button", { name: en("environment.reload"), exact: true }).click();
  await expect(changed).toHaveCount(0);
  // The profile the user was deciding on stays chosen.
  await expect(dialog.getByRole("combobox", { name: en("environment.profile"), exact: true })).toHaveText("staging");
  await dialog.getByRole("button", { name: en("environment.activate"), exact: true }).click();
  await expect.poll(() => writeBodies(configuration).at(-1)).toEqual(["profile.select", { registrationId: "web", expectedMappingVersion: 1, name: "staging", expectedRevision: 2 }]);
  await expect.poll(() => data.projects[0]!.project.selectedEnvironmentProfile).toBe("staging");
  // The two attempts were two intents with two keys.
  expect(new Set(writes(configuration).map(call => call.idempotencyKey)).size).toBe(2);
  expect(errors).toEqual([]);
});

test("a names save carries the revision shown, so an unseen change elsewhere is refused, stays known across reopening and is reloaded, never overwritten", async ({ page }) => {
  const data = profilesFixture();
  const snapshot = data.projects[0]!;
  const stored = () => snapshot.project.environmentProfiles.find(profile => profile.name === "default")!.environment;
  // The first structure answer (revision 1), replayed later as an answer older than the revision the refusal proved.
  let firstStructure: unknown = null;
  page.on("response", response => {
    if (firstStructure !== null || !response.ok() || new URL(response.url()).pathname !== "/api/operations/config.read") return;
    void response.json().then(json => { firstStructure ??= json; }, () => undefined);
  });
  let structureAnswer: "store" | "unavailable" | "older" = "store";
  const { configuration, operations, errors } = await mountDashboard(page, data, {
    operationApi: (_request, operation) => {
      if (operation !== "config.read" || structureAnswer === "store") return null;
      return structureAnswer === "unavailable"
        ? mutationRefusal("unavailable", 503, "temporarily_unavailable", "retry", null)
        : { status: 200, json: structuredClone(firstStructure) };
    },
  });
  await expect(card(page)).toBeVisible();
  await expect.poll(() => calls(configuration, "test_preset.list").length).toBe(2);
  await expect.poll(() => firstStructure).not.toBeNull();
  await openSettings(page, "environment.settings");
  const dialog = environmentDialog(page);
  const names = dialog.getByLabel(en("environment.variables"), { exact: true });
  const button = (key: TranslationKey) => dialog.getByRole("button", { name: en(key), exact: true });
  const changed = dialog.locator("[data-configuration-changed]");
  const reload = changed.getByRole("button", { name: en("environment.reload"), exact: true });
  const failure = dialog.locator("[data-dialog-failure]");

  // Another client adds a name. No event or read tells the page, and the refresh a refusal asks for fails too.
  snapshot.project.environmentProfiles[0]!.environment.ADDED_ELSEWHERE = null;
  configuration.touch("web");
  structureAnswer = "unavailable";
  await expect(changed).toHaveCount(0);
  await names.fill("API_URL\nNEW_NAME");
  await button("environment.saveNames").click();
  await expect(failure).toContainText(`${en("projectManage.failure.conflict")} ${en("configuration.reason.revisionConflict")}`);
  expect(writeBodies(configuration)).toEqual([
    ["profile.structure_save", { registrationId: "web", expectedMappingVersion: 1, name: "default", variableNames: ["API_URL", "NEW_NAME"], expectedRevision: 1 }],
  ]);
  // Nothing was stored: the name added elsewhere and every literal remain.
  expect(stored()).toEqual({ API_URL, EMPTY_ONE: "", FEATURE_FLAG: FLAG_ON, UNSET_ONE: null, ADDED_ELSEWHERE: null });
  // The refusal alone shows the dialog is past, and nothing is resent.
  await expect(changed).toContainText(en("environment.changedElsewhere"));
  await expect(button("environment.saveNames")).toBeDisabled();

  // Reopened from the card's structure of revision 1, the dialog still knows it is past: names, deletion and activation wait.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await openSettings(page, "environment.settings");
  await expect(names).toHaveValue("API_URL\nEMPTY_ONE\nFEATURE_FLAG\nUNSET_ONE");
  await expect(changed).toContainText(en("environment.changedElsewhere"));
  await names.fill("API_URL\nNEW_NAME");
  await expect(button("environment.saveNames")).toBeDisabled();
  await chooseProfile(page, dialog, "staging");
  await expect(button("environment.delete")).toBeDisabled();
  await expect(button("environment.activate")).toBeDisabled();
  // A reload answered with the structure of revision 1 is refused as stale and enables nothing.
  structureAnswer = "older";
  await reload.click();
  await expect(failure).toContainText(en("configuration.stale"));
  await expect(changed).toBeVisible();
  await expect(button("environment.delete")).toBeDisabled();
  await expect(button("environment.activate")).toBeDisabled();

  // A current read starts over; the next save carries its revision and keeps the name added elsewhere.
  structureAnswer = "store";
  await reload.click();
  await expect(changed).toHaveCount(0);
  await expect(names).toHaveValue("STAGING_ONLY");
  await chooseProfile(page, dialog, "default");
  await expect(names).toHaveValue("ADDED_ELSEWHERE\nAPI_URL\nEMPTY_ONE\nFEATURE_FLAG\nUNSET_ONE");
  await names.fill("ADDED_ELSEWHERE\nAPI_URL\nNEW_NAME");
  await button("environment.saveNames").click();
  await expect.poll(() => writeBodies(configuration).at(-1)).toEqual([
    "profile.structure_save", { registrationId: "web", expectedMappingVersion: 1, name: "default", variableNames: ["ADDED_ELSEWHERE", "API_URL", "NEW_NAME"], expectedRevision: 2 },
  ]);
  await expect.poll(stored).toEqual({ ADDED_ELSEWHERE: null, API_URL, NEW_NAME: null });
  expect(writes(configuration)).toHaveLength(2);
  expect(new Set(writes(configuration).map(call => call.idempotencyKey)).size).toBe(2);
  expect(calls(configuration, "profile.values_read")).toEqual([]);
  expect(await exposed(page, storedLiterals(snapshot))).toEqual([]);
  expect(lifecycleCalls(operations)).toEqual([]);
  expectTransport(configuration);
  expect(errors).toEqual([]);
});

test("a reload sets an unsaved draft aside, shows it against the current names and gives it back", async ({ page }) => {
  const data = profilesFixture();
  const snapshot = data.projects[0]!;
  const { configuration, errors } = await mountDashboard(page, data);
  await expect(card(page)).toBeVisible();
  await expect.poll(() => calls(configuration, "test_preset.list").length).toBe(2);
  await openSettings(page, "environment.settings");
  const dialog = environmentDialog(page);
  const names = dialog.getByLabel(en("environment.variables"), { exact: true });
  const changed = dialog.locator("[data-configuration-changed]");
  const kept = dialog.locator("[data-kept-draft]");
  snapshot.project.environmentProfiles[0]!.environment.ADDED_ELSEWHERE = null;
  configuration.touch("web");
  await names.fill("API_URL\nNEW_NAME");
  await dialog.getByRole("button", { name: en("environment.saveNames"), exact: true }).click();
  // Once the refresh after the refusal has the current names, they stand against the user's.
  const difference = changed.getByRole("group", { name: en("configuration.conflictLabel"), exact: true });
  await expect(difference).toContainText("ADDED_ELSEWHERE");
  await expect(difference).toContainText("NEW_NAME");

  await changed.getByRole("button", { name: en("environment.reload"), exact: true }).click();
  await expect(changed).toHaveCount(0);
  await expect(names).toHaveValue("ADDED_ELSEWHERE\nAPI_URL\nEMPTY_ONE\nFEATURE_FLAG\nUNSET_ONE");
  await expect(kept).toContainText("NEW_NAME");
  await kept.getByRole("button", { name: en("environment.restoreKept"), exact: true }).click();
  await expect(kept).toHaveCount(0);
  await expect(names).toHaveValue("API_URL\nNEW_NAME");
  await names.fill("ADDED_ELSEWHERE\nAPI_URL\nNEW_NAME");
  await dialog.getByRole("button", { name: en("environment.saveNames"), exact: true }).click();
  await expect.poll(() => writeBodies(configuration).at(-1)).toEqual([
    "profile.structure_save", { registrationId: "web", expectedMappingVersion: 1, name: "default", variableNames: ["ADDED_ELSEWHERE", "API_URL", "NEW_NAME"], expectedRevision: 2 },
  ]);
  expect(errors).toEqual([]);
});

test("the variable list takes a pasted .env, marks every change, shows one literal at a time and saves names before values", async ({ page }) => {
  const data = profilesFixture();
  const snapshot = data.projects[0]!;
  const { configuration, operations, errors } = await mountDashboard(page, data);
  await expect(card(page)).toBeVisible();
  await openSettings(page, "environment.settings");
  const dialog = environmentDialog(page);
  await dialog.getByRole("tab", { name: en("environment.view.list"), exact: true }).click();
  const rows = dialog.locator("[data-environment-value]");
  const row = (name: string) => dialog.locator(`[data-environment-value="${name}"]`);
  const button = (key: TranslationKey, variable: string) => dialog.getByRole("button", { name: en(key, { variable }), exact: true });
  await expect(rows).toHaveCount(4);
  const search = dialog.getByRole("searchbox", { name: en("environment.search"), exact: true });
  await expect(search).toHaveCount(0);

  const pastedUrl = "https://synthetic.invalid/pasted-77d0";
  const pastedKey = "fixture-pasted-key-9e12";
  const newVariable = dialog.getByRole("textbox", { name: en("environment.newVariable"), exact: true });
  await newVariable.evaluate((field, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    field.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, `# pasted\nAPI_URL=${pastedUrl}\nexport NEW_KEY="${pastedKey}"\nNEW_EMPTY=\nEXTRA_1=1\nEXTRA_2=2\nEXTRA_3=3\nPORT=3000\n`);
  await expect(dialog.getByText(en("environment.pasted", { added: 5, set: 6 }), { exact: true })).toBeVisible();
  await expect(dialog.locator("[data-paste-skipped]")).toContainText("PORT");
  await expect(newVariable).toHaveValue("");
  await expect(rows).toHaveCount(9);
  await expect(row("API_URL")).toHaveAttribute("data-variable-mark", "changed");
  await expect(row("NEW_KEY")).toHaveAttribute("data-variable-mark", "added");
  await expect(row("EMPTY_ONE")).not.toHaveAttribute("data-variable-mark");

  // Literals are masked, and showing one hides the one shown before.
  await expect(valueField(dialog, "NEW_KEY")).toHaveAttribute("type", "password");
  await button("environment.showValue", "NEW_KEY").click();
  await expect(valueField(dialog, "NEW_KEY")).toHaveAttribute("type", "text");
  await button("environment.showValue", "API_URL").click();
  await expect(valueField(dialog, "API_URL")).toHaveAttribute("type", "text");
  await expect(valueField(dialog, "NEW_KEY")).toHaveAttribute("type", "password");
  const preview = dialog.locator("[data-change-preview]");
  await expect(preview).toContainText("NEW_KEY");
  await expect(preview).toContainText(en("diff.masked.added"));
  expect(await preview.evaluate(element => element.outerHTML)).not.toMatch(/pasted-/);

  // A long list can be searched; the search changes nothing in the draft.
  await search.fill("new_");
  await expect(rows).toHaveCount(2);
  await search.fill("nothing-like-it");
  await expect(dialog.getByText(en("environment.noMatch", { query: "nothing-like-it" }), { exact: true })).toBeVisible();
  await search.fill("");
  await expect(rows).toHaveCount(9);

  // A removed variable stays in the list until the save, so it can be restored.
  await button("environment.removeVariable", "EMPTY_ONE").click();
  await expect(row("EMPTY_ONE")).toHaveAttribute("data-variable-mark", "removed");
  await button("environment.restoreVariable", "EMPTY_ONE").click();
  await expect(row("EMPTY_ONE")).not.toHaveAttribute("data-variable-mark");
  await button("environment.removeVariable", "FEATURE_FLAG").click();

  await dialog.getByRole("button", { name: en("environment.saveAll"), exact: true }).click();
  await expect.poll(() => writeBodies(configuration)).toEqual([
    ["profile.structure_save", {
      registrationId: "web", expectedMappingVersion: 1, name: "default", expectedRevision: 1,
      variableNames: ["API_URL", "EMPTY_ONE", "UNSET_ONE", "NEW_KEY", "NEW_EMPTY", "EXTRA_1", "EXTRA_2", "EXTRA_3"],
    }],
    ["profile.values_set", {
      registrationId: "web", expectedMappingVersion: 1, name: "default",
      values: { API_URL: pastedUrl, NEW_KEY: pastedKey, NEW_EMPTY: "", EXTRA_1: "1", EXTRA_2: "2", EXTRA_3: "3" },
    }],
  ]);
  await expect.poll(() => snapshot.project.environmentProfiles.find(profile => profile.name === "default")!.environment).toEqual({
    API_URL: pastedUrl, EMPTY_ONE: "", UNSET_ONE: null, NEW_KEY: pastedKey, NEW_EMPTY: "", EXTRA_1: "1", EXTRA_2: "2", EXTRA_3: "3",
  });
  // Saved: no change is left and the literals are off the page.
  await expect(preview).toHaveCount(0);
  await expect(dialog.locator("[data-variable-mark]")).toHaveCount(0);
  expect(await exposed(page, [pastedUrl, pastedKey])).toEqual([]);
  expect(calls(configuration, "profile.values_read")).toEqual([]);
  expect(lifecycleCalls(operations)).toEqual([]);
  expectTransport(configuration);
  expect(errors).toEqual([]);
});

test("a values read that reveals a newer revision blocks names and deletion until a fresh read reloads the dialog", async ({ page }) => {
  const data = profilesFixture();
  const snapshot = data.projects[0]!;
  // The first structure answer (revision 1), replayed later as an answer older than the revision the dialog saw.
  let firstStructure: unknown = null;
  page.on("response", response => {
    if (firstStructure !== null || !response.ok() || new URL(response.url()).pathname !== "/api/operations/config.read") return;
    void response.json().then(json => { firstStructure ??= json; }, () => undefined);
  });
  let structureAnswer: "store" | "unavailable" | "older" = "store";
  const { configuration, operations, errors } = await mountDashboard(page, data, {
    operationApi: (_request, operation) => {
      if (operation !== "config.read" || structureAnswer === "store") return null;
      return structureAnswer === "unavailable"
        ? mutationRefusal("unavailable", 503, "temporarily_unavailable", "retry", null)
        : { status: 200, json: structuredClone(firstStructure) };
    },
  });
  await expect(card(page)).toBeVisible();
  await expect.poll(() => calls(configuration, "test_preset.list").length).toBe(2);
  await expect.poll(() => firstStructure).not.toBeNull();
  await openSettings(page, "environment.settings");
  const dialog = environmentDialog(page);
  const names = dialog.getByLabel(en("environment.variables"), { exact: true });
  const button = (key: TranslationKey) => dialog.getByRole("button", { name: en(key), exact: true });
  const changed = dialog.locator("[data-configuration-changed]");
  const reload = changed.getByRole("button", { name: en("environment.reload"), exact: true });
  const failure = dialog.locator("[data-dialog-failure]");
  await expect(names).toHaveValue("API_URL\nEMPTY_ONE\nFEATURE_FLAG\nUNSET_ONE");
  await expect(changed).toHaveCount(0);

  // Another client adds a name; no registry event follows, so the card keeps the structure of revision 1.
  snapshot.project.environmentProfiles[0]!.environment.ADDED_ELSEWHERE = null;
  configuration.touch("web");
  const reads = calls(configuration, "config.read").length;
  await button("environment.showValues").click();
  await expect(valueField(dialog, "FEATURE_FLAG")).toHaveValue(FLAG_ON);
  // Only the values read saw revision 2: names and deletion, which carry no revision, wait for a reload.
  await expect(changed).toContainText(en("environment.changedElsewhere"));
  expect(calls(configuration, "config.read")).toHaveLength(reads);
  await names.fill("API_URL\nNEW_NAME");
  await expect(button("environment.saveNames")).toBeDisabled();
  await dialog.getByLabel(en("environment.profileName"), { exact: true }).press("Enter");
  await chooseProfile(page, dialog, "staging");
  await expect(button("environment.delete")).toBeDisabled();
  await expect(button("environment.activate")).toBeDisabled();

  // A reload the controller cannot answer keeps the past state, the warning and every block.
  structureAnswer = "unavailable";
  await reload.click();
  await expect(failure).toContainText(en("configuration.read.unavailable"));
  await expect(changed).toBeVisible();
  await expect(names).toHaveValue("STAGING_ONLY");
  await expect(button("environment.delete")).toBeDisabled();
  // An answer older than the revision already seen restores nothing either: the cached state is not current.
  structureAnswer = "older";
  const before = calls(configuration, "config.read").length;
  await reload.click();
  await expect.poll(() => calls(configuration, "config.read").length).toBeGreaterThan(before);
  await expect(failure).toContainText(en("configuration.stale"));
  await expect(changed).toBeVisible();
  await expect(names).toHaveValue("STAGING_ONLY");
  await expect(button("environment.delete")).toBeDisabled();

  // A fresh read of the current revision starts over: the active profile has the name added elsewhere.
  structureAnswer = "store";
  await reload.click();
  await expect(changed).toHaveCount(0);
  await expect(failure).toHaveCount(0);
  await chooseProfile(page, dialog, "default");
  await expect(names).toHaveValue("ADDED_ELSEWHERE\nAPI_URL\nEMPTY_ONE\nFEATURE_FLAG\nUNSET_ONE");
  await expect(dialog.locator("[data-environment-value]")).toHaveCount(0);
  await names.fill("ADDED_ELSEWHERE\nAPI_URL\nNEW_NAME");
  await button("environment.saveNames").click();
  // The only write was decided on revision 2 and keeps the name added elsewhere.
  await expect.poll(() => writeBodies(configuration)).toEqual([
    ["profile.structure_save", { registrationId: "web", expectedMappingVersion: 1, name: "default", variableNames: ["ADDED_ELSEWHERE", "API_URL", "NEW_NAME"], expectedRevision: 2 }],
  ]);
  await expect.poll(() => snapshot.project.environmentProfiles.find(profile => profile.name === "default")!.environment)
    .toEqual({ ADDED_ELSEWHERE: null, API_URL, NEW_NAME: null });
  await expect(changed).toHaveCount(0);
  expect(lifecycleCalls(operations)).toEqual([]);
  expectTransport(configuration);
  expect(errors).toEqual([]);
});

test("a reload answered after the dialog closed changes nothing the reopened dialog shows", async ({ page }) => {
  const data = profilesFixture();
  const snapshot = data.projects[0]!;
  let hold = false;
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { configuration, errors } = await mountDashboard(page, data, {
    operationApi: async (_request, operation) => { if (operation === "config.read" && hold) await gate; return null; },
  });
  await expect(card(page)).toBeVisible();
  await expect.poll(() => calls(configuration, "test_preset.list").length).toBe(2);
  await openSettings(page, "environment.settings");
  const dialog = environmentDialog(page);
  const names = dialog.getByLabel(en("environment.variables"), { exact: true });
  const changed = dialog.locator("[data-configuration-changed]");
  const reload = changed.getByRole("button", { name: en("environment.reload"), exact: true });
  snapshot.project.environmentProfiles[0]!.environment.ADDED_ELSEWHERE = null;
  configuration.touch("web");
  await dialog.getByRole("button", { name: en("environment.showValues"), exact: true }).click();
  await expect(changed).toContainText(en("environment.changedElsewhere"));

  // The reload is held; the dialog closes before it answers.
  hold = true;
  const reads = calls(configuration, "config.read").length;
  await reload.click();
  await expect.poll(() => calls(configuration, "config.read").length).toBe(reads + 1);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  hold = false;
  // Reopened from the card's structure of revision 1, the dialog still knows revision 2 was seen.
  await openSettings(page, "environment.settings");
  await expect(names).toHaveValue("API_URL\nEMPTY_ONE\nFEATURE_FLAG\nUNSET_ONE");
  await expect(changed).toContainText(en("environment.changedElsewhere"));
  // The late answer would carry revision 2 and the new name; it is dropped, and so is its failure.
  release();
  await settle();
  await expect(names).toHaveValue("API_URL\nEMPTY_ONE\nFEATURE_FLAG\nUNSET_ONE");
  await expect(changed).toBeVisible();
  await expect(dialog.locator("[data-dialog-failure]")).toHaveCount(0);
  // A reload of this opening starts over on the current revision.
  await reload.click();
  await expect(changed).toHaveCount(0);
  await expect(names).toHaveValue("ADDED_ELSEWHERE\nAPI_URL\nEMPTY_ONE\nFEATURE_FLAG\nUNSET_ONE");
  expect(writes(configuration)).toEqual([]);
  expect(errors).toEqual([]);
});

test("a values write naming a variable the profile lost is refused as invalid without a refresh", async ({ page }) => {
  const data = profilesFixture();
  const snapshot = data.projects[0]!;
  const { configuration, errors } = await mountDashboard(page, data);
  await expect(card(page)).toBeVisible();
  await openSettings(page, "environment.settings");
  const dialog = environmentDialog(page);
  await dialog.getByRole("button", { name: en("environment.showValues"), exact: true }).click();
  await expect(valueField(dialog, "FEATURE_FLAG")).toHaveValue(FLAG_ON);
  await expect.poll(() => calls(configuration, "test_preset.list").length).toBe(2);
  // Another client removed the name from the profile.
  delete snapshot.project.environmentProfiles[0]!.environment.FEATURE_FLAG;
  const reads = calls(configuration, "config.read").length;
  await valueField(dialog, "FEATURE_FLAG").fill(FLAG_OFF);
  await dialog.getByRole("button", { name: en("environment.saveValues"), exact: true }).click();
  await expect(dialog.locator("[data-dialog-failure]")).toContainText(`${en("projectManage.failure.invalid")} ${en("configuration.reason.unknownVariable")}`);
  await settle();
  expect(calls(configuration, "config.read")).toHaveLength(reads);
  expect(snapshot.project.environmentProfiles[0]!.environment).toEqual({ API_URL, EMPTY_ONE: "", UNSET_ONE: null });
  expect(errors).toEqual([]);
});

test("HTTPS settings send typed paths only in custom mode and never restart the server", async ({ page }) => {
  const data = dashboardFixture();
  const project = data.projects[0]!.project;
  const { configuration, operations, requests, errors } = await mountDashboard(page, data);
  await expect(card(page)).toBeVisible();
  const dialog = tlsDialog(page);
  const mode = (key: TranslationKey) => dialog.getByRole("combobox", { name: en("tls.mode"), exact: true }).click()
    .then(() => page.getByRole("option", { name: en(key), exact: true }).click());

  await openSettings(page, "tls.settings");
  await expect(dialog.getByRole("button", { name: en("common.save"), exact: true })).toBeDisabled();
  await mode("tls.custom");
  await dialog.getByLabel(en("tls.privateKey"), { exact: true }).fill("/fixture/certs/dev-key.pem");
  await dialog.getByLabel(en("tls.certificate"), { exact: true }).fill("/fixture/certs/dev-cert.pem");
  await dialog.getByLabel(en("tls.optionalCa"), { exact: true }).fill("/fixture/certs/root-ca.pem");
  // What the save changes, before it is sent.
  const preview = dialog.locator("[data-change-preview]");
  await expect(preview).toContainText(en("tls.custom"));
  await expect(preview).toContainText("/fixture/certs/dev-key.pem");
  await expect(preview).toContainText(en("configuration.nextStart"));
  await dialog.getByRole("button", { name: en("common.save"), exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(writeBodies(configuration)).toEqual([["config.tls_set", {
    registrationId: "web", expectedMappingVersion: 1, mode: "custom",
    keyPath: "/fixture/certs/dev-key.pem", certPath: "/fixture/certs/dev-cert.pem", caPath: "/fixture/certs/root-ca.pem",
  }]]);
  await expect.poll(() => [project.tlsMode, project.tlsKeyPath, project.tlsCertPath, project.tlsCaPath]).toEqual(["custom", "/fixture/certs/dev-key.pem", "/fixture/certs/dev-cert.pem", "/fixture/certs/root-ca.pem"]);
  await expect(page.getByRole("status")).toContainText(en("tls.saved", { name: "Fixture Web" }));

  // The reopened dialog starts from the stored structure, once the refresh after the write delivered it; another mode
  // sends no paths, whatever was typed.
  await expect.poll(() => answered(configuration, "config.read").length).toBeGreaterThanOrEqual(3);
  await expect.poll(() => answered(configuration, "test_preset.list").length).toBeGreaterThanOrEqual(3);
  await openSettings(page, "tls.settings");
  await expect(dialog.getByLabel(en("tls.privateKey"), { exact: true })).toHaveValue("/fixture/certs/dev-key.pem");
  await mode("tls.generated");
  await dialog.getByRole("button", { name: en("common.save"), exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(writeBodies(configuration).at(-1)).toEqual(["config.tls_set", { registrationId: "web", expectedMappingVersion: 1, mode: "generated", keyPath: null, certPath: null, caPath: null }]);
  await expect.poll(() => [project.tlsMode, project.tlsKeyPath]).toEqual(["generated", null]);

  // No file was browsed, no legacy route was used and nothing restarted.
  expect(requests).toEqual([]);
  expect(lifecycleCalls(operations)).toEqual([]);
  expectTransport(configuration);
  expect(errors).toEqual([]);
});

test("HTTPS settings changed elsewhere under a draft wait for the user's choice between the two", async ({ page }) => {
  const data = dashboardFixture();
  const project = data.projects[0]!.project;
  const { configuration, errors } = await mountDashboard(page, data);
  await expect(card(page)).toBeVisible();
  const dialog = tlsDialog(page);
  await openSettings(page, "tls.settings");
  await dialog.getByRole("combobox", { name: en("tls.mode"), exact: true }).click();
  await page.getByRole("option", { name: en("tls.custom"), exact: true }).click();
  await dialog.getByLabel(en("tls.privateKey"), { exact: true }).fill("/fixture/certs/dev-key.pem");
  await dialog.getByLabel(en("tls.certificate"), { exact: true }).fill("/fixture/certs/dev-cert.pem");

  project.tlsMode = "generated";
  configuration.touch("web");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const conflict = dialog.locator("[data-draft-conflict]");
  await expect(conflict).toContainText(en("configuration.conflict"));
  await expect(conflict).toContainText(en("tls.generated"));
  await expect(conflict).toContainText("/fixture/certs/dev-key.pem");
  const save = dialog.getByRole("button", { name: en("common.save"), exact: true });
  await expect(save).toBeDisabled();
  expect(writes(configuration)).toEqual([]);

  await conflict.getByRole("button", { name: en("configuration.keepMine"), exact: true }).click();
  await expect(conflict).toHaveCount(0);
  await save.click();
  await expect.poll(() => writeBodies(configuration)).toEqual([["config.tls_set", {
    registrationId: "web", expectedMappingVersion: 1, mode: "custom", keyPath: "/fixture/certs/dev-key.pem", certPath: "/fixture/certs/dev-cert.pem", caPath: null,
  }]]);
  expect(errors).toEqual([]);
});

test("HTTPS is not offered for a registration whose launch is not Node", async ({ page }) => {
  const data = dashboardFixture();
  data.projects[0]!.project.launchPreset = "django";
  const { configuration, errors } = await mountDashboard(page, data);
  await expect(card(page)).toBeVisible();
  await openSettings(page, "environment.settings");
  await page.keyboard.press("Escape");
  await expect(card(page).getByRole("button", { name: en("tls.settings"), exact: true })).toHaveCount(0);
  expect(writes(configuration)).toEqual([]);
  expect(errors).toEqual([]);
});

test("a preset's profile assignment and timeout are structure writes of the discovered worktree", async ({ page }) => {
  const data = profilesFixture();
  const project = data.projects[0]!.project;
  project.testEnvironmentProfiles.push({
    name: "integration", policy: { mode: "inherit-server-profile", serverProfile: "default" }, environment: { API_TOKEN_NAME: "fixture-test-literal-0c4d" },
    nodeEnv: "test", requiredVariables: ["API_URL"],
  });
  const { configuration, requests, operations, errors } = await mountDashboard(page, data);
  await expect(card(page)).toBeVisible();
  await page.getByRole("navigation").getByRole("button", { name: en("dashboard.navTests"), exact: true }).click();
  await page.getByRole("button", { name: en("tests.run"), exact: true }).click();
  const dialog = page.getByRole("dialog");
  // The preset's script and adapter come from its ID.
  await expect(dialog.getByRole("combobox", { name: en("tests.preset"), exact: true })).toContainText("test · node");
  await dialog.getByText(en("testView.advanced"), { exact: true }).click();
  const profile = dialog.getByRole("combobox", { name: en("testProfile.label"), exact: true });
  await expect(profile).toContainText(en("testProfile.automatic"));
  await expect(dialog.getByText(en("testProfile.automaticHint"), { exact: true })).toBeVisible();

  // An explicit profile, then the controller's own choice again (none).
  await profile.click();
  await page.getByRole("option", { name: "integration", exact: true }).click();
  await expect.poll(() => writeBodies(configuration)).toEqual([
    ["test_preset.assign_profile", { registrationId: "web", expectedMappingVersion: 1, presetId: "node:test", name: "integration" }],
  ]);
  await expect(dialog.getByText(en("testProfile.inherits", { profile: "default" }), { exact: false })).toBeVisible();
  await expect.poll(() => project.testPresetProfiles).toEqual({ "node:test": "integration" });
  const reads = calls(configuration, "config.read").length;
  await profile.click();
  await page.getByRole("option", { name: en("testProfile.automatic"), exact: true }).click();
  await expect.poll(() => writeBodies(configuration).at(-1)).toEqual(["test_preset.assign_profile", { registrationId: "web", expectedMappingVersion: 1, presetId: "node:test", name: null }]);
  await expect.poll(() => project.testPresetProfiles).toEqual({});
  await expect.poll(() => calls(configuration, "config.read").length).toBeGreaterThan(reads);
  await expect(dialog.getByText(en("testProfile.automaticHint"), { exact: true })).toBeVisible();

  // A timeout override carries the worktree it was discovered in and the revision it was decided on.
  const timeout = dialog.getByLabel(en("presetTimeout.label"), { exact: true });
  await timeout.fill("0");
  await expect(dialog.getByText(en("presetTimeout.invalid", { max: 86_400 }), { exact: false })).toBeVisible();
  await expect(dialog.getByRole("button", { name: en("common.save"), exact: true })).toBeDisabled();
  await timeout.fill("45");
  const revision = configuration.revision("web");
  await dialog.getByRole("button", { name: en("common.save"), exact: true }).click();
  await expect.poll(() => writeBodies(configuration).at(-1)).toEqual(["preset.timeout_set", {
    registrationId: "web", expectedMappingVersion: 1, worktreePath: "/fixture/web", presetId: "node:test", timeoutMs: 45_000, expectedRevision: revision,
  }]);
  await expect.poll(() => project.testPresetTimeouts).toEqual({ "node:test": 45_000 });
  // The next discovery reports the override; removing it returns to the discovered default.
  await expect(dialog.getByText(en("presetTimeout.overrideHint", { seconds: 45 }), { exact: false })).toBeVisible();
  await dialog.getByRole("button", { name: en("presetTimeout.useDefault"), exact: true }).click();
  await expect.poll(() => writeBodies(configuration).at(-1)).toMatchObject(["preset.timeout_set", { presetId: "node:test", timeoutMs: null }]);
  await expect(dialog.getByText(en("presetTimeout.defaultHint", { seconds: 30 }), { exact: false })).toBeVisible();
  await expect.poll(() => project.testPresetTimeouts).toEqual({});

  // None of it read or wrote a literal, queued a test or touched the server.
  expect(configuration.calls.some(call => /values_(read|set)$/.test(call.operation))).toBe(false);
  expect(await exposed(page, ["fixture-test-literal-0c4d", API_URL])).toEqual([]);
  expect(requests).toEqual([]);
  expect(lifecycleCalls(operations)).toEqual([]);
  expectTransport(configuration);
  expect(errors).toEqual([]);
});

test("a preset another session's claim would keep out of the queue is flagged as advice only", async ({ page }) => {
  const { configuration, errors } = await mountDashboard(page, dashboardFixture(), { registry: { claims: { web: OTHER_CLAIM } } });
  await expect(card(page)).toBeVisible();
  await page.getByRole("navigation").getByRole("button", { name: en("dashboard.navTests"), exact: true }).click();
  await page.getByRole("button", { name: en("tests.run"), exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator("[data-preset-not-enqueueable]")).toContainText(en("tests.notEnqueueable"));
  // Advice only: the run button stays and nothing was written.
  await expect(dialog.getByRole("button", { name: en("tests.run"), exact: true })).toBeEnabled();
  expect(writes(configuration)).toEqual([]);
  expect(errors).toEqual([]);
});

test("a structure read that fails keeps the card without configuration, and a refused discovery says so", async ({ page }) => {
  const unavailable = mutationRefusal("unavailable", 503, "temporarily_unavailable", "retry", null);
  const forbidden = mutationRefusal("forbidden", 403, "forbidden", "none", null);
  let failStructure = true;
  const { configuration, errors } = await mountDashboard(page, dashboardFixture(), {
    operationApi: (_request, operation) => operation === "config.read" && failStructure ? unavailable : operation === "test_preset.list" ? forbidden : null,
  });
  await expect(card(page)).toBeVisible();
  const alert = card(page).locator("[data-configuration-failure]");
  await expect(alert).toHaveAttribute("data-configuration-failure", "unavailable");
  await expect(alert).toContainText(en("configuration.unavailable"));
  await expect(alert).toContainText(en("configuration.read.unavailable"));
  // Without a structure the configuration dialogs cannot open.
  await card(page).getByText(en("worktreeLayout.projectSettings"), { exact: true }).click();
  await expect(card(page).getByRole("button", { name: en("environment.settings"), exact: true })).toBeDisabled();
  await page.getByRole("navigation").getByRole("button", { name: en("dashboard.navTests"), exact: true }).click();
  await page.getByRole("button", { name: en("tests.run"), exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText(en("tests.discovery.access"));
  await page.keyboard.press("Escape");

  // The next bootstrap reads the structure again; the failure is gone.
  failStructure = false;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByRole("navigation").getByRole("button", { name: en("dashboard.navWorktrees"), exact: true }).click();
  await expect(card(page).locator("[data-configuration-failure]")).toHaveCount(0);
  expect(calls(configuration, "config.read").length).toBeGreaterThanOrEqual(3);
  expect(errors).toEqual([]);
});

test("Open waits for the configuration to tell the server's protocol, never guessing HTTP, and keeps the other actions", async ({ page }) => {
  const data = dashboardFixture();
  const snapshot = data.projects[0]!;
  snapshot.runtime = { ...snapshot.runtime, phase: "running", worktreePath: "/fixture/web", startedAt: "2026-01-01T12:00:00.000Z" };
  snapshot.project.tlsMode = "generated";
  let failStructure = true;
  const { configuration, operations, errors } = await mountDashboard(page, data, {
    operationApi: (_request, operation) => operation === "config.read" && failStructure
      ? mutationRefusal("unavailable", 503, "temporarily_unavailable", "retry", null) : null,
  });
  await expect(card(page)).toBeVisible();
  await expect(card(page).locator("[data-configuration-failure]")).toBeVisible();
  await page.evaluate(() => {
    const recorder = window as unknown as { opened?: unknown[] };
    window.open = (...args) => { (recorder.opened ??= []).push(args); return null; };
  });
  const opened = () => page.evaluate(() => (window as unknown as { opened?: unknown[] }).opened ?? []);
  const row = page.locator("tbody tr");
  const open = row.getByRole("button", { name: en("row.open"), exact: true });
  // The server runs here, but without the configuration its protocol is unknown: Open is held and says why.
  await expect(open).toBeDisabled();
  await expect(open).toHaveAttribute("title", en("row.openProtocolUnknown"));
  await expect(row.getByText(en("row.openProtocolUnknown"), { exact: true })).toBeVisible();
  // The server's other actions do not depend on the protocol.
  await row.getByRole("button", { name: "Actions for main in Fixture Web", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: en("row.restart"), exact: true })).toBeEnabled();
  await expect(page.getByRole("menuitem", { name: en("row.stop"), exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");
  expect(await opened()).toEqual([]);

  // Once the structure is read, the server opens on the protocol it serves.
  failStructure = false;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(open).toBeEnabled();
  await expect(open).not.toHaveAttribute("title");
  await expect(row.getByText(en("row.openProtocolUnknown"), { exact: true })).toHaveCount(0);
  await open.click();
  expect(await opened()).toEqual([["https://switcher.test:3000/", "_blank", "noopener,noreferrer"]]);
  expect(lifecycleCalls(operations)).toEqual([]);
  expect(writes(configuration)).toEqual([]);
  expect(errors).toEqual([]);
});

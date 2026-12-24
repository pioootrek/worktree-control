import { expect, test, type Locator, type Page } from "@playwright/test";
import type { TranslationKey } from "../../src/i18n/messages";
import { configurationOf, fixtureClaimId, isConfigurationMutation, mountAccount, rolePermissions, type AccountFixture } from "./account-fixture";
import { en, KEY, tabRegistration, settle, showControls, controlsOf, lifecycle, LITERAL, developmentProfile, PRESETS, configuredProjects, literalShown } from "./account-projects-support";

// ---------------------------------------------------------------------------
// Configuration from the account Projects tab (D3-6). Each registration's "Configuration" toggle, shown with the
// claims and server controls, opens a section that reads `config.read` (names and structure, never a literal) and
// discovers presets (`test_preset.list`) only on its own request. The environment and HTTPS dialogs are the shared
// ones: names and literal values are separate operations, literals are read only on "Show values" and leave with the
// dialog, and nothing restarts the server. An account with `secrets:*` but no `config:read` gets the values alone,
// per row when it may read the project, or by a typed registration ID when it may not. The fixture decides each
// operation over the registration's stored configuration as the controller does.
// ---------------------------------------------------------------------------

const NEXT_LITERAL = "fixture-literal-9c1e";
const STAGING_LITERAL = "https://staging.fixture.invalid";
const configurationToggle = (page: Page) => tabRegistration(page, "web").locator("[data-configuration-toggle]");
const configurationSection = (page: Page) => tabRegistration(page, "web").locator('[data-configuration-section="web"]');
const sectionNotice = (page: Page) => configurationSection(page).locator("[data-configuration-notice]");
/** The value one field of the section shows. */
const sectionField = (page: Page, key: TranslationKey) =>
  configurationSection(page).locator("dt").filter({ hasText: new RegExp(`^${en(key)}$`) }).locator("+ dd");
const environmentDialog = (page: Page) => page.getByRole("dialog", { name: en("environment.title") });
const tlsDialog = (page: Page) => page.getByRole("dialog", { name: en("tls.title") });
const configurationOps = (fixture: AccountFixture) => fixture.configurationCalls.map(call => call.operation);
const configurationReads = (fixture: AccountFixture, operation: string) => fixture.configurationCalls.filter(call => call.operation === operation);
const configurationWrites = (fixture: AccountFixture) =>
  fixture.configurationCalls.filter(call => isConfigurationMutation(call.operation)).map(call => [call.operation, call.body] as const);
const storedConfiguration = (fixture: AccountFixture) => configurationOf(fixture.projects[0]!.registrations[0]!);

async function openConfiguration(page: Page) {
  await showControls(page);
  await configurationToggle(page).click();
  await expect(configurationSection(page)).toBeVisible();
}

/** Asks for the controls and waits until the account's configuration offer (or its absence) is shown. */
async function askForControls(page: Page) {
  await page.locator("[data-account-controls-toggle]").click();
  await expect(tabRegistration(page, "web").locator("[data-registration-configuration]")).toBeVisible();
}

async function chooseOption(page: Page, trigger: Locator, name: string) {
  await trigger.click();
  await page.getByRole("option", { name, exact: true }).click();
}

/**
 * Every configuration request carried the cookie alone and a binding the store issued to this session; a write
 * carried a key in the dialog's form and a read none. Nothing reached a retired route.
 */
function expectConfigurationTransport(fixture: AccountFixture) {
  const secrets = new Set(fixture.coordination.sessions.map(session => session.secret));
  for (const call of fixture.configurationCalls) {
    expect(call).toMatchObject({ authorization: null, productToken: null });
    if (isConfigurationMutation(call.operation)) expect(call.idempotencyKey).toMatch(KEY);
    else expect(call.idempotencyKey).toBeNull();
    expect(secrets.has(call.coordination ?? "")).toBe(true);
  }
  expect(fixture.requests.filter(request => request.path.startsWith("/api/runtime/") || request.path.startsWith("/api/projects"))).toEqual([]);
}

test("Configuration: nothing is read until the section opens, which reads names only; presets are discovered on request and their profile and timeout set", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({
      testEnvironmentProfiles: [{ name: "ci", environment: {}, nodeEnv: "test", requiredVariables: [], policy: { mode: "clean", serverProfile: null } }],
      presets: PRESETS,
    }),
  });
  await showControls(page);
  await expect(configurationToggle(page)).toHaveAttribute("aria-expanded", "false");
  await settle();
  expect(fixture.configurationCalls).toEqual([]);

  await configurationToggle(page).click();
  await expect(sectionField(page, "accountConfiguration.launchPreset")).toHaveText(en("preset.node"));
  await expect(sectionField(page, "accountConfiguration.command")).toHaveText("pnpm dev");
  await expect(sectionField(page, "accountConfiguration.profile")).toHaveText("default");
  await expect(sectionField(page, "accountConfiguration.tls")).toHaveText(en("tls.off"));
  expect(fixture.configurationCalls.map(call => [call.operation, call.body])).toEqual([["config.read", { registrationId: "web" }]]);
  expect(await literalShown(page, LITERAL)).toBe(false);
  // Discovery scans the worktrees, so it waits for its own request.
  await settle();
  expect(configurationOps(fixture)).toEqual(["config.read"]);

  await configurationSection(page).locator("[data-discover-presets]").click();
  const preset = configurationSection(page).locator('[data-account-preset="node:test"]');
  await expect(preset).toContainText("test");
  await expect(preset).toContainText("node");
  await expect(preset).toContainText(en("presetTimeout.defaultHint", { seconds: 900 }));
  expect(fixture.configurationCalls.map(call => [call.operation, call.body])).toEqual([
    ["config.read", { registrationId: "web" }], ["test_preset.list", { registrationId: "web" }],
  ]);

  // The test profile: a structure write, shown once the structure was read again.
  const profileSelect = preset.getByLabel(en("testProfile.label"), { exact: true });
  await expect(profileSelect).toHaveText(en("testProfile.automatic"));
  await chooseOption(page, profileSelect, "ci");
  await expect(sectionNotice(page)).toHaveText(en("testProfile.assigned", { profile: "ci" }));
  await expect(profileSelect).toHaveText("ci");
  await expect(preset).toContainText(en("testProfile.clean"));
  expect(configurationWrites(fixture)).toEqual([
    ["test_preset.assign_profile", { registrationId: "web", expectedMappingVersion: 1, presetId: "node:test", name: "ci" }],
  ]);
  expect(storedConfiguration(fixture)).toMatchObject({ revision: 4, testPresetProfiles: { "node:test": "ci" } });

  // The timeout carries the worktree it was discovered in and the revision it was decided on.
  const timeout = preset.getByLabel(en("presetTimeout.label"), { exact: true });
  await timeout.fill("120");
  await preset.getByRole("button", { name: en("common.save"), exact: true }).click();
  await expect(sectionNotice(page)).toHaveText(en("presetTimeout.saved", { seconds: 120 }));
  await expect(preset).toContainText(en("presetTimeout.overrideHint", { seconds: 120 }));
  expect(configurationWrites(fixture)[1]).toEqual(["preset.timeout_set", {
    registrationId: "web", expectedMappingVersion: 1, worktreePath: "/fixture/web", presetId: "node:test", timeoutMs: 120_000, expectedRevision: 4,
  }]);
  await preset.getByRole("button", { name: en("presetTimeout.useDefault"), exact: true }).click();
  await expect(sectionNotice(page)).toHaveText(en("presetTimeout.cleared"));
  await expect(preset).toContainText(en("presetTimeout.defaultHint", { seconds: 900 }));
  expect(configurationWrites(fixture)[2]).toEqual(["preset.timeout_set", {
    registrationId: "web", expectedMappingVersion: 1, worktreePath: "/fixture/web", presetId: "node:test", timeoutMs: null, expectedRevision: 5,
  }]);
  expect(storedConfiguration(fixture)).toMatchObject({ revision: 6, testPresetTimeouts: {} });

  // A write reads the structure again; nothing starts, stops or restarts the server.
  expect(configurationReads(fixture, "config.read").length).toBeGreaterThanOrEqual(2);
  expect(fixture.lifecycleCalls).toEqual([]);
  expect(await literalShown(page, LITERAL)).toBe(false);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: names and values are separate operations; values are read only on request and leave with the dialog", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({}, {}, rolePermissions("maintainer", "secrets")) });
  await openConfiguration(page);
  await configurationSection(page).getByRole("button", { name: en("environment.settings"), exact: true }).click();
  const dialog = environmentDialog(page);
  const names = dialog.getByLabel(en("environment.variables"), { exact: true });
  const showValues = dialog.getByRole("button", { name: en("environment.showValues"), exact: true });
  const saveValues = dialog.getByRole("button", { name: en("environment.saveValues"), exact: true });
  const saveNames = dialog.getByRole("button", { name: en("environment.saveNames"), exact: true });
  const tokenValue = dialog.locator('[data-environment-value="API_TOKEN"] input');
  await expect(names).toHaveValue("API_TOKEN");
  expect(await literalShown(page, LITERAL)).toBe(false);
  expect(configurationOps(fixture)).toEqual(["config.read"]);

  // A literal is read only on request, and leaves with the dialog.
  await showValues.click();
  await expect(tokenValue).toHaveValue(LITERAL);
  expect(fixture.configurationCalls[1]).toMatchObject({ operation: "profile.values_read", body: { registrationId: "web", name: "default" } });
  // The dialog also has its own close control, so it is closed by the keyboard.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(await literalShown(page, LITERAL)).toBe(false);
  await configurationSection(page).getByRole("button", { name: en("environment.settings"), exact: true }).click();
  await expect(showValues).toBeVisible();
  expect(await literalShown(page, LITERAL)).toBe(false);
  expect(configurationReads(fixture, "profile.values_read")).toHaveLength(1);

  // Values: only the changed name is sent.
  await showValues.click();
  await tokenValue.fill(NEXT_LITERAL);
  await saveValues.click();
  await expect(sectionNotice(page)).toHaveText(en("environment.valuesSaved", { name: "web", profile: "default" }));
  expect(configurationWrites(fixture)).toEqual([
    ["profile.values_set", { registrationId: "web", expectedMappingVersion: 1, name: "default", values: { API_TOKEN: NEXT_LITERAL } }],
  ]);

  // Names: the structure save carries no value, keeps the literal of the retained name, and carries the revision
  // the dialog shows, which the values write it made advanced.
  const namesRevision = storedConfiguration(fixture).revision;
  await names.fill("API_TOKEN\nSECOND_NAME");
  await saveNames.click();
  await expect(sectionNotice(page)).toHaveText(en("environment.saved", { name: "web" }));
  expect(configurationWrites(fixture)[1]).toEqual(["profile.structure_save", {
    registrationId: "web", expectedMappingVersion: 1, name: "default", variableNames: ["API_TOKEN", "SECOND_NAME"], expectedRevision: namesRevision,
  }]);
  expect(storedConfiguration(fixture).environmentProfiles).toEqual([developmentProfile("default", { API_TOKEN: NEXT_LITERAL, SECOND_NAME: null })]);

  // Unsetting a literal is its own control and is sent as null.
  await dialog.getByRole("button", { name: en("environment.unsetValue", { variable: "API_TOKEN" }), exact: true }).click();
  await saveValues.click();
  await expect.poll(() => configurationWrites(fixture).length).toBe(3);
  expect(configurationWrites(fixture)[2]).toEqual(["profile.values_set", { registrationId: "web", expectedMappingVersion: 1, name: "default", values: { API_TOKEN: null } }]);
  await expect.poll(() => storedConfiguration(fixture).environmentProfiles[0]!.environment).toEqual({ API_TOKEN: null, SECOND_NAME: null });

  // A new profile is offered for deletion; once active, neither it nor the default is.
  const deleteProfile = dialog.getByRole("button", { name: en("environment.delete"), exact: true });
  const activate = dialog.getByRole("button", { name: en("environment.activate"), exact: true });
  await dialog.getByLabel(en("environment.profileName"), { exact: true }).fill("staging");
  await names.fill("STAGING_URL");
  const stagingRevision = storedConfiguration(fixture).revision;
  await saveNames.click();
  await expect(deleteProfile).toBeVisible();
  expect(configurationWrites(fixture)[3]).toEqual(["profile.structure_save", {
    registrationId: "web", expectedMappingVersion: 1, name: "staging", variableNames: ["STAGING_URL"], expectedRevision: stagingRevision,
  }]);
  const revision = storedConfiguration(fixture).revision;
  await activate.click();
  await expect(sectionNotice(page)).toHaveText(en("environment.selected", { profile: "staging" }));
  expect(configurationWrites(fixture)[4]).toEqual(["profile.select", { registrationId: "web", expectedMappingVersion: 1, name: "staging", expectedRevision: revision }]);
  await expect(deleteProfile).toHaveCount(0);
  await expect(activate).toHaveCount(0);
  await chooseOption(page, dialog.getByLabel(en("environment.profile"), { exact: true }), "default");
  await expect(names).toHaveValue("API_TOKEN\nSECOND_NAME");
  await expect(deleteProfile).toHaveCount(0);
  await expect(activate).toBeVisible();
  await expect(sectionField(page, "accountConfiguration.profile")).toHaveText("staging");

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(await literalShown(page, NEXT_LITERAL)).toBe(false);
  expect(fixture.lifecycleCalls).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: a running server holds the active profile, activation and HTTPS until the user stops it; nothing restarts it", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({
      environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { STAGING_URL: null })],
    }, { phase: "running", startedAt: "2030-01-01T00:00:00.000Z" }),
  });
  await openConfiguration(page);
  await configurationSection(page).getByRole("button", { name: en("environment.settings"), exact: true }).click();
  const dialog = environmentDialog(page);
  const saveNames = dialog.getByRole("button", { name: en("environment.saveNames"), exact: true });
  await expect(dialog.getByText(en("environment.restartHint"), { exact: true })).toBeVisible();
  await expect(saveNames).toBeDisabled();
  await chooseOption(page, dialog.getByLabel(en("environment.profile"), { exact: true }), "staging");
  await expect(dialog.getByText(en("environment.stopBeforeActivate"), { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: en("environment.activate"), exact: true })).toBeDisabled();
  // Another profile's names may change while the server runs.
  await dialog.getByLabel(en("environment.variables"), { exact: true }).fill("STAGING_URL\nSTAGING_KEY");
  await expect(saveNames).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  const tlsButton = configurationSection(page).getByRole("button", { name: en("tls.settings"), exact: true });
  const tlsSave = tlsDialog(page).getByRole("button", { name: en("common.save"), exact: true });
  await tlsButton.click();
  await expect(tlsDialog(page).getByText(en("tls.stopBeforeSave"), { exact: true })).toBeVisible();
  await expect(tlsSave).toBeDisabled();
  await tlsDialog(page).getByRole("button", { name: en("common.cancel"), exact: true }).click();
  expect(configurationWrites(fixture)).toEqual([]);

  // Only the user's own stop changes the server.
  await controlsOf(page).getByRole("button", { name: en("row.stop"), exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: en("row.stop"), exact: true }).click();
  await expect(tabRegistration(page, "web")).toContainText(en("phase.stopped"));

  await tlsButton.click();
  await expect(tlsDialog(page).getByText(en("tls.stopBeforeSave"), { exact: true })).toHaveCount(0);
  await chooseOption(page, tlsDialog(page).getByLabel(en("tls.mode"), { exact: true }), en("tls.custom"));
  // No file picker on the account dashboard: the paths are typed.
  await expect(tlsDialog(page).getByText(en("tls.typedPathsHint"), { exact: true })).toBeVisible();
  await tlsDialog(page).getByLabel(en("tls.privateKey"), { exact: true }).fill("/fixture/certs/dev-key.pem");
  await tlsDialog(page).getByLabel(en("tls.certificate"), { exact: true }).fill("/fixture/certs/dev-cert.pem");
  await tlsSave.click();
  await expect(sectionNotice(page)).toHaveText(en("tls.saved", { name: "web" }));
  await expect(tlsDialog(page)).toHaveCount(0);
  await expect(sectionField(page, "accountConfiguration.tls")).toHaveText(en("tls.custom"));
  expect(configurationWrites(fixture)).toEqual([["config.tls_set", {
    registrationId: "web", expectedMappingVersion: 1, mode: "custom", keyPath: "/fixture/certs/dev-key.pem", certPath: "/fixture/certs/dev-cert.pem", caPath: null,
  }]]);
  await settle();
  expect(lifecycle(fixture)).toEqual([["runtime.stop", { registrationId: "web", expectedMappingVersion: 1 }]]);
  await expect(tabRegistration(page, "web")).toContainText(en("phase.stopped"));
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: another session's claim refuses a write with fixed localized text in the open dialog, and the structure is read again", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({}, {
      claim: "other", claimWorktreePath: "/fixture/web", forceReleaseClaimId: fixtureClaimId(7), claimHolder: { kind: "agent", accountId: null },
    }),
  });
  await openConfiguration(page);
  await configurationSection(page).getByRole("button", { name: en("tls.settings"), exact: true }).click();
  await chooseOption(page, tlsDialog(page).getByLabel(en("tls.mode"), { exact: true }), en("tls.generated"));
  await tlsDialog(page).getByRole("button", { name: en("common.save"), exact: true }).click();
  await expect(tlsDialog(page).locator("[data-dialog-failure]"))
    .toHaveText(`${en("projectManage.failure.conflict")} ${en("registration.reason.claimHeld")}`);
  await expect(tlsDialog(page)).toBeVisible();
  await expect.poll(() => configurationReads(fixture, "config.read").length).toBe(2);
  expect(configurationWrites(fixture)).toEqual([["config.tls_set", { registrationId: "web", expectedMappingVersion: 1, mode: "generated", keyPath: null, certPath: null, caPath: null }]]);
  expect(storedConfiguration(fixture)).toMatchObject({ revision: 3, tlsMode: "off" });
  await settle();
  expect(configurationWrites(fixture)).toHaveLength(1);
  expect(fixture.lifecycleCalls).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: an activation decided on an older revision is refused, the dialog offers the new state, and the next decision carries it", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({ environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { STAGING_URL: null })] }),
  });
  await openConfiguration(page);
  await configurationSection(page).getByRole("button", { name: en("environment.settings"), exact: true }).click();
  const dialog = environmentDialog(page);
  const activate = dialog.getByRole("button", { name: en("environment.activate"), exact: true });
  await chooseOption(page, dialog.getByLabel(en("environment.profile"), { exact: true }), "staging");
  // Another session changes the configuration meanwhile.
  Object.assign(storedConfiguration(fixture), { revision: 7, args: ["dev", "--turbo"] });
  await activate.click();
  await expect(dialog.locator("[data-dialog-failure]"))
    .toHaveText(`${en("projectManage.failure.conflict")} ${en("configuration.reason.revisionConflict")}`);
  await expect(sectionField(page, "accountConfiguration.command")).toHaveText("pnpm dev --turbo");
  await expect(dialog.locator("[data-configuration-changed]")).toContainText(en("environment.changedElsewhere"));
  expect(storedConfiguration(fixture).selectedEnvironmentProfile).toBe("default");

  await dialog.getByRole("button", { name: en("environment.reload"), exact: true }).click();
  await expect(dialog.locator("[data-configuration-changed]")).toHaveCount(0);
  await chooseOption(page, dialog.getByLabel(en("environment.profile"), { exact: true }), "staging");
  await activate.click();
  await expect(sectionNotice(page)).toHaveText(en("environment.selected", { profile: "staging" }));
  expect(configurationWrites(fixture)).toEqual([
    ["profile.select", { registrationId: "web", expectedMappingVersion: 1, name: "staging", expectedRevision: 3 }],
    ["profile.select", { registrationId: "web", expectedMappingVersion: 1, name: "staging", expectedRevision: 7 }],
  ]);
  // A refused decision is a new intent once decided again: its key is not reused.
  const [refusedKey, acceptedKey] = fixture.configurationCalls.filter(call => call.operation === "profile.select").map(call => call.idempotencyKey);
  expect(acceptedKey).not.toBe(refusedKey);
  expect(storedConfiguration(fixture)).toMatchObject({ revision: 8, selectedEnvironmentProfile: "staging" });
  expect(fixture.lifecycleCalls).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: a reader sees names and presets but is offered no change and no literal", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }, {}, rolePermissions("reader")) });
  await askForControls(page);
  await configurationToggle(page).click();
  await expect(sectionField(page, "accountConfiguration.profile")).toHaveText("default");

  await configurationSection(page).getByRole("button", { name: en("environment.settings"), exact: true }).click();
  const dialog = environmentDialog(page);
  await expect(dialog.getByLabel(en("environment.variables"), { exact: true })).toHaveValue("API_TOKEN");
  await expect(dialog.getByLabel(en("environment.variables"), { exact: true })).toHaveAttribute("readonly", "");
  await expect(dialog.locator('[data-configuration-denied="structure"]')).toHaveText(en("environment.structureDenied"));
  await expect(dialog.locator('[data-configuration-denied="values-read"]')).toHaveText(en("environment.valuesReadDenied"));
  await expect(dialog.getByRole("button", { name: en("environment.saveNames"), exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: en("environment.showValues"), exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await configurationSection(page).getByRole("button", { name: en("tls.settings"), exact: true }).click();
  await expect(tlsDialog(page).locator('[data-configuration-denied="tls"]')).toHaveText(en("configuration.writeDenied"));
  await expect(tlsDialog(page).getByRole("button", { name: en("common.save"), exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");

  // A reader holds `tests:read`, so presets are discovered, but their settings are read-only.
  await configurationSection(page).locator("[data-discover-presets]").click();
  const preset = configurationSection(page).locator('[data-account-preset="node:test"]');
  await expect(preset.locator('[data-configuration-denied="preset"]')).toHaveText(en("configuration.writeDenied"));
  await expect(preset.getByLabel(en("testProfile.label"), { exact: true })).toBeDisabled();
  await expect(preset.getByLabel(en("presetTimeout.label"), { exact: true })).toHaveAttribute("readonly", "");
  await expect(preset.getByRole("button", { name: en("common.save"), exact: true })).toHaveCount(0);

  expect(configurationOps(fixture)).toEqual(["config.read", "test_preset.list"]);
  expect(await literalShown(page, LITERAL)).toBe(false);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: without config:read or secrets the registration says so and nothing is read", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({}, {}, ["project:read", "claims:manage", "runtime:control"]) });
  await askForControls(page);
  await expect(tabRegistration(page, "web").locator('[data-registration-configuration="none"]')).toHaveText(en("accountConfiguration.denied"));
  await expect(configurationToggle(page)).toHaveCount(0);
  await settle();
  expect(fixture.configurationCalls).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: with secrets but no config:read a row offers the values alone, never the structure", async ({ page }) => {
  // A permission set no single role gives: it isolates the values-only path of a readable project.
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({
      environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { STAGING_URL: STAGING_LITERAL })],
    }, {}, ["project:read", "secrets:read", "secrets:write"]),
  });
  await askForControls(page);
  await configurationToggle(page).click();
  const section = configurationSection(page);
  await expect(section).toHaveAttribute("data-values-only");
  const values = section.locator('[data-account-profile-values="web"]');
  await expect(values).toContainText(en("accountConfiguration.valuesOnlyHint"));
  await settle();
  expect(fixture.configurationCalls).toEqual([]);

  // An empty profile name is the active profile.
  await values.locator("[data-read-values]").click();
  const token = values.locator('[data-account-value="API_TOKEN"] input');
  await expect(token).toHaveValue(LITERAL);
  await token.fill(NEXT_LITERAL);
  await values.locator("[data-save-values]").click();
  await expect(section.locator("[data-configuration-notice]")).toHaveText(en("accountConfiguration.valuesSavedActive"));

  // A named profile: the shown values go as soon as the name changes.
  await values.getByLabel(en("accountConfiguration.valuesProfile"), { exact: true }).fill("staging");
  await expect.poll(() => literalShown(page, NEXT_LITERAL)).toBe(false);
  await values.locator("[data-read-values]").click();
  await expect(values.locator('[data-account-value="STAGING_URL"] input')).toHaveValue(STAGING_LITERAL);

  // A name the profile does not declare is refused by the controller, in fixed text.
  await values.getByLabel(en("accountConfiguration.addVariable"), { exact: true }).fill("UNDECLARED");
  await values.getByRole("button", { name: en("accountConfiguration.addVariableAction"), exact: true }).click();
  await values.locator('[data-account-value="UNDECLARED"] input').fill("x");
  await values.locator("[data-save-values]").click();
  await expect(values.locator("[data-values-error]")).toHaveText(`${en("projectManage.failure.invalid")} ${en("configuration.reason.unknownVariable")}`);

  expect(fixture.configurationCalls.map(call => [call.operation, call.body])).toEqual([
    ["config.environment_values_read", { registrationId: "web" }],
    // The active profile's write carries the revision its values were read at.
    ["config.environment_values_set", { registrationId: "web", expectedMappingVersion: 1, values: { API_TOKEN: NEXT_LITERAL }, expectedRevision: 3 }],
    ["profile.values_read", { registrationId: "web", name: "staging" }],
    ["profile.values_set", { registrationId: "web", expectedMappingVersion: 1, name: "staging", values: { UNDECLARED: "x" } }],
  ]);
  expect(storedConfiguration(fixture).environmentProfiles).toEqual([
    developmentProfile("default", { API_TOKEN: NEXT_LITERAL }), developmentProfile("staging", { STAGING_URL: STAGING_LITERAL }),
  ]);
  // Closing the section drops every literal.
  await configurationToggle(page).click();
  await expect(section).toHaveCount(0);
  await expect.poll(() => literalShown(page, STAGING_LITERAL)).toBe(false);
  expect(fixture.lifecycleCalls).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: an account with secrets alone lists no project and edits values by a typed registration ID, with nothing else read", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({
      environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { STAGING_URL: null })],
    }, {}, rolePermissions("secrets")),
  });
  // `project.list` releases nothing without `project:read`.
  await expect(page.getByText(en("account.noProjects"), { exact: true })).toBeVisible();
  await expect(page.locator("[data-project-detail]")).toHaveCount(0);
  const entry = page.locator("section[data-account-registration-values]");
  const toggle = entry.locator("[data-registration-values-toggle]");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await settle();
  expect(fixture.configurationCalls).toEqual([]);
  const projectReads = fixture.projectCalls.length;

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const id = entry.locator("[data-registration-values-id]");
  const open = entry.locator("[data-registration-values-open]");
  await expect(open).toBeDisabled();
  // An ID outside the contract's grammar is refused locally.
  await id.fill("not a registration!");
  await open.click();
  await expect(entry.locator("[data-registration-values-invalid]")).toBeVisible();
  await expect(id).toHaveAttribute("aria-invalid", "true");
  await settle();
  expect(fixture.configurationCalls).toEqual([]);

  await id.fill("web");
  await open.click();
  const target = entry.locator('[data-registration-values-target="web"]');
  const values = target.locator('[data-account-profile-values="web"]');
  // The controller decides: both reading and writing without a read are offered, and the phase is unknown.
  await expect(values.locator("[data-read-values]")).toBeVisible();
  await expect(values.locator("[data-write-values]")).toBeVisible();
  await expect(values.locator("[data-values-phase-unknown]")).toBeVisible();
  await values.locator("[data-read-values]").click();
  const token = values.locator('[data-account-value="API_TOKEN"] input');
  await expect(token).toHaveValue(LITERAL);
  await token.fill(NEXT_LITERAL);
  await values.locator("[data-save-values]").click();
  await expect(target.locator("[data-registration-values-notice]")).toBeVisible();

  // Writing without a read: only the typed names are sent.
  await values.getByLabel(en("accountConfiguration.valuesProfile"), { exact: true }).fill("staging");
  await values.locator("[data-write-values]").click();
  await values.getByLabel(en("accountConfiguration.addVariable"), { exact: true }).fill("STAGING_URL");
  await values.getByRole("button", { name: en("accountConfiguration.addVariableAction"), exact: true }).click();
  await values.locator('[data-account-value="STAGING_URL"] input').fill(STAGING_LITERAL);
  await values.locator("[data-save-values]").click();
  await expect.poll(() => configurationWrites(fixture).length).toBe(2);

  // The mapping is unknown, so no write carries an expectation of it.
  expect(fixture.configurationCalls.map(call => [call.operation, call.body])).toEqual([
    ["config.environment_values_read", { registrationId: "web" }],
    ["config.environment_values_set", { registrationId: "web", values: { API_TOKEN: NEXT_LITERAL }, expectedRevision: 3 }],
    ["profile.values_set", { registrationId: "web", name: "staging", values: { STAGING_URL: STAGING_LITERAL } }],
  ]);
  expect(storedConfiguration(fixture).environmentProfiles).toEqual([
    developmentProfile("default", { API_TOKEN: NEXT_LITERAL }), developmentProfile("staging", { STAGING_URL: STAGING_LITERAL }),
  ]);

  // Editing the ID closes the editor and drops what it showed; an unknown registration is refused in fixed text.
  await id.fill("missing");
  await expect(target).toHaveCount(0);
  await expect.poll(() => literalShown(page, STAGING_LITERAL)).toBe(false);
  await open.click();
  const missing = entry.locator('[data-registration-values-target="missing"] [data-account-profile-values="missing"]');
  await missing.locator("[data-read-values]").click();
  await expect(missing.locator("[data-values-error]")).toHaveText(en("configuration.read.access"));

  // Closing the entry unmounts everything; the typed target never caused a project or structure read.
  await toggle.click();
  await expect(entry.locator("[data-registration-values-form]")).toHaveCount(0);
  // The list keeps its own poll; nothing else was read.
  expect(fixture.projectCalls.slice(projectReads).filter(call => call.operation !== "project.list")).toEqual([]);
  expect(configurationOps(fixture).filter(operation => !["config.environment_values_read", "config.environment_values_set", "profile.values_read", "profile.values_set"].includes(operation))).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: the active profile's values write carries the revision read, so another session's activation in between edits no other profile", async ({ page }) => {
  const THIRD_LITERAL = "fixture-literal-4d2b";
  // Both profiles declare the same name: without the revision, a write meant for `default` would land in `staging`.
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({
      environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { API_TOKEN: STAGING_LITERAL })],
    }, {}, rolePermissions("secrets")),
  });
  const entry = page.locator("section[data-account-registration-values]");
  await entry.locator("[data-registration-values-toggle]").click();
  await entry.locator("[data-registration-values-id]").fill("web");
  await entry.locator("[data-registration-values-open]").click();
  const target = entry.locator('[data-registration-values-target="web"]');
  const values = target.locator('[data-account-profile-values="web"]');
  const token = values.locator('[data-account-value="API_TOKEN"] input');
  const save = values.locator("[data-save-values]");
  const error = values.locator("[data-values-error]");
  // Nothing on this path reads the state again by itself, so the refusal says how to: hide the values and show them.
  const conflict = en("accountConfiguration.valuesConflict");
  const stored = () => storedConfiguration(fixture).environmentProfiles;
  const writes = () => configurationWrites(fixture);

  // The active profile (no name) is `default`, read at revision 3.
  await values.locator("[data-read-values]").click();
  await expect(token).toHaveValue(LITERAL);
  // Another session selects `staging`; nothing tells this page.
  storedConfiguration(fixture).selectedEnvironmentProfile = "staging";
  storedConfiguration(fixture).revision += 1;

  // The write still names the revision read: it is refused, and neither profile changes.
  await token.fill(NEXT_LITERAL);
  await save.click();
  await expect(error).toHaveText(conflict);
  // Saving again resends the same revision; nothing binds the draft to the newer one.
  await save.click();
  await expect.poll(() => writes().length).toBe(2);
  await expect(error).toHaveText(conflict);
  expect(writes()).toEqual([
    ["config.environment_values_set", { registrationId: "web", values: { API_TOKEN: NEXT_LITERAL }, expectedRevision: 3 }],
    ["config.environment_values_set", { registrationId: "web", values: { API_TOKEN: NEXT_LITERAL }, expectedRevision: 3 }],
  ]);
  expect(stored()).toEqual([developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { API_TOKEN: STAGING_LITERAL })]);
  // The refusal read nothing by itself: the values shown are still the ones read before.
  await settle();
  expect(configurationReads(fixture, "config.environment_values_read")).toHaveLength(1);
  await expect(token).toHaveValue(NEXT_LITERAL);

  // Reading again shows what the active profile now holds, and the write carries that revision.
  await values.locator("[data-hide-values]").click();
  await expect.poll(() => literalShown(page, NEXT_LITERAL)).toBe(false);
  await values.locator("[data-read-values]").click();
  await expect(token).toHaveValue(STAGING_LITERAL);
  await expect(error).toHaveCount(0);
  await token.fill(THIRD_LITERAL);
  await save.click();
  await expect.poll(() => writes().length).toBe(3);
  await expect(target.locator("[data-registration-values-notice]")).toBeVisible();
  expect(writes()[2]).toEqual(["config.environment_values_set", { registrationId: "web", values: { API_TOKEN: THIRD_LITERAL }, expectedRevision: 4 }]);
  expect(stored()).toEqual([developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { API_TOKEN: THIRD_LITERAL })]);
  // The write's own receipt is the revision of what is shown now: the next change carries it.
  await values.getByRole("button", { name: en("environment.unsetValue", { variable: "API_TOKEN" }), exact: true }).click();
  await save.click();
  await expect.poll(() => writes().length).toBe(4);
  expect(writes()[3]).toEqual(["config.environment_values_set", { registrationId: "web", values: { API_TOKEN: null }, expectedRevision: 5 }]);
  await expect.poll(stored).toEqual([developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { API_TOKEN: null })]);

  // Writing without reading stays possible on purpose, and carries no revision: nothing was read to guard.
  await values.locator("[data-hide-values]").click();
  await values.locator("[data-write-values]").click();
  await values.getByLabel(en("accountConfiguration.addVariable"), { exact: true }).fill("API_TOKEN");
  await values.getByRole("button", { name: en("accountConfiguration.addVariableAction"), exact: true }).click();
  await token.fill(NEXT_LITERAL);
  await save.click();
  await expect.poll(() => writes().length).toBe(5);
  expect(writes()[4]).toEqual(["config.environment_values_set", { registrationId: "web", values: { API_TOKEN: NEXT_LITERAL } }]);
  await expect.poll(stored).toEqual([developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { API_TOKEN: NEXT_LITERAL })]);

  // Only values reads and writes of the active profile were sent; no key was reused across the decisions.
  expect([...new Set(configurationOps(fixture))].sort()).toEqual(["config.environment_values_read", "config.environment_values_set"]);
  const keys = fixture.configurationCalls.filter(call => isConfigurationMutation(call.operation)).map(call => call.idempotencyKey);
  expect(new Set(keys.slice(2)).size).toBe(3);
  expect(fixture.lifecycleCalls).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: its refresh reads the structure alone, hiding it drops what it read, and a refused session ends the session", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }) });
  await openConfiguration(page);
  await configurationSection(page).locator("[data-discover-presets]").click();
  await expect(configurationSection(page).locator('[data-account-preset="node:test"]')).toBeVisible();

  // Another session's change shows only after the section's own refresh, which discovers nothing again.
  storedConfiguration(fixture).args = ["dev", "--turbo"];
  await configurationSection(page).locator("[data-configuration-refresh]").click();
  await expect(sectionField(page, "accountConfiguration.command")).toHaveText("pnpm dev --turbo");
  await settle();
  expect(configurationOps(fixture)).toEqual(["config.read", "test_preset.list", "config.read"]);

  // Hiding the section drops it; opening it again reads the structure once and asks again before discovering.
  await configurationToggle(page).click();
  await expect(configurationSection(page)).toHaveCount(0);
  await configurationToggle(page).click();
  await expect(sectionField(page, "accountConfiguration.command")).toHaveText("pnpm dev --turbo");
  await expect(configurationSection(page).locator("[data-account-preset]")).toHaveCount(0);
  await settle();
  expect(configurationOps(fixture)).toEqual(["config.read", "test_preset.list", "config.read", "config.read"]);

  // A 401 on its read ends the session.
  fixture.session = null;
  await configurationSection(page).locator("[data-configuration-refresh]").click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.locator("[data-sign-in-notice]")).toContainText(en("account.sessionLost"));
  expect(configurationWrites(fixture)).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

import { expect, test, type Locator, type Page } from "@playwright/test";
import type { TranslationKey } from "../../src/i18n/messages";
import { configurationOf, fixtureClaimId, isConfigurationMutation, mountAccount, rolePermissions, type AccountFixture } from "./account-fixture";
import { en, KEY, settle, strip, stripAction, lifecycle, LITERAL, developmentProfile, PRESETS, configuredProjects, literalShown } from "./account-projects-support";
import { openView, shellNotice } from "./shell-actions";

// ---------------------------------------------------------------------------
// The Configuration view of an account (D3-6). It shows `config.read` (names and structure, never a literal); presets
// are discovered (`test_preset.list`) only on request. Names and literal values are separate operations, literals are
// read only on "Show values" and leave with the view, and nothing restarts the server. An account with `secrets:*` but
// no `config:read` gets the values alone: of the chosen registration when it may read the project, or by a typed
// registration ID when it may not. The fixture decides each operation over the registration's stored configuration as
// the controller does.
// ---------------------------------------------------------------------------

const NEXT_LITERAL = "fixture-literal-9c1e";
const STAGING_LITERAL = "https://staging.fixture.invalid";
const view = (page: Page) => page.locator('[data-configuration-view="web"]');
const part = (page: Page, key: "overview" | "profiles" | "https" | "presets" | "values") => view(page).locator(`[data-configuration-part="${key}"]`);
/** The value one row of the overview shows. */
const fact = (page: Page, key: TranslationKey) =>
  part(page, "overview").locator("dt").filter({ hasText: new RegExp(`^${en(key)}$`) }).locator("+ dd");
const button = (scope: Locator, key: TranslationKey, values?: Record<string, string | number>) => scope.getByRole("button", { name: en(key, values), exact: true });
/** The names of the shown profile as plain text, one per line. */
const namesOf = (page: Page) => part(page, "profiles").getByRole("textbox", { name: en("environment.variables"), exact: true });
const showNamesAsText = (page: Page) => part(page, "profiles").getByRole("tab", { name: en("environment.view.text"), exact: true }).click();
const configurationOps = (fixture: AccountFixture) => fixture.configurationCalls.map(call => call.operation);
const configurationReads = (fixture: AccountFixture, operation: string) => fixture.configurationCalls.filter(call => call.operation === operation);
const configurationWrites = (fixture: AccountFixture) =>
  fixture.configurationCalls.filter(call => isConfigurationMutation(call.operation)).map(call => [call.operation, call.body] as const);
const storedConfiguration = (fixture: AccountFixture) => configurationOf(fixture.projects[0]!.registrations[0]!);

const openConfiguration = async (page: Page) => {
  await openView(page, "dashboard.navConfiguration");
  await expect(view(page)).toBeVisible();
};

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

test("Configuration: the view shows names only; presets are discovered on request and their profile and timeout set", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({
      testEnvironmentProfiles: [{ name: "ci", environment: {}, nodeEnv: "test", requiredVariables: [], policy: { mode: "clean", serverProfile: null } }],
      presets: PRESETS,
    }),
  });
  await openConfiguration(page);
  await expect(fact(page, "accountConfiguration.launchPreset")).toHaveText(en("preset.node"));
  await expect(fact(page, "accountConfiguration.command")).toHaveText("pnpm dev");
  await expect(fact(page, "accountConfiguration.profile")).toHaveText("default");
  await expect(fact(page, "accountConfiguration.tls")).toHaveText(en("tls.off"));
  // Discovery scans the worktrees, so it waits for its own request.
  await settle();
  expect(fixture.configurationCalls.every(call => call.operation === "config.read")).toBe(true);
  expect(fixture.configurationCalls[0]!.body).toEqual({ registrationId: "web" });
  expect(await literalShown(page, LITERAL)).toBe(false);

  await part(page, "presets").locator("[data-discover-presets]").click();
  const preset = part(page, "presets").locator('[data-configuration-preset="node:test"]');
  await expect(preset).toContainText("test");
  await expect(preset).toContainText("node");
  expect(configurationReads(fixture, "test_preset.list").map(call => call.body)).toEqual([{ registrationId: "web" }]);
  await preset.getByRole("button").first().click();
  await expect(preset).toContainText(en("presetTimeout.defaultHint", { seconds: 900 }));

  // The test profile: a structure write, shown once the structure was read again.
  const profileSelect = preset.getByLabel(en("testProfile.label"), { exact: true });
  await expect(profileSelect).toHaveText(en("testProfile.automatic"));
  await chooseOption(page, profileSelect, "ci");
  await expect(shellNotice(page)).toContainText(en("testProfile.assigned", { profile: "ci" }));
  await expect(profileSelect).toHaveText("ci");
  await expect(preset).toContainText(en("testProfile.clean"));
  expect(configurationWrites(fixture)).toEqual([
    ["test_preset.assign_profile", { registrationId: "web", expectedMappingVersion: 1, presetId: "node:test", name: "ci" }],
  ]);
  expect(storedConfiguration(fixture)).toMatchObject({ revision: 4, testPresetProfiles: { "node:test": "ci" } });

  // The timeout carries the worktree it was discovered in and the revision it was decided on.
  const timeout = preset.getByLabel(en("presetTimeout.label"), { exact: true });
  await timeout.fill("120");
  await button(preset, "common.save").click();
  await expect(shellNotice(page)).toContainText(en("presetTimeout.saved", { seconds: 120 }));
  await expect(preset).toContainText(en("presetTimeout.overrideHint", { seconds: 120 }));
  expect(configurationWrites(fixture)[1]).toEqual(["preset.timeout_set", {
    registrationId: "web", expectedMappingVersion: 1, worktreePath: "/fixture/web", presetId: "node:test", timeoutMs: 120_000, expectedRevision: 4,
  }]);
  await button(preset, "presetTimeout.useDefault").click();
  await expect(shellNotice(page)).toContainText(en("presetTimeout.cleared"));
  await expect(preset).toContainText(en("presetTimeout.defaultHint", { seconds: 900 }));
  expect(configurationWrites(fixture)[2]).toEqual(["preset.timeout_set", {
    registrationId: "web", expectedMappingVersion: 1, worktreePath: "/fixture/web", presetId: "node:test", timeoutMs: null, expectedRevision: 5,
  }]);
  expect(storedConfiguration(fixture)).toMatchObject({ revision: 6, testPresetTimeouts: {} });

  // Nothing starts, stops or restarts the server, and no literal was read.
  expect(fixture.lifecycleCalls).toEqual([]);
  expect(await literalShown(page, LITERAL)).toBe(false);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: names and values are separate operations; values are read only on request and leave with the view", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({}, {}, rolePermissions("maintainer", "secrets")) });
  await openConfiguration(page);
  const profiles = part(page, "profiles");
  const names = namesOf(page);
  const showValues = button(profiles, "environment.showValues");
  const saveValues = button(profiles, "environment.saveValues");
  const saveNames = button(profiles, "environment.saveNames");
  const tokenValue = profiles.locator('[data-environment-value="API_TOKEN"] input');
  await showNamesAsText(page);
  await expect(names).toHaveValue("API_TOKEN");
  expect(await literalShown(page, LITERAL)).toBe(false);
  expect([...new Set(configurationOps(fixture))]).toEqual(["config.read"]);

  // A literal is read only on request, stays masked, and leaves with the view.
  await showValues.click();
  await expect(tokenValue).toHaveValue(LITERAL);
  await expect(tokenValue).toHaveAttribute("type", "password");
  expect(configurationReads(fixture, "profile.values_read").map(call => call.body)).toEqual([{ registrationId: "web", name: "default" }]);
  await openView(page, "dashboard.navWorktrees");
  await expect(view(page)).toHaveCount(0);
  expect(await literalShown(page, LITERAL)).toBe(false);
  await openConfiguration(page);
  await expect(showValues).toBeVisible();
  expect(await literalShown(page, LITERAL)).toBe(false);
  expect(configurationReads(fixture, "profile.values_read")).toHaveLength(1);

  // Values: only the changed name is sent.
  await showValues.click();
  await tokenValue.fill(NEXT_LITERAL);
  await saveValues.click();
  await expect(shellNotice(page)).toContainText(en("environment.valuesSaved", { name: "web", profile: "default" }));
  expect(configurationWrites(fixture)).toEqual([
    ["profile.values_set", { registrationId: "web", expectedMappingVersion: 1, name: "default", values: { API_TOKEN: NEXT_LITERAL } }],
  ]);

  // Names: the structure save carries no value, keeps the literal of the retained name, and carries the revision
  // the view shows, which the values write it made advanced.
  const namesRevision = storedConfiguration(fixture).revision;
  await showNamesAsText(page);
  await names.fill("API_TOKEN\nSECOND_NAME");
  await saveNames.click();
  await expect(shellNotice(page)).toContainText(en("environment.saved", { name: "web" }));
  expect(configurationWrites(fixture)[1]).toEqual(["profile.structure_save", {
    registrationId: "web", expectedMappingVersion: 1, name: "default", variableNames: ["API_TOKEN", "SECOND_NAME"], expectedRevision: namesRevision,
  }]);
  expect(storedConfiguration(fixture).environmentProfiles).toEqual([developmentProfile("default", { API_TOKEN: NEXT_LITERAL, SECOND_NAME: null })]);

  // Unsetting a literal is its own control and is sent as null.
  await profiles.getByRole("tab", { name: en("environment.view.list"), exact: true }).click();
  await expect(tokenValue).toHaveValue(NEXT_LITERAL);
  await button(profiles, "environment.unsetValue", { variable: "API_TOKEN" }).click();
  await saveValues.click();
  await expect.poll(() => configurationWrites(fixture).length).toBe(3);
  expect(configurationWrites(fixture)[2]).toEqual(["profile.values_set", { registrationId: "web", expectedMappingVersion: 1, name: "default", values: { API_TOKEN: null } }]);
  await expect.poll(() => storedConfiguration(fixture).environmentProfiles[0]!.environment).toEqual({ API_TOKEN: null, SECOND_NAME: null });

  // A new profile is offered for deletion; once active, neither it nor the default is.
  const deleteProfile = button(profiles, "environment.delete");
  const activate = button(profiles, "environment.activate");
  await button(profiles, "environment.newProfile").click();
  await profiles.getByLabel(en("environment.profileName"), { exact: true }).fill("staging");
  await showNamesAsText(page);
  await names.fill("STAGING_URL");
  const stagingRevision = storedConfiguration(fixture).revision;
  await saveNames.click();
  await expect(deleteProfile).toBeVisible();
  expect(configurationWrites(fixture)[3]).toEqual(["profile.structure_save", {
    registrationId: "web", expectedMappingVersion: 1, name: "staging", variableNames: ["STAGING_URL"], expectedRevision: stagingRevision,
  }]);
  const revision = storedConfiguration(fixture).revision;
  await activate.click();
  await expect(shellNotice(page)).toContainText(en("environment.selected", { profile: "staging" }));
  expect(configurationWrites(fixture)[4]).toEqual(["profile.select", { registrationId: "web", expectedMappingVersion: 1, name: "staging", expectedRevision: revision }]);
  await expect(deleteProfile).toHaveCount(0);
  await expect(activate).toHaveCount(0);
  await chooseOption(page, profiles.getByLabel(en("environment.profile"), { exact: true }), "default");
  await expect(names).toHaveValue("API_TOKEN\nSECOND_NAME");
  await expect(deleteProfile).toHaveCount(0);
  await expect(activate).toBeVisible();
  await expect(fact(page, "accountConfiguration.profile")).toHaveText("staging");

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
  const profiles = part(page, "profiles");
  const saveNames = button(profiles, "environment.saveNames");
  await showNamesAsText(page);
  await namesOf(page).fill("API_TOKEN\nSECOND_NAME");
  await expect(profiles.getByText(en("environment.restartHint"), { exact: true })).toBeVisible();
  await expect(saveNames).toBeDisabled();
  await chooseOption(page, profiles.getByLabel(en("environment.profile"), { exact: true }), "staging");
  await expect(profiles.getByText(en("environment.stopBeforeActivate"), { exact: true })).toBeVisible();
  await expect(button(profiles, "environment.activate")).toBeDisabled();
  // Another profile's names may change while the server runs.
  await namesOf(page).fill("STAGING_URL\nSTAGING_KEY");
  await expect(saveNames).toBeEnabled();

  const https = part(page, "https");
  const mode = https.getByLabel(en("tls.mode"), { exact: true });
  const save = button(https, "common.save");
  await chooseOption(page, mode, en("tls.custom"));
  await expect(https.getByText(en("tls.stopBeforeSave"), { exact: true })).toBeVisible();
  await expect(save).toBeDisabled();
  expect(configurationWrites(fixture)).toEqual([]);

  // Only the user's own stop changes the server.
  await openView(page, "dashboard.navWorktrees");
  await stripAction(page, "row.stop").click();
  await page.getByRole("alertdialog").getByRole("button", { name: en("row.stop"), exact: true }).click();
  await expect(strip(page)).toContainText(en("phase.stopped"));

  // The drafts went with the view.
  await openConfiguration(page);
  await expect(mode).toHaveText(en("tls.off"));
  await expect(https.getByText(en("tls.stopBeforeSave"), { exact: true })).toHaveCount(0);
  await chooseOption(page, mode, en("tls.custom"));
  // Without `projects:create` there is no file picker: the paths are typed.
  await expect(https.getByText(en("tls.typedPathsHint"), { exact: true })).toBeVisible();
  await https.getByLabel(en("tls.privateKey"), { exact: true }).fill("/fixture/certs/dev-key.pem");
  await https.getByLabel(en("tls.certificate"), { exact: true }).fill("/fixture/certs/dev-cert.pem");
  await save.click();
  await expect(shellNotice(page)).toContainText(en("tls.saved", { name: "web" }));
  await expect(fact(page, "accountConfiguration.tls")).toHaveText(en("tls.custom"));
  expect(configurationWrites(fixture)).toEqual([["config.tls_set", {
    registrationId: "web", expectedMappingVersion: 1, mode: "custom", keyPath: "/fixture/certs/dev-key.pem", certPath: "/fixture/certs/dev-cert.pem", caPath: null,
  }]]);
  await settle();
  expect(lifecycle(fixture)).toEqual([["runtime.stop", { registrationId: "web", expectedMappingVersion: 1 }]]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: another session's claim refuses a write with fixed localized text beside the draft, and the structure is read again", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({}, {
      claim: "other", claimWorktreePath: "/fixture/web", forceReleaseClaimId: fixtureClaimId(7), claimHolder: { kind: "agent", accountId: null },
    }),
  });
  await openConfiguration(page);
  await settle();
  const reads = configurationReads(fixture, "config.read").length;
  const https = part(page, "https");
  const mode = https.getByLabel(en("tls.mode"), { exact: true });
  await chooseOption(page, mode, en("tls.generated"));
  await button(https, "common.save").click();
  await expect(https.locator("[data-dialog-failure]"))
    .toHaveText(`${en("projectManage.failure.conflict")} ${en("registration.reason.claimHeld")}`);
  await expect(mode).toHaveText(en("tls.generated"));
  await expect.poll(() => configurationReads(fixture, "config.read").length).toBe(reads + 1);
  expect(configurationWrites(fixture)).toEqual([["config.tls_set", { registrationId: "web", expectedMappingVersion: 1, mode: "generated", keyPath: null, certPath: null, caPath: null }]]);
  expect(storedConfiguration(fixture)).toMatchObject({ revision: 3, tlsMode: "off" });
  await settle();
  expect(configurationWrites(fixture)).toHaveLength(1);
  expect(fixture.lifecycleCalls).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: an activation decided on an older revision is refused, the view offers the new state, and the next decision carries it", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({ environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { STAGING_URL: null })] }),
  });
  await openConfiguration(page);
  const profiles = part(page, "profiles");
  const activate = button(profiles, "environment.activate");
  const profile = profiles.getByLabel(en("environment.profile"), { exact: true });
  await chooseOption(page, profile, "staging");
  // Another session changes the configuration meanwhile.
  Object.assign(storedConfiguration(fixture), { revision: 7, args: ["dev", "--turbo"] });
  await activate.click();
  await expect(profiles.locator("[data-dialog-failure]"))
    .toHaveText(`${en("projectManage.failure.conflict")} ${en("configuration.reason.revisionConflict")}`);
  await expect(fact(page, "accountConfiguration.command")).toHaveText("pnpm dev --turbo");
  await expect(profiles.locator("[data-configuration-changed]")).toContainText(en("environment.changedElsewhere"));
  expect(storedConfiguration(fixture).selectedEnvironmentProfile).toBe("default");

  await button(profiles, "environment.reload").click();
  await expect(profiles.locator("[data-configuration-changed]")).toHaveCount(0);
  await expect(profile).toHaveText("staging");
  await activate.click();
  await expect(shellNotice(page)).toContainText(en("environment.selected", { profile: "staging" }));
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
  await openConfiguration(page);
  await expect(fact(page, "accountConfiguration.profile")).toHaveText("default");

  const profiles = part(page, "profiles");
  await showNamesAsText(page);
  await expect(namesOf(page)).toHaveValue("API_TOKEN");
  await expect(namesOf(page)).toHaveAttribute("readonly", "");
  await expect(profiles.locator('[data-configuration-denied="structure"]')).toHaveText(en("environment.structureDenied"));
  await expect(profiles.locator('[data-configuration-denied="values-read"]')).toHaveText(en("environment.valuesReadDenied"));
  for (const key of ["environment.saveNames", "environment.saveValues", "environment.showValues", "environment.newProfile"] as const) {
    await expect(button(profiles, key)).toHaveCount(0);
  }

  const https = part(page, "https");
  await expect(https.locator('[data-configuration-denied="tls"]')).toHaveText(en("configuration.writeDenied"));
  await expect(https.getByLabel(en("tls.mode"), { exact: true })).toBeDisabled();
  await expect(button(https, "common.save")).toBeDisabled();
  await expect(button(view(page), "project.detach")).toHaveCount(0);

  // A reader holds `tests:read`, so presets are discovered, but their settings are read-only.
  await part(page, "presets").locator("[data-discover-presets]").click();
  const preset = part(page, "presets").locator('[data-configuration-preset="node:test"]');
  await preset.getByRole("button").first().click();
  await expect(preset.locator('[data-configuration-denied="preset"]')).toHaveText(en("configuration.writeDenied"));
  await expect(preset.getByLabel(en("testProfile.label"), { exact: true })).toBeDisabled();
  await expect(preset.getByLabel(en("presetTimeout.label"), { exact: true })).toHaveAttribute("readonly", "");
  await expect(button(preset, "common.save")).toHaveCount(0);

  expect([...new Set(configurationOps(fixture))].sort()).toEqual(["config.read", "test_preset.list"]);
  expect(await literalShown(page, LITERAL)).toBe(false);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: without config:read or secrets the view says so and nothing is read", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({}, {}, ["project:read", "claims:manage", "runtime:control"]) });
  await openConfiguration(page);
  await expect(view(page)).toContainText(en("accountConfiguration.denied"));
  await expect(view(page).locator("[data-configuration-part], [data-configuration-refresh]")).toHaveCount(0);
  await expect(page.locator("[data-account-registration-values]")).toHaveCount(0);
  await settle();
  expect(fixture.configurationCalls).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: with secrets but no config:read the view offers the values alone, never the structure", async ({ page }) => {
  // A permission set no single role gives: it isolates the values-only path of a readable project.
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({
      environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { STAGING_URL: STAGING_LITERAL })],
    }, {}, ["project:read", "secrets:read", "secrets:write"]),
  });
  await openConfiguration(page);
  await expect(view(page).locator("[data-configuration-part]")).toHaveCount(1);
  const values = part(page, "values").locator('[data-account-profile-values="web"]');
  await expect(values).toContainText(en("accountConfiguration.valuesOnlyHint"));
  await settle();
  expect(fixture.configurationCalls).toEqual([]);

  // An empty profile name is the active profile.
  await values.locator("[data-read-values]").click();
  const token = values.locator('[data-environment-value="API_TOKEN"] input');
  await expect(token).toHaveValue(LITERAL);
  await token.fill(NEXT_LITERAL);
  await values.locator("[data-save-values]").click();
  await expect(shellNotice(page)).toContainText(en("accountConfiguration.valuesSavedActive"));

  // A named profile: the shown values go as soon as the name changes.
  await values.getByLabel(en("accountConfiguration.valuesProfile"), { exact: true }).fill("staging");
  await expect.poll(() => literalShown(page, NEXT_LITERAL)).toBe(false);
  await values.locator("[data-read-values]").click();
  await expect(values.locator('[data-environment-value="STAGING_URL"] input')).toHaveValue(STAGING_LITERAL);

  // A name the profile does not declare is refused by the controller, in fixed text.
  await values.getByLabel(en("accountConfiguration.addVariable"), { exact: true }).fill("UNDECLARED");
  await button(values, "accountConfiguration.addVariableAction").click();
  await values.locator('[data-environment-value="UNDECLARED"] input').fill("x");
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
  // Leaving the view drops every literal.
  await openView(page, "dashboard.navWorktrees");
  await expect(view(page)).toHaveCount(0);
  await expect.poll(() => literalShown(page, STAGING_LITERAL)).toBe(false);
  expect(fixture.lifecycleCalls).toEqual([]);
  expectConfigurationTransport(fixture);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: values go with the right to read them, and a right that returns shows none without a new read", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true, clock: true,
    projects: configuredProjects({ environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL })] }, {}, ["project:read", "secrets:read", "secrets:write"]),
  });
  await openConfiguration(page);
  const values = part(page, "values").locator('[data-account-profile-values="web"]');
  await values.locator("[data-read-values]").click();
  await expect(values.locator('[data-environment-value="API_TOKEN"] input')).toHaveValue(LITERAL);

  fixture.projects[0]!.permissions = ["project:read", "secrets:write"];
  await page.clock.fastForward(60_000);
  await expect(values.locator("[data-read-values]")).toHaveCount(0);
  await expect.poll(() => literalShown(page, LITERAL)).toBe(false);

  fixture.projects[0]!.permissions = ["project:read", "secrets:read", "secrets:write"];
  await page.clock.fastForward(60_000);
  await expect(values.locator("[data-read-values]")).toBeVisible();
  expect(await literalShown(page, LITERAL)).toBe(false);
  expect(configurationReads(fixture, "config.environment_values_read")).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test("Configuration: an account with secrets alone lists no project and edits values by a typed registration ID, with nothing else read", async ({ page }) => {
  const fixture = await mountAccount(page, {
    preAuthenticated: true,
    projects: configuredProjects({
      environmentProfiles: [developmentProfile("default", { API_TOKEN: LITERAL }), developmentProfile("staging", { STAGING_URL: null })],
    }, {}, rolePermissions("secrets")),
  });
  // `project.list` releases nothing without `project:read`: Configuration is the view that opens, its entry is open, and
  // nothing on the page calls the missing list a failure.
  await expect(page.locator("[data-configuration-view]")).toHaveCount(0);
  const entry = page.locator("section[data-account-registration-values]");
  const toggle = entry.locator("[data-registration-values-toggle]");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("[data-refresh-failure], [data-projects-incomplete]")).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: en("projectSwitcher.label") })).toHaveCount(0);
  await settle();
  expect(fixture.configurationCalls).toEqual([]);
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
  const token = values.locator('[data-environment-value="API_TOKEN"] input');
  await expect(token).toHaveValue(LITERAL);
  await token.fill(NEXT_LITERAL);
  await values.locator("[data-save-values]").click();
  await expect(target.locator("[data-registration-values-notice]")).toBeVisible();

  // Writing without a read: only the typed names are sent.
  await values.getByLabel(en("accountConfiguration.valuesProfile"), { exact: true }).fill("staging");
  await values.locator("[data-write-values]").click();
  await values.getByLabel(en("accountConfiguration.addVariable"), { exact: true }).fill("STAGING_URL");
  await values.getByRole("button", { name: en("accountConfiguration.addVariableAction"), exact: true }).click();
  await values.locator('[data-environment-value="STAGING_URL"] input').fill(STAGING_LITERAL);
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
  // Only the identity and the list were ever read.
  expect([...new Set(fixture.projectCalls.map(call => call.operation))].sort()).toEqual(["project.list", "session.describe"]);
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
  await entry.locator("[data-registration-values-id]").fill("web");
  await entry.locator("[data-registration-values-open]").click();
  const target = entry.locator('[data-registration-values-target="web"]');
  const values = target.locator('[data-account-profile-values="web"]');
  const token = values.locator('[data-environment-value="API_TOKEN"] input');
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

test("Configuration: its refresh shows another session's change, coming back discovers nothing again, and a refused session ends the session", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({ presets: PRESETS }) });
  await openConfiguration(page);
  const preset = part(page, "presets").locator('[data-configuration-preset="node:test"]');
  await part(page, "presets").locator("[data-discover-presets]").click();
  await expect(preset).toBeVisible();

  storedConfiguration(fixture).args = ["dev", "--turbo"];
  await view(page).locator("[data-configuration-refresh]").click();
  await expect(fact(page, "accountConfiguration.command")).toHaveText("pnpm dev --turbo");
  // The user asked for what is on screen, so the shown presets are discovered again as well.
  await expect.poll(() => configurationReads(fixture, "test_preset.list").length).toBe(2);

  // Opened again, the view shows the presets found before and discovers nothing on its own.
  await openView(page, "dashboard.navWorktrees");
  await expect(view(page)).toHaveCount(0);
  const discoveries = configurationReads(fixture, "test_preset.list").length;
  await openConfiguration(page);
  await expect(fact(page, "accountConfiguration.command")).toHaveText("pnpm dev --turbo");
  await expect(preset).toBeVisible();
  await settle();
  expect(configurationReads(fixture, "test_preset.list")).toHaveLength(discoveries);

  // A 401 on its read ends the session.
  fixture.session = null;
  await view(page).locator("[data-configuration-refresh]").click();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await expect(page.locator("[data-sign-in-notice]")).toContainText(en("account.sessionLost"));
  expect(configurationWrites(fixture)).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

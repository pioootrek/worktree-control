import { expect, test, type Page } from "@playwright/test";
import { FIXTURE_PROJECT_ID, mountAccount, rolePermissions, type AccountFixtureOptions } from "./account-fixture";
import { accountOperationsFixture, setProjectRoles } from "./account-operations-fixture";
import { chooseRegistration, configuredProjects, PRESETS } from "./account-projects-support";
import { administrator } from "./account-support";
import { dashboardFixture, FIXTURE_INSTALLATION_TOKEN, mountDashboard, quiet } from "./dashboard-fixture";
import { mainNavigation, openView, selectLanguage, shellNotice } from "./shell-actions";
import { systemRefusal } from "./system-fixture";
import { accessibilityFaults, keptByBrowser } from "./view-checks";
import { contact, storedWorker, type FixtureWorkers } from "./worker-fixture";
import { translate, type Locale, type TranslationKey, type TranslationValues } from "../../src/i18n/messages";

/**
 * The workers of a project: which can take a test now, their registration, and what is left to do on the other machine.
 * The fixture's machines report only when a test says so.
 */

const en = (key: TranslationKey, values?: TranslationValues) => translate("en", key, values);
const PROJECT = "p-web", OTHER = "p-api";
const FRESH = { state: "satisfied", validUntil: "2030-01-01T00:00:00.000Z" } as const;
const KEY = /^[a-f0-9]{48}$/;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const view = (page: Page) => page.locator("[data-workers-view]");
const row = (page: Page, workerId: string) => page.locator(`[data-worker="${workerId}"]`);
const form = (page: Page) => page.locator("[data-worker-form]");
const guide = (page: Page) => page.locator("[data-worker-guide]");
const save = (page: Page) => page.locator("[data-worker-save]");
const heading = (page: Page) => page.locator("[data-worker-heading]");
const failure = (page: Page) => page.locator("[data-worker-failure]");
const reached = (page: Page) => page.locator("[data-worker-contact]");
const button = (page: Page, key: TranslationKey, values?: TranslationValues) => page.getByRole("button", { name: en(key, values), exact: true });
const nameField = (page: Page, locale: Locale = "en") => page.getByLabel(translate(locale, "workers.name"), { exact: true });
const idField = (page: Page, locale: Locale = "en") => page.getByLabel(translate(locale, "workers.id"), { exact: true });
const preset = (page: Page, id: string) => page.locator("[data-worker-presets]").getByRole("checkbox", { name: id, exact: true });

/** The installation's dashboard with one project, and a second one for a worker that serves both. */
async function mountInstallation(page: Page, change?: (workers: FixtureWorkers) => void, { status, ...options }: Parameters<typeof mountDashboard>[2] & { status?: "archived" } = {}) {
  const data = dashboardFixture();
  const api = structuredClone(data.projects[0]!);
  Object.assign(api.project, { id: "api", name: "Fixture API", port: 3200, repositoryPath: "/fixture/api" });
  data.projects.push(api);
  const fixture = await mountDashboard(page, data, {
    registry: { projects: [{ projectId: OTHER, name: "Fixture API", registrationIds: ["api"] }, { projectId: PROJECT, name: "Fixture Web", registrationIds: ["web"], ...(status ? { status } : {}) }] }, ...options,
  });
  change?.(fixture.workers);
  // The project list opens on its first entry, the other project.
  await chooseRegistration(page, "Fixture Web");
  return fixture;
}
/** An administrator's dashboard. `agent-ci` is the one executor of the project unless `roles` says otherwise. */
async function mountAdministrator(page: Page, change?: (workers: FixtureWorkers) => void, options: AccountFixtureOptions & { agents?: Record<string, ["executor"] | []> } = {}) {
  const { agents = { "agent-ci": ["executor"] }, ...rest } = options;
  const accountOperations = accountOperationsFixture();
  for (const [accountId, roles] of Object.entries(agents)) {
    if (!accountOperations.accounts.has(accountId)) accountOperations.accounts.set(accountId, { ...structuredClone(accountOperations.accounts.get("agent-old")!), accountId: accountId as never, status: "active" });
    setProjectRoles(accountOperations, accountId, FIXTURE_PROJECT_ID, roles);
  }
  const fixture = await mountAccount(page, { ...administrator, freshLogin: FRESH, projects: configuredProjects({ presets: PRESETS }), accountOperations, ...rest });
  change?.(fixture.workers);
  return fixture;
}
async function openWorkers(page: Page, { registration = "Fixture Web", locale = "en" as Locale }: { registration?: string | null; locale?: Locale } = {}) {
  await openView(page, "workers.title", locale);
  if (registration !== null && await view(page).count() === 0 && await page.getByText(en("workers.chooseHint")).count() > 0) await chooseRegistration(page, registration);
  await expect(view(page)).toBeVisible();
}
/** Fills in a new worker with the preset the project has. */
async function fill(page: Page, name = "Office computer") {
  await page.locator("[data-worker-register]").click();
  await nameField(page).fill(name);
  await preset(page, "node:test").check();
}
const sent = ({ calls }: FixtureWorkers) => calls.map(({ body }) => body);
const keys = ({ calls }: FixtureWorkers) => calls.map(({ idempotencyKey }) => idempotencyKey);
/** Decides the next registration alone. */
type Outcome = Awaited<ReturnType<NonNullable<FixtureWorkers["override"]>>>;
function once(workers: FixtureWorkers, outcome: Outcome | Promise<Outcome>) {
  workers.override = () => { workers.override = null; return outcome; };
}

test.describe("the list", () => {
  test("a token session sees each worker's state, says what a silent one needs, and sends its bearer alone", async ({ page }) => {
    const { errors, operations } = await mountInstallation(page, workers => {
      workers.stored = [
        storedWorker("rack", PROJECT, { name: "Server rack", projects: { [PROJECT]: ["node:test", "node:lint"] } }),
        storedWorker("laptop", PROJECT, { name: "Old laptop", lastContactAt: ago(120) }),
        storedWorker("new", PROJECT, { name: "New machine", lastContactAt: null }),
        storedWorker("moved", PROJECT, { name: "Moved machine", accountId: "agent-ci" }),
        storedWorker("elsewhere", OTHER, { name: "Another project's" }),
      ];
    });
    await openWorkers(page);
    await expect(page.locator("[data-worker]")).toHaveCount(4);
    await expect(page.getByText(en("workers.verdict.some", { working: 1, count: 4 }))).toBeVisible();
    await expect(row(page, "rack")).toHaveAttribute("data-standing", "working");
    await expect(row(page, "rack")).toContainText("node:lint");
    await expect(row(page, "laptop")).toContainText(en("workers.state.silent", { age: "2 hours ago" }));
    await expect(row(page, "laptop")).toContainText(en("workers.why.silent"));
    await expect(row(page, "new")).toContainText(en("workers.state.waiting"));
    await expect(row(page, "moved")).toContainText(en("workers.why.registerInstallation"));
    const reads = operations.filter(({ operation }) => operation === "project.status");
    expect(reads.every(({ authorization, productToken }) => authorization === `Bearer ${FIXTURE_INSTALLATION_TOKEN}` && productToken === null)).toBe(true);
    expect(errors).toEqual([]);
  });

  test("an account that may only run tests sees the workers without their accounts and without any action", async ({ page }) => {
    const { errors, workers } = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({}, {}, rolePermissions("operator")) });
    workers.stored = [storedWorker("rack", FIXTURE_PROJECT_ID, { accountId: "agent-ci" })];
    await openWorkers(page);
    await expect(row(page, "rack")).toContainText(en("workers.why.blocked"));
    await expect(row(page, "rack")).not.toContainText("agent-ci");
    await expect(view(page).locator("[data-worker-register], [data-worker-edit], [data-worker-setup], [data-worker-withdraw]")).toHaveCount(0);
    workers.stored = [];
    await button(page, "workers.refresh").click();
    await expect(page.getByText(en("workers.none"))).toBeVisible();
    await expect(page.getByText(en("workers.askAdministrator"))).toBeVisible();
    expect([errors, workers.calls]).toEqual([[], []]);
  });

  test("a session that may not run tests has no such view", async ({ page }) => {
    await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({}, {}, rolePermissions("reader")), search: "?view=workers" });
    await expect(page.getByText(en("shell.viewDenied", { view: en("workers.title"), permission: "tests:run" }))).toBeVisible();
    await expect(mainNavigation(page).getByRole("button", { name: en("workers.title"), exact: true })).toHaveCount(0);
  });

  test("an administrator learns which account lacks its role, goes to grant it, and finds the worker ready", async ({ page }) => {
    const { errors, workers, accountOperations } = await mountAdministrator(page, state => {
      state.stored = [storedWorker("rack", FIXTURE_PROJECT_ID, { accountId: "agent-ci" }), storedWorker("before", FIXTURE_PROJECT_ID, { name: "From before" })];
    }, { agents: { "agent-ci": [] } });
    await openWorkers(page);
    await expect(row(page, "rack")).toHaveAttribute("data-standing", "role");
    await expect(row(page, "rack")).toContainText(en("workers.why.role", { account: "agent-ci" }));
    // Registered by the installation: the operation would have to name an account to withdraw it.
    await expect(row(page, "before")).toContainText(en("workers.why.registerAccount"));
    await expect(row(page, "before").locator("[data-worker-withdraw]")).toHaveCount(0);
    await row(page, "rack").getByRole("button", { name: en("workers.openRoles"), exact: true }).click();
    await expect(page.locator(`[data-roles-project="${FIXTURE_PROJECT_ID}"]`)).toBeVisible();
    setProjectRoles(accountOperations, "agent-ci", FIXTURE_PROJECT_ID, ["executor"]);
    await openWorkers(page);
    await expect(row(page, "rack")).toHaveAttribute("data-standing", "working");
    expect([errors, workers.calls]).toEqual([[], []]);
  });

  test("a project without a worker says what one is and offers the first; a registration outside every project leads to one", async ({ page }) => {
    await mountInstallation(page, undefined, { registry: { projects: [{ projectId: PROJECT, name: "Fixture Web", registrationIds: ["web"] }] } });
    await openWorkers(page);
    await expect(page.getByText(en("workers.none"))).toBeVisible();
    await expect(page.getByText(en("workers.what"))).toBeVisible();
    await expect(page.locator("[data-worker-register]")).toHaveCount(1);
    await chooseRegistration(page, "Fixture API");
    await expect(page.getByText(en("workers.noProject", { name: "Fixture API" }))).toBeVisible();
    await button(page, "project.manage").click();
    await expect(page.getByRole("dialog", { name: en("project.manage") })).toBeVisible();
  });

  test("a failed read keeps the list as an old one, and the next one brings it up to date by itself", async ({ page }) => {
    let fail = false;
    const { workers } = await mountInstallation(page, state => { state.stored = [storedWorker("rack", PROJECT, { name: "Server rack" })]; },
      { operationApi: (_request, operation) => (fail && operation === "project.status" ? systemRefusal("unavailable", 503, "registry_unavailable", null) : null) });
    await openWorkers(page);
    fail = true;
    await button(page, "workers.refresh").click();
    await expect(page.getByText(en("viewState.stale"))).toBeVisible();
    await expect(row(page, "rack")).toBeVisible();
    workers.stored[0]!.name = "Rack A";
    fail = false;
    await expect(row(page, "rack")).toContainText("Rack A", { timeout: 15_000 });
    await expect(page.getByText(en("viewState.stale"))).toHaveCount(0);
  });

  test("an archived project only lets its workers go", async ({ page }) => {
    const { workers } = await mountInstallation(page, state => { state.stored = [storedWorker("rack", PROJECT, { name: "Server rack" })]; }, { status: "archived" });
    await openWorkers(page);
    await expect(page.getByText(en("workers.archived"))).toBeVisible();
    await expect(view(page).locator("[data-worker-register], [data-worker-edit], [data-worker-setup]")).toHaveCount(0);
    await row(page, "rack").locator("[data-worker-withdraw]").click();
    await button(page, "workers.withdraw.confirm").click();
    await expect(page.getByText(en("workers.archivedEmpty"))).toBeVisible();
    expect(sent(workers)).toMatchObject([{ presetIds: [] }]);
  });
});

test.describe("a new worker", () => {
  test("in token mode: from the empty project to the first contact, without a token anywhere", async ({ page }) => {
    await page.addInitScript(() => {
      const record = window as unknown as { copied: string[] };
      record.copied = [];
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (text: string) => { record.copied.push(text); return Promise.resolve(); } } });
    });
    const { workers, errors } = await mountInstallation(page);
    await openWorkers(page);
    await page.locator("[data-worker-register]").click();
    await expect(heading(page)).toBeFocused();
    await expect(page.locator("[data-worker-account]")).toHaveCount(0);
    await nameField(page).fill("Büro komputer 2");
    await expect(idField(page)).toHaveValue("buro-komputer-2");
    // The project's presets are found by the page; another one can be named.
    await preset(page, "node:test").check();
    const other = page.locator("[data-worker-preset-other]");
    await other.fill("not a preset");
    await page.keyboard.press("Enter");
    await expect(page.getByText(en("workers.problem.preset"))).toBeVisible();
    await other.fill("node:build");
    await page.keyboard.press("Enter");
    await expect(preset(page, "node:build")).toBeChecked();
    await expect(form(page)).toBeVisible();
    await save(page).click();

    await expect(guide(page)).toBeVisible();
    await expect(heading(page)).toBeFocused();
    expect(sent(workers)).toEqual([{ projectId: PROJECT, workerId: "buro-komputer-2", name: "Büro komputer 2", presetIds: ["node:test", "node:build"] }]);
    expect(keys(workers)[0]).toMatch(KEY);
    await expect(shellNotice(page)).toContainText(en("workers.saved.new", { name: "Büro komputer 2" }));
    await expect(page.getByText(en("workers.setup.tokenInstallation"))).toBeVisible();
    await button(page, "workers.setup.copy").click();
    const [copied] = await page.evaluate(() => (window as unknown as { copied: string[] }).copied);
    expect(JSON.parse(copied!)).toEqual({ version: 1, worker: {
      workerId: "buro-komputer-2", origin: "https://CONTROLLER_ADDRESS", tokenFile: "/TOKEN_FILE", workspaceRoot: "/WORKSPACE_DIRECTORY",
      mappings: [{ projectId: PROJECT, localProjectId: "LOCAL_PROJECT_ID", sourceCachePath: "/CLONE_DIRECTORY", sourceRemote: "origin", presetIds: ["node:test", "node:build"] }],
    } });
    await expect(page.locator("[data-worker-configuration] mark")).toHaveCount(5);
    await expect(page.locator("[data-worker-blanks] dt")).toHaveCount(5);
    await expect(guide(page)).toContainText(`worktree-control remote-verification submit ${PROJECT} --worker buro-komputer-2 --commit COMMIT_SHA --preset node:test`);

    // The other machine reports, and the page says so by itself.
    await expect(reached(page)).toHaveAttribute("data-worker-contact", "waiting");
    contact(workers, "buro-komputer-2");
    await expect(reached(page)).toHaveAttribute("data-worker-contact", "working", { timeout: 10_000 });
    expect(await page.evaluate(() => document.documentElement.outerHTML)).not.toContain(FIXTURE_INSTALLATION_TOKEN);
    await page.locator("[data-worker-done]").click();
    await expect(row(page, "buro-komputer-2")).toHaveAttribute("data-standing", "working");
    await expect(row(page, "buro-komputer-2").locator("[data-worker-edit]")).toBeFocused();
    expect(errors).toEqual([]);
  });

  test("an open installation says that no token is needed, and gives no file for one", async ({ page }) => {
    const { workers, errors } = await mountInstallation(page, undefined, { openMode: true });
    await openWorkers(page);
    await fill(page);
    await save(page).click();
    await expect(page.locator('[data-worker-stage="token"]')).toContainText(en("workers.setup.tokenOpen"));
    await expect(page.locator("[data-worker-configuration]")).not.toContainText("tokenFile");
    await expect(page.locator("[data-worker-blanks]")).not.toContainText("TOKEN_FILE");
    expect(workers.calls.map(({ authorization }) => authorization)).toEqual([null]);
    expect(errors).toEqual([]);
  });

  test("in account mode the only account that fits is chosen, and the token is described by where it is issued", async ({ page }) => {
    const { workers, errors } = await mountAdministrator(page);
    await openWorkers(page);
    await fill(page);
    await expect(page.locator("[data-worker-account]").getByRole("combobox")).toContainText("agent-ci");
    await expect(page.getByText(en("workers.accountOnly"))).toBeVisible();
    await save(page).click();
    await expect(page.getByText(en("workers.setup.tokenAccount", { account: "agent-ci" }))).toBeVisible();
    expect(sent(workers)).toEqual([{ projectId: FIXTURE_PROJECT_ID, workerId: "office-computer", name: "Office computer", presetIds: ["node:test"], accountId: "agent-ci" }]);
    expect(workers.calls.every(({ authorization, productToken }) => authorization === null && productToken === null)).toBe(true);
    await page.locator('[data-worker-stage="token"]').getByRole("button", { name: en("workers.openAccounts"), exact: true }).click();
    await expect(page.locator("main > header").getByRole("heading", { level: 1 })).toHaveText(en("accountAdmin.title"));
    // The way back leads to the configuration, which still waits.
    await openWorkers(page);
    await expect(guide(page)).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("an account without the executor role is said to be one, and the form waits while the role is granted", async ({ page }) => {
    const { workers, accountOperations, errors } = await mountAdministrator(page, undefined, { agents: { "agent-ci": [], "agent-new": [] } });
    await openWorkers(page);
    await fill(page);
    await save(page).click();
    await expect(page.getByText(en("workers.problem.account"))).toBeVisible();
    const account = page.locator("[data-worker-account]").getByRole("combobox");
    await expect(account).toBeFocused();
    await account.click();
    await expect(page.getByRole("option", { name: /^agent-new/ })).toContainText(en("workers.accountLacks"));
    await page.getByRole("option", { name: /^agent-new/ }).click();
    const hint = page.locator("[data-worker-account-hint]");
    await expect(hint).toContainText(en("workers.accountLacksHint", { account: "agent-new" }));
    await hint.getByRole("button", { name: en("workers.openRoles"), exact: true }).click();
    await expect(page.locator(`[data-roles-project="${FIXTURE_PROJECT_ID}"]`)).toBeVisible();
    setProjectRoles(accountOperations, "agent-new", FIXTURE_PROJECT_ID, ["executor"]);
    await openWorkers(page);
    await expect(nameField(page)).toHaveValue("Office computer");
    await expect(preset(page, "node:test")).toBeChecked();
    await expect(account).toContainText("agent-new");
    await expect(hint).toHaveCount(0);
    await save(page).click();
    await expect(guide(page)).toBeVisible();
    await expect(page.locator("[data-worker-no-token]")).toContainText(en("workers.setup.tokenMissing", { account: "agent-new" }));
    expect(sent(workers)).toMatchObject([{ accountId: "agent-new" }]);
    expect(errors).toEqual([]);
  });

  test("without an agent account the form says where one is made", async ({ page }) => {
    const { accountOperations } = await mountAdministrator(page);
    for (const [accountId, { kind }] of accountOperations.accounts) if (kind === "agent") accountOperations.accounts.delete(accountId);
    await openWorkers(page);
    await page.locator("[data-worker-register]").click();
    await expect(page.getByText(en("workers.accountNone"))).toBeVisible();
    await page.locator("[data-worker-account-hint]").getByRole("button", { name: en("workers.openAccounts"), exact: true }).click();
    await expect(page.locator("main > header").getByRole("heading", { level: 1 })).toHaveText(en("accountAdmin.title"));
  });

  test("a form that is not complete leads to the first field that needs something, by keyboard alone", async ({ page }) => {
    const { workers } = await mountInstallation(page, state => { state.stored = [storedWorker("office", PROJECT)]; });
    await openWorkers(page);
    await page.locator("[data-worker-register]").focus();
    await page.keyboard.press("Enter");
    await expect(heading(page)).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(nameField(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByText(en("workers.problem.name"))).toBeVisible();
    await expect(page.getByText(en("workers.problem.id"))).toHaveCount(0);
    await expect(nameField(page)).toBeFocused();
    // The suggestion goes around the project's other workers; an ID typed by hand stays.
    await page.keyboard.type("Office");
    await expect(idField(page)).toHaveValue("office-2");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Control+a");
    await page.keyboard.type("office");
    await page.keyboard.press("Enter");
    await expect(page.getByText(en("workers.problem.idTaken"))).toBeVisible();
    await expect(idField(page)).toBeFocused();
    await page.keyboard.press("End");
    await page.keyboard.type("-3");
    await nameField(page).fill("Office upstairs");
    await expect(idField(page)).toHaveValue("office-3");
    await page.keyboard.press("Enter");
    await expect(page.getByText(en("workers.problem.presets"))).toBeVisible();
    await expect(page.locator("[data-worker-presets]").getByRole("checkbox").first()).toBeFocused();
    await page.keyboard.press("Space");
    await save(page).focus();
    await page.keyboard.press("Enter");
    await expect(guide(page)).toBeVisible();
    expect(sent(workers)).toMatchObject([{ workerId: "office-3", name: "Office upstairs", presetIds: ["node:test"] }]);
  });

  test("a machine that already works for another project only gets this one added", async ({ page }) => {
    const { workers } = await mountInstallation(page, state => { state.stored = [storedWorker("rack", OTHER, { name: "Rack" })]; });
    await openWorkers(page);
    await fill(page, "Rack");
    await save(page).click();
    await expect(page.getByText(en("workers.setup.joined"))).toBeVisible();
    await expect(reached(page)).toContainText(en("workers.contact.joined"));
    await expect(page.locator('[data-worker-stage="token"]')).toHaveCount(0);
    const entry = JSON.parse((await page.locator("[data-worker-configuration]").textContent())!) as object;
    expect(entry).toEqual({ projectId: PROJECT, localProjectId: "LOCAL_PROJECT_ID", sourceCachePath: "/CLONE_DIRECTORY", sourceRemote: "origin", presetIds: ["node:test"] });
    // A later contact does not turn it into the page of a new machine, nor does a reload.
    contact(workers, "rack");
    await page.reload();
    await expect(page.getByText(en("workers.setup.joined"))).toBeVisible();
    expect(Object.keys(workers.stored[0]!.projects).sort()).toEqual([OTHER, PROJECT]);
  });

  test("the form and the configuration outlast another view and a reload, and the tab keeps no token", async ({ page }) => {
    const { workers } = await mountInstallation(page);
    await openWorkers(page);
    await fill(page);
    await openView(page, "dashboard.navTests");
    await openWorkers(page);
    await expect(nameField(page)).toHaveValue("Office computer");
    await page.reload();
    await expect(nameField(page)).toHaveValue("Office computer");
    await expect(preset(page, "node:test")).toBeChecked();
    await save(page).click();
    await expect(guide(page)).toBeVisible();
    await openView(page, "dashboard.navTests");
    await openWorkers(page);
    await expect(guide(page)).toBeVisible();
    await page.reload();
    await expect(reached(page)).toHaveAttribute("data-worker-contact", "waiting");
    expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-worker-steps"))).not.toContain(FIXTURE_INSTALLATION_TOKEN);
    // Another project has a step of its own.
    await chooseRegistration(page, "Fixture API");
    await expect(page.getByText(en("workers.none"))).toBeVisible();
    await chooseRegistration(page, "Fixture Web");
    await page.locator("[data-worker-back]").click();
    await expect(row(page, "office-computer")).toBeVisible();
    await page.reload();
    await expect(row(page, "office-computer")).toBeVisible();
    // The way to the configuration stays in the list.
    await row(page, "office-computer").locator("[data-worker-setup]").click();
    await expect(page.locator("[data-worker-configuration]")).toBeVisible();
    // Withdrawn meanwhile by somebody else.
    workers.stored = [];
    await expect(page.getByText(en("workers.setup.gone"))).toBeVisible({ timeout: 10_000 });
  });
});

test.describe("a change", () => {
  const RACK = { name: "Rack", projects: { [PROJECT]: ["node:test", "node:lint"] } };

  test("a new name goes back to the list, other presets lead to what the other machine needs", async ({ page }) => {
    const { workers, errors } = await mountInstallation(page, state => { state.stored = [storedWorker("rack", PROJECT, RACK)]; });
    await openWorkers(page);
    await button(page, "workers.editOf", { name: "Rack" }).click();
    await expect(idField(page)).toHaveCount(0);
    await expect(page.getByText(en("workers.nothingChanged"))).toBeVisible();
    await expect(save(page)).toBeDisabled();
    await nameField(page).fill("Rack A");
    await save(page).click();
    await expect(row(page, "rack")).toContainText("Rack A");
    await expect(row(page, "rack").locator("[data-worker-edit]")).toBeFocused();
    await expect(shellNotice(page)).toContainText(en("workers.saved.changed", { name: "Rack A" }));

    await row(page, "rack").locator("[data-worker-edit]").click();
    await preset(page, "node:lint").uncheck();
    await save(page).click();
    await expect(page.getByText(en("workers.setup.presets"))).toBeVisible();
    await expect(page.locator("[data-worker-configuration]")).not.toContainText("node:lint");
    expect(sent(workers)).toEqual([
      { projectId: PROJECT, workerId: "rack", name: "Rack A", presetIds: ["node:test", "node:lint"] }, { projectId: PROJECT, workerId: "rack", name: "Rack A", presetIds: ["node:test"] },
    ]);
    expect(new Set(keys(workers)).size).toBe(2);
    expect(errors).toEqual([]);
  });

  test("another account is confirmed with what it ends, and the question can be left", async ({ page }) => {
    const { workers, errors } = await mountAdministrator(page, state => { state.stored = [storedWorker("rack", FIXTURE_PROJECT_ID, { name: "Rack", accountId: "agent-ci" })]; }, { agents: { "agent-ci": ["executor"], "agent-new": ["executor"] } });
    await openWorkers(page);
    await expect(row(page, "rack")).toContainText(en("workers.signsInAs", { account: "agent-ci" }));
    await row(page, "rack").locator("[data-worker-edit]").click();
    await page.locator("[data-worker-account]").getByRole("combobox").click();
    await page.getByRole("option", { name: /^agent-new/ }).click();
    await save(page).click();
    const question = page.getByRole("alertdialog", { name: en("workers.replace.title", { name: "Rack" }) });
    for (const key of ["workers.replace.ends", "workers.replace.refused", "workers.replace.projects"] as const) await expect(question).toContainText(en(key));
    await expect(question).toContainText(en("workers.replace.account", { account: "agent-new" }));
    await question.getByRole("button", { name: en("common.cancel"), exact: true }).click();
    await expect(save(page)).toBeFocused();
    expect(workers.calls).toEqual([]);
    await save(page).click();
    await question.getByRole("button", { name: en("workers.replace.confirm"), exact: true }).click();
    await expect(page.getByText(en("workers.setup.executor"))).toBeVisible();
    await expect(reached(page)).toHaveAttribute("data-worker-contact", "waiting");
    expect(sent(workers)).toEqual([{ projectId: FIXTURE_PROJECT_ID, workerId: "rack", name: "Rack", presetIds: ["node:test"], accountId: "agent-new", replaceExecutor: true }]);
    expect(errors).toEqual([]);
  });

  test("an ID that belongs to another executor elsewhere is found out by the controller and asked about", async ({ page }) => {
    const { workers } = await mountInstallation(page, state => { state.stored = [storedWorker("rack", OTHER, { name: "Rack", accountId: "agent-ci" })]; });
    await openWorkers(page);
    await fill(page, "Rack");
    await save(page).click();
    const question = page.getByRole("alertdialog", { name: en("workers.replace.title", { name: "Rack" }) });
    await expect(question).toContainText(en("workers.replace.installation"));
    await question.getByRole("button", { name: en("common.cancel"), exact: true }).click();
    await expect(failure(page)).toContainText(en("workers.reason.executorDiffers"));
    await save(page).click();
    await question.getByRole("button", { name: en("workers.replace.confirm"), exact: true }).click();
    await expect(guide(page)).toBeVisible();
    expect(workers.calls.map(({ body }) => (body as { replaceExecutor?: boolean }).replaceExecutor)).toEqual([undefined, undefined, true]);
    expect(new Set(keys(workers)).size).toBe(3);
  });

  test("a worker from another way of signing in is registered again", async ({ page }) => {
    const { workers } = await mountInstallation(page, state => { state.stored = [storedWorker("rack", PROJECT, { ...RACK, accountId: "agent-ci" })]; });
    await openWorkers(page);
    await row(page, "rack").getByRole("button", { name: en("workers.registerAgain"), exact: true }).click();
    await save(page).click();
    await button(page, "workers.replace.confirm").click();
    await expect(page.getByText(en("workers.setup.executor"))).toBeVisible();
    expect(sent(workers)).toMatchObject([{ workerId: "rack", replaceExecutor: true }]);
    expect(workers.stored[0]).toMatchObject({ accountId: null, generation: 2 });
  });

  test("a withdrawal is confirmed, ends the worker here alone, and leaves the focus where work goes on", async ({ page }) => {
    const { workers, errors } = await mountAdministrator(page, state => { state.stored = [storedWorker("rack", FIXTURE_PROJECT_ID, { name: "Rack", accountId: "agent-ci", projects: { [FIXTURE_PROJECT_ID]: ["node:test"], [OTHER]: ["node:test"] } })]; });
    await openWorkers(page);
    const withdraw = button(page, "workers.withdrawOf", { name: "Rack" });
    await withdraw.click();
    const question = page.getByRole("alertdialog", { name: en("workers.withdraw.title", { name: "Rack" }) });
    await expect(question).toContainText(en("workers.withdraw.explain"));
    await page.keyboard.press("Escape");
    await expect(withdraw).toBeFocused();
    expect(workers.calls).toEqual([]);
    await withdraw.click();
    await question.getByRole("button", { name: en("workers.withdraw.confirm"), exact: true }).click();
    await expect(page.getByText(en("workers.none"))).toBeVisible();
    await expect(shellNotice(page)).toContainText(en("workers.withdrawn", { name: "Rack" }));
    await expect(page.locator("[data-worker-register]")).toBeFocused();
    expect(sent(workers)).toEqual([{ projectId: FIXTURE_PROJECT_ID, workerId: "rack", name: "Rack", presetIds: [], accountId: "agent-ci" }]);
    expect(Object.keys(workers.stored[0]!.projects)).toEqual([OTHER]);
    expect(errors).toEqual([]);
  });
});

test.describe("a registration that does not go through", () => {
  test("a login that is too old leads to a new one, and the form waits for it", async ({ page }) => {
    const fixture = await mountAdministrator(page, undefined, { freshLogin: undefined });
    await openWorkers(page);
    await fill(page);
    await save(page).click();
    await expect(failure(page)).toContainText(en("accountAdmin.error.loginStale"));
    await expect(failure(page)).toContainText(en("workers.draftKept"));
    await failure(page).getByRole("button", { name: en("accountAdmin.reauthenticate"), exact: true }).click();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    fixture.freshLogin = FRESH;
    await page.getByLabel("Email address").fill("user@example.com");
    await page.locator("#account-password").fill("fixture-password");
    await page.keyboard.press("Enter");
    await expect(mainNavigation(page)).toBeVisible();
    await openWorkers(page);
    await expect(nameField(page)).toHaveValue("Office computer");
    await save(page).click();
    await expect(guide(page)).toBeVisible();
    expect(fixture.workers.calls).toHaveLength(2);
    // Nothing changed at the first one, so the second is a request of its own.
    expect(new Set(keys(fixture.workers)).size).toBe(2);
    expect(fixture.workers.stored).toHaveLength(1);
  });

  test("a full project offers no other worker, and a full installation says so", async ({ page }) => {
    const { workers } = await mountInstallation(page, state => { state.stored = Array.from({ length: 16 }, (_, index) => storedWorker(`w-${index + 10}`, PROJECT)); });
    await openWorkers(page);
    await expect(page.locator("[data-worker-register]")).toBeDisabled();
    await expect(page.getByText(en("workers.full", { most: 16 }))).toBeVisible();
    workers.stored = Array.from({ length: 64 }, (_, index) => storedWorker(`w-${index + 10}`, OTHER));
    await button(page, "workers.refresh").click();
    await fill(page);
    await save(page).click();
    await expect(failure(page)).toContainText(en("workers.reason.limit", { most: 64 }));
    await expect(nameField(page)).toHaveValue("Office computer");
    // The refusal goes with the next change.
    await nameField(page).fill("Office");
    await expect(failure(page)).toHaveCount(0);
  });

  for (const [reason, category, status, key] of [
    ["worker_account_unavailable", "conflict", 409, "workers.reason.account"], ["worker_project_limit", "conflict", 409, "workers.reason.workerLimit"],
    ["project_worker_limit", "conflict", 409, "workers.reason.projectLimit"], ["project_archived", "conflict", 409, "workers.reason.archived"],
    ["idempotency_conflict", "conflict", 409, "workers.reason.keyUsed"], ["worker_account_not_supported", "invalid_request", 400, "workers.reason.mode"],
    ["permission_denied", "forbidden", 403, "workers.reason.denied"],
  ] as const) {
    test(`a refusal (${reason}) is said in words, and the next attempt has a key of its own`, async ({ page }) => {
      const { workers } = await mountInstallation(page);
      await openWorkers(page);
      await fill(page);
      once(workers, systemRefusal(category, status, reason));
      await save(page).click();
      await expect(failure(page)).toHaveText(en(key, { most: 16 }));
      await save(page).click();
      await expect(guide(page)).toBeVisible();
      expect(new Set(keys(workers)).size).toBe(2);
    });
  }

  test("a lost answer of an accepted registration is settled by the list, without a second request", async ({ page }) => {
    const { workers, errors } = await mountInstallation(page);
    await openWorkers(page);
    await fill(page);
    once(workers, { commit: true, deliver: "abort" });
    await save(page).click();
    await expect(guide(page)).toBeVisible({ timeout: 20_000 });
    expect(workers.calls).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test("a registration that never arrived locks its form and is sent again under its key, also after a reload", async ({ page }) => {
    const { workers } = await mountInstallation(page);
    await openWorkers(page);
    await fill(page);
    once(workers, "abort");
    await save(page).click();
    await expect(failure(page)).toContainText(en("workers.open"));
    await expect(save(page)).toHaveText(en("workers.sendAgain"));
    await expect(nameField(page)).toHaveAttribute("readonly", "");
    await expect(preset(page, "node:test")).toBeDisabled();
    await page.reload();
    await expect(page.locator("[data-worker-open]")).toContainText(en("workers.open"));
    // A refusal of the repeat says nothing of the first attempt.
    once(workers, systemRefusal("busy", 503, "controller_busy", "not_started", "retry"));
    await save(page).click();
    await expect(failure(page)).toContainText(en("workers.open"));
    await save(page).click();
    await expect(guide(page)).toBeVisible();
    expect(workers.calls).toHaveLength(3);
    expect(new Set(keys(workers)).size).toBe(1);
    expect(workers.stored).toHaveLength(1);
  });

  test("an answer that comes while another view is open is there on the return", async ({ page }) => {
    const { workers } = await mountInstallation(page);
    await openWorkers(page);
    await fill(page);
    let answer = () => {};
    once(workers, new Promise<Outcome>(resolve => { answer = () => resolve(null); }));
    await save(page).click();
    await expect(save(page)).toHaveAttribute("aria-disabled", "true");
    await openView(page, "dashboard.navTests");
    await openWorkers(page);
    await expect(nameField(page)).toHaveValue("Office computer");
    await openView(page, "dashboard.navTests");
    answer();
    await expect.poll(() => workers.stored.length).toBe(1);
    await quiet(page);
    await openWorkers(page);
    await expect(guide(page)).toBeVisible();
    expect(workers.calls).toHaveLength(1);
  });

  test("a withdrawal without an answer is said beside the list and repeated under its key", async ({ page }) => {
    const { workers } = await mountInstallation(page, state => { state.stored = [storedWorker("rack", PROJECT, { name: "Rack" })]; });
    await openWorkers(page);
    once(workers, "abort");
    await row(page, "rack").locator("[data-worker-withdraw]").click();
    await button(page, "workers.withdraw.confirm").click();
    const notice = page.locator("[data-worker-withdraw-failure]");
    await expect(notice).toContainText(en("workers.withdraw.failed", { name: "Rack" }));
    await notice.getByRole("button", { name: en("workers.sendAgain"), exact: true }).click();
    await expect(page.getByText(en("workers.none"))).toBeVisible();
    expect(new Set(keys(workers)).size).toBe(1);
    expect(workers.calls).toHaveLength(2);
  });
});

test("on a phone the notice of the last change does not keep the end of a form out of reach", async ({ page }) => {
  const { errors } = await mountAdministrator(page);
  await openWorkers(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await fill(page);
  await save(page).click();
  await expect(guide(page)).toBeVisible();
  await page.locator("[data-worker-done]").click();
  await page.locator("[data-worker-register]").click();
  await nameField(page).fill("Second computer");
  await preset(page, "node:test").check();
  await expect(shellNotice(page)).toContainText(en("workers.saved.new", { name: "Office computer" }));
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const [button, notice] = [await save(page).boundingBox(), await shellNotice(page).boundingBox()];
  expect(button!.y + button!.height).toBeLessThanOrEqual(notice!.y);
  await save(page).click();
  await expect(guide(page)).toHaveAttribute("data-worker-guide", "second-computer");
  expect(errors).toEqual([]);
});

for (const locale of ["en", "pl"] as const) test(`every part fits any width in both themes, also with text of twice the size, in ${locale}`, async ({ page }) => {
  test.setTimeout(90_000);
  const { errors } = await mountAdministrator(page, workers => {
    workers.stored = [
      storedWorker("rack", FIXTURE_PROJECT_ID, { name: "Server rack in the basement of the second building", accountId: "agent-ci", projects: { [FIXTURE_PROJECT_ID]: ["node:test", "node:test:a-preset-with-a-very-long-name-that-does-not-break"] } }),
      storedWorker("laptop", FIXTURE_PROJECT_ID, { lastContactAt: ago(500), accountId: "agent-ci" }), storedWorker("before", FIXTURE_PROJECT_ID), storedWorker("lacks", FIXTURE_PROJECT_ID, { accountId: "agent-new" }),
    ];
  }, { agents: { "agent-ci": ["executor"], "agent-new": [] } });
  if (locale === "pl") await selectLanguage(page);
  await openWorkers(page, { locale });
  const fits = async (width: number, what: string) => {
    // What reaches past the page is named, and every part is looked at in one run.
    const wide = await page.evaluate(most => (document.documentElement.scrollWidth <= most ? [] : [...document.querySelectorAll("body *")]
      .filter(element => element.getBoundingClientRect().right > most + 1).map(element => `${element.tagName} ${Math.round(element.getBoundingClientRect().right)} ${element.textContent?.slice(0, 40)}`)), width);
    expect.soft(wide, `${what} at ${width}`).toEqual([]);
    expect.soft(await accessibilityFaults(view(page)), `${what} at ${width}`).toEqual([]);
  };
  for (const [width, height, theme, size] of [[1440, 1000, "dark", 100], [1366, 768, "light", 100], [768, 1000, "light", 200], [390, 844, "dark", 100], [390, 844, "light", 200], [320, 480, "light", 100]] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(({ dark, scale }) => { document.documentElement.classList.toggle("dark", dark); document.documentElement.style.fontSize = `${scale}%`; }, { dark: theme === "dark", scale: size });
    await expect(row(page, "rack")).toBeVisible();
    await fits(width, "list");
    await row(page, "rack").locator("[data-worker-withdraw]").click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await fits(width, "withdrawal");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await page.locator("[data-worker-register]").click();
    await save(page).click();
    await fits(width, "form");
    await form(page).getByRole("button", { name: translate(locale, "common.cancel"), exact: true }).click();
    await row(page, "lacks").locator("[data-worker-edit]").click();
    await expect(page.locator("[data-worker-account-hint]")).toBeVisible();
    await fits(width, "edit");
    await form(page).getByRole("button", { name: translate(locale, "common.cancel"), exact: true }).click();
    await row(page, "laptop").locator("[data-worker-setup]").click();
    await expect(guide(page)).toBeVisible();
    await fits(width, "setup");
    await page.locator("[data-worker-back]").click();
  }
  expect(await keptByBrowser(page)).not.toContain("wts_");
  expect(errors).toEqual([]);
});

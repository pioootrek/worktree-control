import { expect, test, type Page } from "@playwright/test";
import { FIXTURE_PROJECT_ID, mountAccount, rolePermissions, type AccountFixtureOptions } from "./account-fixture";
import { accountOperationsFixture, LONG_LABEL, setProjectRoles } from "./account-operations-fixture";
import { chooseRegistration, configuredProjects, PRESETS } from "./account-projects-support";
import { administrator } from "./account-support";
import { dashboardFixture, FIXTURE_INSTALLATION_TOKEN, mountDashboard, quiet } from "./dashboard-fixture";
import { mainNavigation, openView, selectLanguage, shellNotice } from "./shell-actions";
import { systemRefusal } from "./system-fixture";
import { accessibilityFaults, keptByBrowser } from "./view-checks";
import { contact, storedWorker, type FixtureWorkers } from "./worker-fixture";
import { REMOTE_FAILURE_GROUPS } from "../../src/shared/contracts/remote-setup-failures";
import { translate, type Locale, type TranslationKey, type TranslationValues } from "../../src/i18n/messages";

/**
 * The workers of a project: which can take a test now, their registration, and what is left to do on the other machine.
 * The fixture's machines report only when a test says so.
 */

const en = (key: TranslationKey, values?: TranslationValues) => translate("en", key, values);
/** An account has no name of its own; the label of its token stands before the ID. */
const CI = `${LONG_LABEL} (agent-ci)`;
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
/** Fills in a new worker with the preset the project has; answers with its ID, the suggested one unless `workerId` is typed in. */
async function fill(page: Page, name = "Office computer", workerId?: string): Promise<string> {
  await page.locator("[data-worker-register]").click();
  await nameField(page).fill(name);
  if (workerId !== undefined) await idField(page).fill(workerId);
  await preset(page, "node:test").check();
  return idField(page).inputValue();
}
/** The user leaves the tab, or comes back to it. */
const hide = (page: Page, hidden: boolean) => page.evaluate(value => {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => value });
  document.dispatchEvent(new Event("visibilitychange"));
}, hidden);
/** Signs in again on the page that asks for it. */
async function signIn(page: Page) {
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
  await page.getByLabel("Email address").fill("user@example.com");
  await page.locator("#account-password").fill("fixture-password");
  await page.keyboard.press("Enter");
  await expect(mainNavigation(page)).toBeVisible();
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
    await expect(row(page, "rack")).toContainText(en("workers.why.role", { account: CI }));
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
    await expect(page.getByText(`${en("workers.archived")} ${en("workers.archivedManage")}`)).toBeVisible();
    // The project is the reason, and not anything the worker lacks.
    await expect(row(page, "rack")).toHaveAttribute("data-standing", "archived");
    await expect(row(page, "rack")).toContainText(en("workers.state.archived"));
    await expect(view(page).locator("[data-worker-register], [data-worker-edit], [data-worker-setup], [data-worker-why]")).toHaveCount(0);
    await row(page, "rack").locator("[data-worker-withdraw]").click();
    await button(page, "workers.withdraw.confirm").click();
    await expect(page.getByText(en("workers.archivedEmpty"))).toBeVisible();
    expect(sent(workers)).toMatchObject([{ presetIds: [] }]);
  });

  test("whoever may only run tests is told that the project is archived too", async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, projects: configuredProjects({}, {}, rolePermissions("operator")) });
    setProjectRoles(fixture.accountOperations, "agent-ci", FIXTURE_PROJECT_ID, ["executor"]);
    fixture.projects.find(({ projectId }) => projectId === FIXTURE_PROJECT_ID)!.status = "archived";
    fixture.workers.stored = [storedWorker("rack", FIXTURE_PROJECT_ID, { accountId: "agent-ci" })];
    await page.reload();
    await openWorkers(page);
    await expect(page.getByText(en("workers.archived"), { exact: true })).toBeVisible();
    await expect(row(page, "rack")).toHaveAttribute("data-standing", "archived");
    await expect(view(page).locator("[data-worker-why]")).toHaveCount(0);
    fixture.workers.stored = [];
    await button(page, "workers.refresh").click();
    await expect(page.getByText(en("workers.archivedEmpty"))).toBeVisible();
    await expect(page.getByText(en("workers.askAdministrator"))).toHaveCount(0);
  });

  test("nobody asks while the tab is hidden, and the page catches up when it is shown", async ({ page }) => {
    const { workers, operations } = await mountInstallation(page, state => { state.stored = [storedWorker("rack", PROJECT, { name: "Rack", lastContactAt: null })]; });
    await openWorkers(page);
    await row(page, "rack").locator("[data-worker-setup]").click();
    await expect(reached(page)).toHaveAttribute("data-worker-contact", "waiting");
    await hide(page, true);
    await quiet(page);
    const reads = () => operations.filter(({ operation }) => operation === "project.status").length;
    const before = reads();
    contact(workers, "rack");
    // Longer than the pace of a page that waits.
    await page.waitForTimeout(4_000);
    expect(reads()).toBe(before);
    await hide(page, false);
    await expect(reached(page)).toHaveAttribute("data-worker-contact", "working", { timeout: 2_000 });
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
    await expect(idField(page)).toHaveValue(/^buro-komputer-2-[a-z0-9]{4}$/);
    const workerId = await idField(page).inputValue();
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
    expect(sent(workers)).toEqual([{ projectId: PROJECT, workerId, name: "Büro komputer 2", presetIds: ["node:test", "node:build"] }]);
    expect(keys(workers)[0]).toMatch(KEY);
    await expect(shellNotice(page)).toContainText(en("workers.saved.new", { name: "Büro komputer 2" }));
    await expect(page.getByText(en("workers.setup.tokenInstallation"))).toBeVisible();
    await expect(page.locator('[data-worker-token-note="power"]')).toContainText(en("workers.setup.tokenPower"));
    // What a first worker needs besides: this controller's own port, and no command that empties a file in use.
    await expect(page.locator('[data-worker-stage="prepare"]')).toContainText(en("workers.setup.listener"));
    await expect(page.locator('[data-worker-stage="token"]')).toContainText(en("workers.setup.tokenFile"));
    // One finished file. The box decides whether it installs dependencies, and the pnpm file in it is pnpm's own.
    const dependencies = page.locator("[data-worker-dependencies]"), copy = button(page, "workers.setup.copyFile", { name: "worker.json" });
    const entry = { projectId: PROJECT, localProjectId: "LOCAL_PROJECT_ID", sourceCachePath: "/CLONE_DIRECTORY", sourceRemote: "origin", presetIds: ["node:test", "node:build"] };
    const file = (mapping: object) => ({ version: 1, worker: { workerId, origin: "https://CONTROLLER_ADDRESS", tokenFile: "/TOKEN_FILE", workspaceRoot: "/WORKSPACE_DIRECTORY", mappings: [mapping] } });
    const copied = async () => JSON.parse((await page.evaluate(() => (window as unknown as { copied: string[] }).copied)).at(-1)!) as unknown;
    await expect(dependencies).toBeChecked();
    await copy.click();
    expect(await copied()).toEqual(file({ ...entry, dependencySetup: { kind: "pnpm", nodeExecutable: "/NODE_PROGRAM", nodeVersion: "NODE_VERSION",
      pnpmEntryPoint: "/PNPM_DIRECTORY/node_modules/pnpm/bin/pnpm.mjs", pnpmVersion: "PNPM_VERSION", scripts: "ignore" } }));
    await expect(page.locator("[data-worker-blanks] dt")).toHaveCount(9);
    await expect(page.locator('[data-worker-stage="file"]')).toContainText("npm install --prefix /PNPM_DIRECTORY pnpm@PNPM_VERSION");
    await page.getByLabel(en("workers.setup.dependencies"), { exact: true }).press("Space");
    await expect(dependencies).not.toBeChecked();
    await copy.click();
    expect(await copied()).toEqual(file(entry));
    await expect(page.locator("[data-worker-configuration] mark")).toHaveText(["CONTROLLER_ADDRESS", "/TOKEN_FILE", "/WORKSPACE_DIRECTORY", "LOCAL_PROJECT_ID", "/CLONE_DIRECTORY"]);
    await expect(page.locator("[data-worker-blanks] dt")).toHaveCount(5);
    await expect(page.locator('[data-worker-stage="file"]')).not.toContainText("pnpm@PNPM_VERSION");
    // The worker's own dashboard stays off the network, also with a certificate of a private authority.
    await expect(page.locator('[data-worker-stage="start"] mark')).toHaveText(["/CONFIGURATION_FILE", "/CERTIFICATE_FILE", "/CONFIGURATION_FILE"]);
    await expect(page.locator('[data-worker-stage="start"] code').filter({ hasText: "worktree-control start --host 127.0.0.1 " })).toHaveCount(2);
    // The port of this controller, for whom it is the first worker.
    await expect(guide(page)).not.toContainText("listener.json");
    await button(page, "workers.setup.listenerShow").click();
    await expect(page.locator('[data-worker-configuration="listener.json"]')).toContainText('"port": 8443');
    await button(page, "workers.setup.listenerShow").click();
    await expect(guide(page)).toContainText(`worktree-control remote-verification submit ${PROJECT} --worker ${workerId} --commit COMMIT_SHA --preset node:test --text`);
    await expect(guide(page)).toContainText("worktree-control remote-verification status REQUEST_ID --text");
    // What a code of the result means, for every code.
    await button(page, "workers.failures.show").click();
    await expect(page.locator('[data-worker-disclosure="failures"] dt')).toHaveCount(Object.values(REMOTE_FAILURE_GROUPS).flat().length);
    await expect(page.locator('[data-worker-disclosure="failures"]')).toContainText(en("workers.failure.dependency_lockfile_outdated"));

    // The other machine reports, and the page says so by itself.
    await expect(reached(page)).toHaveAttribute("data-worker-contact", "waiting");
    const help = page.locator("[data-worker-help]");
    await expect(help).not.toContainText("worker_exchange_unreachable");
    await help.getByRole("button", { name: en("workers.help.title"), exact: true }).click();
    for (const code of ["worker_setup_problem", "worker_exchange_unreachable", "worker_credential_unusable", "worker_exchange_refused"]) await expect(help).toContainText(code);
    contact(workers, workerId);
    await expect(reached(page)).toHaveAttribute("data-worker-contact", "working", { timeout: 10_000 });
    await expect(help).toHaveCount(0);
    // The steps stay until the user leaves them: the last one is still to come.
    await expect(page.locator('[data-worker-configuration="worker.json"]')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.outerHTML)).not.toContain(FIXTURE_INSTALLATION_TOKEN);
    await page.locator("[data-worker-done]").click();
    await expect(row(page, workerId)).toHaveAttribute("data-standing", "working");
    await expect(row(page, workerId).locator("[data-worker-edit]")).toBeFocused();
    // Its machine has a token file now: the page of a worker at work does not lead through the steps again.
    await row(page, workerId).locator("[data-worker-setup]").click();
    await expect(page.getByText(en("workers.setup.known"))).toBeVisible();
    await expect(guide(page)).not.toContainText("umask 077 && read");
    await button(page, "workers.setup.all").click();
    await expect(guide(page)).toContainText("(umask 077 && read -rs token && printf %s \"$token\" > /TOKEN_FILE)");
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
    await expect(page.locator("[data-worker-token-note]")).toHaveCount(0);
    expect(workers.calls.map(({ authorization }) => authorization)).toEqual([null]);
    expect(errors).toEqual([]);
  });

  test("in account mode the only account that fits is chosen, and the token is described by where it is issued", async ({ page }) => {
    const { workers, errors } = await mountAdministrator(page);
    await openWorkers(page);
    const workerId = await fill(page);
    await expect(page.locator("[data-worker-account]").getByRole("combobox")).toContainText("agent-ci");
    await expect(page.getByText(en("workers.accountOnly"))).toBeVisible();
    await save(page).click();
    await expect(page.getByText(en("workers.setup.tokenAccount", { account: CI }))).toBeVisible();
    expect(sent(workers)).toEqual([{ projectId: FIXTURE_PROJECT_ID, workerId, name: "Office computer", presetIds: ["node:test"], accountId: "agent-ci" }]);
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
    await expect(page.locator('[data-worker-token-note="none"]')).toContainText(en("workers.setup.tokenMissing", { account: "agent-new" }));
    expect(sent(workers)).toMatchObject([{ accountId: "agent-new" }]);
    expect(errors).toEqual([]);
  });

  test("without an agent account the form says where one is made", async ({ page }) => {
    const { accountOperations } = await mountAdministrator(page);
    for (const [accountId, { kind }] of accountOperations.accounts) if (kind === "agent") accountOperations.accounts.delete(accountId);
    await openWorkers(page);
    await page.locator("[data-worker-register]").click();
    await expect(page.getByText(en("workers.accountNone"))).toBeVisible();
    // No field can take the focus here, so the problem is said aloud.
    await nameField(page).fill("Office computer");
    await preset(page, "node:test").check();
    await save(page).click();
    await expect(page.locator("[data-worker-account]").getByRole("alert")).toHaveText(en("workers.problem.account"));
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
    // The end of the suggestion stays the same while the name changes; an ID typed by hand stays as it is.
    await page.keyboard.type("Offic");
    const end = (await idField(page).inputValue()).slice(-5);
    expect(end).toMatch(/^-[a-z0-9]{4}$/);
    await page.keyboard.type("e");
    await expect(idField(page)).toHaveValue(`office${end}`);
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

  test("a machine that already works for another project, named by its ID, only gets this one added", async ({ page }) => {
    const { workers } = await mountInstallation(page, state => { state.stored = [storedWorker("rack", OTHER, { name: "Rack" })]; });
    await openWorkers(page);
    await fill(page, "Rack", "rack");
    await save(page).click();
    await expect(page.getByText(en("workers.setup.joined"))).toBeVisible();
    await expect(reached(page)).toContainText(en("workers.contact.joined"));
    // Its terminal of the first time may be closed, and with it the path to the command.
    await expect(guide(page)).toContainText('export PATH="$HOME/.local/worktree-control/bin:$PATH"');
    await expect(page.locator('[data-worker-stage="token"]')).toHaveCount(0);
    await page.locator("[data-worker-dependencies]").uncheck();
    const entry = JSON.parse((await page.locator("[data-worker-configuration]").textContent())!) as object;
    expect(entry).toEqual({ projectId: PROJECT, localProjectId: "LOCAL_PROJECT_ID", sourceCachePath: "/CLONE_DIRECTORY", sourceRemote: "origin", presetIds: ["node:test"] });
    // A later contact does not turn it into the page of a new machine, nor does a reload.
    contact(workers, "rack");
    await page.reload();
    await expect(page.getByText(en("workers.setup.joined"))).toBeVisible();
    expect(Object.keys(workers.stored[0]!.projects).sort()).toEqual([OTHER, PROJECT]);
    // A new machine under an ID that was used before finds every step here as well.
    await button(page, "workers.setup.all").click();
    await expect(page.locator('[data-worker-stage="token"]')).toBeVisible();
  });

  test("a machine named like one of another project gets a worker of its own", async ({ page }) => {
    const { workers } = await mountInstallation(page, state => { state.stored = [storedWorker("ci", OTHER, { name: "CI" })]; });
    await openWorkers(page);
    const workerId = await fill(page, "CI");
    await save(page).click();
    await expect(page.getByText(en("workers.setup.explain"))).toBeVisible();
    expect(workers.stored.map(worker => [worker.workerId, Object.keys(worker.projects)])).toEqual([["ci", [OTHER]], [workerId, [PROJECT]]]);
  });

  test("more presets than a worker can have are counted before anything is sent", async ({ page }) => {
    const { workers } = await mountInstallation(page);
    await openWorkers(page);
    await fill(page);
    const other = page.locator("[data-worker-preset-other]");
    for (let index = 0; index < 16; index++) { await other.fill(`extra:${index}`); await page.keyboard.press("Enter"); }
    await expect(page.locator("[data-worker-presets]")).toContainText(en("workers.problem.presetsMany", { most: 16 }));
    await save(page).click();
    await expect(form(page)).toBeVisible();
    expect(workers.calls).toEqual([]);
    await page.getByLabel(en("workers.presetsFilter"), { exact: true }).fill("extra:15");
    await preset(page, "extra:15").click();
    await save(page).click();
    await expect(guide(page)).toBeVisible();
  });

  test("an installation with more accounts than the page reads takes the ID typed in", async ({ page }) => {
    const { workers, accountOperations } = await mountAdministrator(page);
    const model = accountOperations.accounts.get("agent-ci")!;
    // Read in the order of their IDs, twenty at a time: the last ones are past the end of what the page asks for.
    for (let index = 0; index < 520; index++) accountOperations.accounts.set(`agent-${1000 + index}`, { ...model, accountId: `agent-${1000 + index}` as never, kind: "human", roles: { installation: [], projects: [] } });
    accountOperations.accounts.set("zz-late", { ...structuredClone(model), accountId: "zz-late" as never });
    await openWorkers(page);
    await fill(page);
    const typed = page.locator("[data-worker-account]").getByRole("textbox", { name: en("workers.accountId"), exact: true });
    await typed.fill("zz-late", { timeout: 20_000 });
    await save(page).click();
    await expect(guide(page)).toBeVisible();
    expect(sent(workers)).toMatchObject([{ accountId: "zz-late" }]);
  });

  test("accounts that cannot be read leave a field for the ID", async ({ page }) => {
    const { workers, accountOperations } = await mountAdministrator(page);
    accountOperations.override = ({ operation }) => (operation === "account.list" ? systemRefusal("unavailable", 503, "database_unavailable", null) : null);
    await openWorkers(page);
    await fill(page);
    const account = page.locator("[data-worker-account]");
    await expect(account.getByRole("combobox")).toHaveCount(0);
    await save(page).click();
    await expect(account.getByRole("textbox")).toBeFocused();
    await account.getByRole("textbox").fill("agent-ci");
    await save(page).click();
    await expect(guide(page)).toBeVisible();
    expect(sent(workers)).toMatchObject([{ accountId: "agent-ci" }]);
  });

  test("the form and the configuration outlast another view and a reload, and the tab keeps no token", async ({ page }) => {
    const { workers } = await mountInstallation(page);
    await openWorkers(page);
    const workerId = await fill(page);
    await openView(page, "dashboard.navTests");
    await openWorkers(page);
    await expect(nameField(page)).toHaveValue("Office computer");
    await page.reload();
    await expect(nameField(page)).toHaveValue("Office computer");
    // The name changes the ID again, and its end is the one the form began with.
    await nameField(page).fill("Office");
    await expect(idField(page)).toHaveValue(`office${workerId.slice(-5)}`);
    await nameField(page).fill("Office computer");
    await expect(idField(page)).toHaveValue(workerId);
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
    await expect(row(page, workerId)).toBeVisible();
    await page.reload();
    await expect(row(page, workerId)).toBeVisible();
    // The way to the configuration stays in the list.
    await row(page, workerId).locator("[data-worker-setup]").click();
    await expect(page.locator("[data-worker-configuration]")).toBeVisible();
    // Withdrawn meanwhile by somebody else.
    workers.stored = [];
    await expect(page.getByText(en("workers.setup.gone"))).toBeVisible({ timeout: 10_000 });
    // The next read asks again, which changes nothing the page knows.
    let release = () => {};
    const asked = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/operations/project.status", async route => { await asked; await route.fallback(); });
    await page.evaluate(() => { Date.now = (now => () => now() + 5_000)(Date.now); window.dispatchEvent(new Event("focus")); });
    await page.waitForTimeout(300);
    await expect(page.getByText(en("workers.setup.gone"))).toBeVisible();
    release();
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
    await expect(page.locator("[data-worker-configuration]")).toHaveText('"presetIds": [ "node:test" ]');
    // Its token file is in use: the command that writes one is out of the way.
    await expect(page.locator("[data-worker-stage]")).toHaveCount(2);
    await expect(guide(page)).not.toContainText("umask 077 && read");
    expect(sent(workers)).toEqual([
      { projectId: PROJECT, workerId: "rack", name: "Rack A", presetIds: ["node:test", "node:lint"] }, { projectId: PROJECT, workerId: "rack", name: "Rack A", presetIds: ["node:test"] },
    ]);
    expect(new Set(keys(workers)).size).toBe(2);
    expect(errors).toEqual([]);
  });

  test("the page of the next steps waits for the changed worker, and never shows the presets it had", async ({ page }) => {
    const { errors } = await mountInstallation(page, state => { state.stored = [storedWorker("rack", PROJECT, RACK)]; });
    await openWorkers(page);
    await row(page, "rack").locator("[data-worker-edit]").click();
    await preset(page, "node:lint").uncheck();
    let answer = () => {};
    const asked = new Promise<void>(resolve => { answer = resolve; });
    await page.route("**/api/operations/project.status", async route => { await asked; await route.fallback(); });
    await save(page).click();
    await expect(heading(page)).toHaveText(en("workers.setup.reading"));
    await expect(heading(page)).toBeFocused();
    await expect(page.locator("[data-worker-configuration]")).toHaveCount(0);
    answer();
    await expect(page.locator("[data-worker-configuration]")).toHaveText('"presetIds": [ "node:test" ]');
    await expect(heading(page)).toBeFocused();
    expect(errors).toEqual([]);
  });

  test("another account and other presets at once lead to both steps", async ({ page }) => {
    const { workers, errors } = await mountAdministrator(page, state => { state.stored = [storedWorker("rack", FIXTURE_PROJECT_ID, { name: "Rack", accountId: "agent-ci" })]; }, { agents: { "agent-ci": ["executor"], "agent-new": ["executor"] } });
    await openWorkers(page);
    await row(page, "rack").locator("[data-worker-edit]").click();
    await page.locator("[data-worker-account]").getByRole("combobox").click();
    await page.getByRole("option", { name: /^agent-new/ }).click();
    await page.locator("[data-worker-preset-other]").fill("node:build");
    await page.keyboard.press("Enter");
    await save(page).click();
    await page.getByRole("alertdialog").getByRole("button", { name: en("workers.replace.confirm"), exact: true }).click();
    await expect(page.getByText(en("workers.setup.renewed"))).toBeVisible();
    expect(await page.locator("[data-worker-stage]").evaluateAll(stages => stages.map(stage => stage.getAttribute("data-worker-stage")))).toEqual(["newToken", "presets", "restart"]);
    await expect(page.locator("[data-worker-configuration]")).toHaveText('"presetIds": [ "node:test", "node:build" ]');
    expect(sent(workers)).toEqual([{ projectId: FIXTURE_PROJECT_ID, workerId: "rack", name: "Rack", presetIds: ["node:test", "node:build"], accountId: "agent-new", replaceExecutor: true }]);
    expect(errors).toEqual([]);
  });

  test("another account is confirmed with what it ends, and the question can be left", async ({ page }) => {
    const { workers, errors } = await mountAdministrator(page, state => { state.stored = [storedWorker("rack", FIXTURE_PROJECT_ID, { name: "Rack", accountId: "agent-ci" })]; }, { agents: { "agent-ci": ["executor"], "agent-new": ["executor"] } });
    await openWorkers(page);
    await expect(row(page, "rack")).toContainText(en("workers.signsInAs", { account: CI }));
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

  test("an account without its role is no change of whom the worker acts as", async ({ page }) => {
    const { workers } = await mountAdministrator(page, state => { state.stored = [storedWorker("rack", FIXTURE_PROJECT_ID, { name: "Rack", accountId: "agent-ci" })]; }, { agents: { "agent-ci": [] } });
    await openWorkers(page);
    await row(page, "rack").locator("[data-worker-edit]").click();
    await expect(page.getByText(en("workers.nothingChanged"))).toBeVisible();
    await expect(save(page)).toBeDisabled();
    await expect(save(page)).toHaveText(en("workers.save"));
    const other = page.locator("[data-worker-preset-other]");
    await other.fill("node:build");
    await page.keyboard.press("Enter");
    await save(page).click();
    await expect(page.getByText(en("workers.setup.presets"))).toBeVisible();
    await expect(page.getByText(en("workers.setup.executor"))).toHaveCount(0);
    expect(sent(workers)).toEqual([{ projectId: FIXTURE_PROJECT_ID, workerId: "rack", name: "Rack", presetIds: ["node:test", "node:build"], accountId: "agent-ci" }]);
  });

  test("a worker whose account is gone says so, and another account has to be chosen", async ({ page }) => {
    const { accountOperations } = await mountAdministrator(page, state => { state.stored = [storedWorker("rack", FIXTURE_PROJECT_ID, { name: "Rack", accountId: "agent-gone" })]; });
    expect(accountOperations.accounts.has("agent-gone")).toBe(false);
    await openWorkers(page);
    await row(page, "rack").locator("[data-worker-edit]").click();
    await expect(page.locator("[data-worker-account-hint]")).toHaveText(en("workers.accountGone", { account: "agent-gone" }));
    await page.locator("[data-worker-account]").getByRole("combobox").click();
    await page.getByRole("option", { name: /^agent-ci/ }).click();
    await expect(page.locator("[data-worker-account-hint]")).toHaveCount(0);
    await expect(save(page)).toHaveText(en("workers.registerAgain"));
  });

  test("an ID that is taken leads to another one first, and only the same machine takes it over", async ({ page }) => {
    const { workers } = await mountInstallation(page, state => { state.stored = [storedWorker("rack", OTHER, { name: "Rack", accountId: "agent-ci" })]; });
    await openWorkers(page);
    await fill(page, "Rack", "rack");
    await save(page).click();
    const question = page.getByRole("alertdialog", { name: en("workers.exists.title", { id: "rack" }) });
    await expect(question).toContainText(en("workers.exists.explain"));
    await expect(question).toContainText(en("workers.replace.installation"));
    const rename = question.getByRole("button", { name: en("workers.exists.change"), exact: true });
    await expect(rename).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(idField(page)).toBeFocused();
    await expect(failure(page)).toContainText(en("workers.reason.executorDiffers"));
    expect(workers.stored).toHaveLength(1);
    await save(page).click();
    await question.getByRole("button", { name: en("workers.exists.take"), exact: true }).click();
    // The same machine: it has a file for its other project, and lacks the new token and this project.
    await expect(page.getByText(en("workers.setup.taken"))).toBeVisible();
    await expect(page.locator("[data-worker-stage]")).toHaveCount(5);
    await expect(guide(page)).toContainText(en("workers.setup.tokenReplace"));
    await expect(guide(page)).toContainText("read -rs token");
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
    await expect(page.locator("[data-worker-withdraw-renews]")).toHaveCount(0);
    await question.getByRole("button", { name: en("workers.withdraw.confirm"), exact: true }).click();
    await expect(page.getByText(en("workers.none"))).toBeVisible();
    await expect(shellNotice(page)).toContainText(en("workers.withdrawn", { name: "Rack" }));
    await expect(page.locator("[data-worker-register]")).toBeFocused();
    expect(sent(workers)).toEqual([{ projectId: FIXTURE_PROJECT_ID, workerId: "rack", name: "Rack", presetIds: [], accountId: "agent-ci" }]);
    expect(Object.keys(workers.stored[0]!.projects)).toEqual([OTHER]);
    expect(errors).toEqual([]);
  });
});

test.describe("a withdrawal after the way of signing in has changed", () => {
  for (const openMode of [false, true]) test(`says that it registers the worker anew in all its projects, in ${openMode ? "open" : "token"} mode`, async ({ page }) => {
    const { workers, errors } = await mountInstallation(page, state => {
      state.stored = [storedWorker("rack", PROJECT, { name: "Rack", accountId: "agent-ci", projects: { [PROJECT]: ["node:test"], [OTHER]: ["node:test"] } })];
    }, { openMode });
    await openWorkers(page);
    await row(page, "rack").locator("[data-worker-withdraw]").click();
    const question = page.getByRole("alertdialog", { name: en("workers.withdraw.title", { name: "Rack" }) });
    for (const key of ["workers.withdraw.renews", openMode ? "workers.withdraw.renewsOpen" : "workers.withdraw.renewsToken", "workers.replace.ends", openMode ? "workers.replace.refusedOpen" : "workers.replace.refused"] as const) await expect(question).toContainText(en(key));
    await expect(question).not.toContainText(en("workers.withdraw.explain"));
    expect(workers.calls).toEqual([]);
    await question.getByRole("button", { name: en("workers.withdraw.confirm"), exact: true }).click();
    await expect(page.getByText(en("workers.none"))).toBeVisible();
    expect(sent(workers)).toEqual([{ projectId: PROJECT, workerId: "rack", name: "Rack", presetIds: [], replaceExecutor: true }]);
    // What the question said: the other project has a worker of the installation now.
    await chooseRegistration(page, "Fixture API");
    await expect(row(page, "rack")).toHaveAttribute("data-standing", "waiting");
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
    fixture.freshLogin = FRESH;
    await signIn(page);
    await openWorkers(page);
    await expect(nameField(page)).toHaveValue("Office computer");
    await save(page).click();
    await expect(guide(page)).toBeVisible();
    expect(fixture.workers.calls).toHaveLength(2);
    // Nothing changed at the first one, so the second is a request of its own.
    expect(new Set(keys(fixture.workers)).size).toBe(2);
    expect(fixture.workers.stored).toHaveLength(1);
  });

  test("a login that ended with the request leaves its outcome open, and the same request goes out again after the next one", async ({ page }) => {
    const fixture = await mountAdministrator(page);
    await openWorkers(page);
    await fill(page);
    fixture.session = null;
    await save(page).click();
    await signIn(page);
    await openWorkers(page);
    await expect(page.locator("[data-worker-open]")).toContainText(en("workers.open"));
    await expect(nameField(page)).toHaveAttribute("readonly", "");
    await expect(save(page)).toHaveText(en("workers.sendAgain"));
    await save(page).click();
    await expect(guide(page)).toBeVisible();
    expect(fixture.workers.calls).toHaveLength(2);
    expect(new Set(keys(fixture.workers)).size).toBe(1);
    expect(fixture.workers.stored).toHaveLength(1);
  });

  test("the first attempt still runs, and later turns out to be lost at the controller: only then the key changes", async ({ page }) => {
    const { workers } = await mountInstallation(page);
    await openWorkers(page);
    await fill(page);
    once(workers, "abort");
    await save(page).click();
    await expect(failure(page)).toContainText(en("workers.open"));
    once(workers, systemRefusal("conflict", 409, "request_in_progress"));
    await save(page).click();
    await expect.poll(() => workers.calls.length).toBe(2);
    await expect(failure(page)).toContainText(en("workers.open"));
    once(workers, systemRefusal("conflict", 409, "previous_attempt_outcome_unknown", null, "inspect_first"));
    await expect(save(page)).not.toHaveAttribute("aria-disabled", "true");
    await save(page).click();
    await expect.poll(() => workers.calls.length).toBe(3);
    await expect(save(page)).not.toHaveAttribute("aria-disabled", "true");
    await expect(save(page)).toHaveText(en("workers.sendAgain"));
    await save(page).click();
    await expect(guide(page)).toBeVisible();
    const [first, second, third, fourth] = keys(workers);
    expect([second, third]).toEqual([first, first]);
    expect(fourth).toMatch(KEY);
    expect(fourth).not.toBe(first);
    expect(new Set(sent(workers).map(body => JSON.stringify(body))).size).toBe(1);
    expect(workers.stored).toHaveLength(1);
  });

  test("the way back from an open registration asks first", async ({ page }) => {
    const { workers } = await mountInstallation(page);
    await openWorkers(page);
    await fill(page);
    once(workers, "abort");
    await save(page).click();
    await expect(failure(page)).toContainText(en("workers.open"));
    const back = page.locator("[data-worker-cancel]");
    await back.click();
    const question = page.getByRole("alertdialog", { name: en("workers.leave.title") });
    await expect(question).toContainText(en("workers.leave.explain"));
    await page.keyboard.press("Escape");
    await expect(back).toBeFocused();
    await expect(save(page)).toHaveText(en("workers.sendAgain"));
    await back.click();
    await question.getByRole("button", { name: en("workers.backToList"), exact: true }).click();
    await expect(page.getByText(en("workers.none"))).toBeVisible();
    await expect(page.locator("[data-worker-register]")).toBeFocused();
    await page.reload();
    await expect(page.getByText(en("workers.none"))).toBeVisible();
  });

  test("a refusal that comes while another view is open is told on the return, once", async ({ page }) => {
    const { workers } = await mountInstallation(page);
    await openWorkers(page);
    await fill(page);
    let answer = () => {};
    once(workers, new Promise<Outcome>(resolve => { answer = () => resolve(systemRefusal("conflict", 409, "installation_worker_limit")); }));
    await save(page).click();
    await expect(save(page)).toHaveAttribute("aria-disabled", "true");
    await openView(page, "dashboard.navTests");
    const refused = page.waitForResponse("**/api/operations/worker.register");
    answer();
    await refused;
    await quiet(page);
    await openWorkers(page);
    await expect(failure(page)).toHaveText(en("workers.reason.limit", { most: 64 }));
    await expect(nameField(page)).toHaveValue("Office computer");
    await expect(nameField(page)).not.toHaveAttribute("readonly", "");
    await openView(page, "dashboard.navTests");
    await openWorkers(page);
    await expect(nameField(page)).toHaveValue("Office computer");
    await expect(failure(page)).toHaveCount(0);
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
  await expect(guide(page)).toHaveAttribute("data-worker-guide", /^second-computer-[a-z0-9]{4}$/);
  expect(errors).toEqual([]);
});

for (const locale of ["en", "pl"] as const) test(`every part fits any width in both themes, also with text of twice the size, in ${locale}`, async ({ page }) => {
  test.setTimeout(120_000);
  const { errors } = await mountAdministrator(page, workers => {
    workers.stored = [
      storedWorker("rack", FIXTURE_PROJECT_ID, { name: "Server rack in the basement of the second building", accountId: "agent-ci", projects: { [FIXTURE_PROJECT_ID]: ["node:test", "node:test:a-preset-with-a-very-long-name-that-does-not-break"] } }),
      storedWorker("laptop", FIXTURE_PROJECT_ID, { lastContactAt: ago(500), accountId: "agent-ci" }), storedWorker("before", FIXTURE_PROJECT_ID), storedWorker("fresh", FIXTURE_PROJECT_ID, { lastContactAt: null, accountId: "agent-ci" }), storedWorker("lacks", FIXTURE_PROJECT_ID, { accountId: "agent-new" }),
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
    await page.locator("[data-worker-every-step]").getByRole("button").first().click();
    await expect(page.locator('[data-worker-stage="token"]')).toBeVisible();
    for (const name of ["listener", "failures"]) await page.locator(`[data-worker-every-step] [data-worker-disclosure="${name}"]`).getByRole("button").first().click();
    await fits(width, "setup");
    await page.locator("[data-worker-back]").click();
    await row(page, "fresh").locator("[data-worker-setup]").click();
    await page.locator("[data-worker-help]").getByRole("button").click();
    await fits(width, "help");
    await page.locator("[data-worker-back]").click();
  }
  expect(await keptByBrowser(page)).not.toContain("wts_");
  expect(errors).toEqual([]);
});

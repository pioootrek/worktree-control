import { expect, test, type Locator, type Page } from "@playwright/test";

import { translate, type Locale, type TranslationKey } from "../../src/i18n/messages";
import {
  installationPermissions as INSTALLATION_PERMISSIONS, projectPermissions as PROJECT_PERMISSIONS, type InstallationPermission, type ProjectPermission,
} from "../../src/shared/contracts/operations";
import {
  ADMIN_INSTALLATION_PERMISSIONS, FIXTURE_PROJECT_ID, fixtureConfiguration, fixtureRegistration, fixtureWorktree, mountAccount, rolePermissions, type FixtureProject,
} from "./account-fixture";
import { chooseRegistration, PRESETS, tree } from "./account-projects-support";
import { administrator, chooseUserMenu, en } from "./account-support";
import { dashboardFixture, fixtureClaimId, mountDashboard } from "./dashboard-fixture";
import { quiet } from "./event-fixture";
import { mcpDiagnosticsFixture } from "./mcp-sessions-fixture";
import { mainNavigation, openPreferences, openProjectManagement, openView, selectLanguage } from "./shell-actions";
import { systemRefusal } from "./system-fixture";
import { fixtureRunId, testRunFixture } from "./test-run-fixture";
import { exportSchedule, scheduleId, type FixtureSchedule, type FixtureUserBackups } from "./user-backup-fixture";
import { vaultEntry } from "./vault-fixture";

// ---------------------------------------------------------------------------
// What each kind of session reaches in the one workspace, and what is left out where a role lacks the permission: the
// views, the actions of a worktree and the controls of every view. The controller decides each request; this is the page
// that must not offer what it would refuse. Changed rights take effect with the next description, without a click.
// ---------------------------------------------------------------------------

interface Session {
  name: string;
  kind: "installation" | "account";
  project: readonly ProjectPermission[];
  installation: readonly InstallationPermission[];
}
const SESSIONS: readonly Session[] = [
  { name: "the installation", kind: "installation", project: PROJECT_PERMISSIONS, installation: INSTALLATION_PERMISSIONS },
  { name: "an administrator", kind: "account", project: rolePermissions("maintainer"), installation: ADMIN_INSTALLATION_PERMISSIONS },
  { name: "a maintainer", kind: "account", project: rolePermissions("maintainer"), installation: [] },
  { name: "an operator", kind: "account", project: rolePermissions("operator"), installation: [] },
  { name: "a reader", kind: "account", project: rolePermissions("reader"), installation: [] },
  { name: "a role with secrets alone", kind: "account", project: rolePermissions("secrets"), installation: [] },
];
/** What a session holds, asked for by a row of the tables below. */
interface Held { kind: Session["kind"]; may: (permission: ProjectPermission) => boolean; mayAll: (permission: InstallationPermission) => boolean }
const heldBy = ({ kind, project, installation }: Session): Held =>
  ({ kind, may: permission => project.includes(permission), mayAll: permission => installation.includes(permission) });
type Allowed = (held: Held) => boolean;
const needs = (permission: ProjectPermission): Allowed => ({ may }) => may(permission);
const needsAll = (permission: InstallationPermission): Allowed => ({ mayAll }) => mayAll(permission);
const always: Allowed = () => true;
const forKind = (kind: Session["kind"]): Allowed => held => held.kind === kind;
const both = (...rules: Allowed[]): Allowed => held => rules.every(rule => rule(held));
const not = (rule: Allowed): Allowed => held => !rule(held);

// One project: `web` runs unclaimed with a second worktree, `held` runs under another session's claim, `mine` is stopped
// and claimed by this one.
const STARTED = "2026-01-01T11:00:00.000Z";
const EXPIRES = "2030-01-01T00:15:00.000Z";
const FEATURE = "/fixture/web-feature";
const FINISHED_RUN = testRunFixture({ runId: fixtureRunId(1) });
const RUNNING_RUN = testRunFixture({
  runId: fixtureRunId(2), phase: "running", processOutcome: null, finishedAt: null, exitCode: null, attribution: "pending", sourceReasonCodes: [],
});
const VAULT = [vaultEntry("web-local", "local", { API_TOKEN: "FAKE_TOKEN" })];
/** One export schedule of the session and one of somebody else. */
const exportsOf = (owner: FixtureSchedule["owner"]): Pick<FixtureUserBackups, "projects" | "schedules"> => ({
  projects: [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web" }],
  schedules: [exportSchedule(1, { projectId: FIXTURE_PROJECT_ID, owner }), exportSchedule(2, { projectId: FIXTURE_PROJECT_ID, owner: { kind: "account", accountId: "acct-other" } })],
});
const PROFILES = [{ name: "default", environment: { API_TOKEN: "fixture-literal" } }];

async function mountSession(page: Page, { kind, project, installation }: Session): Promise<{ errors: () => string[] }> {
  if (kind === "account") {
    const projects: FixtureProject[] = [{
      projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", status: "active", permissions: project, registrations: [
        fixtureRegistration("web", {
          phase: "running", startedAt: STARTED, testRuns: [RUNNING_RUN, FINISHED_RUN], system: { storage: [], logs: ["fixture ready"], godotWeb: null },
          configuration: fixtureConfiguration({ environmentProfiles: PROFILES, presets: PRESETS }),
          discovered: { discovery: "complete", worktrees: [fixtureWorktree("/fixture/web"), fixtureWorktree(FEATURE, { branch: "feature" })], worktreesTruncated: false },
        }),
        fixtureRegistration("held", {
          port: 3001, phase: "running", startedAt: STARTED, claim: "other", claimWorktreePath: "/fixture/held", claimHolder: { kind: "agent", accountId: null },
        }),
        fixtureRegistration("mine", {
          port: 3002, claim: "own", claimWorktreePath: "/fixture/mine", claimHolder: { kind: "human", accountId: null },
          ownClaim: { claimId: fixtureClaimId(7), worktreePath: "/fixture/mine", expiresAt: EXPIRES },
        }),
      ],
    }];
    const fixture = await mountAccount(page, { preAuthenticated: true, installationPermissions: installation, projects });
    fixture.vault.entries.web = VAULT;
    Object.assign(fixture.userBackups, exportsOf({ kind: "account", accountId: fixture.session!.principal.id }));
    return { errors: () => fixture.errors };
  }
  const data = dashboardFixture();
  const registration = (id: string, port: number, running: boolean) => {
    const snapshot = structuredClone(data.projects[0]!);
    const path = `/fixture/${id}`;
    Object.assign(snapshot.project, { id, name: id, port, repositoryPath: path, selectedWorktreePath: path, environmentProfiles: PROFILES });
    if (running) Object.assign(snapshot.runtime, { phase: "running", worktreePath: path, startedAt: STARTED });
    snapshot.worktrees[0]!.path = path;
    return snapshot;
  };
  const web = registration("web", 3000, true);
  web.worktrees.push({ ...web.worktrees[0]!, path: FEATURE, branch: "feature" });
  web.testRuns = [RUNNING_RUN, FINISHED_RUN];
  data.projects = [web, registration("held", 3001, true), registration("mine", 3002, false)];
  const { userBackups } = await mountDashboard(page, data, {
    vault: { entries: { web: VAULT } },
    registry: {
      projects: [{ projectId: FIXTURE_PROJECT_ID, name: "Fixture Web", registrationIds: ["web", "held", "mine"] }],
      claims: {
        held: { relation: "other", claimId: fixtureClaimId(6), worktreePath: "/fixture/held", expiresAt: EXPIRES },
        mine: { relation: "own", claimId: fixtureClaimId(7), worktreePath: "/fixture/mine", expiresAt: EXPIRES },
      },
    },
  });
  Object.assign(userBackups, exportsOf({ kind: "installation" }));
  // Accounts asks for operations this fixture does not have; only what the view offers is of interest here.
  return { errors: () => [] };
}

const readsAnything: Allowed = ({ may, mayAll }) => may("project:read") || mayAll("capacity:read") || mayAll("diagnostics:read");
const usesEntries: Allowed = ({ may }) => may("secrets:read") || may("secrets:write");
const usesVault: Allowed = ({ may, mayAll }) => may("secrets:read") || may("secrets:write") || may("roles:manage") || mayAll("vault:recover");
const exportsProjects: Allowed = both(needs("knowledge:export"), needs("attachments:read"));
const usesExports: Allowed = held => exportsProjects(held) || held.mayAll("backups:manage");
/** The views in the order of the sidebar; `denied` is the permission a link to a view left out names. */
const VIEWS: ReadonlyArray<{ id: string; label: TranslationKey; allowed: Allowed; denied?: string }> = [
  { id: "worktrees", label: "dashboard.navWorktrees", allowed: ({ may, mayAll }) => may("project:read") || mayAll("projects:create"), denied: "project:read" },
  { id: "tests", label: "dashboard.navTests", allowed: needs("tests:read"), denied: "tests:read" },
  { id: "analysis", label: "dashboard.navAnalysis", allowed: needs("tests:read"), denied: "tests:read" },
  { id: "resources", label: "dashboard.navResources", allowed: needs("project:read"), denied: "project:read" },
  { id: "logs", label: "project.logs", allowed: needs("logs:read"), denied: "logs:read" },
  { id: "workers", label: "workers.title", allowed: held => needs("tests:run")(held) || needsAll("workers:manage")(held), denied: "tests:run" },
  { id: "configuration", label: "dashboard.navConfiguration", allowed: always },
  { id: "knowledge", label: "knowledge.title", allowed: needs("knowledge:read"), denied: "knowledge:read" },
  { id: "vault", label: "dashboard.navVault", allowed: usesVault, denied: "secrets:read" },
  { id: "exports", label: "dashboard.navExports", allowed: usesExports, denied: "knowledge:export" },
  { id: "backups", label: "backups.title", allowed: needsAll("backups:manage"), denied: "backups:manage" },
  { id: "system", label: "layout.system", allowed: readsAnything, denied: "project:read" },
  { id: "accounts", label: "accountAdmin.title", allowed: needsAll("accounts:manage"), denied: "accounts:manage" },
  { id: "roles", label: "account.tab.roles", allowed: both(forKind("account"), needs("roles:manage")), denied: "roles:manage" },
];

/** The actions the menu of a worktree lists after its details and copies, in this order. */
const MENUS: ReadonlyArray<{ registration: string; path: string; branch: string; actions: ReadonlyArray<[title: TranslationKey, allowed: Allowed]> }> = [
  { registration: "web", path: "/fixture/web", branch: "main", actions: [
    ["row.open", always], ["row.restart", needs("runtime:control")], ["row.stop", needs("runtime:control")], ["project.reserve", needs("claims:manage")],
  ] },
  { registration: "web", path: FEATURE, branch: "feature", actions: [["row.switch", needs("runtime:control")], ["project.reserve", needs("claims:manage")]] },
  { registration: "held", path: "/fixture/held", branch: "main", actions: [
    ["row.open", always], ["row.restart", needs("runtime:control")], ["row.stop", needs("runtime:control")], ["registration.forceStop", needs("runtime:administer")],
    ["project.forceRelease", needs("runtime:administer")], ["project.reserve", both(needs("claims:manage"), not(needs("runtime:administer")))],
  ] },
  { registration: "mine", path: "/fixture/mine", branch: "main", actions: [
    ["row.start", needs("runtime:control")], ["registration.renew", needs("claims:manage")], ["project.release", needs("claims:manage")],
  ] },
];

const button = (scope: Page | Locator, key: TranslationKey) => scope.getByRole("button", { name: en(key), exact: true });
const tests = (page: Page) => page.locator("[data-tests-dashboard]");
const run = (page: Page, runId: string) => tests(page).locator(`[data-test-result="${runId}"]`);
const ofRun = (key: "testView.detailsFor" | "tests.cancelFor") => ({ name: en(key, { name: "test", branch: "main" }), exact: true });
const worktreeSize = (page: Page) => page.getByRole("button", { name: en("resourceView.detailsFor", { name: "web · main" }), exact: true });

interface ControlGroup {
  view: string;
  /** What is on the page before a missing control means anything. */
  anchor: (page: Page) => Locator;
  open?: (page: Page) => Promise<unknown>;
  /** Only for these sessions. */
  only?: Allowed;
  rows: ReadonlyArray<[what: string, allowed: Allowed, find: (page: Page) => Locator]>;
}
const CONTROLS: readonly ControlGroup[] = [
  {
    view: "worktrees", open: openProjectManagement, anchor: page => page.getByRole("dialog", { name: en("project.manage") }),
    rows: [["add a project", needsAll("projects:create"), page => page.getByRole("dialog").getByRole("button", { name: en("add.trigger"), exact: true, disabled: false })]],
  },
  {
    view: "configuration", only: needs("project:read"), anchor: page => page.locator('[data-configuration-view="web"]'),
    rows: [
      ["what the server starts with", needs("config:read"), page => page.locator('[data-configuration-part="overview"]')],
      ["environment profiles", needs("config:read"), page => page.locator('[data-configuration-part="profiles"]')],
      ["create a profile", needs("config:write"), page => button(page.locator('[data-configuration-part="profiles"]'), "environment.newProfile")],
      ["literal values", needs("secrets:read"), page => button(page.locator('[data-configuration-part="profiles"]'), "environment.showValues")],
      ["HTTPS", needs("config:read"), page => page.locator('[data-configuration-part="https"]')],
      ["test presets", needs("tests:read"), page => page.locator('[data-configuration-part="presets"]')],
      ["detach the registration", needs("project:manage"), page => button(page, "project.detach")],
      ["values by registration ID", () => false, page => page.locator("[data-account-registration-values]")],
    ],
  },
  {
    view: "configuration", only: not(needs("project:read")), anchor: page => page.locator("[data-account-registration-values]"),
    rows: [
      ["values by registration ID", needs("secrets:read"), page => page.locator("[data-registration-values-form]")],
      ["a registration", needs("project:read"), page => page.locator("[data-configuration-view]")],
    ],
  },
  {
    view: "tests", anchor: page => run(page, FINISHED_RUN.runId),
    rows: [
      ["the runs", needs("tests:read"), page => run(page, RUNNING_RUN.runId)],
      ["run a test", needs("tests:run"), page => button(tests(page), "tests.run")],
      ["cancel a run", needs("tests:run"), page => run(page, RUNNING_RUN.runId).getByRole("button", ofRun("tests.cancelFor"))],
    ],
  },
  {
    view: "tests", open: page => run(page, RUNNING_RUN.runId).getByRole("button", ofRun("testView.detailsFor")).click(), anchor: page => page.locator("[data-test-run-live] [data-test-run-status]"),
    rows: [
      ["stop another session's run", needs("runtime:administer"), page => button(page.getByRole("dialog"), "tests.adminStop.action")],
      ["the output of a run", needs("logs:read"), page => button(page.getByRole("dialog"), "tests.output.load")],
    ],
  },
  {
    view: "analysis", anchor: page => page.locator("[data-analysis-dashboard]"),
    rows: [["compare runs", needs("tests:read"), page => page.locator("[data-analysis-compare-bar]")]],
  },
  {
    view: "resources", anchor: page => page.locator("[data-resources-dashboard]"),
    rows: [
      ["the size of a worktree", needs("storage:read"), worktreeSize],
      ["the servers", needs("project:read"), page => page.getByRole("tab", { name: new RegExp(`^${en("resourceView.servers")}`) })],
    ],
  },
  {
    view: "resources", only: needs("storage:read"), open: page => worktreeSize(page).click(), anchor: page => page.locator("[data-storage-panel]"),
    rows: [["delete a cache", needs("storage:manage"), page => button(page.locator("[data-storage-panel]"), "storage.deleteNext")]],
  },
  {
    view: "logs", anchor: page => page.locator("[data-logs-dashboard]"),
    rows: [["the lines", needs("logs:read"), page => page.locator("[data-logs-dashboard]").getByText("fixture ready")]],
  },
  {
    view: "workers", anchor: page => page.locator("[data-workers-view]"),
    rows: [
      ["register a worker", needsAll("workers:manage"), page => page.locator("[data-worker-register]:not(:disabled)")],
      ["the tests sent to the workers", needs("tests:run"), page => page.locator("[data-remote-requests]")],
    ],
  },
  {
    view: "knowledge", only: forKind("account"), anchor: page => page.locator("[data-knowledge-workspace]"),
    rows: [["add a task", needs("knowledge:write"), page => page.getByRole("button", { name: en("knowledge.addTask"), exact: true, disabled: false })]],
  },
  {
    view: "vault", only: needs("project:read"), anchor: page => page.locator("[data-vault-view]"),
    rows: [
      ["the entries", needs("secrets:read"), page => page.locator('[data-vault-open="web-local"]')],
      ["add an entry", needs("secrets:write"), page => button(page, "vault.new")],
      ["the history beside the entries", both(needs("roles:manage"), usesEntries), page => page.getByRole("tab", { name: en("vault.history.title"), exact: true })],
      ["the history alone", both(needs("roles:manage"), not(usesEntries)), page => page.getByRole("heading", { name: en("vault.history.title"), exact: true })],
      ["the recovery of the key", needsAll("vault:recover"), page => button(page, "vault.recovery.title")],
      ["the vault by registration ID", () => false, page => page.locator("[data-vault-by-id]")],
    ],
  },
  {
    view: "vault", only: not(needs("project:read")), anchor: page => page.locator("[data-vault-by-id]"),
    rows: [
      ["the vault by registration ID", needs("secrets:read"), page => page.locator("[data-registration-values-form]")],
      ["an entry", needs("project:read"), page => page.locator("[data-vault-open]")],
    ],
  },
  {
    view: "exports", anchor: page => page.locator("[data-exports-view]"),
    rows: [
      ["the schedules", exportsProjects, page => page.locator("[data-export-schedules]")],
      ["add a schedule", exportsProjects, page => page.locator("[data-export-new]:not(:disabled)")],
      ["a schedule of somebody else", forKind("installation"), page => page.locator(`[data-export-schedule="${scheduleId(2)}"]`)],
      ["the recovery of files", needsAll("backups:manage"), page => button(page, "exports.recovery.title")],
    ],
  },
  {
    view: "backups", anchor: page => page.locator("[data-backups-view]"),
    rows: [
      ["make a copy", needsAll("backups:manage"), page => page.locator("[data-backup-create]")],
      ["restore a copy", needsAll("backups:manage"), page => page.locator("[data-backup-open]")],
    ],
  },
  {
    view: "system", anchor: page => page.locator("[data-system-view]"),
    rows: [
      ["the server count", readsAnything, page => page.locator("[data-system-capacity] [data-capacity-usage]")],
      ["the server limit", needsAll("capacity:write"), page => button(page.locator("[data-system-capacity]"), "common.save")],
      ["the MCP state", needsAll("diagnostics:read"), page => page.locator("[data-mcp-sessions]")],
      ["the test queue", not(needsAll("settings:write")), page => page.locator("[data-test-queue-usage]")],
      ["the test queue's limit", needsAll("settings:write"), page => button(page, "tests.openSettings")],
    ],
  },
  {
    view: "accounts", anchor: page => page.locator("[data-account-administration]"),
    rows: [
      ["create an account", forKind("account"), page => button(page, "accountAdmin.create.open")],
      ["how to turn accounts on", forKind("installation"), page => page.locator("[data-accounts-not-enabled]")],
    ],
  },
  {
    view: "roles", anchor: page => page.locator("[data-project-roles]"),
    rows: [["open a project", needs("roles:manage"), page => page.locator("[data-roles-project-form]")]],
  },
];

/** A link to a view, followed inside the page. */
const follow = (page: Page, view: string) => page.evaluate(id => {
  window.history.pushState(null, "", `?view=${id}`);
  window.dispatchEvent(new PopStateEvent("popstate"));
}, view);

for (const session of SESSIONS) {
  const held = heldBy(session);
  const offered = VIEWS.filter(({ allowed }) => allowed(held));

  test(`${session.name} reaches the views it may use, and a link to another one says what is missing`, async ({ page }) => {
    const { errors } = await mountSession(page, session);
    const navigation = mainNavigation(page).getByRole("button");
    await expect(navigation).toHaveText(offered.map(({ label }) => en(label)));
    for (const { id, label, allowed, denied } of VIEWS) {
      if (allowed(held)) continue;
      await test.step(id, async () => {
        await follow(page, id);
        // What this kind of session never has is absent, not denied.
        const absent = id === "roles" && session.kind === "installation";
        await expect(page.getByText(absent ? en("shell.viewAbsent", { view: en(label) }) : en("shell.viewDenied", { view: en(label), permission: denied! }), { exact: true })).toBeVisible();
      });
    }
    await openPreferences(page);
    await expect(page.getByRole("menuitem")).toHaveText([
      en("language.label"), new RegExp(`^(${en("theme.dark")}|${en("theme.light")})$`), en("shortcuts.title"),
      ...(session.kind === "account" ? [en("account.tab.security")] : []), en("access.signOut"),
    ]);
    expect(errors()).toEqual([]);
  });

  if (held.may("project:read")) test(`${session.name} is offered the actions of a worktree it may take, and no other`, async ({ page }) => {
    const { errors } = await mountSession(page, session);
    for (const { registration, path, branch, actions } of MENUS) {
      await test.step(`${registration} ${path}`, async () => {
        await chooseRegistration(page, registration);
        await tree(page, path, registration).getByRole("button", { name: en("worktreeLayout.moreForProject", { branch, project: registration }), exact: true }).click();
        const titles: TranslationKey[] = ["row.details", "copy.branch", "copy.path", ...actions.filter(([, allowed]) => allowed(held)).map(([title]) => title)];
        await expect(page.getByRole("menuitem")).toHaveText(titles.map(title => new RegExp(`^${en(title)}`)));
        await page.keyboard.press("Escape");
        await expect(page.getByRole("menuitem")).toHaveCount(0);
      });
    }
    expect(errors()).toEqual([]);
  });

  test(`${session.name} finds the controls of each view it may use, and none it may not`, async ({ page }) => {
    const { errors } = await mountSession(page, session);
    if (held.may("project:read")) await chooseRegistration(page, "web");
    for (const { view, anchor, open, only = always, rows } of CONTROLS) {
      const entry = offered.find(({ id }) => id === view);
      if (!entry || !only(held)) continue;
      await openView(page, entry.label);
      await open?.(page);
      await expect(anchor(page)).toBeVisible();
      await quiet(page);
      for (const [what, allowed, find] of rows) {
        await test.step(`${view}: ${what}`, async () => {
          if (allowed(held)) await expect(find(page)).toBeVisible();
          else await expect(find(page)).toHaveCount(0);
        });
      }
      if (open) {
        await page.keyboard.press("Escape");
        await expect(page.getByRole("dialog")).toHaveCount(0);
      }
    }
    expect(errors()).toEqual([]);
  });
}

for (const [locale, width] of [["en", 320], ["pl", 320], ["en", 390], ["pl", 390], ["en", 1440], ["pl", 1440]] as const satisfies ReadonlyArray<readonly [Locale, number]>) {
  test(`an administrator's views stay in reach without overflow, in ${locale} at ${width}px`, async ({ page }) => {
    const fixture = await mountAccount(page, administrator);
    if (locale === "pl") await selectLanguage(page);
    await page.setViewportSize({ width, height: 800 });
    const labels = VIEWS.map(({ label }) => translate(locale, label));
    if (width < 768) await page.getByRole("button", { name: translate(locale, "dashboard.toggleNavigation"), exact: true }).click();
    const entries = mainNavigation(page, locale).getByRole("button");
    await expect(entries).toHaveText(labels);
    for (const entry of await entries.all()) {
      await entry.scrollIntoViewIfNeeded();
      const box = (await entry.boundingBox())!;
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(24);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    }
    if (width < 768) {
      await page.keyboard.press("Escape");
      await expect(mainNavigation(page, locale)).toHaveCount(0);
    }
    const preferences = page.getByRole("button", { name: translate(locale, "layout.preferences"), exact: true });
    const box = (await preferences.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    expect(fixture.errors).toEqual([]);
  });
}

test("the user menu opens the keyboard shortcuts and takes the focus back", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true });
  await chooseUserMenu(page, "shortcuts.title");
  const shortcuts = page.getByRole("dialog", { name: en("shortcuts.title"), exact: true });
  await expect(shortcuts).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(shortcuts).toHaveCount(0);
  await expect(button(page, "layout.preferences")).toBeFocused();
  expect(fixture.errors).toEqual([]);
});

// Changed rights -----------------------------------------------------------------------------------------------------

test("lost rights clear the queue, the server limit and the holders' names, and returned ones read them again", async ({ page }) => {
  const HOLDER = "Fixture holder";
  const fixture = await mountAccount(page, { preAuthenticated: true, clock: true, installationPermissions: ["capacity:read", "diagnostics:read"] });
  fixture.serverCapacity = { enabled: true, limit: 3, used: 1, available: 2, holders: [{ projectId: "web", projectName: HOLDER, phase: "running" }] };
  fixture.testQueue = { limit: 2, running: 1, queued: 4 };
  await openView(page, "layout.system");
  await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
  const capacity = page.locator("[data-system-capacity]");
  const usage = capacity.locator("[data-capacity-usage]");
  const queue = page.locator("[data-test-queue-usage]");
  await expect(usage).toContainText(en("capacity.usage", { used: 1, limit: 3 }));
  await expect(usage).toContainText(HOLDER);
  await expect(queue).toHaveText(en("tests.queueUsageAvailable", { running: 1, queued: 4, available: 1 }));
  await quiet(page);
  const reads = () => [
    fixture.system.calls.filter(call => call.operation.startsWith("capacity.")).length,
    fixture.testRunCalls.filter(call => call.operation === "test_queue.read").length,
  ];

  // The view stays, for the diagnostics alone.
  fixture.projects[0]!.permissions = ["secrets:read"];
  fixture.installationPermissions = ["diagnostics:read"];
  const before = reads();
  await page.clock.fastForward(60_000);
  await expect(capacity).toContainText(en("accountSystem.capacityDenied"));
  await expect(usage).toHaveCount(0);
  await expect(queue).toHaveCount(0);
  await expect(page.getByText(HOLDER)).toHaveCount(0);
  await quiet(page);
  expect(reads()).toEqual(before);

  // Back with other figures: only a new read can show them.
  fixture.serverCapacity = { enabled: true, limit: 5, used: 2, available: 3, holders: [{ projectId: "web", projectName: HOLDER, phase: "running" }] };
  fixture.testQueue = { limit: 3, running: 0, queued: 0 };
  fixture.projects[0]!.permissions = rolePermissions("reader");
  fixture.installationPermissions = ["capacity:read", "diagnostics:read"];
  await page.clock.fastForward(60_000);
  await expect(usage).toContainText(en("capacity.usage", { used: 2, limit: 5 }));
  await expect(usage).toContainText(HOLDER);
  await expect(queue).toHaveText(en("tests.queueUsageAvailable", { running: 0, queued: 0, available: 3 }));
  await quiet(page);
  expect(reads()).toEqual(before.map(count => count + 1));
  expect(fixture.errors).toEqual([]);
});

test("holders named by a project's own right stay between reads, and go with that right", async ({ page }) => {
  const HOLDER = "Fixture holder";
  const fixture = await mountAccount(page, { preAuthenticated: true, clock: true, installationPermissions: [] });
  fixture.projects[0]!.permissions = rolePermissions("operator");
  fixture.serverCapacity = { enabled: true, limit: 3, used: 1, available: 2, holders: [{ projectId: "web", projectName: HOLDER, phase: "running" }] };
  await openView(page, "layout.system");
  await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
  const usage = page.locator("[data-system-capacity] [data-capacity-usage]");
  await expect(usage).toContainText(HOLDER);
  await quiet(page);
  const reads = () => fixture.system.calls.filter(call => call.operation.startsWith("capacity.")).length;

  // The minute's list reads no capacity, and what was named under the same rights stays.
  const before = reads();
  const lists = fixture.projectCalls.length;
  await page.clock.fastForward(60_000);
  await expect.poll(() => fixture.projectCalls.length).toBeGreaterThan(lists);
  await quiet(page);
  expect(reads()).toBe(before);
  await expect(usage).toContainText(HOLDER);

  // A reader may not name it: the counts are read again under the new rights.
  fixture.projects[0]!.permissions = rolePermissions("reader");
  await page.clock.fastForward(60_000);
  await expect(page.getByText(HOLDER)).toHaveCount(0);
  await expect(usage).toContainText(en("capacity.usage", { used: 1, limit: 3 }));
  await quiet(page);
  expect(reads()).toBe(before + 1);
  expect(fixture.errors).toEqual([]);
});

test("an administrator sets the test queue limit before any project exists", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, projects: [], installationPermissions: ADMIN_INSTALLATION_PERMISSIONS });
  await openView(page, "layout.system");
  await page.getByRole("button", { name: en("tests.openSettings"), exact: true }).click();
  const dialog = page.getByRole("dialog", { name: en("tests.queueTitle"), exact: true });
  await expect(dialog.locator("[data-test-queue-usage]")).toHaveText(en("tests.queueUnknown"));
  await dialog.getByLabel(en("tests.limit"), { exact: true }).fill("3");
  await dialog.getByRole("button", { name: en("common.save"), exact: true }).click();
  await expect(dialog).toHaveCount(0);
  // The counts need a readable project, so they are not asked for.
  expect(fixture.testRunCalls.map(call => [call.operation, call.body])).toEqual([["test_queue.set", { limit: 3 }]]);
  expect(fixture.errors).toEqual([]);
});

test("refused MCP diagnostics are read again, without a click, once the session was described without the right and has it back", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, clock: true, installationPermissions: ["diagnostics:read"] });
  fixture.system.diagnostics = mcpDiagnosticsFixture;
  await openView(page, "layout.system");
  const sessions = page.locator("[data-mcp-sessions]");
  await expect(sessions).toContainText("14 / 64");
  await quiet(page);
  const reads = () => fixture.system.calls.filter(call => call.operation === "diagnostics.mcp").length;

  fixture.system.override = call => (call.operation === "diagnostics.mcp" ? systemRefusal("forbidden", 403, "permission_denied", null) : null);
  await page.clock.fastForward(5_000);
  await expect(sessions).toContainText(en("mcpSessions.forbidden"));
  await expect(sessions).not.toContainText("14 / 64");
  await quiet(page);
  const refused = reads();
  await page.clock.fastForward(20_000);
  await quiet(page);
  expect(reads()).toBe(refused);

  fixture.installationPermissions = [];
  await page.clock.fastForward(60_000);
  await expect(page.locator("[data-system-mcp]")).toContainText(en("accountSystem.diagnosticsDenied"));
  await expect(sessions).toHaveCount(0);
  await quiet(page);
  expect(reads()).toBe(refused);

  fixture.system.override = null;
  fixture.installationPermissions = ["diagnostics:read"];
  await page.clock.fastForward(60_000);
  await expect(sessions).toContainText("14 / 64");
  await expect(sessions).not.toContainText(en("mcpSessions.forbidden"));
  expect(reads()).toBeGreaterThan(refused);
  expect(fixture.errors).toEqual([]);
});

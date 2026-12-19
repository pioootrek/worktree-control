import { expect, test, type Page, type Route } from "@playwright/test";
import { isCoordinationOperation, type CoordinationFixture } from "./coordination-fixture";
import { dashboardFixture, FIXTURE_INSTALLATION_TOKEN, installationSessionDescription, mountDashboard } from "./dashboard-fixture";
import type { TaskStateInput, TaskStateSource } from "@/shared/contracts/knowledge-task-state";
import { openPreferences, selectLanguage } from "./shell-actions";

/** The installation token is the one shared session: Knowledge has no sign-in or disconnect of its own, only the global sign-out. */
async function signOut(page: Page) {
  await openPreferences(page);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toBeVisible();
}

async function signIn(page: Page) {
  await page.getByLabel("Access token", { exact: true }).fill(FIXTURE_INSTALLATION_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

// The fixture describes the installation actor for the shell and Knowledge alike. Tests never refuse
// `session.describe`: the shell would end the whole session. Knowledge denials come from its own route.
/** `acceptedTokens` adds bearers the fixture accepts, such as the open-mode marker of a session that switches to open mode. */
interface KnowledgeMountOptions { withRuntimeProject?: boolean; acceptedTokens?: string[] }

async function mountKnowledge(page: Page, { withRuntimeProject = false, acceptedTokens }: KnowledgeMountOptions = {}) {
  const data = dashboardFixture();
  if (!withRuntimeProject) data.projects = [];
  const fixture = await mountDashboard(page, data, { accessToken: FIXTURE_INSTALLATION_TOKEN, ...(acceptedTokens ? { acceptedTokens } : {}) });
  const project = { id: "knowledge-only", name: "Knowledge without server", status: "active", writable: true, revision: 1, createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  const records: Array<{ id: string; projectId: string; title: string; body?: string; description?: string; priority?: string; status?: string; revision: number; createdBy: string; presentation?: { displayTitle: string; preview: string; imported: boolean; replyCount: number } }> = [];
  const replies: Array<{ id: string; threadId: string; body: string; revision: number; createdBy: string; createdAt?: string; historicalImport?: { sourceAttribution: "verified" | "unverified"; sourceAuthor: string | null; sourceDate: string | null; sourceDateStatus: "valid" | "missing" | "invalid" | "unverified"; sourceOrder: "verified" | "unverified" } }> = [];
  const calls: Array<{ operation: string; input: Record<string, unknown> }> = [];
  const taskStates = new Map<string, unknown>();
  const saved = new Map<string, unknown>();
  const savedInputs = new Map<string, string>();
  let failSave = false;
  let loseResponse = false;
  await page.route("**/api/knowledge", async route => {
    const request = route.request().postDataJSON(); calls.push(request);
    const { operation, input } = request;
    const pageResult = (items: unknown[]) => ({ items, nextOffset: null });
    if (operation === "projects") return route.fulfill({ json: pageResult([project]) });
    if (operation === "project") return route.fulfill({ json: project });
    if (operation === "tasks" || operation === "threads") {
      const matching = records.filter(record => (operation === "tasks" ? "description" in record : "body" in record) && (!input.query || [record.presentation?.displayTitle,record.title,record.id].some(value=>value?.toLowerCase().includes(input.query.toLowerCase()))));
      const active = matching.filter(record => record.status !== "done" && record.status !== "archived");
      const filtered = matching.filter(record => (!input.activeOnly || (record.status !== "done" && record.status !== "archived")) && (!input.status || record.status === input.status) && (!input.priority || record.priority === input.priority));
      const offset = input.offset ?? 0, limit = input.limit ?? 25;
      return route.fulfill({ json: { items: filtered.slice(offset, offset + limit), nextOffset: filtered.length > offset + limit ? offset + limit : null, ...(operation === "tasks" ? { total: filtered.length, counts: { active: active.length, now: active.filter(r => r.priority === "now").length, next: active.filter(r => r.priority === "next").length, blocked: active.filter(r => r.status === "blocked").length, done: matching.filter(r => r.status === "done").length, all: matching.length } } : {}) } });
    }
    if (operation === "task" || operation === "thread") return route.fulfill({ json: records.find(record => record.id === (input.taskId ?? input.threadId)) });
    if (operation === "relations") return route.fulfill({ json: pageResult([]) });
    if (operation === "replies") {
      const limit = typeof input.limit === "number" ? input.limit : 25;
      const threadReplies = replies.filter(reply => reply.threadId === input.threadId);
      let offset = typeof input.offset === "number" ? input.offset : 0;
      let target = {};
      if (typeof input.targetReplyId === "string") {
        const index = threadReplies.findIndex(reply => reply.id === input.targetReplyId);
        target = { targetFound: index >= 0 };
        if (index >= 0) offset = Math.floor(index / limit) * limit;
      }
      return route.fulfill({ json: { items: threadReplies.slice(offset, offset + limit), nextOffset: threadReplies.length > offset + limit ? offset + limit : null, offset, ...target } });
    }
    if (operation === "task_state") return route.fulfill({ json: taskStates.get(input.taskId) ?? { task: records.find(record => record.id === input.taskId), state: null, stateUnreadable: false, replyThreadIds: {},
      assessment: { freshness: "missing", changes: { taskRevisions: 0, statusChanged: false, descriptionChanged: false, memoriesChanged: 0, attachmentsAdded: 0, repliesAdded: 0, staleSources: 0, inactiveSources: 0 }, changeCount: 0, findings: [], ownerConsent: "unknown", approvalMethod: null, evidence: null },
      systemFacts: { approvedDecisions: 0, proposals: 0, openQuestions: 0, attachments: 0 } } });
    if (failSave) return route.fulfill({ status: 503, json: { code: "unavailable", error: "Unavailable" } });
    if (saved.has(input.idempotencyKey)) {
      if (savedInputs.get(input.idempotencyKey) !== JSON.stringify(input)) return route.fulfill({ status: 409, json: { code: "idempotency_conflict", error: "Different committed input" } });
      return route.fulfill({ json: { value: saved.get(input.idempotencyKey), replayed: true } });
    }
    savedInputs.set(input.idempotencyKey, JSON.stringify(input));
    if (operation === "create_reply") {
      const reply = { id: `r${replies.length}`, threadId: input.threadId, body: input.body, revision: 1, createdBy: "installation" }; replies.push(reply); saved.set(input.idempotencyKey, reply);
      return route.fulfill({ json: { value: reply, replayed: false } });
    }
    if (operation === "update_task") {
      const record = records.find(record => record.id === input.taskId)!;
      if (record.revision !== input.expectedRevision) return route.fulfill({ status: 409, json: { code: "revision_conflict", currentRevision: record.revision, error: "Conflict" } });
      Object.assign(record, { title: input.title, description: input.description, priority: input.priority, status: input.status, revision: record.revision + 1 }); saved.set(input.idempotencyKey, record);
      return route.fulfill({ json: { value: record, replayed: false } });
    }
    const record = { id: `k${records.length}`, projectId: project.id, title: input.title, ...(operation === "create_thread" ? { body: input.body } : { description: input.description, status: "open", priority: input.priority ?? "later" }), revision: 1, createdBy: "installation" };
    records.push(record);
    const value = operation === "task_from_thread" ? { task: record, relation: { targetId: input.threadId } } : record;
    saved.set(input.idempotencyKey, value);
    if (loseResponse) { loseResponse = false; return route.abort("failed"); }
    return route.fulfill({ json: { value, replayed: false } });
  });
  const knowledgeNavigation = page.getByRole("button", { name: "Knowledge", exact: true });
  if (!await knowledgeNavigation.isVisible()) await page.getByRole("button", { name: "Toggle navigation" }).click();
  await knowledgeNavigation.click();
  await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue(project.id);
  return { ...fixture, records, replies, calls, taskStates, setFailure: (value: boolean) => { failSave = value; }, loseNextResponse: () => { loseResponse = true; } };
}

function currentStateView(taskId: string, patch: { freshness?: "current" | "changed_since"; consent?: string; approvalMethod?: string | null; blockers?: TaskStateInput["blockers"]; ownerDecision?: TaskStateInput["ownerDecision"]; review?: TaskStateInput["delivery"]["review"]; outcomeSources?: TaskStateSource[]; replyThreadIds?: Record<string, string> } = {}) {
  const at = "2026-10-27T10:00:00.000Z", head = "a31f92c5e0d1b7f4c2a9e8d6b5c4a3f2e1d0c9b8", main = "c672be1a9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c";
  const pr = { kind: "external", label: "PR #112", url: "https://example.invalid/pr/112" };
  const changed = patch.freshness === "changed_since";
  return {
    task: { id: taskId, projectId: "knowledge-only", title: "Export CSV", status: "blocked", priority: "now", revision: changed ? 9 : 7, createdBy: "owner", createdAt: at, updatedAt: at },
    state: { formatVersion: 1, taskRevision: 7, statusAtWrite: "blocked", writtenAt: at, writtenBy: { principalId: "installation", authenticationMethod: "installation_token" }, declaredBy: "codex · T3",
      changeNote: "Staging deployment failed; blocker: staging-health opened; next: operator — restore DATABASE_URL; decision: recorded",
      outcome: { known: true, text: "PR #112 merged to main; staging deployment fails its health check.", sources: [pr, ...(patch.outcomeSources ?? [])] },
      blockers: patch.blockers ?? [{ key: "staging-health", text: "Staging /health returns 503", unblockedBy: "operator", condition: "Restore DATABASE_URL", since: at, state: "open", sources: [] },
        { key: "ci-runner", text: "CI runner offline", unblockedBy: "operator", condition: "Restore secret", since: at, state: "resolved", resolvedAt: at, resolution: "Secret restored", sources: [] }],
      nextStep: { known: true, action: "Restore the variable and redeploy", actor: "operator", sources: [] },
      ownerDecision: patch.ownerDecision ?? { state: "recorded", decisionRef: { id: "decision-1", revision: 2 } },
      delivery: { merge: { applies: true, state: "merged", commit: head, resultCommit: main, observedAt: at, sources: [pr] }, ci: { applies: true, state: "passed", commit: head, observedAt: at, sources: [pr] },
        review: patch.review ?? { known: false }, evidence: { applies: true, state: "stored", attachments: ["att-1"], observedAt: at, sources: [] }, deploy: { applies: true, state: "failed", target: "staging", commit: main, observedAt: at, sources: [] } } },
    stateUnreadable: false,
    replyThreadIds: patch.replyThreadIds ?? {},
    assessment: { freshness: patch.freshness ?? "current", changes: { taskRevisions: changed ? 2 : 0, statusChanged: false, descriptionChanged: changed, memoriesChanged: 0, attachmentsAdded: 0, repliesAdded: changed ? 1 : 0, staleSources: 0, inactiveSources: 0 },
      changeCount: changed ? 3 : 0, findings: patch.consent === "proposal_only" ? [{ code: "consent_missing", severity: "attention", fields: ["ownerDecision"], values: {} }] : [],
      ownerConsent: patch.consent ?? "approved", approvalMethod: patch.approvalMethod === undefined ? "installation_token" : patch.approvalMethod, evidence: { listed: 1, present: 1, missing: [] } },
    systemFacts: { approvedDecisions: 1, proposals: 0, openQuestions: 0, attachments: 1 },
  };
}

test("task reader shows the current state before the description and keeps history reachable in EN/PL", async ({ page }) => {
  const f = await mountKnowledge(page);
  f.records.push({ id: "state-task", projectId: "knowledge-only", title: "Export CSV", description: "2026-10-22 started\n2026-10-24 blocked\n2026-10-26 unblocked", status: "blocked", priority: "now", revision: 7, createdBy: "owner" });
  f.taskStates.set("state-task", currentStateView("state-task"));
  // Backlog is already loaded; refresh reads the records added after mounting.
  await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
  await page.getByRole("link", { name: "Export CSV", exact: true }).click();
  const panel = page.getByRole("region", { name: "Current state", exact: true });
  await expect(panel.getByText("PR #112 merged to main; staging deployment fails its health check.", { exact: true })).toBeVisible();
  await expect(panel.getByText("Staging /health returns 503", { exact: true })).toBeVisible();
  await expect(panel.getByText("Resolved: 1", { exact: true })).toHaveCount(0);
  await expect(panel.getByText("Owner decision · approved with: installation token", { exact: true })).toBeVisible();
  await expect(panel.getByText("Pending — separate stage", { exact: true })).toHaveCount(0);
  await expect(panel.getByText("Failed", { exact: true })).toBeVisible();
  await expect(panel.getByText("Current", { exact: true })).toBeVisible();
  const description = page.getByText("2026-10-24 blocked", { exact: false });
  const panelBox = await panel.boundingBox(), descriptionBox = await description.boundingBox();
  expect(panelBox!.y).toBeLessThan(descriptionBox!.y);
  await panel.getByRole("button", { name: "Go to description and history", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Description and history", exact: true })).toBeFocused();

  f.taskStates.set("state-task", currentStateView("state-task", { freshness: "changed_since", consent: "proposal_only", approvalMethod: null }));
  await selectLanguage(page);
  // The panel refreshes on Knowledge changes, not on a language switch; reload reads the new fixture state.
  await page.reload();
  const plPanel = page.getByRole("region", { name: "Aktualny stan", exact: true });
  await expect(plPanel.getByText("Zmiany od podsumowania: 3", { exact: true })).toBeVisible();
  await expect(plPanel.getByText("Późniejsze zmiany nieuwzględnione w podsumowaniu: 3", { exact: true })).toBeVisible();
  await expect(plPanel.getByText("Propozycja — brak zgody właściciela", { exact: true })).toBeVisible();
  await expect(plPanel.getByText("Decyzja nie jest zatwierdzona; zgłoszenie agenta nie jest zgodą.", { exact: true })).toBeVisible();
  await expect(plPanel.getByText("Nieznane", { exact: true })).toBeVisible();
  expect(f.errors).toEqual([]);
});

for (const { language, width } of [{ language: "en", width: 1440 }, { language: "pl", width: 320 }]) {
  test(`pending owner decision exposes choices without a proposal in ${language} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await mountKnowledge(page);
    const options = ["CSV with BOM", "CSV without BOM"];
    f.records.push({ id: "decision-task", projectId: "knowledge-only", title: "Export decision", description: "Export format decision pending", status: "blocked", priority: "now", revision: 7, createdBy: "owner" });
    f.taskStates.set("decision-task", currentStateView("decision-task", { consent: "needed", approvalMethod: null,
      ownerDecision: { state: "needed", question: "Which export format?", options } }));
    await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
    await page.getByRole("link", { name: "Export decision", exact: true }).click();
    if (language === "pl") await selectLanguage(page);
    const panel = page.getByRole("region", { name: language === "pl" ? "Aktualny stan" : "Current state", exact: true });
    const cell = panel.getByText(language === "pl" ? "Decyzja właściciela" : "Owner decision", { exact: true }).locator("..");
    await expect(cell.getByText("Which export format?", { exact: true })).toBeVisible();
    await expect(cell.getByRole("listitem")).toHaveText(options);
    for (const option of options) await expect(cell.getByText(option, { exact: true })).toBeVisible();
    await expect(cell.getByRole("link")).toHaveCount(0);
    expect(await page.evaluate(() => document.scrollingElement!.scrollWidth <= window.innerWidth)).toBe(true);
    expect(f.errors).toEqual([]);
  });

  test(`review findings preserve unknown and recorded counts in ${language} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await mountKnowledge(page);
    const review = { applies: true as const, state: "findings_open" as const, observedAt: "2026-10-27T10:00:00.000Z", sources: [] };
    f.records.push({ id: "review-task", projectId: "knowledge-only", title: "Review findings", description: "Review still has findings", status: "in_progress", priority: "now", revision: 7, createdBy: "owner" });
    f.taskStates.set("review-task", currentStateView("review-task", { review }));
    await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
    await page.getByRole("link", { name: "Review findings", exact: true }).click();
    if (language === "pl") await selectLanguage(page);
    const panel = page.getByRole("region", { name: language === "pl" ? "Aktualny stan" : "Current state", exact: true });
    const unknownLabel = language === "pl" ? "Otwarte uwagi (liczba nieznana)" : "Open findings (count unknown)";
    const countLabel = language === "pl" ? "Otwarte uwagi" : "Open findings";
    await expect(panel.getByText(unknownLabel, { exact: true })).toBeVisible();
    await expect(panel.getByText(`${countLabel}: 0`, { exact: true })).toHaveCount(0);
    for (const openFindings of [2, 0]) {
      f.taskStates.set("review-task", currentStateView("review-task", { review: { ...review, openFindings } }));
      await page.reload();
      await expect(panel.getByText(`${countLabel}: ${openFindings}`, { exact: true })).toBeVisible();
      await expect(panel.getByText(unknownLabel, { exact: true })).toHaveCount(0);
    }
    expect(await page.evaluate(() => document.scrollingElement!.scrollWidth <= window.innerWidth)).toBe(true);
    expect(f.errors).toEqual([]);
  });

  test(`task blocker details stay honest and visible in ${language} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await mountKnowledge(page);
    const unknown = { known: false as const, reason: "Blockers have not been checked yet" };
    f.records.push({ id: "blocker-task", projectId: "knowledge-only", title: "Blocker details", description: "Partial handoff", status: "blocked", priority: "now", revision: 7, createdBy: "owner" });
    f.taskStates.set("blocker-task", currentStateView("blocker-task", { blockers: unknown }));
    await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
    await page.getByRole("link", { name: "Blocker details", exact: true }).click();
    if (language === "pl") await selectLanguage(page);
    const panel = page.getByRole("region", { name: language === "pl" ? "Aktualny stan" : "Current state", exact: true });
    const cell = panel.getByText(language === "pl" ? "Blokada" : "Blocker", { exact: true }).locator("..");
    await expect(cell.getByText(language === "pl" ? "Nieznane" : "Unknown", { exact: true })).toBeVisible();
    await expect(cell.getByText(unknown.reason, { exact: true })).toBeVisible();
    await expect(cell).not.toContainText(language === "pl" ? "Brak otwartych blokad" : "No open blockers");

    const at = "2026-10-27T10:00:00.000Z";
    const blockers: TaskStateInput["blockers"] = [
      { key: "staging-health", text: "Staging health check fails", unblockedBy: "operator", condition: "Restore DATABASE_URL", since: at, state: "open", sources: [] },
      { key: "approval", text: "Redeployment approval missing", unblockedBy: "owner", condition: "Approve redeployment after the repair", since: at, state: "open", sources: [{ kind: "external", label: "Deployment approval", url: "https://example.invalid/approval" }] },
    ];
    f.taskStates.set("blocker-task", currentStateView("blocker-task", { blockers }));
    await page.reload();
    for (const blocker of blockers) {
      await expect(cell.getByText(blocker.text, { exact: true })).toBeVisible();
      await expect(cell).toContainText(blocker.condition);
    }
    await expect(cell).toContainText(language === "pl" ? "właściciel" : "owner");
    const source = cell.getByRole("link", { name: "Deployment approval", exact: true });
    await expect(source).toHaveAttribute("href", "https://example.invalid/approval");
    await source.focus(); await expect(source).toBeFocused();
    expect(await page.evaluate(() => document.scrollingElement!.scrollWidth <= window.innerWidth)).toBe(true);
    expect(f.errors).toEqual([]);
  });
}

test("a task without a recorded state says so on a narrow reader without horizontal scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await mountKnowledge(page);
  f.records.push({ id: "plain-task", projectId: "knowledge-only", title: "Plain task", description: "Only a description", status: "open", priority: "later", revision: 1, createdBy: "owner" });
  // Backlog is already loaded; refresh reads the records added after mounting.
  await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
  await page.getByRole("link", { name: "Plain task", exact: true }).click();
  const panel = page.getByRole("region", { name: "Current state", exact: true });
  await expect(panel.getByText("No current state recorded", { exact: true })).toBeVisible();
  await expect(panel.getByText("Approved decisions", { exact: true })).toBeVisible();
  f.taskStates.set("plain-task", currentStateView("plain-task"));
  await page.reload();
  await expect(page.getByRole("region", { name: "Current state", exact: true }).getByText("Staging /health returns 503", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.scrollingElement!.scrollWidth <= window.innerWidth)).toBe(true);
  expect(f.errors).toEqual([]);
});

test("a cited reply source links into its discussion and focuses the exact reply", async ({ page }) => {
  const f = await mountKnowledge(page);
  f.records.push({ id: "reply-task", projectId: "knowledge-only", title: "Reply source task", description: "Task citing a discussion reply", status: "blocked", priority: "now", revision: 7, createdBy: "owner" });
  f.records.push({ id: "decision-thread", projectId: "knowledge-only", title: "Staging decision", body: "Redeploy context", revision: 1, createdBy: "owner" });
  f.replies.push({ id: "decision-reply", threadId: "decision-thread", body: "Approved the staging redeploy", revision: 3, createdBy: "owner" });
  const outcomeSources: TaskStateSource[] = [{ kind: "reply", id: "decision-reply", revision: 3 }, { kind: "reply", id: "missing-reply", revision: 2 }];
  f.taskStates.set("reply-task", currentStateView("reply-task", { outcomeSources, replyThreadIds: { "decision-reply": "decision-thread" } }));
  await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
  await page.getByRole("link", { name: "Reply source task", exact: true }).click();
  const panel = page.getByRole("region", { name: "Current state", exact: true });
  const source = panel.getByRole("link", { name: "reply · r3", exact: true });
  await expect(source).toHaveAttribute("href", "?view=knowledge&knowledgeProject=knowledge-only&knowledgeTab=discussions&record=decision-thread&reply=decision-reply");
  // A cited reply without a resolved parent stays honest text instead of a guessed route.
  await expect(panel.getByText("reply · r2", { exact: true })).toBeVisible();
  await expect(panel.getByRole("link", { name: "reply · r2", exact: true })).toHaveCount(0);
  await source.click();
  await expect(page).toHaveURL(/knowledgeTab=discussions&record=decision-thread&reply=decision-reply/);
  const reader = page.locator("[data-knowledge-detail]");
  await expect(reader.getByRole("heading", { name: "Staging decision", exact: true })).toBeVisible();
  const reply = reader.locator("[data-reply-id='decision-reply']");
  await expect(reply.getByText("Approved the staging redeploy", { exact: true })).toBeVisible();
  await expect(reply.getByText("Selected reply", { exact: true })).toBeVisible();
  await expect(reply).toBeFocused();
  expect(f.errors).toEqual([]);
});

test("attachment capacity shows WinPath logical usage, refresh, exceeded and denied states in EN/PL", async ({ page }) => {
  const f = await mountKnowledge(page);
  let used = { bytes: 183705590, files: 1300 }, denied = false;
  await page.route("**/api/knowledge", async route => {
    const { operation } = route.request().postDataJSON();
    if (operation !== "attachment_policy") return route.fallback();
    if (denied) return route.fulfill({ status: 403, json: { code: "knowledge_forbidden", error: "Denied" } });
    return route.fulfill({ json: { projectId: "knowledge-only", limits: { fileBytes: 10485760, projectBytes: 536870912, projectFiles: 5000 },
      used, largestFileBytes: 1755023, remaining: { bytes: Math.max(0, 536870912 - used.bytes), files: Math.max(0, 5000 - used.files) },
      exceeded: used.files > 5000 ? [{ constraint: "projectFiles", unit: "records", used: used.files, limit: 5000, incoming: 0, remaining: 0 }] : [], accounting: "logical_attachment_records", physicalDiskUsage: null } });
  });
  const summary = page.getByText("Attachment capacity", { exact: true });
  await summary.focus(); await page.keyboard.press("Enter");
  await expect(page.getByText("183,705,590 / 536,870,912 B", { exact: true })).toBeVisible();
  await expect(page.getByText("1,300 / 5,000", { exact: true })).toBeVisible();
  await expect(page.getByText("Remaining: 353,165,322 B", { exact: true })).toBeVisible();
  await expect(page.getByText("Logical quota counts each record", { exact: false })).toBeVisible();
  await page.screenshot({ path: "test-results/attachment-capacity-winpath.png", fullPage: true });
  used = { ...used, files: 5001 };
  await page.evaluate(() => (window as unknown as { fixtureEvents: { emit: (type: string, value: unknown) => void } }).fixtureEvents.emit("knowledge-changed", { projectIds: ["knowledge-only"] }));
  await expect(page.getByText("Quota exceeded. New writes require a capacity check.", { exact: true })).toBeVisible();
  await selectLanguage(page);
  // Changing language bootstraps the existing dashboard and remounts its disclosures.
  await page.getByText("Wykorzystanie załączników", { exact: true }).click();
  await expect(page.getByText("Przekroczona kwota. Nowe zapisy wymagają sprawdzenia pojemności.", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText("Kwota logiczna liczy każdy rekord", { exact: false })).toBeVisible();
  denied = true;
  await page.getByRole("button", { name: "Odśwież", exact: true }).click();
  await expect(page.getByText("Brak uprawnienia do odczytu wykorzystania załączników.", { exact: true })).toBeVisible();
  await expect(page.getByText("Kwota logiczna liczy każdy rekord", { exact: false })).toBeHidden();
  expect(f.errors).toEqual([]);
});

test("historical imported replies distinguish source attribution from the recording principal in EN and PL",async({page})=>{
  const f=await mountKnowledge(page);f.records.push({id:"historical-thread",projectId:"knowledge-only",title:"Imported discussion",body:"Context",revision:1,createdBy:"owner"});f.replies.push({id:"historical-reply",threadId:"historical-thread",body:"Historical comment",revision:1,createdBy:"import-owner",createdAt:"2026-09-29T10:00:00.000Z",historicalImport:{sourceAttribution:"verified",sourceAuthor:"Ada",sourceDate:"2026-09-13",sourceDateStatus:"valid",sourceOrder:"verified"}});
  await page.getByRole("tab",{name:"Discussions",exact:true}).click();await page.getByRole("button",{name:"Refresh",exact:true}).click();await page.getByRole("link",{name:"Imported discussion",exact:true}).click();
  await expect(page.getByText("Historical import source — author: Ada · date: 2026-09-13",{exact:true})).toBeVisible();
  await expect(page.getByText("Recorded by: import-owner",{exact:false})).toBeHidden();
  await page.getByRole("region",{name:"Record reader"}).getByRole("region",{name:"Replies"}).getByText("Record details").click();await expect(page.getByText("Recorded by: import-owner",{exact:false})).toBeVisible();
  await selectLanguage(page);await expect(page.getByText("Źródło historyczne importu — autor: Ada · data: 2026-09-13",{exact:true})).toBeVisible();
  await page.getByRole("region",{name:"Czytnik wpisu"}).getByRole("region",{name:"Odpowiedzi"}).getByText("Szczegóły zapisu").click();
  await expect(page.getByText("Zapis: import-owner",{exact:false})).toBeVisible();
});

test("native and uncertain replies keep honest metadata on a narrow reader",async({page})=>{
  await page.setViewportSize({width:390,height:844});
  const f=await mountKnowledge(page);f.records.push({id:"mixed-thread",projectId:"knowledge-only",title:"Discussion",body:"Context",revision:1,createdBy:"owner"});
  f.replies.push({id:"uncertain",threadId:"mixed-thread",body:"Old note",revision:1,createdBy:"import-owner",createdAt:"2026-09-29T10:00:00.000Z",historicalImport:{sourceAttribution:"verified",sourceAuthor:null,sourceDate:"2026-02-31",sourceDateStatus:"invalid",sourceOrder:"unverified"}});
  f.replies.push({id:"withheld",threadId:"mixed-thread",body:"Edited note",revision:2,createdBy:"import-owner",createdAt:"2026-09-29T10:00:00.000Z",historicalImport:{sourceAttribution:"unverified",sourceAuthor:null,sourceDate:null,sourceDateStatus:"unverified",sourceOrder:"verified"}});
  f.replies.push({id:"missing",threadId:"mixed-thread",body:"Undated note",revision:1,createdBy:"import-owner",createdAt:"2026-09-29T10:00:00.000Z",historicalImport:{sourceAttribution:"verified",sourceAuthor:null,sourceDate:null,sourceDateStatus:"missing",sourceOrder:"verified"}});
  f.replies.push({id:"native",threadId:"mixed-thread",body:"New note",revision:1,createdBy:"writer",createdAt:"2026-09-29T12:00:00.000Z"});
  await page.getByRole("tab",{name:"Discussions",exact:true}).click();await page.getByRole("button",{name:"Refresh",exact:true}).click();await page.getByRole("link",{name:"Discussion",exact:true}).click();
  await expect(page.getByText("Source order unverified")).toBeVisible();await expect(page.getByText("invalid source date",{exact:false})).toBeVisible();
  await expect(page.getByText("Source author and date unverified")).toBeVisible();
  await expect(page.getByText("Historical import source — author: not provided · date: not provided")).toBeVisible();
  await expect(page.getByText("Author: writer",{exact:false})).toBeVisible();
  await page.getByRole("button",{name:"Back to list"}).click();await expect(page.getByRole("link",{name:"Discussion",exact:true})).toBeFocused();
  await selectLanguage(page);await page.getByRole("link",{name:"Discussion",exact:true}).click();
  await expect(page.getByText("Kolejność źródłowa niepotwierdzona")).toBeVisible();await expect(page.getByText("Autor i data źródłowa niepotwierdzone")).toBeVisible();await expect(page.getByText("Źródło historyczne importu — autor: brak danych · data: brak danych")).toBeVisible();await expect(page.getByText("Autor: writer",{exact:false})).toBeVisible();
});

for (const width of [390,320]) test(`discussion topics and originals remain usable at ${width}px`,async({page})=>{
  await page.setViewportSize({width,height:844});
  const f=await mountKnowledge(page);
  f.records.push({id:"imported-thread",projectId:"knowledge-only",title:"Imported discussion: FEAT-42",body:"Historical comments imported from docs/backlog/feature/FEAT-42.json",revision:1,createdBy:"import-owner",presentation:{displayTitle:"Decide the storage owner",preview:"Keep one controller for SQLite writes.",imported:true,replyCount:31}});
  f.records.push({id:"native-thread",projectId:"knowledge-only",title:"Release readiness",body:"Check package verification before publishing.",revision:1,createdBy:"owner",presentation:{displayTitle:"Release readiness",preview:"Check package verification before publishing.",imported:false,replyCount:0}});
  await page.getByRole("tab",{name:"Discussions",exact:true}).click();
  await expect(page.getByPlaceholder("Find a discussion by topic or ID…")).toBeVisible();
  const imported=page.getByRole("link",{name:"Decide the storage owner",exact:true});
  await expect(imported.getByText("Keep one controller for SQLite writes.")).toBeVisible();
  await expect(imported.getByText("Replies: 31")).toBeVisible();
  await expect(imported.getByText("Imported discussion",{exact:true})).toBeVisible();
  await expect(page.getByRole("link",{name:"Release readiness",exact:true}).getByText("Check package verification before publishing.")).toBeVisible();
  await imported.click();
  await expect(page.getByRole("heading",{name:"Decide the storage owner"})).toBeVisible();
  await expect(page.locator("[data-knowledge-detail]").getByText("Keep one controller for SQLite writes.")).toBeVisible();
  await expect(page.locator("[data-knowledge-detail]").getByText("Historical comments imported from docs/backlog/feature/FEAT-42.json")).toBeHidden();
  await page.getByText("More details",{exact:true}).click();
  await expect(page.getByText("Original title: Imported discussion: FEAT-42")).toBeVisible();
  await expect(page.getByText("Original body: Historical comments imported from docs/backlog/feature/FEAT-42.json")).toBeVisible();
  await page.getByRole("button",{name:"Back to list"}).click();
  await expect(imported).toBeFocused();
  await selectLanguage(page);
  await expect(page.getByPlaceholder("Znajdź dyskusję po temacie lub ID…")).toBeVisible();
  await expect(imported.getByText("Odpowiedzi: 31")).toBeVisible();
  await expect(imported.getByText("Dyskusja importowana")).toBeVisible();
  await page.getByLabel("Szukaj dyskusji").fill("storage owner");
  await page.getByRole("button",{name:"Filtruj"}).click();
  await expect(imported).toBeVisible();
  await expect(page.getByRole("link",{name:"Release readiness"})).toHaveCount(0);
});

test("knowledge uses the available list width, then gives discussions a readable, expandable reader", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const f = await mountKnowledge(page);
  f.records.push({ id: "discussion-layout", projectId: "knowledge-only", title: "Storage tradeoffs", body: "Initial context", revision: 1, createdBy: "owner" });
  f.replies.push({ id: "reply-layout", threadId: "discussion-layout", body: "Use a single SQLite owner", revision: 1, createdBy: "reviewer" });
  await page.getByRole("tab", { name: "Discussions", exact: true }).click();
  const layout = page.locator("[data-knowledge-layout]");
  const list = page.locator("[data-knowledge-list]");
  await expect(page.locator("[data-knowledge-detail]")).toBeHidden();
  expect((await list.boundingBox())!.width).toBeGreaterThan((await layout.boundingBox())!.width * 0.9);
  await page.getByRole("link", { name: "Storage tradeoffs", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Storage tradeoffs" })).toBeVisible();
  const reader = page.locator("[data-knowledge-detail]");
  expect((await reader.boundingBox())!.width).toBeGreaterThan((await list.boundingBox())!.width);
  const order = await reader.locator("article h3, article [aria-label='Replies'], article details").evaluateAll(nodes => nodes.map(node => node.tagName.toLowerCase()));
  expect(order.slice(0, 3)).toEqual(["h3", "section", "details"]);
  await expect(reader.getByText("Use a single SQLite owner", { exact: true })).toBeVisible();
  await reader.getByRole("button", { name: "Expand reader" }).click();
  await expect(list).toBeHidden();
  expect((await reader.boundingBox())!.width).toBeGreaterThan((await layout.boundingBox())!.width * 0.9);
  await reader.getByRole("button", { name: "Show list" }).click();
  await expect(list).toBeVisible();
  expect(f.errors).toEqual([]);
});

for (const tab of ["Backlog", "Discussions"] as const) {
  test(`${tab} restores the list from a deeply scrolled expanded reader`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 720 });
    const f = await mountKnowledge(page);
    const body = Array.from({ length: 160 }, (_, index) => `Reading line ${index + 1}`).join("\n");
    for (let index = 0; index < 20; index++) f.records.push({
      id: `${tab}-${index}`, projectId: "knowledge-only", title: `Reader ${index}`,
      ...(tab === "Backlog" ? { description: body, status: "open", priority: "next" } : { body }),
      revision: 1, createdBy: "owner",
    });
    await page.getByRole("tab", { name: tab, exact: true }).click();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.getByLabel(tab === "Backlog" ? "Search titles" : "Search discussions", { exact: true }).fill("Reader");
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("link", { name: "Reader 5", exact: true }).click();
    const list = page.locator("[data-knowledge-list]");
    const listScroll = page.locator("[data-knowledge-list-scroll]");
    await listScroll.evaluate(element => { element.scrollTop = 240; });
    const previousListScroll = await listScroll.evaluate(element => element.scrollTop);
    expect(previousListScroll).toBeGreaterThan(0);
    const reader = page.locator("[data-knowledge-detail]");
    const readerScroll = page.locator("[data-knowledge-detail-scroll]");
    await reader.getByRole("button", { name: "Expand reader" }).click();
    await expect(list).toBeHidden();
    await readerScroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect.poll(() => readerScroll.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    const restore = reader.getByRole("button", { name: "Show list" });
    await expect(restore).toBeInViewport();
    await restore.click();
    await expect(list).toBeVisible();
    await expect(reader.getByRole("heading", { name: "Reader 5" })).toBeVisible();
    await expect(reader.getByRole("button", { name: "Expand reader" })).toBeFocused();
    await expect.poll(async () => Math.abs(await listScroll.evaluate(element => element.scrollTop) - previousListScroll)).toBeLessThan(3);
    expect(await readerScroll.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    await reader.getByRole("button", { name: "Expand reader" }).click();
    await page.setViewportSize({ width: 800, height: 720 });
    await expect(reader.getByRole("button", { name: "Back to list" })).toBeVisible();
    const lastDetail = reader.locator("article details").last();
    await lastDetail.scrollIntoViewIfNeeded();
    await expect(lastDetail).toBeInViewport();
    await page.setViewportSize({ width: 1440, height: 720 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(restore).toBeInViewport();
    await restore.click();
    await expect(list).toBeVisible();
    await expect(page.getByLabel(tab === "Backlog" ? "Search titles" : "Search discussions", { exact: true })).toHaveValue("Reader");
    await expect(page).toHaveURL(new RegExp(`record=${tab}-5`));
    expect(f.errors).toEqual([]);
  });
}

test("mobile reader hides list controls and returns focus to the selected discussion", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await mountKnowledge(page);
  f.records.push({ id: "mobile-thread", projectId: "knowledge-only", title: "Mobile decision", body: "Readable context", revision: 1, createdBy: "owner" });
  await page.getByRole("tab", { name: "Discussions", exact: true }).click();
  await page.getByRole("link", { name: "Mobile decision", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Mobile decision" })).toBeFocused();
  await expect(page.getByLabel("Search discussions", { exact: true })).toBeHidden();
  await page.getByRole("button", { name: "Back to list" }).click();
  await expect(page.getByRole("link", { name: "Mobile decision", exact: true })).toBeFocused();
  await expect(page.getByLabel("Search discussions", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Mobile decision", exact: true }).click();
  await page.goBack();
  await expect(page.getByRole("link", { name: "Mobile decision", exact: true })).toBeFocused();
  expect(f.errors).toEqual([]);
});

test("browser Back before a mobile record loads returns focus to its link", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await mountKnowledge(page);
  f.records.push({ id: "pending-thread", projectId: "knowledge-only", title: "Pending decision", body: "Slow context", revision: 1, createdBy: "owner" });
  await page.getByRole("tab", { name: "Discussions", exact: true }).click();
  let requested = false;
  let settled = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/knowledge", async route => {
    const { operation, input } = route.request().postDataJSON();
    if (operation !== "thread" || input.threadId !== "pending-thread") return route.fallback();
    requested = true;
    await gate;
    try { await route.abort(); } catch { /* Back already aborted the read. */ }
    settled = true;
  });
  const link = page.getByRole("link", { name: "Pending decision", exact: true });
  try {
    await link.click();
    await expect.poll(() => requested).toBe(true);
    await expect(page.getByLabel("Search discussions", { exact: true })).toBeHidden();
    await page.goBack();
    await expect(page.getByLabel("Search discussions", { exact: true })).toBeVisible();
    await expect(link).toBeFocused();
  } finally { release(); }
  await expect.poll(() => settled).toBe(true);
  expect(f.errors).toEqual([]);
});

test("changing Knowledge tabs or projects does not return focus to an old mobile record", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await mountKnowledge(page);
  f.records.push({ id: "old-task", projectId: "knowledge-only", title: "Old task", description: "Context", status: "open", priority: "next", revision: 1, createdBy: "owner" });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("link", { name: "Old task", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Old task", exact: true })).toBeFocused();
  await page.getByRole("tab", { name: "Discussions", exact: true }).click();
  const backlogTab = page.getByRole("tab", { name: "Backlog", exact: true });
  await backlogTab.click();
  await expect(page.getByRole("link", { name: "Old task", exact: true })).toBeVisible();
  await expect(backlogTab).toBeFocused();

  const otherProject = { id: "knowledge-other", name: "Other knowledge", status: "active", writable: true, revision: 1, createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  await page.route("**/api/knowledge", route => {
    const { operation, input } = route.request().postDataJSON();
    if (operation === "projects") return route.fulfill({ json: { items: [{ ...otherProject, id: "knowledge-only", name: "Knowledge without server" }, otherProject], nextOffset: null } });
    if (operation === "project" && input.projectId === otherProject.id) return route.fulfill({ json: otherProject });
    return route.fallback();
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("link", { name: "Old task", exact: true }).click();
  const projectSelect = page.getByLabel("Knowledge project", { exact: true });
  await projectSelect.selectOption(otherProject.id);
  await projectSelect.focus();
  await expect(projectSelect).toBeFocused();
  await projectSelect.selectOption("knowledge-only");
  await expect(page.getByRole("link", { name: "Old task", exact: true })).toBeVisible();
  await expect(projectSelect).toBeFocused();
  expect(f.errors).toEqual([]);
});

test("a failed selected-record read reports failure and can be retried", async ({ page }) => {
  const f = await mountKnowledge(page);
  f.records.push({ id: "unavailable-task", projectId: "knowledge-only", title: "Unavailable task", description: "Recovered body", status: "open", priority: "next", revision: 1, createdBy: "owner" });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  let failRead = true;
  await page.route("**/api/knowledge", route => {
    if (route.request().postDataJSON().operation === "task" && failRead) return route.fulfill({ status: 503, json: { code: "unavailable", error: "Unavailable" } });
    return route.fallback();
  });
  await page.getByRole("link", { name: "Unavailable task", exact: true }).click();
  const reader = page.locator("[data-knowledge-detail]");
  await expect(reader.getByRole("alert")).toContainText("Could not read knowledge.");
  await expect(reader.getByText("Loading knowledge…")).toHaveCount(0);
  failRead = false;
  await reader.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(reader.getByText("Recovered body", { exact: true })).toBeVisible();
  expect(f.errors).toEqual([]);
});

test("reading a project without write access keeps mutation controls disabled", async ({ page }) => {
  const f = await mountKnowledge(page);
  f.records.push({ id: "shared-task", projectId: "knowledge-only", title: "Shared task", description: "Readable evidence", status: "open", priority: "next", revision: 1, createdBy: "owner" });
  await page.route("**/api/knowledge", route => {
    if (route.request().postDataJSON().operation === "project") return route.fulfill({ json: { id: "knowledge-only", name: "Knowledge without server", status: "active", writable: false, revision: 1, createdAt: "2026-01-01", updatedAt: "2026-01-01" } });
    return route.fallback();
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("link", { name: "Shared task", exact: true }).click();
  await expect(page.getByText("Readable evidence", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add task", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Edit task", exact: true })).toBeDisabled();
  expect(f.errors).toEqual([]);
});

test("knowledge without runtime: discussion, reply, task, filters and static deep link", async ({ page }) => {
  const f = await mountKnowledge(page);
  await page.getByRole("tab", { name: "Discussions", exact: true }).click();
  await page.getByRole("button", { name: "Start discussion", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("Finding"); await page.getByLabel("Body", { exact: true }).fill("Evidence");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Finding", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Reply", exact: true }).click();
  await page.getByLabel("Body", { exact: true }).fill("Confirmed"); await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Confirmed", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Create task from thread", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("Fix finding"); await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Fix finding", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/knowledgeTab=backlog.*record=/);
  await page.reload(); await expect(page.getByRole("heading", { name: "Fix finding", exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("knowledge-desktop.png"), fullPage: true });
  await page.getByLabel("Search titles").fill("Absent"); await page.getByRole("button", { name: "Filter", exact: true }).click();
  await expect(page.getByText("No entries match these filters.")).toBeVisible();
  expect(f.calls.some(call => call.operation === "tasks" && call.input.query === "Absent")).toBe(true);
  expect(f.requests).toEqual([]); expect(f.errors).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { fixtureEvents: { active: number } }).fixtureEvents.active)).toBe(1);
});

test("conflict and failed save keep drafts after reload; knowledge events avoid dashboard refresh", async ({ page }) => {
  const f = await mountKnowledge(page);
  await page.getByRole("button", { name: "Add task", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("Task"); await page.getByLabel("Body", { exact: true }).fill("Original");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Edit task", exact: true }).click();
  await page.getByLabel("Body", { exact: true }).fill("Local draft");
  f.records[0].description = "Other client"; f.records[0].revision = 2;
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Someone changed this record.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("Body", { exact: true })).toHaveValue("Local draft");
  await page.reload();
  await expect(page.getByLabel("Body", { exact: true })).toHaveValue("Local draft");
  await expect(page.getByText("Someone changed this record.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Keep draft and use current revision" }).click();
  f.setFailure(true);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saving failed.", { exact: false })).toBeVisible();
  const failedKey = f.calls.filter(call => call.operation === "update_task").at(-1)!.input.idempotencyKey;
  await page.reload(); await expect(page.getByText("Saving failed.", { exact: false })).toBeVisible();
  f.setFailure(false); await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  expect(f.calls.filter(call => call.operation === "update_task").at(-1)!.input.idempotencyKey).toBe(failedKey);
  let dashboardReads = 0;
  page.on("request", request => { if (new URL(request.url()).pathname.startsWith("/api/dashboard")) dashboardReads++; });
  f.records[0].description = "Live update"; f.records[0].revision = 4;
  await page.evaluate(() => (window as unknown as { fixtureEvents: { emit: (type: string, value: unknown) => void } }).fixtureEvents.emit("knowledge-changed", { projectIds: ["knowledge-only"] }));
  await expect(page.getByText("Live update", { exact: true })).toBeVisible(); expect(dashboardReads).toBe(0);
  expect(f.errors).toEqual([]);
});

test("Polish and mobile knowledge navigation has labeled fields and no overflow", async ({ page }) => {
  await mountKnowledge(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await selectLanguage(page);
  await expect(page.getByLabel("Projekt wiedzy", { exact: true })).toBeVisible();
  expect((await page.getByLabel("Projekt wiedzy", { exact: true }).boundingBox())!.width).toBeGreaterThan(280);
  expect((await page.getByLabel("Szukaj w tytułach", { exact: true }).boundingBox())!.width).toBeGreaterThan(280);
  await page.getByRole("button", { name: "Dodaj zadanie", exact: true }).click();
  await expect(page.getByLabel("Tytuł", { exact: true })).toBeFocused();
  await page.getByLabel("Tytuł", { exact: true }).fill("Zadanie"); await page.keyboard.press("Tab");
  await expect(page.getByLabel("Treść", { exact: true })).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("knowledge-mobile-pl.png"), fullPage: true });
});

test("signing out and in again clears the previous session's visible knowledge before loading", async ({ page }) => {
  const f = await mountKnowledge(page);
  f.records.push({ id: "private", projectId: "knowledge-only", title: "Private task", description: "Private content", status: "open", priority: "now", revision: 1, createdBy: "owner" });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("link", { name: "Private task", exact: true }).click();
  await expect(page.getByText("Private content", { exact: true })).toBeVisible();
  await signOut(page);
  await expect(page.getByText("Private content", { exact: true })).toHaveCount(0);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let requested = false;
  // The next session no longer lists the project and is refused its records.
  await page.route("**/api/knowledge", async route => {
    requested = true;
    await gate;
    if (route.request().postDataJSON().operation === "projects") return route.fulfill({ json: { items: [], nextOffset: null } });
    return route.fulfill({ status: 403, json: { code: "knowledge_forbidden", error: "Denied" } });
  });
  try {
    await signIn(page);
    await expect.poll(() => requested).toBe(true);
    await expect(page.getByText("Private content", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Private task", { exact: true })).toHaveCount(0);
  } finally { release(); }
  await expect(page.getByText("Could not read knowledge.", { exact: false })).toBeVisible();
  await expect(page.getByText("Private content", { exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Knowledge credential", { exact: true })).toHaveCount(0);
  expect(f.errors).toEqual([]);
});


test("a committed save with a lost response keeps its retry key through edits and reload", async ({ page }) => {
  const f = await mountKnowledge(page);
  await page.getByRole("button", { name: "Add task", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("Original title");
  await page.getByLabel("Body", { exact: true }).fill("Evidence");
  f.loseNextResponse();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saving failed.", { exact: false })).toBeVisible();
  const firstKey = f.calls.filter(call => call.operation === "create_task").at(-1)!.input.idempotencyKey;
  expect(f.records).toHaveLength(1);
  await page.getByLabel("Title", { exact: true }).fill("Edited after lost response");
  await page.reload();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Edited after lost response");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("This draft was already saved with different content.", { exact: false })).toBeVisible();
  expect(f.calls.filter(call => call.operation === "create_task").at(-1)!.input.idempotencyKey).toBe(firstKey);
  expect(f.records).toHaveLength(1);
  await page.getByLabel("Title", { exact: true }).fill("Original title");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Original title", exact: true })).toBeVisible();
  expect(f.records).toHaveLength(1);
});

test("a transient identity error preserves the session and draft and offers retry", async ({ page }) => {
  const f = await mountKnowledge(page);
  await page.getByRole("button", { name: "Add task", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("Unsaved draft");
  // One answer only: the Knowledge refresh reads the description while the shell is idle, and the shell's own reads keep the fixture's answer.
  let failures = 1;
  await page.route("**/api/operations/session.describe", route => {
    if (failures <= 0) return route.fallback();
    failures -= 1;
    return route.fulfill({ status: 503, json: { error: { category: "unavailable", status: 503, reason: "unavailable", retry: "retry", effect: null } } });
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText("Could not read knowledge.", { exact: false })).toBeVisible();
  expect(failures).toBe(0);
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Unsaved draft");
  await expect(page.getByLabel("Knowledge credential", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Knowledge rejected the current Worktree Control session.", { exact: false })).toHaveCount(0);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText("Could not read knowledge.", { exact: false })).toHaveCount(0);
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Unsaved draft");
  expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBe(FIXTURE_INSTALLATION_TOKEN);
  expect(f.errors).toEqual([]);
});

test("transient projects errors preserve the session and draft and offer retry after reload", async ({ page }) => {
  const f = await mountKnowledge(page);
  await page.getByRole("button", { name: "Add task", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("Unsaved draft");
  let fail = true;
  await page.route("**/api/knowledge", async route => {
    if (!fail || route.request().postDataJSON().operation !== "projects") return route.fallback();
    return route.abort("failed");
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText("Could not read knowledge.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Unsaved draft");
  await expect(page.getByLabel("Knowledge credential", { exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("Could not read knowledge.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("Knowledge credential", { exact: true })).toHaveCount(0);
  fail = false;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Unsaved draft");
  await expect(page.getByText("Could not read knowledge.", { exact: false })).toHaveCount(0);
  expect(f.errors).toEqual([]);
});

for (const status of [401, 403]) {
  test(`shared Knowledge discovery HTTP ${status} removes its data and offers retry without a separate sign-in`, async ({ page }) => {
    const f = await mountKnowledge(page);
    f.records.push({ id: "visible", projectId: "knowledge-only", title: "Visible task", description: "Visible content", status: "open", priority: "now", revision: 1, createdBy: "owner" });
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.getByRole("link", { name: "Visible task", exact: true }).click();
    await expect(page.getByText("Visible content", { exact: true })).toBeVisible();
    let denied = true;
    await page.route("**/api/knowledge", route => denied && route.request().postDataJSON().operation === "projects"
      ? route.fulfill({ status, json: { code: status === 401 ? "invalid_credential" : "knowledge_forbidden", error: "Denied" } })
      : route.fallback());
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(page.getByText("Knowledge rejected the current Worktree Control session.", { exact: false })).toBeVisible();
    await expect(page.getByText("Visible content", { exact: true })).toHaveCount(0);
    await expect(page.getByLabel("Knowledge credential", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign in to knowledge", exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBe(FIXTURE_INSTALLATION_TOKEN);
    denied = false;
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue("knowledge-only");
    await expect(page.getByText("Visible content", { exact: true })).toBeVisible();
    expect(f.errors).toEqual([]);
  });
}

test("Knowledge shares the installation session's one stream; sign-out closes it and sign-in reopens exactly one", async ({ page }) => {
  let dashboardReads = 0;
  page.on("request", request => { if (new URL(request.url()).pathname.startsWith("/api/dashboard")) dashboardReads++; });
  const f = await mountKnowledge(page, { withRuntimeProject: true });
  const events = () => page.evaluate(() => {
    const value = (window as unknown as { fixtureEvents: { active: number; opened: number; lastKnowledgeToken: string } }).fixtureEvents;
    return { active: value.active, opened: value.opened, token: value.lastKnowledgeToken };
  });
  const describes = () => f.operations.filter(call => call.operation === "session.describe");
  await expect.poll(events).toEqual({ active: 1, opened: 1, token: `Bearer ${FIXTURE_INSTALLATION_TOKEN}` });
  expect(dashboardReads).toBe(1);
  // The shell and Knowledge each describe the session, with the installation bearer alone.
  expect(describes().length).toBeGreaterThanOrEqual(2);
  expect(describes().every(call => call.authorization === `Bearer ${FIXTURE_INSTALLATION_TOKEN}` && call.cookie === null && call.productToken === null)).toBe(true);
  await page.getByRole("button", { name: "Worktrees", exact: true }).click();
  await expect(page.getByText("Fixture Web").first()).toBeVisible();
  await page.getByRole("button", { name: "Knowledge", exact: true }).click();
  await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue("knowledge-only");
  // Switching sections reuses the subscription and the runtime snapshot.
  await expect.poll(events).toEqual({ active: 1, opened: 1, token: `Bearer ${FIXTURE_INSTALLATION_TOKEN}` });
  expect(dashboardReads).toBe(1);
  await signOut(page);
  await expect.poll(events).toEqual({ active: 0, opened: 1, token: `Bearer ${FIXTURE_INSTALLATION_TOKEN}` });
  expect(await page.evaluate(() => [sessionStorage.getItem("worktree-control-token"), sessionStorage.getItem("worktree-control-knowledge-token")])).toEqual([null, null]);
  await signIn(page);
  await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue("knowledge-only");
  await expect.poll(events).toEqual({ active: 1, opened: 2, token: `Bearer ${FIXTURE_INSTALLATION_TOKEN}` });
  await expect.poll(() => dashboardReads).toBe(2);
  await expect(page.getByLabel("Knowledge credential", { exact: true })).toHaveCount(0);
  expect(f.errors).toEqual([]);
});

test("the shared installation session offers only the global sign out in both languages", async ({ page }) => {
  const f = await mountKnowledge(page);
  await openPreferences(page);
  await expect(page.getByRole("menuitem", { name: "Sign out", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Disconnect Knowledge access", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await selectLanguage(page);
  await openPreferences(page, "pl");
  await expect(page.getByRole("menuitem", { name: "Wyloguj", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Odłącz dostęp do wiedzy", exact: true })).toHaveCount(0);
  expect(f.errors).toEqual([]);
});

test("Back and Forward never initialize an editor from the previous record", async ({ page }) => {
  const f = await mountKnowledge(page);
  f.records.push(
    { id: "a", projectId: "knowledge-only", title: "Task A", description: "Body A", status: "open", priority: "now", revision: 1, createdBy: "owner" },
    { id: "b", projectId: "knowledge-only", title: "Task B", description: "Body B", status: "open", priority: "now", revision: 1, createdBy: "owner" },
  );
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("link", { name: "Task A", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Task A", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Task B", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Task B", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Edit task", exact: true }).click();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Task B");
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Task A", exact: true })).toBeVisible();
  let requested = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/knowledge", async route => {
    const { operation, input } = route.request().postDataJSON();
    if (operation === "task" && input.taskId === "b") { requested = true; await gate; }
    return route.fallback();
  });
  try {
    await page.goForward();
    await expect(page).toHaveURL(/record=b.*knowledgeEditor=edit/);
    await expect.poll(() => requested).toBe(true);
    await expect(page.getByLabel("Title", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Task A", exact: true })).toHaveCount(0);
  } finally { release(); }
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Task B");
  await expect(page.getByLabel("Body", { exact: true })).toHaveValue("Body B");
  await page.getByLabel("Body", { exact: true }).fill("Updated B");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  expect(f.calls.filter(call => call.operation === "update_task").at(-1)!.input.taskId).toBe("b");
  expect(f.records[0].description).toBe("Body A");
  expect(f.records[1].description).toBe("Updated B");
  expect(f.errors).toEqual([]);
});

async function mountMemory(page: Page, options: Pick<KnowledgeMountOptions, "acceptedTokens"> = {}) {
  const fixture = await mountKnowledge(page, options);
  const memories: import("../../src/shared/contracts/knowledge-memory").KnowledgeMemory[] = [];
  const saved = new Map<string, unknown>();
  const requestHashes = new Map<string, string>();
  const entries: import("../../src/shared/contracts/knowledge").KnowledgeHistoryEntry[] = [];
  let loseResponse = false;
  await page.route("**/api/knowledge", async route => {
    const { operation, input } = route.request().postDataJSON();
    const record = memories.find(item => item.id === input.memoryId);
    const pageResult = (items: unknown[]) => ({ items, nextOffset: null });
    if (operation === "search") return route.fulfill({ json: pageResult(memories.filter(item => (input.includeInactive || item.status === "active") && (!input.query || `${item.title} ${item.body}`.includes(input.query))).map(item => ({ ...item, kind: "memory", excerpt: item.body.slice(0, 300), threadId: null }))) });
    if (operation === "memory") return route.fulfill({ json: record });
    if (operation === "history") { const matching = entries.filter(entry => entry.recordId === input.recordId); const offset = input.offset ?? 0; return route.fulfill({ json: { items: matching.slice(offset, offset + 25), nextOffset: matching.length > offset + 25 ? offset + 25 : null } }); }
    if (operation === "task_context" || operation === "export_context") {
      const task = fixture.records.find(item => item.id === input.taskId)!;
      const items = memories.filter(item => item.status === "active").map(item => ({ ...item, excerpt: item.body, bodyTruncated: false, sourceStates: item.sources.map(source => ({ source, currentRevision: 1, stale: false, inactive: false })) }));
      const context = { formatVersion: 1, generatedAt: "2026-09-14", projectId: input.projectId, task, scope: task.description, scopeTruncated: false, decisions: items.filter(item => item.category === "decision" && item.approval), proposals: items.filter(item => item.category !== "question" && !item.approval), openQuestions: items.filter(item => item.category === "question"), evidence: [], nextOffset: null, fingerprint: `version-${memories.map(item => item.revision).join("-")}` };
      if (operation === "task_context") return route.fulfill({ json: context });
      return route.fulfill({ json: { ...context, format: input.format, content: JSON.stringify(context) } });
    }
    if (!["create_memory", "update_memory", "approve_memory", "archive_memory", "restore_memory", "supersede_memory"].includes(operation)) return route.fallback();
    if (saved.has(input.idempotencyKey)) {
      if (requestHashes.get(input.idempotencyKey) !== JSON.stringify(input)) return route.fulfill({ status: 409, json: { code: "idempotency_conflict", error: "Different request" } });
      return route.fulfill({ json: { value: saved.get(input.idempotencyKey), replayed: true } });
    }
    if (operation !== "create_memory" && record?.revision !== input.expectedRevision) return route.fulfill({ status: 409, json: { code: "revision_conflict", currentRevision: record?.revision, error: "Conflict" } });
    let value = record;
    if (operation === "create_memory") {
      value = { ...input, id: `memory-${memories.length}`, revision: 1, status: "active", approval: null, supersededBy: null, createdBy: "installation", createdAt: "2026-09-14", updatedAt: "2026-09-14" };
      memories.push(value!);
    } else {
      const before = structuredClone(record!);
      Object.assign(record!, { revision: record!.revision + 1, approval: operation === "supersede_memory" ? record!.approval : null });
      if (operation === "update_memory") Object.assign(record!, { title: input.title, body: input.body, category: input.category, tags: input.tags, legacyId: input.legacyId, sources: input.sources });
      if (operation === "approve_memory") record!.approval = { revision: record!.revision, principalId: "installation", approvedAt: "2026-09-14" };
      if (operation === "archive_memory") record!.status = "archived";
      if (operation === "restore_memory") record!.status = "active";
      if (operation === "supersede_memory") { record!.status = "superseded"; record!.supersededBy = { id: input.replacementId, revision: input.replacementRevision }; }
      entries.push({ id: entries.length + 1, projectId: record!.projectId, recordKind: "memory", recordId: record!.id,
        operation: operation === "approve_memory" ? "approved" : operation === "archive_memory" ? "archived" : operation === "supersede_memory" ? "superseded" : "updated",
        revision: record!.revision, previousJson: JSON.stringify(before), principalId: "installation", authenticationMethod: "installation_token", createdAt: "2026-09-14T12:00:00Z",
        comparison: { before: before as import("../../src/shared/contracts/knowledge-memory").KnowledgeMemory, after: structuredClone(record!) } });
    }
    if (operation === "create_memory") entries.push({ id: entries.length + 1, projectId: value!.projectId, recordKind: "memory", recordId: value!.id,
      operation: "created", revision: 1, previousJson: null, principalId: "installation", authenticationMethod: "installation_token", createdAt: "2026-09-14T12:00:00Z",
      comparison: { before: null, after: structuredClone(value!) } });
    saved.set(input.idempotencyKey, structuredClone(value));
    requestHashes.set(input.idempotencyKey, JSON.stringify(input));
    if (loseResponse) { loseResponse = false; return route.abort("failed"); }
    return route.fulfill({ json: { value, replayed: false } });
  });
  await page.getByRole("button", { name: "Add task", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("K4 task");
  await page.getByLabel("Body", { exact: true }).fill("Preserve decisions between sessions");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: "K4 task", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Memory", exact: true }).click();
  return { ...fixture, memories, loseResponse: () => { loseResponse = true; } };
}

async function addMemory(page: Page, title: string, category = "decision") {
  await page.getByRole("button", { name: "Add memory", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill(title);
  await page.getByLabel("Body", { exact: true }).fill("Use one SQLite owner");
  await page.getByLabel("Memory category", { exact: true }).selectOption(category);
  await page.getByLabel("Source record ID", { exact: true }).fill("k0");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
}

test("memory list fills the workspace and mobile detail returns to its entry", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const f = await mountMemory(page);
  const layout = page.locator("[data-memory-layout]");
  const list = page.locator("[data-memory-list]");
  expect((await list.boundingBox())!.width).toBeGreaterThan((await layout.boundingBox())!.width * 0.9);
  await page.setViewportSize({ width: 390, height: 844 });
  await addMemory(page, "Navigation note");
  await expect(page.getByRole("heading", { name: "Navigation note" })).toBeFocused();
  await expect(list).toBeHidden();
  await expect(page.getByLabel("Search titles, content and memory", { exact: true })).toBeHidden();
  await page.getByRole("button", { name: "Back to list", exact: true }).click();
  await expect(page.getByRole("link", { name: "Navigation note", exact: true })).toBeFocused();
  await expect(page.getByLabel("Search titles, content and memory", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Navigation note", exact: true }).click();
  await page.goBack();
  await expect(page.getByRole("link", { name: "Navigation note", exact: true })).toBeFocused();
  expect(f.errors).toEqual([]);
});

test("Memory restores its list without losing the long reader or list position", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 720 });
  const f = await mountMemory(page);
  await addMemory(page, "Long memory");
  const body = Array.from({ length: 160 }, (_, index) => `Memory line ${index + 1}`).join("\n");
  f.memories[0].body = body;
  for (let index = 0; index < 16; index++) f.memories.push({ ...f.memories[0], id: `memory-list-${index}`, title: `Other memory ${index}`, body: "Short context" });
  await page.goBack();
  await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
  await page.getByRole("link", { name: "Long memory", exact: true }).click();
  const list = page.locator("[data-memory-list]");
  const listScroll = list.getByRole("region", { name: "Results list" });
  await listScroll.evaluate(element => { element.scrollTop = 240; });
  const previousListScroll = await listScroll.evaluate(element => element.scrollTop);
  expect(previousListScroll).toBeGreaterThan(0);
  const reader = page.locator("[data-memory-detail]");
  const readerScroll = page.locator("[data-memory-detail-scroll]");
  await reader.getByRole("button", { name: "Expand reader" }).click();
  await expect(list).toBeHidden();
  await readerScroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect.poll(() => readerScroll.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  const restore = reader.getByRole("button", { name: "Show list" });
  await expect(restore).toBeInViewport();
  await restore.click();
  await expect(list).toBeVisible();
  await expect(reader.getByRole("heading", { name: "Long memory" })).toBeVisible();
  await expect(reader.getByRole("button", { name: "Expand reader" })).toBeFocused();
  await expect.poll(async () => Math.abs(await listScroll.evaluate(element => element.scrollTop) - previousListScroll)).toBeLessThan(3);
  expect(await readerScroll.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await reader.getByRole("button", { name: "Expand reader" }).click();
  await page.setViewportSize({ width: 800, height: 720 });
  await expect(reader.getByRole("button", { name: "Back to list" })).toBeVisible();
  const lastDetail = reader.locator("details").last();
  await lastDetail.scrollIntoViewIfNeeded();
  await expect(lastDetail).toBeInViewport();
  await page.setViewportSize({ width: 1440, height: 720 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(restore).toBeInViewport();
  await restore.click();
  await expect(list).toBeVisible();
  await expect(page).toHaveURL(/record=memory-0/);
  expect(f.errors).toEqual([]);
});

test("memory stays readable when history fails and history can retry", async ({ page }) => {
  const f = await mountMemory(page);
  await addMemory(page, "History-safe memory");
  await page.goBack();
  let failHistory = true;
  await page.route("**/api/knowledge", route => {
    if (route.request().postDataJSON().operation === "history" && failHistory) return route.fulfill({ status: 503, json: { code: "unavailable", error: "Unavailable" } });
    return route.fallback();
  });
  await page.getByRole("link", { name: "History-safe memory", exact: true }).click();
  await expect(page.locator("[data-memory-detail]").getByText("Use one SQLite owner", { exact: true })).toBeVisible();
  const history = page.locator("details").filter({ has: page.locator("summary").filter({ hasText: "Revision history" }) });
  expect(f.calls.filter(call => call.operation === "history")).toHaveLength(0);
  await history.locator("summary").click();
  await expect(history.getByRole("alert")).toContainText("Could not load history.");
  failHistory = false;
  await history.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(history.getByText("Created", { exact: true })).toBeVisible();
  await expect(history.locator("summary").first()).toBeFocused();
  await history.getByText("Show changes").click();
  await expect(history.getByText("Use one SQLite owner", { exact: true })).toBeVisible();
  expect(f.calls.filter(call => call.operation === "history").every(call => call.input.includeComparison === true)).toBe(true);
  expect(f.errors).toEqual([]);
});

test("delayed history keeps the Memory reader usable and pagination focuses the new entry", async ({ page }) => {
  const f = await mountMemory(page);
  await addMemory(page, "Readable history");
  await page.goBack();
  const events = Array.from({ length: 26 }, (_, index) => ({ id: index + 1, projectId: "knowledge-only", recordKind: "memory", recordId: "memory-0",
    operation: index === 0 ? "created" : "updated", previousJson: null, principalId: "recording-owner", authenticationMethod: "owner_session",
    revision: index + 1, createdAt: "2026-09-29T12:00:00Z", comparison: null }));
  let releaseHistory!: () => void;
  const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
  await page.route("**/api/knowledge", async route => {
    const request = route.request().postDataJSON();
    if (request.operation !== "history") return route.fallback();
    await historyGate;
    const offset = request.input.offset ?? 0;
    return route.fulfill({ json: { items: events.slice(offset, offset + 25), nextOffset: offset === 0 ? 25 : null } });
  });
  await page.getByRole("link", { name: "Readable history", exact: true }).click();
  const reader = page.locator("[data-memory-detail]");
  const history = reader.locator("details").filter({ has: page.locator("summary").filter({ hasText: "Revision history" }) });
  await history.locator("summary").first().click();
  await expect(history.getByRole("status")).toContainText("Loading history…");
  await expect(reader.getByText("Use one SQLite owner", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Readable history", exact: true })).toBeVisible();
  releaseHistory();
  await expect(history.locator("[data-history-entry]")).toHaveCount(25);
  await history.getByRole("button", { name: "Next page" }).click();
  await expect(history.locator("[data-history-entry]")).toHaveCount(1);
  await expect(history.locator("[data-history-entry]")).toBeFocused();
  await expect(history.getByText("Recorded by principal recording-owner")).toBeVisible();
  expect(f.errors).toEqual([]);
});

test("a delayed Memory read cannot replace a newly selected record or mutation target", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await mountMemory(page);
  await addMemory(page, "First memory");
  await page.getByRole("button", { name: "Back to list" }).click();
  await addMemory(page, "Second memory");
  await page.getByRole("button", { name: "Back to list" }).click();
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  await page.route("**/api/knowledge", async route => {
    const request = route.request().postDataJSON();
    if (request.operation !== "memory" || request.input.memoryId !== "memory-0") return route.fallback();
    await firstGate;
    try { await route.fallback(); } catch { /* Selection aborted the old request. */ }
  });
  await page.getByRole("link", { name: "First memory", exact: true }).click();
  await expect(page.locator("[data-memory-detail]").getByText("Loading knowledge…")).toBeVisible();
  await page.getByRole("button", { name: "Back to list" }).click();
  await page.getByRole("link", { name: "Second memory", exact: true }).click();
  await expect(page.locator("[data-memory-detail]").getByRole("heading", { name: "Second memory" })).toBeVisible();
  releaseFirst();
  await page.getByRole("button", { name: "Approve this revision" }).click();
  await expect(page.getByText("Approved by installation, revision 2", { exact: true })).toBeVisible();
  expect(f.memories.map(memory => memory.revision)).toEqual([1, 2]);
  expect(f.errors).toEqual([]);
});

test("a failed memory read shows a retry instead of a permanent loading state", async ({ page }) => {
  const f = await mountMemory(page);
  await addMemory(page, "Recoverable memory");
  await page.goBack();
  let failRead = true;
  await page.route("**/api/knowledge", route => {
    if (route.request().postDataJSON().operation === "memory" && failRead) return route.fulfill({ status: 503, json: { code: "unavailable", error: "Unavailable" } });
    return route.fallback();
  });
  await page.getByRole("link", { name: "Recoverable memory", exact: true }).click();
  const reader = page.locator("[data-memory-detail]");
  await expect(reader.getByRole("alert")).toContainText("Could not read knowledge.");
  await expect(reader.getByText("Loading knowledge…")).toHaveCount(0);
  failRead = false;
  await reader.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(reader.getByText("Use one SQLite owner", { exact: true })).toBeVisible();
  expect(f.errors).toEqual([]);
});

test("memory approval, edit invalidation, archive, supersession and context export", async ({ page }) => {
  const f = await mountMemory(page);
  await addMemory(page, "Storage decision");
  await page.getByRole("button", { name: "Approve this revision", exact: true }).click();
  await expect(page.getByText("Approved by installation, revision 2", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Edit memory", exact: true }).click();
  await page.getByLabel("Body", { exact: true }).fill("Use SQLite with revision history");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Active · Proposed", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Archive memory", exact: true }).click();
  await expect(page.getByText("Archived · Proposed", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Restore memory", exact: true }).click();
  await page.getByRole("button", { name: "Approve this revision", exact: true }).click();
  await expect(page.getByText("Approved by installation, revision 6", { exact: true })).toBeVisible();
  await addMemory(page, "Retention question", "question");
  await page.getByRole("tab", { name: "Backlog", exact: true }).click();
  await page.getByRole("link", { name: "K4 task", exact: true }).click();
  await page.getByRole("button", { name: "Next session context", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Approved decisions", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: /Retention question/ })).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download JSON", exact: true }).click();
  expect((await download).suggestedFilename()).toBe("task-context-k0-0.json");
  f.memories[1].revision++;
  await page.getByRole("button", { name: "Next session context", exact: true }).click();
  await expect(page.getByText("The downloaded export is now out of date. Download a new version.", { exact: true })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: test.info().outputPath("k4-context-desktop.png"), fullPage: true });
  await page.getByRole("tab", { name: "Memory", exact: true }).click();
  await addMemory(page, "Replacement");
  await page.getByRole("link", { name: "Storage decision", exact: true }).click();
  await page.getByLabel("Replacement memory ID", { exact: true }).fill("memory-2");
  await page.getByRole("button", { name: "Supersede with this record", exact: true }).click();
  await expect(page.getByText("Superseded · Previously approved", { exact: true })).toBeVisible();
  await expect(page.getByText("Approved by installation, revision 6", { exact: true })).toBeVisible();
  await page.getByText("More details", { exact: true }).click();
  await expect(page.getByRole("link", { name: "Replacement: memory-2 · r1", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await selectLanguage(page);
  await expect(page.getByRole("button", { name: "Zatwierdź tę rewizję", exact: true })).toBeDisabled();
  await expect(page.getByLabel("Szukaj w tytułach, treści i pamięci", { exact: true })).toBeHidden();
  await page.getByRole("button", { name: "Wróć do listy", exact: true }).click();
  await expect(page.getByLabel("Szukaj w tytułach, treści i pamięci", { exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("k4-memory-mobile-pl.png"), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(f.errors).toEqual([]);
});

test("memory draft retries a lost response after reload without duplicating the record", async ({ page }) => {
  const f = await mountMemory(page);
  await page.getByRole("button", { name: "Add memory", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("Recovered memory");
  await page.getByLabel("Body", { exact: true }).fill("Evidence");
  await page.getByLabel("Source record ID", { exact: true }).fill("k0");
  f.loseResponse();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saving failed.", { exact: false })).toBeVisible();
  expect(f.memories).toHaveLength(1);
  await page.reload();
  await page.getByRole("button", { name: "Add memory", exact: true }).click();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Recovered memory");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Recovered memory", exact: true })).toBeVisible();
  expect(f.memories).toHaveLength(1);
  expect(f.errors).toEqual([]);
});

test("context pagination returns to the actual preceding page after a byte-limited page", async ({ page }) => {
  const f = await mountMemory(page);
  const offsets: number[] = [];
  await page.route("**/api/knowledge", route => {
    const { operation, input } = route.request().postDataJSON();
    if (operation !== "task_context") return route.fallback();
    offsets.push(input.offset);
    return route.fulfill({ json: { formatVersion: 1, projectId: input.projectId, task: f.records[0], scope: `Context page ${input.offset}`, decisions: [], proposals: [], openQuestions: [], evidence: [], nextOffset: input.offset === 0 ? 7 : input.offset === 7 ? 14 : null, fingerprint: "test", scopeTruncated: false } });
  });
  await page.getByRole("tab", { name: "Backlog", exact: true }).click();
  await page.getByRole("link", { name: "K4 task", exact: true }).click();
  await page.getByRole("button", { name: "Next session context", exact: true }).click();
  const section = page.getByRole("region", { name: "Next session context", exact: true });
  await expect(section.getByText("Context page 0", { exact: true })).toBeVisible();
  await section.getByRole("button", { name: "Next page", exact: true }).click();
  await expect(section.getByText("Context page 7", { exact: true })).toBeVisible();
  await section.getByRole("button", { name: "Next page", exact: true }).click();
  await expect(section.getByText("Context page 14", { exact: true })).toBeVisible();
  await section.getByRole("button", { name: "Previous page", exact: true }).click();
  await expect(section.getByText("Context page 7", { exact: true })).toBeVisible();
  expect(offsets).toEqual([0, 7, 14, 7]);
  await section.getByLabel("Entries per context page", { exact: true }).selectOption("1");
  await expect(section.getByText("Context page 0", { exact: true })).toBeVisible();
  expect(f.errors).toEqual([]);
});

test("dashboard Refresh retries failed memory reads and clears their error", async ({ page }) => {
  const f = await mountMemory(page);
  let failed = true;
  await page.route("**/api/knowledge", route => {
    const { operation } = route.request().postDataJSON();
    if (operation === "search" && failed) return route.fulfill({ status: 503, json: { code: "unavailable", error: "Retry" } });
    return route.fallback();
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
  await expect(page.getByText("Could not read knowledge.", { exact: false })).toBeVisible();
  failed = false;
  await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
  await expect(page.getByText("Could not read knowledge.", { exact: false })).toHaveCount(0);
  expect(f.errors).toEqual([]);
});


test("an edited retry can discard its conflicting draft and open the committed memory", async ({ page }) => {
  const f = await mountMemory(page);
  await page.getByRole("button", { name: "Add memory", exact: true }).click();
  await page.getByLabel("Title", { exact: true }).fill("Committed memory");
  await page.getByLabel("Body", { exact: true }).fill("First body");
  await page.getByLabel("Source record ID", { exact: true }).fill("k0");
  f.loseResponse();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saving failed.", { exact: false })).toBeVisible();
  await page.getByLabel("Body", { exact: true }).fill("Edited after lost response");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Discard local draft", exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Add memory", exact: true }).click();
  await expect(page.getByLabel("Body", { exact: true })).toHaveValue("Edited after lost response");
  await page.getByRole("button", { name: "Discard local draft", exact: true }).click();
  expect(f.memories).toHaveLength(1);
  await page.getByRole("link", { name: "Committed memory", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Committed memory", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add memory", exact: true }).click();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("");
  expect(f.errors).toEqual([]);
});

test("memory selection and browser Back preserve filters and a later results page", async ({ page }) => {
  const f = await mountMemory(page);
  await addMemory(page, "Private A");
  await addMemory(page, "Private B");
  const searches: Record<string, unknown>[] = [];
  await page.route("**/api/knowledge", route => {
    const { operation, input } = route.request().postDataJSON();
    if (operation !== "search") return route.fallback();
    searches.push(input);
    const items = f.memories.map(item => ({ ...item, kind: "memory", excerpt: item.body, threadId: null }));
    return route.fulfill({ json: { items, nextOffset: input.offset === 0 ? 25 : null } });
  });
  await page.getByLabel("Search titles, content and memory", { exact: true }).fill("Private");
  await page.getByRole("button", { name: "More filters" }).click();
  await page.getByLabel("Tag", { exact: true }).fill("scope");
  await page.getByLabel("Legacy ID", { exact: true }).fill("OLD-1");
  await page.getByLabel("Status", { exact: true }).selectOption("archived");
  await page.getByLabel("Include archived and superseded", { exact: true }).check();
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("button", { name: "Next page", exact: true }).first().click();
  await expect.poll(() => searches.at(-1)?.offset).toBe(25);
  await page.getByRole("link", { name: "Private A", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Private A", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Edit memory", exact: true }).click();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Private A");
  await page.getByRole("button", { name: "Close and keep draft", exact: true }).click();
  await page.getByRole("link", { name: "Private B", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Private B", exact: true })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Private A", exact: true })).toBeVisible();
  expect(searches.at(-1)).toMatchObject({ query: "Private", tag: "scope", legacyId: "OLD-1", kind: "memory", status: "archived", includeInactive: true, offset: 25 });
  await expect(page.getByLabel("Search titles, content and memory", { exact: true })).toHaveValue("Private");
  await expect(page.getByLabel("Tag", { exact: true })).toHaveValue("scope");
  await expect(page.getByLabel("Status", { exact: true })).toHaveValue("archived");
  await expect(page.locator("[data-memory-list]").getByRole("button", { name: "Next page", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Edit memory", exact: true }).click();
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Private A");
  expect(f.errors).toEqual([]);
});

test("Memory resets list scroll for a new search or page and restores it after reading", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const f = await mountMemory(page);
  await addMemory(page, "Seed");
  await page.goBack();
  const seed = f.memories[0];
  for (const group of ["Alpha", "Beta"]) for (let index = 0; index < 60; index++) {
    f.memories.push({ ...seed, id: `${group}-${index}`, title: `${group} ${index}`, body: `${group} content ${index}` });
  }
  await page.route("**/api/knowledge", route => {
    const { operation, input } = route.request().postDataJSON();
    if (operation !== "search") return route.fallback();
    const query = String(input.query ?? "");
    const offset = Number(input.offset ?? 0);
    const matching = f.memories.filter(item => item.title.includes(query));
    return route.fulfill({ json: { items: matching.slice(offset, offset + 25).map(item => ({ ...item, kind: "memory", excerpt: item.body, threadId: null })), nextOffset: matching.length > offset + 25 ? offset + 25 : null } });
  });
  const list = page.locator("[data-memory-list]");
  const scroll = list.getByRole("region", { name: "Results list" });
  const query = page.getByLabel("Search titles, content and memory", { exact: true });
  await query.fill("Alpha");
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await expect(list.getByRole("link", { name: "Alpha 0", exact: true })).toBeVisible();
  await scroll.evaluate(node => { node.scrollTop = 250; });
  await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
  await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBeGreaterThan(0);

  await query.fill("Beta");
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await expect(list.getByRole("link", { name: "Beta 0", exact: true })).toBeVisible();
  await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBe(0);
  await scroll.evaluate(node => { node.scrollTop = 250; });
  await list.getByRole("button", { name: "Next page", exact: true }).click();
  await expect(list.getByRole("link", { name: "Beta 25", exact: true })).toBeVisible();
  await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBe(0);

  await list.getByRole("link", { name: "Beta 40", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Beta 40", exact: true })).toBeVisible();
  await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  const readingOffset = await scroll.evaluate(node => node.scrollTop);
  await page.goBack();
  await expect.poll(async () => Math.abs(await scroll.evaluate(node => node.scrollTop) - readingOffset)).toBeLessThan(3);
  await expect(query).toHaveValue("Beta");
  expect(f.errors).toEqual([]);
});

test("task views count the whole search, preserve pagination on selection and use a mobile detail screen", async ({ page }) => {
  const f = await mountKnowledge(page);
  for (let i = 0; i < 32; i++) f.records.push({ id: `active-${i}`, projectId: "knowledge-only", title: `Active task ${i}`, description: `Context ${i}`, status: "open", priority: "next", revision: 1, createdBy: "owner" });
  f.records.push({ id: "done-1", projectId: "knowledge-only", title: "Finished task", description: "Archived outcome", status: "done", priority: "now", revision: 1, createdBy: "owner" });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  const views = page.getByRole("navigation", { name: "Task views" });
  await expect(views.getByRole("button", { name: "Active 32", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("link", { name: "Finished task", exact: true })).toHaveCount(0);
  const list = page.locator("[data-knowledge-list]");
  await list.getByRole("button", { name: "Next page", exact: true }).click();
  await page.getByRole("link", { name: "Active task 30", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Active task 30", exact: true })).toBeVisible();
  await expect(list.getByText("Page 2", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Active task 30", exact: true })).toHaveAttribute("aria-current", "true");
  await views.getByRole("button", { name: "Done 1", exact: true }).click();
  await expect(page.getByRole("link", { name: "Finished task", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Finished task", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(list).toBeHidden();
  await expect(page.getByRole("heading", { name: "Finished task", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Back to list", exact: true }).click();
  await expect(list).toBeVisible();
  await expect(views.getByRole("button", { name: "Done 1", exact: true })).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(f.errors).toEqual([]);
});

test("the desktop list scrolls inside the workspace while detail stays visible", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const f = await mountKnowledge(page);
  for (let i = 0; i < 25; i++) f.records.push({ id: `task-${i}`, projectId: "knowledge-only", title: `Long working task ${i}`, description: "Useful context", status: "open", priority: "now", revision: 1, createdBy: "owner" });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("link", { name: "Long working task 0", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Long working task 0", exact: true })).toBeVisible();
  const scroll = page.locator("[data-knowledge-list-scroll]");
  expect(await scroll.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  await scroll.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(page.getByRole("heading", { name: "Long working task 0", exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.querySelector("[data-knowledge-workspace]")!.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
  expect(f.errors).toEqual([]);
});

test("agent context remains copyable when clipboard access is denied", async ({ page }) => {
  const f = await mountMemory(page);
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new Error("Denied"); } } }));
  await page.reload();
  await page.getByRole("tab", { name: "Backlog", exact: true }).click();
  await page.getByRole("link", { name: "K4 task", exact: true }).click();
  const exported = page.waitForRequest(request => request.url().endsWith("/api/knowledge") && request.postDataJSON()?.operation === "export_context");
  await page.getByRole("button", { name: "Copy context for agent", exact: true }).click();
  await expect(page.getByLabel("Context to copy", { exact: true })).not.toHaveValue("");
  await expect(page.getByText("The export contains this context page", { exact: false })).toBeVisible();
  expect((await exported).postDataJSON().input.format).toBe("markdown");
  expect(f.errors).toEqual([]);
});

test("an entry exposes authorized attachments and downloads their bytes", async ({ page }) => {
  const f = await mountKnowledge(page);
  f.records.push({ id: "attached", projectId: "knowledge-only", title: "With evidence", description: "Inspect the file", status: "open", priority: "now", revision: 1, createdBy: "owner" });
  const requests: string[] = [];
  await page.route("**/api/knowledge", route => {
    const { operation } = route.request().postDataJSON();
    const attachment = { id: "file-1", projectId: "knowledge-only", recordKind: "task", recordId: "attached", filename: "evidence.txt", mediaType: "text/plain", size: 8, sha256: "fixture", createdBy: "owner", createdAt: "2026-01-01" };
    if (operation === "attachments") return route.fulfill({ json: { items: [attachment], nextOffset: null } });
    if (operation === "attachment") { requests.push(operation); return route.fulfill({ json: { attachment, dataBase64: "ZXZpZGVuY2U=" } }); }
    return route.fallback();
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("link", { name: "With evidence", exact: true }).click();
  await page.getByRole("button", { name: "Attachments", exact: true }).click();
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download: evidence.txt", exact: true }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe("evidence.txt");
  const { readFile } = await import("node:fs/promises");
  expect(await readFile((await download.path())!, "utf8")).toBe("evidence");
  expect(requests).toEqual(["attachment"]);
  expect(f.errors).toEqual([]);
});


test("closing editors returns keyboard focus to the action that opened them", async ({ page }) => {
  await mountMemory(page);
  await addMemory(page, "Keyboard note");
  const editMemory = page.getByRole("button", { name: "Edit memory", exact: true });
  await editMemory.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(editMemory).toBeFocused();
  await page.getByRole("tab", { name: "Backlog", exact: true }).click();
  await page.getByRole("link", { name: "K4 task", exact: true }).click();
  const editTask = page.getByRole("button", { name: "Edit task", exact: true });
  await editTask.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(editTask).toBeFocused();
});


for (const mode of ["edit", "reply", "from_thread"] as const) {
  test(`a failed background read in ${mode} exposes retry and restores the record draft`, async ({ page }) => {
    const f = await mountKnowledge(page);
    const task = mode === "edit";
    f.records.push({ id: "existing", projectId: "knowledge-only", title: "Existing record", ...(task ? { description: "Original", status: "open", priority: "next" } : { body: "Original" }), revision: 1, createdBy: "owner" });
    if (!task) await page.getByRole("tab", { name: "Discussions", exact: true }).click();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.getByRole("link", { name: "Existing record", exact: true }).click();
    await page.getByRole("button", { name: task ? "Edit task" : mode === "reply" ? "Reply" : "Create task from thread", exact: true }).click();
    await page.getByLabel("Body", { exact: true }).fill("Unsaved record draft");
    let fail = true;
    await page.route("**/api/knowledge", route => {
      if (fail && route.request().postDataJSON().operation === (task ? "task" : "thread")) return route.fulfill({ status: 503, json: { error: "Unavailable" } });
      return route.fallback();
    });
    await page.evaluate(() => (window as unknown as { fixtureEvents: { emit: (type: string, value: unknown) => void } }).fixtureEvents.emit("knowledge-changed", { projectIds: ["knowledge-only"] }));
    await expect(page.getByRole("alert").filter({ hasText: "Could not read knowledge." })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByLabel("Knowledge credential", { exact: true })).toHaveCount(0);
    fail = false;
    await page.locator("[data-knowledge-detail]").getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByLabel("Body", { exact: true })).toHaveValue("Unsaved record draft");
    await expect(page.getByRole("alert").filter({ hasText: "Could not read knowledge." })).toHaveCount(0);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
    const saved = f.calls.findLast(call => call.operation === (task ? "update_task" : mode === "reply" ? "create_reply" : "task_from_thread"));
    expect(saved?.input[task ? "taskId" : "threadId"]).toBe("existing");
    expect(saved?.input[mode === "reply" ? "body" : "description"]).toBe("Unsaved record draft");
    expect(f.errors).toEqual([]);
  });
}

// Installation drafts end with their dashboard session (#59). Every installation view describes the
// same principal, `installation`, so neither a sign-out and sign-in with the same token nor a switch
// from token to open mode may hand the previous session's drafts, or the late answer of its held save,
// to the next session. Each step waits on an observed request or a rendered state, never on a delay,
// and the held save is answered in `finally`.

const OPEN_MARKER = "open-mode";
const OPEN_BANNER = "Open mode — no authentication (127.0.0.1:47831)";
const BOUNDARIES = ["sign-out and sign-in", "token to open mode"] as const;
const LATE_OUTCOMES = ["success", "error"] as const;
type LateOutcome = typeof LATE_OUTCOMES[number];
const operationRefusal = (reason: string) => ({ status: 401, json: { error: { category: "unauthenticated", status: 401, reason, retry: "reauthenticate", effect: null } } });

/** Rendered text with every form field's value, and every value in this tab's session storage. */
const traces = (page: Page) => page.evaluate(() => ({
  shown: [document.body.innerText, ...Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea"), field => field.value)].join("\n"),
  stored: Array.from({ length: sessionStorage.length }, (_, index) => sessionStorage.getItem(sessionStorage.key(index) ?? "") ?? "").join("\n"),
}));

/** Neither shown nor stored: the previous session's drafts are gone, not merely hidden. */
async function expectNoTrace(page: Page, texts: readonly string[]) {
  const { shown, stored } = await traces(page);
  for (const text of texts) {
    expect(shown).not.toContain(text);
    expect(stored).not.toContain(text);
  }
}

async function closeEditor(page: Page) {
  await page.getByRole("dialog").getByRole("button", { name: "Close and keep draft", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

/**
 * Holds the first `operation` request whose title is `title` until `release`, which answers it once
 * and waits until the page received the answer. Every request of `operation` records its retry key.
 */
async function holdSave(page: Page, operation: string, title: string, committed: Record<string, unknown>) {
  let signal!: () => void;
  const present = new Promise<void>(resolve => { signal = resolve; });
  let held: Route | null = null;
  let taken = false;
  const keys: Array<{ title: string; key: string }> = [];
  await page.route("**/api/knowledge", route => {
    const { operation: name, input } = route.request().postDataJSON();
    if (name !== operation) return route.fallback();
    keys.push({ title: input.title, key: input.idempotencyKey });
    if (taken || input.title !== title) return route.fallback();
    taken = true; held = route; signal();
  });
  return {
    present,
    keys,
    async release(outcome: LateOutcome) {
      const route = held as Route | null;
      if (!route) return;
      held = null;
      const delivered = route.request().response().then(response => response?.finished());
      const answer = outcome === "success"
        ? route.fulfill({ json: { value: committed, replayed: false } })
        : route.fulfill({ status: 503, json: { code: "unavailable", error: "Unavailable" } });
      await answer.catch(() => undefined);
      await delivered;
    },
  };
}

/**
 * Returns how the test ends the token session with an editor's save still in flight. Sign-out first
 * closes the modal editor, which covers the shell; the save stays in flight. The switch to open mode
 * happens under the open editor: the installation refuses the token's registry read as
 * `credential_in_open_mode`, and answers only requests without any credential afterwards.
 * Coordination follows the same mode: once open, a credentialed lifecycle call is refused and an
 * uncredentialed one belongs to the open installation, whose reads admit only its own handles.
 */
async function prepareBoundary(page: Page, boundary: typeof BOUNDARIES[number], coordination: CoordinationFixture) {
  if (boundary === "sign-out and sign-in") return async () => {
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page).not.toHaveURL(/knowledgeEditor=/);
    await signOut(page);
    await signIn(page);
    await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue("knowledge-only");
    expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBe(FIXTURE_INSTALLATION_TOKEN);
  };
  let open = false;
  await page.route("**/api/operations/*", route => {
    if (!open) return route.fallback();
    const headers = route.request().headers();
    const operation = new URL(route.request().url()).pathname.slice("/api/operations/".length);
    const credentialed = headers.authorization !== undefined || headers.cookie !== undefined || headers["x-worktree-control-token"] !== undefined;
    if (isCoordinationOperation(operation)) {
      return coordination.answer(route, operation, credentialed ? { refusal: operationRefusal("credential_in_open_mode") } : { identity: "open" });
    }
    if (headers.authorization === `Bearer ${FIXTURE_INSTALLATION_TOKEN}`) return operation === "project.list" ? route.fulfill(operationRefusal("credential_in_open_mode")) : route.fallback();
    if (credentialed) return route.fulfill(operationRefusal("credential_in_open_mode"));
    const refused = coordination.admit(route.request(), operation, { identity: "open" });
    if (refused) return route.fulfill(refused);
    if (operation === "session.describe") return route.fulfill({ json: installationSessionDescription("open", []) });
    if (operation === "project.list") return route.fulfill({ json: { items: [], nextCursor: null } });
    return route.fallback();
  });
  await page.route("**/api/dashboard", route => open && route.request().headers()["x-worktree-control-token"] === OPEN_MARKER
    ? route.fulfill({ json: { ...dashboardFixture(), projects: [], authentication: { mode: "open", listen: "127.0.0.1:47831" } } })
    : route.fallback());
  return async () => {
    open = true;
    // A topology change makes the token session read its registry again.
    await page.evaluate(() => (window as unknown as { fixtureEvents: { emit(type: string, data: unknown): void } }).fixtureEvents.emit(
      "changed", { epoch: "fixture", revision: 1, kinds: ["topology"], projectIds: [], allProjects: true, at: "2026-01-01T12:00:01.000Z" },
    ));
    await expect(page.getByText(OPEN_BANNER)).toBeVisible();
    await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue("knowledge-only");
    expect(await page.evaluate(() => sessionStorage.getItem("worktree-control-token"))).toBeNull();
    // The open session never presented the token session's handle: each of its reads was admitted.
    expect(coordination.reads.filter(read => read.identity === "open" && read.outcome !== "bound" && read.outcome !== "unbound")).toEqual([]);
  };
}

/** The next session may reopen the editor its URL still names; if it does, that editor starts empty and without the old error. */
async function expectNoResumedEditor(page: Page) {
  const dialog = page.getByRole("dialog");
  if (new URL(page.url()).searchParams.get("knowledgeEditor") === null) {
    await expect(dialog).toHaveCount(0);
    return;
  }
  await expect(dialog.getByLabel("Title", { exact: true })).toHaveValue("");
  await expect(dialog.getByLabel("Body", { exact: true })).toHaveValue("");
  await expect(dialog.getByText("Saving failed.", { exact: false })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  await closeEditor(page);
}

const UNTRACKED_TASK = { title: "Untracked task draft", body: "Untracked task body" };
const OLD_THREAD = { title: "Old discussion draft", body: "Old discussion body" };
const OLD_EDIT_BODY = "Old task edit draft";
const OLD_TASK = { title: "Old in-flight task", body: "Old in-flight body" };

for (const boundary of BOUNDARIES) for (const outcome of LATE_OUTCOMES) {
  test(`task and discussion drafts and a late save ${outcome} stay with their session across ${boundary}`, async ({ page }) => {
    const f = await mountKnowledge(page, { acceptedTokens: [FIXTURE_INSTALLATION_TOKEN, OPEN_MARKER] });
    const cross = await prepareBoundary(page, boundary, f.coordination);
    const save = await holdSave(page, "create_task", OLD_TASK.title,
      { id: "late-task", projectId: "knowledge-only", title: "Late committed task", description: OLD_TASK.body, status: "open", priority: "later", revision: 1, createdBy: "installation" });
    const old = [OLD_THREAD.title, OLD_THREAD.body, OLD_EDIT_BODY, OLD_TASK.title, OLD_TASK.body];
    try {
      // A draft stored under the principal alone, before drafts had a session, is never resumed.
      await page.evaluate(draft => sessionStorage.setItem("knowledge:draft:installation:knowledge-only:task:new", JSON.stringify({
        ...draft, priority: "later", status: "open", expectedRevision: 1, idempotencyKey: "untracked-retry-key", error: null,
      })), UNTRACKED_TASK);
      await page.getByRole("button", { name: "Add task", exact: true }).click();
      await expect(page.getByLabel("Title", { exact: true })).toHaveValue("");
      await expect(page.getByLabel("Body", { exact: true })).toHaveValue("");
      await closeEditor(page);

      // The old session keeps a discussion draft, which it can resume itself.
      await page.getByRole("tab", { name: "Discussions", exact: true }).click();
      await page.getByRole("button", { name: "Start discussion", exact: true }).click();
      await page.getByLabel("Title", { exact: true }).fill(OLD_THREAD.title);
      await page.getByLabel("Body", { exact: true }).fill(OLD_THREAD.body);
      await closeEditor(page);
      await page.getByRole("button", { name: "Start discussion", exact: true }).click();
      await expect(page.getByLabel("Body", { exact: true })).toHaveValue(OLD_THREAD.body);
      await closeEditor(page);

      // It reads a task, keeps an edit draft of it, and saves a new task whose answer is held.
      await page.getByRole("tab", { name: "Backlog", exact: true }).click();
      f.records.push({ id: "session-task", projectId: "knowledge-only", title: "Session task", description: "Saved task body", status: "open", priority: "now", revision: 1, createdBy: "owner" });
      await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
      await page.getByRole("link", { name: "Session task", exact: true }).click();
      await expect(page.getByText("Saved task body", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Edit task", exact: true }).click();
      await expect(page.getByLabel("Body", { exact: true })).toHaveValue("Saved task body");
      await page.getByLabel("Body", { exact: true }).fill(OLD_EDIT_BODY);
      await closeEditor(page);
      await page.getByRole("button", { name: "Add task", exact: true }).click();
      await page.getByLabel("Title", { exact: true }).fill(OLD_TASK.title);
      await page.getByLabel("Body", { exact: true }).fill(OLD_TASK.body);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await save.present;
      await expect(page.getByRole("button", { name: "Saving…", exact: true })).toBeDisabled();
      // The drafts are stored, so their absence later is the session's end, not a draft that was never kept.
      const before = (await traces(page)).stored;
      for (const text of [OLD_THREAD.body, OLD_EDIT_BODY, OLD_TASK.title]) expect(before).toContain(text);

      await cross();
      await expectNoResumedEditor(page);
      await expectNoTrace(page, old);
      await expect(page.getByText(UNTRACKED_TASK.title)).toHaveCount(0);

      // The old session's save answers only now; the fresh session's read lands after its answer.
      const selected = new URL(page.url()).searchParams.get("record");
      await save.release(outcome);
      f.records.push({ id: "fresh-read", projectId: "knowledge-only", title: "Fresh read task", description: "Fresh read body", status: "open", priority: "now", revision: 1, createdBy: "owner" });
      await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
      await expect(page.getByRole("link", { name: "Fresh read task", exact: true })).toBeVisible();
      await expect(page.getByText("Saved task body", { exact: true })).toBeVisible();
      await expect(page.getByText("Saved.", { exact: true })).toHaveCount(0);
      await expect(page.getByText("Saving failed.", { exact: false })).toHaveCount(0);
      await expect(page.getByText("Late committed task")).toHaveCount(0);
      expect(new URL(page.url()).searchParams.get("record")).toBe(selected);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expectNoTrace(page, old);

      // Every editor of the fresh session starts from the record or from nothing.
      await page.getByRole("tab", { name: "Discussions", exact: true }).click();
      await page.getByRole("button", { name: "Start discussion", exact: true }).click();
      await expect(page.getByLabel("Title", { exact: true })).toHaveValue("");
      await expect(page.getByLabel("Body", { exact: true })).toHaveValue("");
      await closeEditor(page);
      await page.getByRole("tab", { name: "Backlog", exact: true }).click();
      await page.getByRole("link", { name: "Session task", exact: true }).click();
      await page.getByRole("button", { name: "Edit task", exact: true }).click();
      await expect(page.getByLabel("Body", { exact: true })).toHaveValue("Saved task body");
      await closeEditor(page);

      // The fresh session edits, resumes its own draft after a reload of the same tab, and saves it with a retry key of its own.
      await page.getByRole("button", { name: "Add task", exact: true }).click();
      await expect(page.getByLabel("Title", { exact: true })).toHaveValue("");
      await page.getByLabel("Title", { exact: true }).fill("Fresh task draft");
      await page.getByLabel("Body", { exact: true }).fill("Fresh task body");
      await page.reload();
      if (boundary === "token to open mode") await expect(page.getByText(OPEN_BANNER)).toBeVisible();
      await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Fresh task draft");
      await expect(page.getByLabel("Body", { exact: true })).toHaveValue("Fresh task body");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Fresh task draft", exact: true })).toBeVisible();
      await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
      const fresh = save.keys.filter(entry => entry.title === "Fresh task draft");
      expect(fresh).toHaveLength(1);
      expect(save.keys.filter(entry => entry.title === OLD_TASK.title)).toHaveLength(1);
      expect(fresh[0].key).not.toBe(save.keys.find(entry => entry.title === OLD_TASK.title)!.key);
      expect(f.records.some(record => record.title === OLD_TASK.title)).toBe(false);
      await expectNoTrace(page, old);
    } finally {
      await save.release(outcome);
    }
    expect(f.errors).toEqual([]);
  });
}

const UNTRACKED_MEMORY = { title: "Untracked memory draft", body: "Untracked memory body" };
const OLD_MEMORY_EDIT_BODY = "Old memory edit draft";
const OLD_MEMORY = { title: "Old in-flight memory", body: "Old in-flight memory body" };

for (const boundary of BOUNDARIES) for (const outcome of LATE_OUTCOMES) {
  test(`memory drafts and a late save ${outcome} stay with their session across ${boundary}`, async ({ page }) => {
    const f = await mountMemory(page, { acceptedTokens: [FIXTURE_INSTALLATION_TOKEN, OPEN_MARKER] });
    const cross = await prepareBoundary(page, boundary, f.coordination);
    const save = await holdSave(page, "create_memory", OLD_MEMORY.title, { id: "late-memory" });
    const old = [OLD_MEMORY_EDIT_BODY, OLD_MEMORY.title, OLD_MEMORY.body];
    try {
      // A memory draft stored under the principal alone, before drafts had a session, is never resumed.
      await page.evaluate(draft => sessionStorage.setItem("knowledge:memory-draft:v1:installation:knowledge-only:new", JSON.stringify({
        ...draft, category: "decision", tags: "", legacyId: "", sources: [{ kind: "task", id: "k0", revision: 1 }], revision: 1, key: "untracked-retry-key", error: null,
      })), UNTRACKED_MEMORY);
      await page.getByRole("button", { name: "Add memory", exact: true }).click();
      await expect(page.getByLabel("Title", { exact: true })).toHaveValue("");
      await closeEditor(page);

      // The old session reads a memory, keeps an edit draft it can resume, and saves a new memory whose answer is held.
      await addMemory(page, "Session memory");
      await page.getByRole("button", { name: "Edit memory", exact: true }).click();
      await expect(page.getByLabel("Body", { exact: true })).toHaveValue("Use one SQLite owner");
      await page.getByLabel("Body", { exact: true }).fill(OLD_MEMORY_EDIT_BODY);
      await closeEditor(page);
      await page.getByRole("button", { name: "Edit memory", exact: true }).click();
      await expect(page.getByLabel("Body", { exact: true })).toHaveValue(OLD_MEMORY_EDIT_BODY);
      await closeEditor(page);
      await page.getByRole("button", { name: "Add memory", exact: true }).click();
      await page.getByLabel("Title", { exact: true }).fill(OLD_MEMORY.title);
      await page.getByLabel("Body", { exact: true }).fill(OLD_MEMORY.body);
      await page.getByLabel("Source record ID", { exact: true }).fill("k0");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await save.present;
      await expect(page.getByRole("button", { name: "Saving…", exact: true })).toBeDisabled();
      const before = (await traces(page)).stored;
      for (const text of [OLD_MEMORY_EDIT_BODY, OLD_MEMORY.title]) expect(before).toContain(text);

      await cross();
      // The memory editor is not part of the URL: the fresh session opens none, and reads the selected memory again.
      await expect(page.getByRole("heading", { name: "Session memory", exact: true })).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expectNoTrace(page, old);
      await expect(page.getByText(UNTRACKED_MEMORY.title)).toHaveCount(0);

      // The old session's save answers only now; the fresh session's read lands after its answer.
      const selected = new URL(page.url()).searchParams.get("record");
      await save.release(outcome);
      f.memories.push({ ...f.memories[0], id: "fresh-memory", title: "Fresh read memory", body: "Fresh read memory body" });
      await page.getByRole("button", { name: "Refresh", exact: true }).first().click();
      await expect(page.getByRole("link", { name: "Fresh read memory", exact: true })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Session memory", exact: true })).toBeVisible();
      await expect(page.getByText("Saving failed.", { exact: false })).toHaveCount(0);
      expect(new URL(page.url()).searchParams.get("record")).toBe(selected);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expectNoTrace(page, old);

      // Every memory editor of the fresh session starts from the record or from nothing.
      await page.getByRole("button", { name: "Edit memory", exact: true }).click();
      await expect(page.getByLabel("Body", { exact: true })).toHaveValue("Use one SQLite owner");
      await closeEditor(page);

      // The fresh session edits, resumes its own draft after a reload of the same tab, and saves it with a retry key of its own.
      await page.getByRole("button", { name: "Add memory", exact: true }).click();
      await expect(page.getByLabel("Title", { exact: true })).toHaveValue("");
      await page.getByLabel("Title", { exact: true }).fill("Fresh memory draft");
      await page.getByLabel("Body", { exact: true }).fill("Fresh memory body");
      await page.getByLabel("Source record ID", { exact: true }).fill("k0");
      await page.reload();
      if (boundary === "token to open mode") await expect(page.getByText(OPEN_BANNER)).toBeVisible();
      await page.getByRole("button", { name: "Add memory", exact: true }).click();
      await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Fresh memory draft");
      await expect(page.getByLabel("Body", { exact: true })).toHaveValue("Fresh memory body");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Fresh memory draft", exact: true })).toBeVisible();
      const fresh = save.keys.filter(entry => entry.title === "Fresh memory draft");
      expect(fresh).toHaveLength(1);
      expect(save.keys.filter(entry => entry.title === OLD_MEMORY.title)).toHaveLength(1);
      expect(fresh[0].key).not.toBe(save.keys.find(entry => entry.title === OLD_MEMORY.title)!.key);
      expect(f.memories.some(memory => memory.title === OLD_MEMORY.title)).toBe(false);
      await expectNoTrace(page, old);
    } finally {
      await save.release(outcome);
    }
    expect(f.errors).toEqual([]);
  });
}

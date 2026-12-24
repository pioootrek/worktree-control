import { readFile } from "node:fs/promises";

import { expect, test, type Download, type Locator, type Page, type Response } from "@playwright/test";

import { translate, type TranslationKey } from "../../src/i18n/messages";
import { knowledgeSourceHref } from "../../src/shared/contracts/knowledge-links";
import type { KnowledgeAttachmentLimits } from "../../src/shared/contracts/knowledge-attachments";
import {
  answerAttachmentRead, attachmentDownload, FIXTURE_ATTACHMENT_LIMITS, fixtureAttachment, mountAccount, rolePermissions,
  type AccountFixture, type FixtureAttachment, type FixtureProject, type KnowledgeAnswer, type KnowledgeCall,
} from "./account-fixture";
import { publicError } from "./account-operations-fixture";
import { COORDINATION_STORAGE_KEY, secretPlacement } from "./coordination-fixture";
import { quiet } from "./event-fixture";

// ---------------------------------------------------------------------------
// Knowledge attachments in the account dashboard (D3-2c). A memory's
// documents, a task's attachments and the project's attachment capacity run
// on `/api/operations/knowledge.<name>` under the session cookie and the
// tab's coordination binding alone, as content does: no bearer, no product
// token, no idempotency key on a read, and never the legacy `/api/knowledge`
// route (the fixture records any use as an error). Every answer is the
// controller's strict DTO: the real size and SHA-256 of the stored bytes,
// policy totals derived from the stored files, and a download with
// `disposition: "attachment"`. A lost session, a denial, a view torn down
// or an answer that is not the requested file leaves no content behind.
// ---------------------------------------------------------------------------

const en = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);
const number = (value: number) => new Intl.NumberFormat("en").format(value);

const project = { id: "attachment-project", name: "Attachment knowledge" };
/** A Knowledge project without registrations on which the account holds `permissions` (a reader by default). */
const projects = (permissions = rolePermissions("reader")): FixtureProject[] =>
  [{ projectId: project.id, name: project.name, status: "active", registrations: [], permissions }];

const memory = {
  id: "documented-memory", projectId: project.id, title: "Memory with documents", body: "Memory body", category: "decision", status: "active",
  revision: 1, tags: [], legacyId: null, sources: [], supersededBy: null, approval: null, createdBy: "acct-1", createdAt: "2026-01-01", updatedAt: "2026-01-01",
};
const task = {
  id: "attached-task", projectId: project.id, title: "Task with attachments", description: "Task description", status: "open", priority: "next",
  revision: 1, createdBy: "acct-1", createdAt: "2026-01-01", updatedAt: "2026-01-01",
};
const memoryLink = knowledgeSourceHref(project.id, { kind: "memory", id: memory.id, revision: 1 });
const taskLink = knowledgeSourceHref(project.id, { kind: "task", id: task.id, revision: 1 });

const memoryTarget = { projectId: project.id, recordKind: "memory", recordId: memory.id } as const;
const taskTarget = { projectId: project.id, recordKind: "task", recordId: task.id } as const;
const PLAN_TEXT = "Private document text.";
const plan = fixtureAttachment(memoryTarget, { id: "plan", filename: "plan.md", relativePath: "notes/plan.md", mediaType: "text/markdown", content: `# Rollout plan\n\n${PLAN_TEXT}\n` });
const runLog = fixtureAttachment(memoryTarget, { id: "run-log", filename: "run.txt", relativePath: "notes/run.txt", mediaType: "text/plain", content: "line one\nline two\n" });
const report = fixtureAttachment(taskTarget, { id: "report", filename: "report.bin", mediaType: "application/octet-stream", content: Uint8Array.from([0, 1, 2, 250, 255]) });
const FILES: readonly FixtureAttachment[] = [plan, runLog, report];

const notFound = () => publicError("not_found", 404, "resource_not_found", "none", null);
const forbidden = () => publicError("forbidden", 403, "permission_denied", "none", null);
const unauthenticatedRead = publicError("unauthenticated", 401, "invalid_credential", "reauthenticate", null);
const temporarilyUnavailable = () => publicError("unavailable", 503, "temporarily_unavailable", "retry", null);

/** The controller for one memory and one task with the stored `files`; a refusal for anything the views should not send. */
function attachmentKnowledge(files: readonly FixtureAttachment[] = FILES, limits: KnowledgeAttachmentLimits = FIXTURE_ATTACHMENT_LIMITS) {
  return (call: KnowledgeCall): KnowledgeAnswer => {
    const attachment = answerAttachmentRead(files, call, limits);
    if (attachment) return attachment;
    const { operation, input } = call;
    switch (operation) {
      case "memory": return input.memoryId === memory.id ? { json: memory } : notFound();
      case "search": return { json: { items: [{ kind: "memory", id: memory.id, projectId: project.id, title: memory.title, excerpt: memory.body, revision: 1, status: "active", accessible: true }], nextOffset: null } };
      case "history": return { json: { items: [], nextOffset: null } };
      case "tasks": return { json: { items: [task], nextOffset: null, total: 1, counts: { active: 1, now: 0, next: 1, blocked: 0, done: 0, all: 1 } } };
      case "task": return input.taskId === task.id ? { json: task } : notFound();
      case "task_state": return { json: { state: null, assessment: {}, replyThreadIds: [], systemFacts: { approvedDecisions: 0, proposals: 0, openQuestions: 0, attachments: 0 } } };
      case "relations": return { json: { items: [], nextOffset: null } };
      default: return publicError("invalid_request", 400, "invalid_input", "none", null);
    }
  };
}

const knowledgePath = (name: string) => `/api/operations/knowledge.${name}`;
const calls = (fixture: AccountFixture, name: string) => fixture.knowledgeCalls.filter(call => call.operation === name);
const answeredAt = (response: Response, path: string, status: number) => new URL(response.url()).pathname === path && response.status() === status;
const legacyRequests = (fixture: AccountFixture) => fixture.requests.filter(request => request.path === "/api/knowledge");

/** The one live coordination session's secret: the binding every attachment read must present. */
function liveSecret(fixture: AccountFixture): string {
  const live = fixture.coordination.sessions.filter(session => session.state === "live");
  expect(live).toHaveLength(1);
  return live[0]!.secret;
}

/** Each call carried the cookie alone and the given binding: no bearer, product token or idempotency key. */
function expectCookieAndBinding(sent: KnowledgeCall[], secret: string): void {
  expect(sent.length).toBeGreaterThan(0);
  for (const call of sent) expect(call).toMatchObject({ authorization: null, productToken: null, idempotencyKey: null, coordination: secret });
}

/** The tab stores only its binding, under its key; nothing went to the legacy route and no request carried a bearer. */
async function expectCleanTransport(page: Page, fixture: AccountFixture): Promise<void> {
  const latest = fixture.coordination.sessions.at(-1)!;
  expect(latest.state).toBe("live");
  const { state, holders } = await secretPlacement(page, latest.secret);
  expect([Object.keys(state.local), Object.keys(state.session)]).toEqual([[], [COORDINATION_STORAGE_KEY]]);
  expect(holders).toEqual([`session:${COORDINATION_STORAGE_KEY}`]);
  expect(fixture.requests.every(request => request.authorization === null)).toBe(true);
  expect(legacyRequests(fixture)).toEqual([]);
  expect(fixture.errors).toEqual([]);
}

/** Every download the page starts, in order. */
function recordDownloads(page: Page): Download[] {
  const downloads: Download[] = [];
  page.on("download", download => downloads.push(download));
  return downloads;
}

async function expectDownloaded(download: Download, file: FixtureAttachment): Promise<void> {
  expect(download.suggestedFilename()).toBe(file.attachment.filename);
  expect(Buffer.compare(await readFile((await download.path())!), file.bytes)).toBe(0);
}

const documents = (page: Page) => page.getByRole("region", { name: en("knowledge.documents"), exact: true });
const preview = (page: Page) => documents(page).getByRole("article", { name: en("knowledge.documentPreview"), exact: true });
const openButton = (scope: Locator, file: FixtureAttachment) => scope.getByRole("link", { name: `${en("knowledge.openDocument")}: ${file.attachment.filename}`, exact: true });
const downloadButton = (scope: Locator | Page, file: FixtureAttachment) => scope.getByRole("button", { name: `${en("knowledge.downloadAttachment")}: ${file.attachment.filename}`, exact: true });
const attachmentsToggle = (page: Page) => page.getByRole("button", { name: en("knowledge.attachments"), exact: true });
/** The innermost section holding the toggle: ancestors precede it in document order. */
const attachmentsSection = (page: Page) => page.locator("section").filter({ has: attachmentsToggle(page) }).last();
const capacity = (page: Page) => page.locator("details").filter({ has: page.locator("summary", { hasText: en("attachmentCapacity.title") }) });
const capacityToggle = (page: Page) => capacity(page).locator("summary");
/** The task's current-state panel, labelled by its own heading, and the Refresh it offers only after a failed read. */
const stateRegion = (page: Page) => page.getByRole("region", { name: en("taskState.panel"), exact: true });
const stateRefresh = (page: Page) => stateRegion(page).getByRole("button", { name: en("knowledge.refresh"), exact: true });
/** A preview or download failure: the answer is not the listed file, or it could not be read. */
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const DOCUMENT_FAILURE = new RegExp(`^(${escapeRegExp(en("knowledge.documentFailed"))}|${escapeRegExp(en("knowledge.documentInvalid"))})`);

async function signIn(page: Page): Promise<void> {
  await page.getByLabel("Email address").fill("user@example.com");
  await page.getByLabel("Password", { exact: true }).fill("fixture-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

/** The memory's documents as listed: two files, by their recorded paths, with their format and size. */
async function expectListedDocuments(page: Page): Promise<void> {
  const items = documents(page).getByRole("listitem");
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toContainText("notes/plan.md");
  await expect(items.nth(0)).toContainText("MD · 1 KB");
  await expect(items.nth(1)).toContainText("notes/run.txt");
  await expect(items.nth(1)).toContainText("TXT · 1 KB");
}

test("a reader lists a memory's documents, previews one and downloads both byte for byte with the cookie and the tab's binding alone", async ({ page }) => {
  const downloads = recordDownloads(page);
  const fixture = await mountAccount(page, { preAuthenticated: true, search: memoryLink, projects: projects(), knowledge: attachmentKnowledge() });
  await expect(page.getByRole("heading", { name: memory.title, exact: true })).toBeVisible();
  await expectListedDocuments(page);
  const secret = liveSecret(fixture);
  // One listing of the memory's own files, at most a hundred per page.
  expect(calls(fixture, "attachments").map(call => call.input)).toEqual([{ projectId: project.id, recordId: memory.id, recordKind: "memory", offset: 0, limit: 100 }]);
  expect(calls(fixture, "attachment")).toEqual([]);

  await openButton(documents(page), plan).click();
  await expect(preview(page).getByRole("heading", { name: "Rollout plan", exact: true })).toBeVisible();
  await expect(preview(page).getByText(PLAN_TEXT, { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("document")).toBe(plan.attachment.id);

  const [fromPreview] = await Promise.all([page.waitForEvent("download"), downloadButton(preview(page), plan).click()]);
  await expectDownloaded(fromPreview, plan);
  await page.getByRole("button", { name: en("knowledge.backToNote"), exact: true }).click();
  await expectListedDocuments(page);
  const [fromList] = await Promise.all([page.waitForEvent("download"), downloadButton(documents(page), runLog).click()]);
  await expectDownloaded(fromList, runLog);

  // The preview and each download read the file once, by project and ID only.
  expect(calls(fixture, "attachment").map(call => call.input)).toEqual([plan, plan, runLog].map(file => ({ projectId: project.id, attachmentId: file.attachment.id })));
  expect(downloads).toHaveLength(2);
  expectCookieAndBinding(calls(fixture, "attachments"), secret);
  expectCookieAndBinding(calls(fixture, "attachment"), secret);
  // A reader's view never checks a manifest or uploads.
  expect(calls(fixture, "check_attachment_batch")).toEqual([]);
  expect(calls(fixture, "create_attachment")).toEqual([]);
  await expectCleanTransport(page, fixture);
});

for (const [quota, limits] of [
  ["within", FIXTURE_ATTACHMENT_LIMITS],
  ["exceeded", { ...FIXTURE_ATTACHMENT_LIMITS, projectFiles: 2 }],
] as const) {
  test(`a reader opens a task's attachments and the project's capacity (${quota} quota) on request, and downloads an attachment byte for byte`, async ({ page }) => {
    const fixture = await mountAccount(page, { preAuthenticated: true, search: taskLink, projects: projects(), knowledge: attachmentKnowledge(FILES, limits) });
    await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
    await expect(attachmentsToggle(page)).toHaveAttribute("aria-expanded", "false");
    const secret = liveSecret(fixture);

    // The capacity of the whole project: every stored record, the memory's documents included.
    await capacityToggle(page).click();
    const usedBytes = FILES.reduce((sum, file) => sum + file.attachment.size, 0);
    await expect(capacity(page).getByText(`${number(limits.fileBytes)} B`, { exact: true })).toBeVisible();
    await expect(capacity(page).getByText(`${number(usedBytes)} / ${number(limits.projectBytes)} B`, { exact: true })).toBeVisible();
    await expect(capacity(page).getByText(`Remaining: ${number(limits.projectBytes - usedBytes)} B`, { exact: true })).toBeVisible();
    await expect(capacity(page).getByText(`${FILES.length} / ${number(limits.projectFiles)}`, { exact: true })).toBeVisible();
    await expect(capacity(page).getByText(`Remaining: ${Math.max(0, limits.projectFiles - FILES.length)}`, { exact: true })).toBeVisible();
    await expect(capacity(page).getByText(en("attachmentCapacity.accounting"), { exact: true })).toBeVisible();
    if (quota === "within") {
      await expect(capacity(page).getByText(en("attachmentCapacity.within"), { exact: true })).toBeVisible();
      await expect(capacity(page).getByRole("listitem")).toHaveCount(0);
    } else {
      await expect(capacity(page).getByText(en("attachmentCapacity.exceeded"), { exact: true })).toBeVisible();
      await expect(capacity(page).getByRole("listitem")).toHaveText([`${en("attachmentCapacity.records")}: ${FILES.length} / ${limits.projectFiles} ${en("attachmentCapacity.recordsUnit")}`]);
    }
    expect(calls(fixture, "attachment_policy").map(call => call.input)).toEqual([{ projectId: project.id }]);

    // The task's own attachments, read when the list is opened.
    await attachmentsToggle(page).click();
    await expect(attachmentsSection(page)).toContainText(report.attachment.filename);
    await expect(attachmentsSection(page)).toContainText("1 KB");
    expect(calls(fixture, "attachments").map(call => call.input)).toEqual([{ projectId: project.id, recordId: task.id, recordKind: "task", offset: 0 }]);
    const [download] = await Promise.all([page.waitForEvent("download"), downloadButton(attachmentsSection(page), report).click()]);
    await expectDownloaded(download, report);
    expect(calls(fixture, "attachment").map(call => call.input)).toEqual([{ projectId: project.id, attachmentId: report.attachment.id }]);

    for (const name of ["attachment_policy", "attachments", "attachment"]) expectCookieAndBinding(calls(fixture, name), secret);
    await expectCleanTransport(page, fixture);
  });
}

test("access lost between openings: the reopened attachment list and capacity show the denial, nothing read before, once each, and keep the session", async ({ page }) => {
  let denied = false;
  // The task's current state stays unreadable, a temporary failure, until the final retry allows it: its own Refresh is then the barrier.
  let stateReadable = false;
  const answer = attachmentKnowledge();
  const fixture = await mountAccount(page, {
    preAuthenticated: true, search: taskLink, projects: projects(),
    knowledge: call => call.operation === "task_state" && !stateReadable ? temporarilyUnavailable()
      : denied && ["attachments", "attachment_policy", "attachment"].includes(call.operation) ? forbidden() : answer(call),
  });
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  await capacityToggle(page).click();
  const fileLimit = capacity(page).getByText(`${number(FIXTURE_ATTACHMENT_LIMITS.fileBytes)} B`, { exact: true });
  await expect(fileLimit).toBeVisible();
  await attachmentsToggle(page).click();
  await expect(attachmentsSection(page)).toContainText(report.attachment.filename);

  // Both panels are collapsed; the owner then removes the account's attachment access.
  await capacityToggle(page).click();
  await attachmentsToggle(page).click();
  await expect(attachmentsToggle(page)).toHaveAttribute("aria-expanded", "false");
  denied = true;
  fixture.projects = projects(rolePermissions("reader").filter(permission => permission !== "attachments:read"));

  await capacityToggle(page).click();
  await expect(capacity(page).getByRole("alert")).toContainText(en("attachmentCapacity.denied"));
  await expect(fileLimit).toHaveCount(0);
  await expect(capacity(page).getByText(en("attachmentCapacity.within"), { exact: true })).toHaveCount(0);
  await attachmentsToggle(page).click();
  await expect(attachmentsSection(page).getByRole("alert")).toHaveText(en("knowledge.attachmentsFailed"));
  await expect(attachmentsSection(page)).not.toContainText(report.attachment.filename);
  await expect(downloadButton(page, report)).toHaveCount(0);

  // A later read, answered, is the barrier: neither denial was repeated meanwhile, here or on another route.
  await expect(stateRegion(page).getByRole("status")).toHaveText(en("taskState.unavailable"));
  await expect(stateRefresh(page)).toBeVisible();
  stateReadable = true;
  await Promise.all([page.waitForResponse(response => answeredAt(response, knowledgePath("task_state"), 200)), stateRefresh(page).click()]);
  await expect(stateRegion(page).getByText(en("taskState.missing"), { exact: true })).toBeVisible();
  await expect(stateRegion(page).getByRole("button", { name: en("taskState.goToHistory"), exact: true })).toBeVisible();
  await expect(stateRegion(page).getByText(en("taskState.unavailable"), { exact: true })).toHaveCount(0);
  await expect(stateRefresh(page)).toHaveCount(0);
  expect(calls(fixture, "attachment_policy")).toHaveLength(2);
  expect(calls(fixture, "attachments")).toHaveLength(2);
  expect(calls(fixture, "attachment")).toEqual([]);
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
  expect(fixture.session).not.toBeNull();
  await expectCleanTransport(page, fixture);
});

test("an attachment listing answered 401 ends the session like any Knowledge read; after a new sign-in the list starts closed and reads under the new binding", async ({ page }) => {
  const fixture = await mountAccount(page, { preAuthenticated: true, search: taskLink, projects: projects(), knowledge: attachmentKnowledge() });
  const LISTING = knowledgePath("attachments");
  try {
    await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
    const first = liveSecret(fixture);
    const probes = () => fixture.requests.filter(request => request.path === "/api/auth/get-session").length;
    const sessionProbes = probes();
    fixture.holds.add("/api/auth/get-session");
    fixture.holds.add(LISTING);
    await attachmentsToggle(page).click();
    await expect.poll(() => calls(fixture, "attachments").length).toBe(1);
    // Anything sent from here on is held and counted; the session ends server-side and the listing is refused.
    for (const name of ["attachment_policy", "attachment", "tasks", "task", "task_state", "relations"]) fixture.holds.add(knowledgePath(name));
    fixture.session = null;
    const answered = fixture.requests.length;
    await Promise.all([page.waitForResponse(response => answeredAt(response, LISTING, 401)), fixture.releaseHeld(LISTING, unauthenticatedRead)]);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    await expect(page.getByText("The session expired or was revoked. Sign in again.")).toBeVisible();
    await expect(page.locator("[data-knowledge-workspace]")).toHaveCount(0);
    await expect(page.getByText(report.attachment.filename)).toHaveCount(0);
    expect(probes()).toBe(sessionProbes);
    expect(fixture.requests.slice(answered).filter(request => request.path.startsWith("/api/operations/knowledge."))).toEqual([]);
    fixture.holds.clear();
    await fixture.releaseHeld();

    await signIn(page);
    await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
    await expect(attachmentsToggle(page)).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByText(report.attachment.filename)).toHaveCount(0);
    await quiet(page);
    await attachmentsToggle(page).click();
    await expect(attachmentsSection(page)).toContainText(report.attachment.filename);
    // The refused listing was not resent: the second is the person's new opening, under the new session's binding.
    const listings = calls(fixture, "attachments");
    expect(listings).toHaveLength(2);
    expect(listings[0]!.coordination).toBe(first);
    expect(listings[1]!.coordination).not.toBe(first);
    expect(listings[1]!.coordination).toBe(fixture.coordination.sessions.at(-1)!.secret);
    await expectCleanTransport(page, fixture);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("a download answered after its view was torn down saves nothing; the session stays and the next read is the person's own", async ({ page }) => {
  const downloads = recordDownloads(page);
  const fixture = await mountAccount(page, { preAuthenticated: true, search: memoryLink, projects: projects(), knowledge: attachmentKnowledge() });
  const DOWNLOAD = knowledgePath("attachment");
  try {
    await expect(page.getByRole("heading", { name: memory.title, exact: true })).toBeVisible();
    await expectListedDocuments(page);
    fixture.holds.add(DOWNLOAD);
    await downloadButton(documents(page), runLog).click();
    await expect.poll(() => calls(fixture, "attachment").length).toBe(1);
    // Leaving Knowledge unmounts the view while the download is out; its valid answer arrives afterwards.
    await page.getByRole("tab", { name: "Security", exact: true }).click();
    await expect(page.getByRole("button", { name: "Enable TOTP" })).toBeVisible();
    fixture.holds.delete(DOWNLOAD);
    await fixture.releaseHeld(DOWNLOAD, { status: 200, json: attachmentDownload(runLog) });

    await page.getByRole("tab", { name: "Knowledge", exact: true }).click();
    await expect(page.getByRole("heading", { name: memory.title, exact: true })).toBeVisible();
    await expectListedDocuments(page);
    // The person's next read, answered and rendered, is the barrier: the late answer saved no file.
    await Promise.all([page.waitForResponse(response => answeredAt(response, DOWNLOAD, 200)), openButton(documents(page), plan).click()]);
    await expect(preview(page).getByText(PLAN_TEXT, { exact: true })).toBeVisible();
    expect(downloads).toEqual([]);
    expect(calls(fixture, "attachment").map(call => call.input.attachmentId)).toEqual([runLog.attachment.id, plan.attachment.id]);
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toHaveCount(0);
    expect(fixture.session).not.toBeNull();
    expectCookieAndBinding(calls(fixture, "attachment"), liveSecret(fixture));
    await expectCleanTransport(page, fixture);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

test("a preview answered after sign-out shows nothing; the next session reads the linked document again under its own binding", async ({ page }) => {
  const downloads = recordDownloads(page);
  const fixture = await mountAccount(page, { preAuthenticated: true, search: memoryLink, projects: projects(), knowledge: attachmentKnowledge() });
  const DOWNLOAD = knowledgePath("attachment");
  try {
    await expect(page.getByRole("heading", { name: memory.title, exact: true })).toBeVisible();
    await expectListedDocuments(page);
    fixture.holds.add(DOWNLOAD);
    await openButton(documents(page), plan).click();
    await expect.poll(() => calls(fixture, "attachment").length).toBe(1);
    await expect(preview(page).getByText(en("knowledge.documentLoading"), { exact: true })).toBeVisible();
    const [first] = calls(fixture, "attachment");

    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    // The valid answer to the ended session's read arrives now, where its view no longer exists.
    fixture.holds.delete(DOWNLOAD);
    await fixture.releaseHeld(DOWNLOAD, { status: 200, json: attachmentDownload(plan) });
    await expect(page.getByText(PLAN_TEXT, { exact: true })).toHaveCount(0);
    await expect(page.locator("[data-knowledge-workspace]")).toHaveCount(0);

    // The deep link keeps the document; the new session reads it once, itself, and only then shows it.
    await signIn(page);
    await expect(preview(page).getByText(PLAN_TEXT, { exact: true })).toBeVisible();
    expect(new URL(page.url()).searchParams.get("document")).toBe(plan.attachment.id);
    const reads = calls(fixture, "attachment");
    expect(reads).toHaveLength(2);
    expect(reads[1]!.input).toEqual(first!.input);
    expect(reads[1]!.coordination).not.toBe(first!.coordination);
    expectCookieAndBinding([reads[1]!], fixture.coordination.sessions.at(-1)!.secret);
    expect(downloads).toEqual([]);
    await expectCleanTransport(page, fixture);
  } finally {
    fixture.holds.clear();
    await fixture.releaseHeld();
  }
});

// The browser accepts a download only when it is exactly the listed file: the same ID, size and SHA-256 of the bytes it
// carries, and `disposition: "attachment"`. Same-sized bytes with another digest pass the size check alone.
for (const [answer, tampered] of [
  ["bytes whose SHA-256 is not the recorded one", { ...attachmentDownload(plan), dataBase64: Buffer.alloc(plan.bytes.byteLength, 0x78).toString("base64") }],
  ["another file of the same record", attachmentDownload(runLog)],
  ["no disposition", { attachment: { ...plan.attachment }, dataBase64: plan.bytes.toString("base64") }],
] as const) {
  test(`a download answered with ${answer} is neither previewed nor saved, not retried, and never sent elsewhere`, async ({ page }) => {
    const downloads = recordDownloads(page);
    const honest = attachmentKnowledge();
    const fixture = await mountAccount(page, {
      preAuthenticated: true, search: memoryLink, projects: projects(),
      knowledge: call => call.operation === "attachment" && call.input.attachmentId === plan.attachment.id ? { json: tampered } : honest(call),
    });
    await expect(page.getByRole("heading", { name: memory.title, exact: true })).toBeVisible();
    await expectListedDocuments(page);

    await openButton(documents(page), plan).click();
    await expect(preview(page).getByRole("alert").filter({ hasText: DOCUMENT_FAILURE })).toBeVisible();
    await expect(page.getByText(PLAN_TEXT, { exact: true })).toHaveCount(0);
    await expect(page.getByText("xxxxxxxx")).toHaveCount(0);
    await expect(page.getByText("line one")).toHaveCount(0);
    await downloadButton(preview(page), plan).click();
    await expect(documents(page).getByRole("alert").filter({ hasText: en("knowledge.attachmentsFailed") })).toBeVisible();

    // A valid download, answered and saved, is the barrier: the refused answers were neither retried nor saved.
    await page.getByRole("button", { name: en("knowledge.backToNote"), exact: true }).click();
    const [saved] = await Promise.all([page.waitForEvent("download"), downloadButton(documents(page), runLog).click()]);
    await expectDownloaded(saved, runLog);
    expect(downloads).toHaveLength(1);
    expect(downloads[0]).toBe(saved);
    expect(calls(fixture, "attachment").map(call => call.input.attachmentId)).toEqual([plan.attachment.id, plan.attachment.id, runLog.attachment.id]);
    await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
    expect(fixture.session).not.toBeNull();
    await expectCleanTransport(page, fixture);
  });
}

test("a documents page naming another record's file is refused whole; an explicit retry shows the memory's own files", async ({ page }) => {
  let foreign = true;
  const honest = attachmentKnowledge();
  const fixture = await mountAccount(page, {
    preAuthenticated: true, search: memoryLink, projects: projects(),
    // The task's file inside the memory's page: well formed, but about another record.
    knowledge: call => foreign && call.operation === "attachments"
      ? { json: { items: [plan, report].map(file => ({ ...file.attachment })), nextOffset: null } }
      : honest(call),
  });
  await expect(page.getByRole("heading", { name: memory.title, exact: true })).toBeVisible();
  await expect(documents(page).getByRole("alert")).toContainText(en("knowledge.attachmentsFailed"));
  await expect(documents(page).getByRole("listitem")).toHaveCount(0);
  await expect(documents(page)).not.toContainText("notes/plan.md");
  await expect(documents(page)).not.toContainText(report.attachment.filename);
  const refused = calls(fixture, "attachments").length;

  foreign = false;
  await documents(page).getByRole("button", { name: en("knowledge.retry"), exact: true }).click();
  await expectListedDocuments(page);
  await expect(documents(page).getByRole("alert")).toHaveCount(0);
  expect(calls(fixture, "attachments")).toHaveLength(refused + 1);
  expect(calls(fixture, "attachment")).toEqual([]);
  expectCookieAndBinding(calls(fixture, "attachments"), liveSecret(fixture));
  await expectCleanTransport(page, fixture);
});

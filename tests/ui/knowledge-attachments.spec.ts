import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { dashboardFixture, FIXTURE_INSTALLATION_TOKEN } from "./dashboard-fixture";
import {
  attachmentTransportProblems, createKnowledgeOperations, KNOWLEDGE_ATTACHMENT_NAMES, KNOWLEDGE_OPERATION_NAMES, knowledgeAttachmentDownload,
  knowledgeAttachmentFile, knowledgeAttachmentPolicy, knowledgeRefusal, knowledgeRegistryProject, mountKnowledgeDashboard, type KnowledgeOutcome,
} from "./knowledge-operations-fixture";

// The attachment family on the operations surface (D3-2c), seen from a task's attachment disclosure and the project's
// capacity panel of the installation dashboard. Every answer the fixture gives through `{ result }` is checked against
// the controller's release projection; the malformed and foreign replies below are sent as given, and the page must
// treat each as a refusal: no bytes saved or figures shown, and no second request on another route or credential.

const projectId = "knowledge-only";
const BEARER = `Bearer ${FIXTURE_INSTALLATION_TOKEN}`;
const AT = "2026-01-01T00:00:00.000Z";
const task = { id: "attached", projectId, title: "With evidence", description: "Inspect the file", status: "open", priority: "now", revision: 1, createdBy: "owner", createdAt: AT, updatedAt: AT };
const evidenceBytes = Buffer.from("evidence");
const evidence = knowledgeAttachmentFile({ id: "file-1", projectId, recordKind: "task", recordId: task.id, filename: "evidence.txt", mediaType: "text/plain" }, evidenceBytes);
// A Hub import may store an empty file on any record.
const empty = knowledgeAttachmentFile({ id: "file-empty", projectId, recordKind: "task", recordId: task.id, filename: "empty.log", mediaType: "text/plain", createdBy: "importer" }, Buffer.alloc(0));
const limits = { fileBytes: 10485760, projectBytes: 536870912, projectFiles: 5000 };
const policy = knowledgeAttachmentPolicy(projectId, limits, { bytes: 1000, files: 2 }, 600);

type Reply = KnowledgeOutcome;

async function mountAttachments(page: Page) {
  const data = dashboardFixture(); data.projects = [];
  const knowledge = createKnowledgeOperations();
  const stored = new Map<string, Buffer>([[evidence.id, evidenceBytes], [empty.id, Buffer.alloc(0)]]);
  /** The next reply of an operation, by name, instead of the stored model's answer. */
  const next = new Map<string, Reply[]>();
  knowledge.handle(({ name, input }): KnowledgeOutcome => {
    if (!KNOWLEDGE_OPERATION_NAMES.includes(name) && !KNOWLEDGE_ATTACHMENT_NAMES.includes(name)) return undefined;
    const queued = next.get(name)?.shift();
    if (queued) return queued;
    if (name === "tasks") return { result: { items: [task], nextOffset: null, total: 1, counts: { active: 1, now: 1, next: 0, blocked: 0, done: 0, all: 1 } } };
    if (name === "task") return { result: task };
    if (name === "relations") return { result: { items: [], nextOffset: null } };
    if (name === "task_state") {
      const { description: _description, ...summary } = task;
      void _description;
      return { result: { task: summary, state: null, stateUnreadable: false, replyThreadIds: [],
        assessment: { freshness: "missing", changes: { taskRevisions: 0, statusChanged: false, descriptionChanged: false, memoriesChanged: 0, attachmentsAdded: 0, repliesAdded: 0, staleSources: 0, inactiveSources: 0 }, changeCount: 0, findings: [], ownerConsent: "unknown", approvalMethod: null, evidence: null },
        systemFacts: { approvedDecisions: 0, proposals: 0, openQuestions: 0, attachments: 2 } } };
    }
    if (name === "attachments") return { result: { items: [evidence, empty], nextOffset: null } };
    if (name === "attachment") {
      const file = [evidence, empty].find(item => item.id === input.attachmentId);
      return file ? { result: knowledgeAttachmentDownload(file, stored.get(file.id)!) } : knowledgeRefusal.notFound();
    }
    if (name === "attachment_policy") return { result: policy };
    return undefined;
  });
  const fixture = await mountKnowledgeDashboard(page, data, { accessToken: FIXTURE_INSTALLATION_TOKEN, registry: { projects: [knowledgeRegistryProject(projectId, "Knowledge without server")] } }, knowledge);
  const navigation = page.getByRole("button", { name: "Knowledge", exact: true });
  if (!await navigation.isVisible()) await page.getByRole("button", { name: "Toggle navigation" }).click();
  await navigation.click();
  await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue(projectId);
  const downloads: string[] = [];
  page.on("download", download => { void download.path().then(path => path && readFile(path, "utf8")).then(text => { downloads.push(`${download.suggestedFilename()}:${text ?? ""}`); }); });
  return {
    ...fixture, downloads,
    /** Queues `reply` as the next answer of `name`, sent exactly as given. */
    reply: (name: string, reply: Reply) => { next.set(name, [...(next.get(name) ?? []), reply]); },
    pending: (name: string) => next.get(name)?.length ?? 0,
    reads: (name: string) => knowledge.calls.filter(call => call.name === name),
    expectAttachmentTransport: () => {
      expect(attachmentTransportProblems(knowledge, fixture.coordination, BEARER)).toEqual([]);
      expect(knowledge.legacy).toEqual([]);
    },
  };
}

async function openTaskAttachments(page: Page) {
  await page.getByRole("link", { name: task.title, exact: true }).click();
  await page.getByRole("button", { name: "Attachments", exact: true }).click();
}

async function refreshKnowledge(page: Page) {
  await page.evaluate(ids => (window as unknown as { fixtureEvents: { emit: (event: string, value: unknown) => void } }).fixtureEvents.emit("knowledge-changed", { projectIds: ids }), [projectId]);
}

const FAILED = "Could not read attachments. Check your permissions and try again.";

test("a task's attachments download checked bytes, an empty imported file as an empty file", async ({ page }) => {
  const f = await mountAttachments(page);
  await openTaskAttachments(page);
  for (const [file, text] of [[evidence, "evidence"], [empty, ""]] as const) {
    const pending = page.waitForEvent("download");
    await page.getByRole("button", { name: `Download: ${file.filename}`, exact: true }).click();
    const downloaded = await pending;
    expect(downloaded.suggestedFilename()).toBe(file.filename);
    const path = (await downloaded.path())!;
    expect((await readFile(path)).byteLength).toBe(file.size);
    expect(await readFile(path, "utf8")).toBe(text);
  }
  await expect(page.getByText(FAILED, { exact: true })).toHaveCount(0);
  expect(f.reads("attachments").map(call => call.input)).toEqual([expect.objectContaining({ projectId, recordKind: "task", recordId: task.id })]);
  expect(f.reads("attachment").map(call => call.input)).toEqual([{ projectId, attachmentId: evidence.id }, { projectId, attachmentId: empty.id }]);
  f.expectAttachmentTransport();
  expect(f.errors).toEqual([]);
});

test("a download reply that is not the listed file is refused without saving bytes or another request", async ({ page }) => {
  const f = await mountAttachments(page);
  await openTaskAttachments(page);
  const genuine = knowledgeAttachmentDownload(evidence, evidenceBytes);
  const other = knowledgeAttachmentFile({ id: "file-2", projectId, recordKind: "task", recordId: task.id, filename: "other.txt", mediaType: "text/plain" }, Buffer.from("other"));
  const replies: Array<[string, unknown]> = [
    ["bytes that do not match the listed digest", { ...genuine, dataBase64: Buffer.from("evidencf").toString("base64") }],
    ["bytes of another size", { ...genuine, dataBase64: Buffer.from("evidence!").toString("base64") }],
    ["base64 without padding", { ...genuine, dataBase64: genuine.dataBase64.replace(/=+$/, "") }],
    ["no disposition", { attachment: evidence, dataBase64: genuine.dataBase64 }],
    ["an inline disposition", { ...genuine, disposition: "inline" }],
    ["an extra field", { ...genuine, url: "https://tracker.example/evidence.txt" }],
    ["a fake digest", { attachment: { ...evidence, sha256: "fixture" }, dataBase64: genuine.dataBase64, disposition: "attachment" }],
    ["another file of the task", knowledgeAttachmentDownload(other, Buffer.from("other"))],
    ["the file of another record", { ...genuine, attachment: { ...evidence, recordId: "another-task" } }],
    ["the file of another project", { ...genuine, attachment: { ...evidence, projectId: "other-project" } }],
    ["a refusal body with a success status", knowledgeRefusal.forbidden().json],
  ];
  const button = page.getByRole("button", { name: `Download: ${evidence.filename}`, exact: true });
  const failed = page.getByText(FAILED, { exact: true });
  for (const [label, json] of replies) {
    const reads = f.reads("attachment").length;
    f.reply("attachment", { status: 200, json });
    await button.click();
    await expect(failed, label).toBeVisible();
    expect(f.pending("attachment"), label).toBe(0);
    expect(f.reads("attachment"), label).toHaveLength(reads + 1);
    // Only a person's next click reads it again, on the same surface; the genuine reply saves the file and clears the error.
    const pending = page.waitForEvent("download");
    await button.click();
    expect((await pending).suggestedFilename(), label).toBe(evidence.filename);
    await expect(failed, label).toBeHidden();
    expect(f.reads("attachment"), label).toHaveLength(reads + 2);
  }
  // Exactly the genuine replies were saved, each with the stored bytes.
  await expect.poll(() => f.downloads.length).toBe(replies.length);
  expect(new Set(f.downloads)).toEqual(new Set([`${evidence.filename}:evidence`]));
  f.expectAttachmentTransport();
  expect(f.errors).toEqual([]);
});

test("a listing that names another record's file or contradicts itself is refused whole", async ({ page }) => {
  const f = await mountAttachments(page);
  await page.getByRole("link", { name: task.title, exact: true }).click();
  const disclosure = page.getByRole("button", { name: "Attachments", exact: true });
  const failed = page.getByText(FAILED, { exact: true });
  const downloadButtons = page.getByRole("button", { name: /^Download: / });
  const page_ = (items: unknown[], nextOffset: number | null = null) => ({ items, nextOffset });
  const replies: Array<[string, unknown]> = [
    ["a row of another record", page_([evidence, { ...empty, recordId: "another-task" }])],
    ["a row of another project", page_([evidence, { ...empty, projectId: "other-project" }])],
    ["a row of another record kind", page_([{ ...evidence, recordKind: "thread" }])],
    ["a fake digest", page_([{ ...evidence, sha256: "fixture" }])],
    ["a repeated attachment", page_([evidence, evidence])],
    ["a further page after a short page", page_([evidence], 25)],
    ["a row with an extra field", page_([{ ...evidence, storagePath: "/var/lib/objects/abc" }])],
    ["a relative path on a task attachment", page_([{ ...evidence, relativePath: "notes/evidence.txt" }])],
    ["no items", { nextOffset: null }],
  ];
  for (const [label, json] of replies) {
    f.reply("attachments", { status: 200, json });
    await disclosure.click();
    await expect(failed, label).toBeVisible();
    await expect(downloadButtons, label).toHaveCount(0);
    expect(f.pending("attachments"), label).toBe(0);
    // Collapsing drops the refusal; reopening reads again and shows the genuine listing.
    await disclosure.click();
    await disclosure.click();
    await expect(page.getByRole("button", { name: `Download: ${evidence.filename}`, exact: true }), label).toBeVisible();
    await expect(failed, label).toBeHidden();
    await disclosure.click();
  }
  expect(f.reads("attachments")).toHaveLength(replies.length * 2);
  expect(f.reads("attachment")).toHaveLength(0);
  f.expectAttachmentTransport();
  expect(f.errors).toEqual([]);
});

test("capacity refuses a malformed or foreign policy and a denied refresh drops the figures it showed", async ({ page }) => {
  const f = await mountAttachments(page);
  const panel = page.locator("details").filter({ has: page.getByText("Attachment capacity", { exact: true }) });
  const figures = panel.getByText("1,000 / 536,870,912 B", { exact: true });
  const failed = panel.getByText("Could not read knowledge. Check your access and refresh the view.", { exact: true });
  await panel.getByText("Attachment capacity", { exact: true }).click();
  await expect(figures).toBeVisible();
  await expect(panel.getByText("Remaining: 536,869,912 B", { exact: true })).toBeVisible();
  const over = { ...policy, used: { bytes: 1000, files: 5001 }, remaining: { bytes: 536869912, files: 0 } };
  const replies: Array<[string, unknown]> = [
    ["a remaining figure not derived from the limits", { ...policy, remaining: { bytes: 536870912, files: 5000 } }],
    ["an exceeded quota without its violation", over],
    ["a largest file larger than the usage", { ...policy, largestFileBytes: 2000 }],
    ["physical disk usage", { ...policy, physicalDiskUsage: 4096 }],
    ["an extra field", { ...policy, path: "/var/lib/worktree-control" }],
    ["the policy of another project", knowledgeAttachmentPolicy("other-project", limits, { bytes: 1000, files: 2 }, 600)],
  ];
  for (const [label, json] of replies) {
    const reads = f.reads("attachment_policy").length;
    f.reply("attachment_policy", { status: 200, json });
    await refreshKnowledge(page);
    await expect(failed, label).toBeVisible();
    await expect(figures, label).toBeHidden();
    expect(f.pending("attachment_policy"), label).toBe(0);
    expect(f.reads("attachment_policy"), label).toHaveLength(reads + 1);
    await panel.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(figures, label).toBeVisible();
    await expect(failed, label).toBeHidden();
    expect(f.reads("attachment_policy"), label).toHaveLength(reads + 2);
  }
  // A denied refresh removes the figures read before it, and is not repeated.
  const reads = f.reads("attachment_policy").length;
  f.reply("attachment_policy", knowledgeRefusal.forbidden());
  await refreshKnowledge(page);
  await expect(panel.getByText("Attachment usage read permission is required.", { exact: true })).toBeVisible();
  await expect(figures).toBeHidden();
  await expect(panel.getByText("Logical quota counts each record", { exact: false })).toBeHidden();
  expect(f.reads("attachment_policy")).toHaveLength(reads + 1);
  for (const call of f.reads("attachment_policy")) expect(call.input).toEqual({ projectId });
  f.expectAttachmentTransport();
  expect(f.errors).toEqual([]);
});

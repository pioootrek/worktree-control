import { expect, test, type Page, type Request as PageRequest } from "@playwright/test";
import { readFile } from "node:fs/promises";
import type { KnowledgeAttachment } from "@/shared/contracts/knowledge-attachments";
import { dashboardFixture, emitKnowledgeChange, FIXTURE_INSTALLATION_TOKEN, quiet } from "./dashboard-fixture";
import {
  attachmentTransportProblems, createKnowledgeOperations, KNOWLEDGE_ATTACHMENT_NAMES, KNOWLEDGE_OPERATION_NAMES, knowledgeAttachmentDownload, knowledgeAttachmentFile,
  knowledgeRefusal, knowledgeRegistryProject, mountKnowledgeDashboard, sha256Hex, type KnowledgeAttachmentFields,
} from "./knowledge-operations-fixture";
import { openPreferences } from "./shell-actions";

const project = { id: "knowledge-only", name: "Knowledge" };
const note = { id: "memory-1", projectId: project.id, title: "Storage decision", body: "Read the plan attached to this note.", category: "decision", tags: [], legacyId: null, sources: [], status: "active", supersededBy: null, approval: null, revision: 1, createdBy: "owner", createdAt: "2026-01-01", updatedAt: "2026-01-01" };
const markdown = "# Storage plan\n\n| Stage | Result |\n| --- | --- |\n| One | SQLite |\n\n```ts\nconst owner = true;\n```\n\n[Portability](./database-portability.md)\n\n[Jump](#storage-plan)\n\n![Diagram](../assets/diagram.png)\n\n[Unsafe](javascript:alert(1))\n\n<img src=x onerror=alert(1)>\n\n![Remote](https://tracker.example/remote.png)"
  + Array.from({ length: 80 }, (_, index) => `\n\nParagraph ${index + 1}: a document remains readable during routine refreshes.`).join("");
const bytesById: Record<string, Buffer> = {
  plan: Buffer.from(markdown),
  portability: Buffer.from("# Portability\n\nOne controller owns SQLite."),
  diagram: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9/78cAAAAASUVORK5CYII=", "base64"),
  invalid: Buffer.from([0xc3, 0x28]),
  // Never read: the view refuses to preview a text document over 256 KiB.
  huge: Buffer.alloc(256 * 1024 + 1, 0x61),
};
/** The note's stored objects, named by their SHA-256 as the store names them; a download answers the listed digest's bytes. */
const objects = new Map<string, Buffer>();
/** A file of the note with the real size and digest of `bytes`, whose bytes the store then holds. */
function noteFile(fields: Omit<KnowledgeAttachmentFields, "projectId" | "recordKind" | "recordId">, bytes: Buffer): KnowledgeAttachment {
  objects.set(sha256Hex(bytes), bytes);
  return knowledgeAttachmentFile({ ...fields, projectId: project.id, recordKind: "memory", recordId: note.id }, bytes);
}
const files = [
  noteFile({ id: "plan", filename: "implementation-plan.md", relativePath: "notes/implementation-plan.md", mediaType: "application/octet-stream" }, bytesById.plan),
  noteFile({ id: "portability", filename: "database-portability.md", relativePath: "notes/database-portability.md", mediaType: "application/octet-stream" }, bytesById.portability),
  noteFile({ id: "diagram", filename: "diagram.png", relativePath: "assets/diagram.png", mediaType: "application/octet-stream" }, bytesById.diagram),
  noteFile({ id: "invalid", filename: "invalid.txt", relativePath: "notes/invalid.txt", mediaType: "text/plain" }, bytesById.invalid),
  noteFile({ id: "huge", filename: "huge.md", relativePath: "notes/huge.md", mediaType: "text/markdown" }, bytesById.huge),
];
/** `file` with other stored bytes: a new size and digest under the same ID. */
const revised = (file: KnowledgeAttachment, bytes: Buffer) => noteFile(file, bytes);

const isListing = (url: string) => new URL(url).pathname === "/api/operations/knowledge.attachments";

// The installation session is shared with Knowledge: the fixture describes it and the registry lists the project. The
// note's content and its documents are read on `/api/operations/knowledge.*`: the documents are the attachment family,
// which left the legacy `/api/knowledge` route in D3-2c (`knowledge-operations-fixture` refuses it there).
async function mountDocuments(page: Page) {
  const data = dashboardFixture(); data.projects = [];
  const knowledge = createKnowledgeOperations();
  let denied = false;
  let denyListing = false;
  let listedFiles = files;
  let listingGate: Promise<void> | null = null;
  // Listing requests the browser sent that have not finished or failed yet, as the page sees them.
  let pendingListings = 0;
  page.on("request", request => { if (isListing(request.url())) pendingListings += 1; });
  const settled = (request: PageRequest) => { if (isListing(request.url())) pendingListings -= 1; };
  page.on("requestfinished", settled); page.on("requestfailed", settled);
  knowledge.handle(async ({ name, input }) => {
    if (!KNOWLEDGE_OPERATION_NAMES.includes(name) && !KNOWLEDGE_ATTACHMENT_NAMES.includes(name)) return undefined;
    const result = (items: unknown[]) => ({ result: { items, nextOffset: null } });
    // The view opens on the backlog first; this project has no tasks.
    if (name === "tasks" && input.projectId === project.id) return { result: { items: [], nextOffset: null, total: 0, counts: { active: 0, now: 0, next: 0, blocked: 0, done: 0, all: 0 } } };
    if (name === "search") return result([{ ...note, kind: "memory", excerpt: note.body, threadId: null }]);
    if (name === "memory") return { result: note };
    if (name === "history") return result([]);
    if (name === "attachments") {
      if (listingGate) await listingGate;
      if (denyListing) return knowledgeRefusal.forbidden();
      const offset = typeof input.offset === "number" ? input.offset : 0, limit = typeof input.limit === "number" ? input.limit : 25;
      return { result: { items: listedFiles.slice(offset, offset + limit), nextOffset: listedFiles.length > offset + limit ? offset + limit : null } };
    }
    if (name === "attachment") {
      if (denied) return knowledgeRefusal.forbidden();
      const file = listedFiles.find(item => item.id === input.attachmentId);
      if (!file) return knowledgeRefusal.notFound();
      return { result: knowledgeAttachmentDownload(file, objects.get(file.sha256)!) };
    }
    return undefined;
  });
  const fixture = await mountKnowledgeDashboard(page, data, { accessToken: FIXTURE_INSTALLATION_TOKEN, registry: { projects: [knowledgeRegistryProject(project.id, project.name)] } }, knowledge);
  const navigation = page.getByRole("button", { name: "Knowledge", exact: true });
  await expect(page.getByRole("button", { name: "Toggle navigation" })).toBeVisible();
  if (!await navigation.isVisible()) await page.getByRole("button", { name: "Toggle navigation" }).click();
  await navigation.click();
  await expect(page.getByLabel("Knowledge project", { exact: true })).toHaveText(project.name);
  await page.getByRole("tab", { name: "Memory", exact: true }).click();
  await page.getByRole("link", { name: note.title, exact: true }).click();
  await expect(page.getByRole("heading", { name: "Documents" })).toBeVisible();
  /** Every admitted Knowledge request; the attachment family's are on the operations surface too. */
  const requests = knowledge.calls;
  return { ...fixture, requests, deny: (value: boolean) => { denied = value; }, denyListing: (value: boolean) => { denyListing = value; },
    setListing: (value: typeof files) => { listedFiles = value; }, pendingListings: () => pendingListings,
    holdListings: () => { let release!: () => void; listingGate = new Promise<void>(resolve => { release = resolve; }); return () => { listingGate = null; release(); }; },
    /** No attachment request left the operations surface or travelled unlike the content reads. */
    expectAttachmentTransport: () => {
      expect(attachmentTransportProblems(knowledge, fixture.coordination, `Bearer ${FIXTURE_INSTALLATION_TOKEN}`)).toEqual([]);
      expect(knowledge.legacy).toEqual([]);
    } };
}

async function refreshKnowledge(page: Page, projectIds = ["knowledge-only"]) {
  await emitKnowledgeChange(page, projectIds);
}

test("Markdown document opens by URL, links only to an authorized sibling, and Back restores the note", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await mountDocuments(page);
  await page.getByRole("link", { name: "Open: implementation-plan.md" }).click();
  await expect(page).toHaveURL(/document=plan/);
  await expect(page.getByRole("heading", { name: "Storage plan" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Document table" })).toContainText("SQLite");
  await expect(page.getByRole("region", { name: "Document code" })).toContainText("const owner = true");
  await expect(page.getByRole("img", { name: "Diagram" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Jump" })).toHaveAttribute("href", "#storage-plan");
  await page.getByRole("link", { name: "Jump" }).click();
  await expect(page).toHaveURL(/#storage-plan$/);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Storage plan" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Portability" })).toHaveAttribute("href", /document=portability/);
  await expect(page.locator("a[href^='javascript:']")).toHaveCount(0);
  await expect(page.locator("img[src='x']")).toHaveCount(0);
  await expect(page.locator("[data-memory-detail]").getByText(note.body)).toBeHidden();
  await expect(page.getByText("Remote — Linked document is unavailable in this note.")).toBeVisible();
  await expect(page.locator("img[src^='https://tracker.example']")).toHaveCount(0);
  expect([...new Set(fixture.requests.filter(call => call.name === "attachment").map(call => call.input.attachmentId))].sort()).toEqual(["diagram", "plan"]);
  expect((await page.getByRole("region", { name: "Document table" }).boundingBox())!.width).toBeLessThan(390);
  await page.getByRole("link", { name: "Portability" }).click();
  await expect(page).toHaveURL(/document=portability/);
  await expect(page.getByText("One controller owns SQLite.")).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Storage plan" })).toBeVisible();
  await page.getByRole("button", { name: "Back to note" }).click();
  await expect(page).not.toHaveURL(/document=/);
  await expect(page.locator("[data-memory-detail]").getByText(note.body)).toBeVisible();
  await expect(page.getByRole("link", { name: "Open: implementation-plan.md" })).toBeFocused();
  fixture.expectAttachmentTransport();
  expect(fixture.errors).toEqual([]);
});

test("deep links require the parent listing and denied or unknown documents show no body", async ({ page }) => {
  const fixture = await mountDocuments(page);
  await page.goto(`http://switcher.test/?view=knowledge&knowledgeProject=${project.id}&knowledgeTab=memory&record=${note.id}&document=foreign`);
  await expect(page.getByText("Document is unavailable in this note.", { exact: true }).last()).toBeVisible();
  expect(fixture.requests.filter(call => call.name === "attachment" && call.input.attachmentId === "foreign")).toHaveLength(0);
  fixture.deny(true);
  await page.goto(`http://switcher.test/?view=knowledge&knowledgeProject=${project.id}&knowledgeTab=memory&record=${note.id}&document=plan`);
  await expect(page.getByText("Could not read document.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Storage plan" })).toHaveCount(0);
  expect(fixture.errors).toEqual([]);
});

test("download retains the original bytes even when a document has a preview", async ({ page }) => {
  const fixture = await mountDocuments(page);
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download: implementation-plan.md" }).click();
  const downloaded = await pending;
  expect(downloaded.suggestedFilename()).toBe("implementation-plan.md");
  expect(await readFile((await downloaded.path())!, "utf8")).toBe(markdown);
  expect(fixture.requests.filter(call => call.name === "attachment").map(call => call.input.attachmentId)).toEqual(["plan"]);
  expect(fixture.errors).toEqual([]);
});

test("invalid text and oversized documents offer download without fetching oversized preview bytes", async ({ page }) => {
  const fixture = await mountDocuments(page);
  await page.getByRole("link", { name: "Open: invalid.txt" }).click();
  await expect(page.getByText("Document is damaged or is not valid UTF-8 text.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Download: invalid.txt" })).toBeVisible();
  await page.getByRole("button", { name: "Back to note" }).click();
  await page.getByRole("link", { name: "Open: huge.md" }).click();
  await expect(page.getByText("Document is too large to preview.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Download: huge.md" })).toBeVisible();
  expect(fixture.requests.filter(call => call.name === "attachment" && call.input.attachmentId === "huge")).toHaveLength(0);
  expect(fixture.errors).toEqual([]);
});

test("signing out clears an open document before the next session can read it", async ({ page }) => {
  const fixture = await mountDocuments(page);
  await page.getByRole("link", { name: "Open: implementation-plan.md" }).click();
  await expect(page.getByRole("heading", { name: "Storage plan" })).toBeVisible();
  const reads = fixture.requests.filter(call => call.name === "attachment").length;
  await openPreferences(page);
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sign in to Worktree Control" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Storage plan" })).toHaveCount(0);
  fixture.deny(true);
  await page.getByLabel("Access token", { exact: true }).fill(FIXTURE_INSTALLATION_TOKEN);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  // The next session reopens the note, asks for the document again and is refused; nothing of the earlier read reappears.
  await expect(page.getByRole("heading", { name: "Documents" })).toBeVisible();
  await expect.poll(() => fixture.requests.filter(call => call.name === "attachment").length).toBeGreaterThan(reads);
  await expect(page.getByRole("heading", { name: "Storage plan" })).toHaveCount(0);
  // Content and documents alike carried the installation bearer alone and a binding the store issued to it, in both
  // sessions; the documents never fell back to the legacy route.
  expect(fixture.knowledge.calls.length).toBeGreaterThan(0);
  expect(fixture.knowledge.calls.every(call => call.authorization === `Bearer ${FIXTURE_INSTALLATION_TOKEN}` && call.cookie === null && call.coordination !== null)).toBe(true);
  fixture.expectAttachmentTransport();
  expect(fixture.errors).toEqual([]);
});

test("routine refresh preserves an open document, while changed or denied listings invalidate it", async ({ page }) => {
  const fixture = await mountDocuments(page);
  await page.getByRole("link", { name: "Open: implementation-plan.md" }).click();
  const code = page.getByRole("region", { name: "Document code" });
  await expect(code).toContainText("const owner = true");
  await expect(page.getByRole("img", { name: "Diagram" })).toBeVisible();
  const previewReads = fixture.requests.filter(call => call.name === "attachment").length;
  const detail = page.locator("[data-memory-detail]");
  await detail.getByRole("button", { name: "Expand reader" }).click();
  await expect(detail.getByRole("button", { name: "Show list" })).toBeInViewport();
  await detail.getByRole("button", { name: "Show list" }).click();
  await expect(code).toContainText("const owner = true");
  await expect(page).toHaveURL(/document=plan/);
  expect(fixture.requests.filter(call => call.name === "attachment")).toHaveLength(previewReads);
  await code.focus();
  const reader = page.locator("[data-memory-detail-scroll]");
  await reader.evaluate(element => { element.scrollTop = 400; });
  const previousScroll = await reader.evaluate(element => element.scrollTop);
  expect(previousScroll).toBeGreaterThan(0);
  const initialListings = fixture.requests.filter(call => call.name === "attachments").length;
  // Another project's change reads nothing here.
  await refreshKnowledge(page, ["unrelated-project"]);
  await quiet(page);
  expect(fixture.requests.filter(call => call.name === "attachments")).toHaveLength(initialListings);
  await refreshKnowledge(page);
  await expect.poll(() => fixture.requests.filter(call => call.name === "attachments").length).toBeGreaterThan(initialListings);
  await expect.poll(() => fixture.pendingListings()).toBe(0);
  expect(fixture.requests.filter(call => call.name === "attachment")).toHaveLength(previewReads);
  await expect(code).toBeFocused();
  expect(await reader.evaluate(element => element.scrollTop)).toBe(previousScroll);
  const listingBaseline = fixture.requests.filter(call => call.name === "attachments").length;
  const release = fixture.holdListings();
  await refreshKnowledge(page);
  await expect.poll(() => fixture.requests.filter(call => call.name === "attachments").length).toBeGreaterThan(listingBaseline);
  await expect.poll(() => fixture.pendingListings()).toBeGreaterThan(0);
  await expect(code).toBeVisible();
  await expect(code).toBeFocused();
  expect(await reader.evaluate(element => element.scrollTop)).toBe(previousScroll);
  expect(fixture.requests.filter(call => call.name === "attachment")).toHaveLength(previewReads);
  release();
  await expect.poll(() => fixture.pendingListings()).toBe(0);
  await expect(code).toBeVisible();
  await expect(code).toBeFocused();
  expect(await reader.evaluate(element => element.scrollTop)).toBe(previousScroll);
  expect(fixture.requests.filter(call => call.name === "attachment")).toHaveLength(previewReads);

  // Another version of the plan: a new size and digest under the same ID, which the view reads again.
  fixture.setListing(files.map(file => file.id === "plan" ? revised(file, Buffer.from(markdown.replace("Paragraph 1:", "Paragraph 1 (revised):"))) : file));
  await refreshKnowledge(page);
  await expect.poll(() => fixture.requests.filter(call => call.name === "attachment" && call.input.attachmentId === "plan").length).toBe(2);
  await expect(code).toBeVisible();

  fixture.setListing(files.filter(file => file.id !== "plan"));
  await refreshKnowledge(page);
  await expect(page.getByText("Document is unavailable in this note.", { exact: true }).last()).toBeVisible();
  await expect(code).toHaveCount(0);

  fixture.setListing(files);
  await refreshKnowledge(page);
  await expect(code).toBeVisible();
  fixture.denyListing(true);
  await refreshKnowledge(page);
  await expect(page.getByText("Could not read attachments.", { exact: false })).toBeVisible();
  await expect(code).toHaveCount(0);
  fixture.expectAttachmentTransport();
  expect(fixture.errors).toEqual([]);
});

test("an empty imported document downloads as an empty file", async ({ page }) => {
  const fixture = await mountDocuments(page);
  // A Hub import may store an empty file: size 0, the digest of no bytes and empty base64.
  const empty = noteFile({ id: "empty", filename: "empty.md", relativePath: "notes/empty.md", mediaType: "text/markdown", createdBy: "importer" }, Buffer.alloc(0));
  expect(empty).toMatchObject({ size: 0, sha256: sha256Hex(new Uint8Array(0)) });
  fixture.setListing([...files, empty]);
  await refreshKnowledge(page);
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download: empty.md" }).click();
  const downloaded = await pending;
  expect(downloaded.suggestedFilename()).toBe("empty.md");
  expect((await readFile((await downloaded.path())!)).byteLength).toBe(0);
  await expect(page.getByText("Could not read attachments.", { exact: false })).toHaveCount(0);
  expect(fixture.requests.filter(call => call.name === "attachment").map(call => call.input)).toEqual([{ projectId: project.id, attachmentId: "empty" }]);
  fixture.expectAttachmentTransport();
  expect(fixture.errors).toEqual([]);
});

test("a document with many images reads those near the reader first and the others as they are reached", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const fixture = await mountDocuments(page);
  const count = 40;
  const steps = Array.from({ length: count }, (_, index) => index + 1);
  const shots = steps.map(step => noteFile({ id: `shot-${step}`, filename: `shot-${step}.png`, relativePath: `assets/shot-${step}.png`, mediaType: "image/png" }, bytesById.diagram));
  // Every image stands well below the one before it, so that one screen holds only a few of the forty.
  const gallery = noteFile({ id: "gallery", filename: "gallery.md", relativePath: "notes/gallery.md", mediaType: "text/markdown" }, Buffer.from(["# Gallery", ...steps.flatMap(step => [
    `Step ${step}`, `![Shot ${step}](../assets/shot-${step}.png)`, ...Array.from({ length: 5 }, (_, line) => `Remark ${line + 1} on step ${step}.`),
  ])].join("\n\n")));
  fixture.setListing([...files, ...shots, gallery]);
  await refreshKnowledge(page);
  await page.getByRole("link", { name: "Open: gallery.md" }).click();
  await expect(page.getByRole("heading", { name: "Gallery", exact: true })).toBeVisible();
  const reads = () => fixture.requests.filter(call => call.name === "attachment" && String(call.input.attachmentId).startsWith("shot-")).map(call => String(call.input.attachmentId));
  const image = (step: number) => page.getByRole("img", { name: `Shot ${step}`, exact: true });
  await expect(image(1)).toBeVisible();
  await quiet(page);
  expect(reads().length).toBeLessThan(count / 2);
  expect(reads()).not.toContain(`shot-${count}`);
  await expect(page.getByText(`Shot ${count} — Loading document…`, { exact: true })).toBeAttached();
  for (const step of steps) {
    await page.getByText(`Remark 1 on step ${step}.`, { exact: true }).scrollIntoViewIfNeeded();
    await expect(image(step)).toBeVisible();
  }
  // Each image was read once, however often the reader passed it.
  expect(reads().sort()).toEqual(shots.map(shot => shot.id).sort());
  fixture.expectAttachmentTransport();
  expect(fixture.errors).toEqual([]);
});

test("a stale preview disappears when its document changes and the new read is denied", async ({ page }) => {
  const fixture = await mountDocuments(page);
  await page.getByRole("link", { name: "Open: implementation-plan.md" }).click();
  const code = page.getByRole("region", { name: "Document code" });
  await expect(code).toContainText("const owner = true");
  const planReads = () => fixture.requests.filter(call => call.name === "attachment" && call.input.attachmentId === "plan").length;
  expect(planReads()).toBe(1);
  // Access to the bytes is lost while the listing changes the plan: the earlier preview must not stay on screen.
  fixture.deny(true);
  fixture.setListing(files.map(file => file.id === "plan" ? revised(file, Buffer.from(markdown.replace("Paragraph 2:", "Paragraph 2 (revised):"))) : file));
  await refreshKnowledge(page);
  await expect(page.getByText("Could not read document.", { exact: true })).toBeVisible();
  await expect(code).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Storage plan" })).toHaveCount(0);
  await expect(page.getByText("Paragraph 1: a document remains readable", { exact: false })).toHaveCount(0);
  // The refusal is final: one new read, never repeated on the legacy route or with another credential.
  expect(planReads()).toBe(2);
  fixture.expectAttachmentTransport();
  expect(fixture.errors).toEqual([]);
});

test("a document reply that is not the listed file's bytes shows no preview and is not retried elsewhere", async ({ page }) => {
  const fixture = await mountDocuments(page);
  const plan = files.find(file => file.id === "plan")!, portability = files.find(file => file.id === "portability")!;
  const genuine = knowledgeAttachmentDownload(plan, bytesById.plan);
  // Same size and still a readable plan, but not the bytes the listing names.
  const tampered = Buffer.from(markdown.replace("Paragraph 3:", "Paragraph 3;"));
  // Each reply is delivered as given: malformed ones, and well-formed ones about another file, record or project.
  const replies: Array<[string, unknown]> = [
    ["bytes that do not match the listed digest", { ...genuine, dataBase64: tampered.toString("base64") }],
    ["bytes of another size", { ...genuine, dataBase64: Buffer.concat([bytesById.plan, Buffer.from("\n")]).toString("base64") }],
    ["non-canonical base64", { ...genuine, dataBase64: genuine.dataBase64.replace(/=+$/, "") + "\n" }],
    ["no disposition", { attachment: genuine.attachment, dataBase64: genuine.dataBase64 }],
    ["an inline disposition", { ...genuine, disposition: "inline" }],
    ["an extra field", { ...genuine, url: "https://tracker.example/plan.md" }],
    ["a fake digest", { ...genuine, attachment: { ...plan, sha256: "p" } }],
    ["another file of the note", knowledgeAttachmentDownload(portability, bytesById.portability)],
    ["the file of another record", { ...genuine, attachment: { ...plan, recordId: "memory-2" } }],
    ["the file of another project", { ...genuine, attachment: { ...plan, projectId: "other-project" } }],
    ["a refusal body with a success status", knowledgeRefusal.forbidden().json],
  ];
  const planReads = () => fixture.requests.filter(call => call.name === "attachment" && call.input.attachmentId === "plan").length;
  for (const [label, json] of replies) {
    const reads = planReads();
    // Only the plan's next read gets the reply, never the diagram the previous preview may still be reading.
    let armed = true;
    const remove = fixture.knowledge.handle(({ name, input }) => {
      if (!armed || name !== "attachment" || input.attachmentId !== "plan") return undefined;
      armed = false;
      remove();
      return { status: 200, json };
    });
    await page.getByRole("link", { name: "Open: implementation-plan.md" }).click();
    await expect(page.getByText("Could not read document.", { exact: true }), label).toBeVisible();
    await expect(page.getByRole("heading", { name: "Storage plan" }), label).toHaveCount(0);
    expect(armed, label).toBe(false);
    expect(planReads(), label).toBe(reads + 1);
    // Only a person's retry reads it again, on the same surface, and the genuine reply is shown.
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Storage plan" }), label).toBeVisible();
    await expect(page.getByRole("img", { name: "Diagram" }), label).toBeVisible();
    expect(planReads(), label).toBe(reads + 2);
    await page.getByRole("button", { name: "Back to note" }).click();
  }
  fixture.expectAttachmentTransport();
  expect(fixture.errors).toEqual([]);
});

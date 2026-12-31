// test-tier: heavy (durable SQLite stores)
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime, type ConfiguredProjectMutationOptions } from "@/server/bootstrap/operations-runtime";
import { createAttachment } from "@/server/infrastructure/sqlite/fixtures/attachment-content-fixture";
import { knowledgeContent } from "@/server/infrastructure/sqlite/fixtures/knowledge-content-fixture";
import { DEFAULT_ATTACHMENT_LIMITS } from "@/server/modules/knowledge";
import type { ListenerKind } from "@/shared/contracts/operations";
import { projectTransferIds, type ProjectTransferId } from "@/shared/contracts/project-transfer";
import type { VerifiedProviderSession } from "../authentication";
import { iso, none, NOW, presentedBearer } from "./adapters/credential-verifier-fixture";
import type { AuthenticationContext } from "./authentication-context";
import { knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";
import type { AdmittedCommitScope, AnyOperation, MutationOperation } from "./operation";

/**
 * The three project transfers (D3-10b) over the real composition, runner,
 * retention, store and files: who may run them, what a refusal and an
 * interruption leave, and what a retry does. The bundle's own rules are in
 * `infrastructure/sqlite/knowledge-project-transfer.test.ts` and
 * `knowledge-project-import.test.ts`, the CLI in `cli/transfer-commands.test.ts`.
 */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,?,?,?)")
    .run(account, role, projectId === "*" ? "installation" : "project", projectId === "*" ? null : projectId, iso(NOW)),
  remove: (database, account) => { database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account); },
};
const fixtures: KnowledgeFixture[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const f of fixtures.splice(0)) f.cleanup(); });

/** In every record of the bundle; no answer, log, audit or retained row may carry it. */
const MARK = "PRIVATE-BUNDLE-TEXT";
const PROJECT = "portable", WRITER = "bundle-writer";
const EXPORT = "knowledge.project_export", IMPORT = "knowledge.project_import", CREATE = "project.create_from_import";
type Raw = Record<string, unknown>;
type Mutation = MutationOperation<object, unknown, object>;
interface Outcome { ok: boolean; value?: Raw; error?: { category: string; reason: string; effect: string | null; retry: string } }

async function installation(mode: Mode = "open", source = false) {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", grants }); fixtures.push(f);
  await f.agent(WRITER);
  const objects = f.paths.knowledgeAttachmentDirectory;
  if (source) await f.admitted(() => {
    f.store.saveKnowledgeProject({ id: PROJECT, name: `${MARK} name`, status: "active", revision: 1, createdAt: iso(NOW), updatedAt: iso(NOW) }, WRITER);
    const author = { principalId: WRITER, authenticationMethod: "agent_token" } as const;
    const content = knowledgeContent(f.store, { author, clock: () => iso(NOW) });
    const thread = content.thread({ projectId: PROJECT, title: `${MARK} thread`, body: MARK });
    content.run("create_reply", { projectId: PROJECT, threadId: thread.id, body: MARK });
    content.run("create_memory", { projectId: PROJECT, title: `${MARK} memory`, body: MARK, category: "decision", tags: [], legacyId: null, sources: [{ kind: "thread", id: thread.id, revision: 1 }] });
    createAttachment(f.store, objects, author, { projectId: PROJECT, recordKind: "thread", recordId: thread.id, filename: `${MARK}.txt`, mediaType: "text/plain", data: Buffer.from(`${MARK} bytes`) });
  });
  const published: Raw[] = [];
  const projectMutations = {
    acquireRegistration: async () => { throw new Error("unused"); }, registrationSettled: () => true, registrationDetached: () => undefined,
    changed: (projectId: string, _registrationId: string | null, operationId: string) => { published.push({ created: projectId, operationId }); },
  } as unknown as ConfiguredProjectMutationOptions;
  const compose = () => {
    const built = buildOperationsRuntime({ ...f.runtimeOptions(), projectMutations, projectTransfer: { applicationVersion: "test", stateDirectory: f.paths.stateDirectory },
      attachments: { objectDirectory: objects, limits: DEFAULT_ATTACHMENT_LIMITS },
      knowledge: { changed: projectId => { published.push({ changed: projectId }); } } });
    if (!built.supported) throw new Error("expected a supported mode");
    return built;
  };
  let runtime = compose();
  const mint = async (listener: Exclude<ListenerKind, "offline">, presented = none(), session: VerifiedProviderSession | null = null) => {
    const minted = await runtime.mint(listener, presented, session, {});
    if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  const operation = (id: ProjectTransferId) => runtime.registry.get(id) as unknown as Mutation;
  /** The operation as another listener would run it, to reach its authorization by an account; only the exclusion is lifted. */
  const lifted = (id: ProjectTransferId): Mutation => ({ ...operation(id), excludedListeners: [] });
  const run = (subject: ProjectTransferId | Mutation, input: Raw, options: { context?: AuthenticationContext; key?: string; signal?: AbortSignal } = {}) =>
    (options.context ? Promise.resolve(options.context) : mint("unix")).then(context =>
      runtime.runner.run((typeof subject === "string" ? operation(subject) : subject) as never, context, input,
        { ...(options.key ? { idempotencyKey: options.key } : {}), ...(options.signal ? { signal: options.signal } : {}) })) as Promise<Outcome>;
  const rows = (sql: string) => f.admitted(() => f.database.prepare(sql).all() as Raw[]);
  /** Every row a transfer may write or must never write. */
  const durable = async () => Object.fromEntries(await Promise.all([
    "knowledge_projects", "knowledge_threads", "knowledge_replies", "knowledge_tasks", "knowledge_memories", "knowledge_relations", "knowledge_attachments",
    "knowledge_import_sources", "knowledge_history", "controller_audit_events",
  ].map(async table => [table, await rows(`SELECT * FROM ${table} ORDER BY rowid`)] as const)));
  /** Attachment objects and anything else in their directory. */
  const objectFiles = () => existsSync(objects) ? readdirSync(objects, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name) : [];
  return { f, objects, published, mint, operation, lifted, run, rows, durable, objectFiles, reopen: async () => { await f.reopen(); runtime = compose(); },
    offline: async () => { const minted = await runtime.mintOffline(() => true, {}); if (!minted.ok) throw new Error("offline"); return minted.context; } };
}
type Installation = Awaited<ReturnType<typeof installation>>;

const place = (i: Installation, name: string) => join(i.f.root, name);
const refused = (category: string, reason: string, effect = "not_started") => ({ ok: false, error: { category, reason, effect } });
/** What an export's parent holds: its finished directories and any hidden staging directory. */
const beside = (i: Installation) => readdirSync(i.f.root).filter(name => name.includes("bundle") || name.includes(".partial-")).sort();

async function bundle() {
  const source = await installation("open", true), directory = place(source, "bundle");
  expect(await source.run(EXPORT, { projectId: PROJECT, directory })).toMatchObject({ ok: true });
  return { source, directory };
}
/** An installation that already has the bundle's project. */
async function imported(directory: string, mode: Mode = "open") {
  const target = await installation(mode);
  expect(await target.run(CREATE, { directory })).toMatchObject({ ok: true });
  target.published.length = 0;
  return target;
}

describe("project transfers for their two surfaces", () => {
  it.each(["unix", "offline"] as const)("exports, creates and imports again on %s with the counts of the bundle, private files and one publication each", async surface => {
    const source = await installation("open", true), target = await installation("open"), directory = place(source, "bundle");
    const context = (i: Installation) => surface === "unix" ? i.mint("unix") : i.offline();
    const counts = { threads: 1, replies: 1, tasks: 0, memories: 1, relations: 0, attachments: 1, importSources: 0, history: 3 };
    const none = { threads: 0, replies: 0, tasks: 0, memories: 0, relations: 0, attachments: 0, importSources: 0 };
    const bytes = () => statSync(join(directory, "project.json")).size + Buffer.byteLength(`${MARK} bytes`);

    const exported = await source.run(EXPORT, { projectId: PROJECT, directory }, { context: await context(source) });
    expect(exported).toEqual({ ok: true, replayed: false, value: { projectId: PROJECT, format: 1, counts, bytes: bytes() } });
    expect(source.published).toEqual([]);
    expect(beside(source)).toEqual(["bundle"]);
    for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      expect(statSync(join(entry.parentPath, entry.name)).mode & 0o777, entry.name).toBe(entry.isDirectory() ? 0o700 : 0o600);
    }
    expect(statSync(directory).mode & 0o777).toBe(0o700);

    expect(await target.run(CREATE, { directory }, { context: await context(target) })).toEqual(exported);
    expect(target.published).toEqual([{ created: PROJECT, operationId: CREATE }]);
    const before = await target.durable();
    const again = await target.run(IMPORT, { projectId: PROJECT, directory }, { context: await context(target) });
    const { history: _history, ...records } = counts; void _history;
    expect(again).toEqual({ ok: true, replayed: false, value: { projectId: PROJECT, format: 1, counts, bytes: bytes(), added: none, present: records } });
    expect(target.published.slice(1)).toEqual([{ changed: PROJECT }]);
    expect(await target.durable()).toEqual(before);
  });

  it("does not exist for the API, MCP and worker listeners, whoever asks", async () => {
    const { source, directory } = await bundle(), other = place(source, "bundle-other");
    for (const listener of ["api", "mcp", "worker"] as const) {
      const context = await source.mint(listener);
      for (const [id, input] of [[EXPORT, { projectId: PROJECT, directory: other }], [IMPORT, { projectId: PROJECT, directory }], [CREATE, { directory }]] as const) {
        expect(await source.run(id, input, { context }), `${id} ${listener}`).toMatchObject({ ok: false, error: { category: "not_found", effect: "not_started" } });
      }
    }
    expect(beside(source)).toEqual(["bundle"]);
  });

  it("needs a project's knowledge:export and attachments:read, knowledge:import on the destination, and projects:create to create one", async () => {
    const { directory } = await bundle();
    const target = await imported(directory, "better-auth"), { f } = target, fresh = await installation("better-auth");
    const exportTo = (name: string) => ({ projectId: PROJECT, directory: place(target, name) });
    const as = async (i: Installation, id: string, role?: string, projectId = PROJECT) => {
      const { session, presented } = await i.f.human(id, role ? [[role, projectId]] : []);
      return i.mint("api", presented, session);
    };
    for (const [id, role, projectId, outcome] of [
      ["stranger", undefined, PROJECT, refused("not_found", "resource_not_found")], ["neighbour", "maintainer", "project-a", refused("not_found", "resource_not_found")],
      ["reader", "reader", PROJECT, refused("forbidden", "permission_denied")], ["runner", "operator", PROJECT, refused("forbidden", "permission_denied")],
      ["maintainer", "maintainer", PROJECT, { ok: true }], ["admin", "admin", "*", { ok: true }],
    ] as const) {
      const context = await as(target, id, role, projectId);
      expect(await target.run(target.lifted(EXPORT), exportTo(`bundle-${id}`), { context }), `export ${id}`).toMatchObject(outcome);
      expect(existsSync(place(target, `bundle-${id}`)), id).toBe(outcome.ok);
      expect(await target.run(target.lifted(IMPORT), { projectId: PROJECT, directory }, { context }), `import ${id}`).toMatchObject(outcome);
    }
    expect((await target.f.admitted(() => f.store.getKnowledgeProject(PROJECT)))?.revision).toBe(1);
    // Creating is the installation's permission: no project role gives it.
    for (const [id, role, projectId] of [["stranger", undefined, "project-a"], ["maintainer", "maintainer", "project-a"]] as const) {
      expect(await fresh.run(fresh.lifted(CREATE), { directory }, { context: await as(fresh, id, role, projectId) }), id).toMatchObject(refused("forbidden", "permission_denied"));
    }
    expect(fresh.objectFiles()).toEqual([]);
    expect(await fresh.run(fresh.lifted(CREATE), { directory }, { context: await as(fresh, "admin", "admin", "*") })).toMatchObject({ ok: true });
    // The importer is the author of the import's own entry, by the method of the session.
    expect((await fresh.rows("SELECT principal_id,authentication_method FROM knowledge_history WHERE record_kind='project'"))).toEqual([{ principal_id: "admin", authentication_method: "provider_session" }]);
  });

  it("gives the installation token full authority in token mode, where an agent token is not accepted", async () => {
    const { directory } = await bundle(), target = await installation("token"), agent = await target.f.agent("bot");
    for (const listener of ["api", "mcp", "worker"] as const) await expect(target.mint(listener, agent), listener).rejects.toThrow("credential_not_accepted_here");
    const context = await target.mint("api", presentedBearer(target.f.installationSecret));
    expect(await target.run(target.lifted(CREATE), { directory }, { context })).toMatchObject({ ok: true });
    expect(await target.run(target.lifted(IMPORT), { projectId: PROJECT, directory }, { context })).toMatchObject({ ok: true });
    expect(await target.run(target.lifted(EXPORT), { projectId: PROJECT, directory: place(target, "bundle-token") }, { context })).toMatchObject({ ok: true });
    expect(await target.run(EXPORT, { projectId: PROJECT, directory: place(target, "bundle-unix") })).toMatchObject({ ok: true });
    expect(beside(target)).toEqual(["bundle-token", "bundle-unix"]);
  });

  it("gives an agent without a grant none of the three", async () => {
    const { directory } = await bundle(), target = await imported(directory, "better-auth");
    const context = await target.mint("mcp", await target.f.agent("bot")), before = await target.durable();
    expect(await target.run(target.lifted(CREATE), { directory }, { context })).toMatchObject(refused("forbidden", "permission_denied"));
    expect(await target.run(target.lifted(IMPORT), { projectId: PROJECT, directory }, { context })).toMatchObject(refused("not_found", "resource_not_found"));
    expect(await target.run(target.lifted(EXPORT), { projectId: PROJECT, directory: place(target, "bundle-agent") }, { context })).toMatchObject(refused("not_found", "resource_not_found"));
    expect(beside(target)).toEqual([]);
    expect(await target.durable()).toEqual(before);
  });
});

describe("a transfer whose authority or caller goes away", () => {
  it.each(["while the files are handled", "between the last check and the effect"])("leaves nothing when the grant is revoked %s", async moment => {
    const { directory } = await bundle();
    const target = await imported(directory, "better-auth"), fresh = await installation("better-auth");
    for (const [i, id, input, role, projectId] of [
      [target, EXPORT, { projectId: PROJECT, directory: place(target, "bundle-revoked") }, "maintainer", PROJECT],
      [target, IMPORT, { projectId: PROJECT, directory }, "maintainer", PROJECT], [fresh, CREATE, { directory }, "admin", "*"],
    ] as const) {
      const account = `leaver-${id.replace(/\W/g, "-")}`, { session, presented } = await i.f.human(account, [[role, projectId]]);
      const context = await i.mint("api", presented, session), whole = i.lifted(id), before = await i.durable();
      const operation: Mutation = moment === "while the files are handled"
        ? { ...whole, async acquire(input, signal) { const lease = await whole.acquire!(input, signal); await i.f.revoke(account); return lease; } }
        : { ...whole, effect: { ...whole.effect, run(input: object, scope: AdmittedCommitScope) { grants.remove(i.f.database, account); return (whole.effect.run as (input: object, scope: AdmittedCommitScope) => unknown)(input, scope); } } as Mutation["effect"] };
      const outcome = await i.run(operation, input, { context, key: "revoked" });
      expect(outcome, id).toMatchObject({ ok: false, error: { effect: "not_started" } });
      expect(["resource_not_found", "permission_denied"], id).toContain(outcome.error!.reason);
      expect(await i.durable(), id).toEqual(before);
      expect(i.published, id).toEqual([]);
    }
    // Neither the destination nor a staging directory.
    expect(beside(target)).toEqual([]);
  });

  it("replays a kept result to its caller, and refuses the replay once the grant is gone", async () => {
    const { directory } = await bundle(), target = await imported(directory, "better-auth"), destination = place(target, "bundle-replayed");
    const { session, presented } = await target.f.human("mover", [["maintainer", PROJECT]]);
    const context = await target.mint("api", presented, session), input = { projectId: PROJECT, directory: destination };
    const first = await target.run(target.lifted(EXPORT), input, { context, key: "once" });
    expect(first).toMatchObject({ ok: true });
    // The destination exists now, so only the kept result can answer.
    expect(await target.run(target.lifted(EXPORT), input, { context, key: "once" })).toEqual({ ...first, replayed: true });
    expect(await target.run(target.lifted(EXPORT), input, { context, key: "twice" })).toMatchObject(refused("conflict", "export_destination_exists"));
    await target.f.revoke("mover");
    expect(await target.run(target.lifted(EXPORT), input, { context, key: "once" })).toMatchObject(refused("not_found", "resource_not_found"));
  });

  it("stops at once for a caller who left while files are handled, and lets the next transfer in", async () => {
    const { source } = await bundle(), directory = place(source, "bundle-left"), abort = new AbortController();
    const whole = source.operation(EXPORT);
    const leaving: Mutation = { ...whole, acquire(input, signal) { const lease = whole.acquire!(input, signal); abort.abort(); return lease; } };
    expect(await source.run(leaving, { projectId: PROJECT, directory }, { signal: abort.signal })).toMatchObject({ ok: false, error: { effect: "not_started" } });
    await vi.waitFor(async () => expect(await source.run(EXPORT, { projectId: PROJECT, directory })).toMatchObject({ ok: true }));
    expect(beside(source)).toEqual(["bundle", "bundle-left"]);
  });

  it("runs one transfer at a time", async () => {
    const { source } = await bundle(), whole = source.operation(EXPORT);
    let second: Outcome | undefined;
    const outer: Mutation = { ...whole, async acquire(input, signal) {
      const lease = await whole.acquire!(input, signal);
      second = await source.run(EXPORT, { projectId: PROJECT, directory: place(source, "bundle-second") });
      return lease;
    } };
    expect(await source.run(outer, { projectId: PROJECT, directory: place(source, "bundle-first") })).toMatchObject({ ok: true });
    expect(second).toMatchObject(refused("busy", "transfer_in_progress"));
    expect(beside(source)).toEqual(["bundle", "bundle-first"]);
  });
});

describe("a transfer that fails past its commit point", () => {
  it.each([
    ["a directory with something in it", (path: string) => mkdirSync(join(path, "taken"), { recursive: true }), (path: string) => readdirSync(path).join("/")],
    ["a file", (path: string) => writeFileSync(path, "taken"), (path: string) => readFileSync(path, "utf8")],
  ])("answers an export's unknown outcome when %s takes its name after the last check, leaves that alone, and a new key exports", async (_name, take, taken) => {
    const { source } = await bundle(), directory = place(source, "bundle-late"), whole = source.operation(EXPORT);
    const operation: Mutation = { ...whole, effect: { ...whole.effect, run: (input: object, scope: AdmittedCommitScope) =>
      (whole.effect.run as (input: object, scope: AdmittedCommitScope) => unknown)(input, { ...scope, commit() { scope.commit(); take(directory); } }) } as Mutation["effect"] };
    const input = { projectId: PROJECT, directory }, unknown = { ok: false, error: { category: "outcome_unknown", reason: "transfer_failed" } };
    expect(await source.run(operation, input, { key: "late" })).toMatchObject(unknown);
    expect(taken(directory)).toBe("taken");
    rmSync(directory, { recursive: true });
    expect(beside(source)).toEqual(["bundle"]);
    expect(await source.run(EXPORT, input, { key: "late" })).toMatchObject({ ok: false, error: { category: "outcome_unknown" } });
    expect(existsSync(directory)).toBe(false);
    expect(await source.run(EXPORT, input, { key: "new" })).toMatchObject({ ok: true });
  });

  it("answers an import's unknown outcome with no row, keeps the objects, and a new key creates the project", async () => {
    const { directory } = await bundle(), target = await installation(), before = await target.durable();
    await target.f.admitted(() => target.f.database.exec("CREATE TEMP TRIGGER fail_import BEFORE INSERT ON knowledge_history BEGIN SELECT RAISE(ABORT, 'PRIVATE-DATABASE-TEXT'); END;"));
    expect(await target.run(CREATE, { directory }, { key: "late" })).toMatchObject({ ok: false, error: { category: "outcome_unknown" } });
    expect(await target.durable()).toEqual(before);
    expect(target.objectFiles()).toHaveLength(1);
    expect(target.published).toEqual([]);
    await target.f.admitted(() => target.f.database.exec("DROP TRIGGER fail_import;"));
    expect(await target.run(CREATE, { directory }, { key: "late" })).toMatchObject({ ok: false, error: { category: "outcome_unknown" } });
    expect(await target.run(CREATE, { directory }, { key: "new" })).toMatchObject({ ok: true });
    expect(target.objectFiles()).toHaveLength(1);
    expect(JSON.stringify(target.f.logs.lines)).not.toContain("PRIVATE-");
  });

  it("lets a key whose transfer never reached its commit point run again after a restart", async () => {
    const { directory } = await bundle(), target = await installation();
    const whole = target.operation(CREATE);
    let entered!: () => void;
    const inFiles = new Promise<void>(resolve => { entered = resolve; });
    // The process ends while files are handled: the store closes under the pending call.
    const pending = target.run({ ...whole, async acquire(input, signal) { const lease = await whole.acquire!(input, signal); entered(); await new Promise(() => undefined); return lease; } }, { directory }, { key: "restarted" });
    void pending.catch(() => undefined);
    await inFiles;
    await target.reopen();
    expect(await target.run(CREATE, { directory }, { key: "restarted" })).toMatchObject({ ok: true });
  });
});

describe("transfer refusals", () => {
  const rewrite = (directory: string, change: (project: Record<string, Raw[]> & { project: Raw }, manifest: Raw & { data: Raw; counts: Record<string, number>; attachments: Raw[] }) => void) => {
    const data = join(directory, "project.json"), file = join(directory, "manifest.json");
    const project = JSON.parse(readFileSync(data, "utf8")), manifest = JSON.parse(readFileSync(file, "utf8"));
    change(project, manifest);
    const bytes = Buffer.from(JSON.stringify(project));
    writeFileSync(data, bytes);
    manifest.data = { ...manifest.data, size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
    writeFileSync(file, JSON.stringify(manifest));
  };
  const object = (directory: string) => { const { attachments: [entry] } = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as { attachments: [{ file: string }] }; return join(directory, "attachments", entry.file); };

  /** The reason each broken bundle gives, for both imports. */
  const broken: ReadonlyArray<readonly [string, (directory: string) => void, string, string]> = [
    ["a changed byte of the data", directory => appendFileSync(join(directory, "project.json"), " "), "invalid_request", "bundle_integrity"],
    ["another format", directory => rewrite(directory, (_project, manifest) => { manifest.formatVersion = 3; }), "invalid_request", "bundle_unsupported"],
    ["a newer schema", directory => rewrite(directory, (_project, manifest) => { manifest.schemaVersion = 9_999; }), "invalid_request", "bundle_unsupported"],
    ["a schema no release had", directory => rewrite(directory, (_project, manifest) => { manifest.schemaVersion = 63; }), "invalid_request", "bundle_unsupported"],
    ["a manifest that is no JSON", directory => writeFileSync(join(directory, "manifest.json"), "{"), "invalid_request", "bundle_invalid"],
    ["no manifest", directory => rmSync(join(directory, "manifest.json")), "invalid_request", "bundle_invalid"],
    ["a file beside the data", directory => writeFileSync(join(directory, "notes.txt"), "x"), "invalid_request", "bundle_unexpected_entry"],
    ["a file beside an object", directory => writeFileSync(`${object(directory)}.copy`, "x"), "invalid_request", "bundle_unexpected_entry"],
    ["an empty directory", directory => mkdirSync(join(directory, "empty")), "invalid_request", "bundle_unexpected_entry"],
    ["a data file that is a symbolic link", directory => { const data = join(directory, "project.json"); renameSync(data, `${directory}-project.json`); symlinkSync(`${directory}-project.json`, data); }, "invalid_request", "bundle_unexpected_entry"],
    ["an object that is a symbolic link", directory => { const path = object(directory); renameSync(path, `${directory}-object`); symlinkSync(`${directory}-object`, path); }, "invalid_request", "bundle_unexpected_entry"],
    ["a data file with a second name", directory => linkSync(join(directory, "project.json"), `${directory}-project.json`), "invalid_request", "bundle_invalid"],
    ["a changed object of the same length", directory => { const path = object(directory); writeFileSync(path, Buffer.alloc(statSync(path).size, 1)); }, "invalid_request", "bundle_integrity"],
    ["a missing object", directory => rmSync(object(directory)), "invalid_request", "bundle_invalid"],
    ["an archived project", directory => rewrite(directory, project => { project.project.status = "archived"; }), "conflict", "project_archived"],
    ["an author this installation does not have", directory => rewrite(directory, project => {
      for (const row of project.threads!) row.created_by = "nobody"; (project as unknown as { requiredPrincipals: string[] }).requiredPrincipals.push("nobody");
    }), "conflict", "bundle_author_missing"],
    ...["project-a", "nope"].map(id => [`history of the project ${id}`, (directory: string) => rewrite(directory, (project, manifest) => {
      project.history!.push({ ...project.history![0], ordinal: project.history!.length + 1, project_id: id }); manifest.counts.history! += 1;
    }), "invalid_request", "bundle_invalid"] as const),
    ["an unpaired surrogate", directory => rewrite(directory, project => { project.threads![0]!.title = "\ud800"; }), "invalid_request", "bundle_invalid"],
  ];

  it("refuses every broken bundle with its fixed reason, before any object, row or publication", async () => {
    const { source, directory } = await bundle(), target = await installation(), existing = await imported(directory);
    const before = await target.durable(), kept = await existing.durable();
    for (const [index, [name, change, category, reason]] of broken.entries()) {
      const copy = place(source, `bundle-${index}`);
      expect(await source.run(EXPORT, { projectId: PROJECT, directory: copy }), name).toMatchObject({ ok: true });
      change(copy);
      expect(await target.run(CREATE, { directory: copy }, { key: `broken-${index}` }), name).toMatchObject(refused(category, reason));
      expect(await existing.run(IMPORT, { projectId: PROJECT, directory: copy }, { key: `broken-${index}` }), name).toMatchObject(refused(category, reason));
    }
    expect(await target.durable()).toEqual(before);
    expect(await existing.durable()).toEqual(kept);
    expect(existing.published).toEqual([]);
    expect(target.published).toEqual([]);
    expect(target.objectFiles()).toEqual([]);
    expect(await target.run(CREATE, { directory })).toMatchObject({ ok: true });
  });

  it("holds the project ID to its grammar and each import to its destination", async () => {
    const { source, directory } = await bundle(), target = await installation(), before = await target.durable();
    const renamed = async (name: string, id: string) => {
      const copy = place(source, name);
      await source.run(EXPORT, { projectId: PROJECT, directory: copy });
      rewrite(copy, (project, manifest) => {
        manifest.projectId = id; project.project.id = id;
        for (const rows of Object.values(project)) if (Array.isArray(rows)) for (const row of rows) if (row && typeof row === "object") { if ("project_id" in row) row.project_id = id; }
      });
      return copy;
    };
    for (const [index, id] of ["-portable", "a b", "../up", "", "x".repeat(200), "operator\u0000"].entries()) {
      expect(await target.run(CREATE, { directory: await renamed(`bundle-id-${index}`, id) }), JSON.stringify(id)).toMatchObject(refused("invalid_request", "bundle_invalid"));
    }
    expect(await (await installation()).run(CREATE, { directory: await renamed("bundle-id-upper", "Portable") })).toMatchObject({ ok: true, value: { projectId: "Portable" } });
    expect(await target.run(IMPORT, { projectId: "project-a", directory })).toMatchObject(refused("conflict", "bundle_project_mismatch"));
    expect(await target.run(IMPORT, { projectId: PROJECT, directory })).toMatchObject(refused("not_found", "resource_not_found"));
    expect(await target.durable()).toEqual(before);
    expect(target.objectFiles()).toEqual([]);
    expect(await target.run(CREATE, { directory })).toMatchObject({ ok: true });
    expect(await target.run(CREATE, { directory })).toMatchObject(refused("conflict", "project_exists"));
    await target.f.setProjectStatus(PROJECT, "archived");
    expect(await target.run(IMPORT, { projectId: PROJECT, directory })).toMatchObject(refused("conflict", "project_archived"));
  });

  it("refuses an export onto anything that exists and where it cannot write, without a trace", async () => {
    const { source, directory } = await bundle();
    const file = place(source, "bundle-file"), dangling = place(source, "bundle-link"), closed = place(source, "closed");
    writeFileSync(file, "kept"); symlinkSync(place(source, "nowhere"), dangling); mkdirSync(closed); chmodSync(closed, 0o500);
    const names = beside(source);
    for (const [path, reason, category] of [
      [directory, "export_destination_exists", "conflict"], [file, "export_destination_exists", "conflict"], [dangling, "export_destination_exists", "conflict"],
      [place(source, "missing/bundle"), "transfer_directory_unusable", "invalid_request"], [join(file, "bundle"), "transfer_directory_unusable", "invalid_request"],
      [join(closed, "bundle"), "transfer_directory_unusable", "invalid_request"],
    ] as const) expect(await source.run(EXPORT, { projectId: PROJECT, directory: path }), path).toMatchObject(refused(category, reason));
    expect(beside(source)).toEqual(names);
    expect(readdirSync(closed)).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("kept");
    // The controller's own directories, by their name, through a link and by an attachment object's future path.
    const { dataDirectory, stateDirectory } = source.f.paths, link = place(source, "own-data"), stateLink = place(source, "own-state");
    mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
    const own = () => [dataDirectory, stateDirectory].flatMap(directory => readdirSync(directory, { encoding: "utf8", recursive: true })).filter(name => name.includes("bundle") || name.includes(".partial-"));
    symlinkSync(dataDirectory, link); symlinkSync(stateDirectory, stateLink);
    mkdirSync(join(source.objects, "ab"), { recursive: true, mode: 0o700 });
    for (const path of [join(dataDirectory, "bundle-own"), join(link, "bundle-own"), join(stateDirectory, "bundle-own"), join(stateLink, "bundle-own"), join(source.objects, "bundle-own"), join(source.objects, "ab", "ab".repeat(32))]) {
      expect(await source.run(EXPORT, { projectId: PROJECT, directory: path }), path).toMatchObject(refused("invalid_request", "transfer_directory_unusable"));
    }
    expect(own()).toEqual([]);
    expect(readdirSync(join(source.objects, "ab"))).toEqual([]);
    expect(await source.run(EXPORT, { projectId: "absent", directory: place(source, "bundle-absent") })).toMatchObject(refused("not_found", "resource_not_found"));
    // An object the store names but the directory lost: no partial export.
    for (const name of readdirSync(source.objects, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())) rmSync(join(name.parentPath, name.name));
    expect(await source.run(EXPORT, { projectId: PROJECT, directory: place(source, "bundle-lost") })).toMatchObject(refused("conflict", "project_not_exportable"));
    expect(beside(source)).toEqual(names);
  });

  it("refuses input outside the contract before any file is touched", async () => {
    const i = await installation();
    for (const [id, input] of [
      [EXPORT, { projectId: PROJECT, directory: "relative" }], [EXPORT, { projectId: PROJECT, directory: "/a\0b" }], [EXPORT, { projectId: "no such id", directory: "/bundle" }], [EXPORT, { directory: "/bundle" }],
      [IMPORT, { projectId: PROJECT, directory: `/${"x".repeat(4096)}` }], [CREATE, { projectId: PROJECT, directory: "/bundle" }], [CREATE, { directory: 7 }], [CREATE, {}],
    ] as const) expect(await i.run(id, input), JSON.stringify(input).slice(0, 80)).toMatchObject(refused("invalid_request", "invalid_project_transfer_input"));
  });

  it("puts neither a path nor anything of a bundle into an answer, a log, the audit or a retained row", async () => {
    const { source, directory } = await bundle(), target = await installation(), answers: unknown[] = [];
    const note = async (outcome: Promise<Outcome>) => { answers.push(await outcome); };
    await note(source.run(EXPORT, { projectId: PROJECT, directory: place(source, "bundle-kept") }, { key: "k1" }));
    await note(source.run(EXPORT, { projectId: PROJECT, directory }, { key: "k2" }));
    await note(target.run(CREATE, { directory }, { key: "k3" }));
    await note(target.run(CREATE, { directory }, { key: "k4" }));
    await note(target.run(IMPORT, { projectId: PROJECT, directory }, { key: "k5" }));
    // A filesystem failure whose message names a path: the object is missing and its directory is closed.
    const unreadable = place(source, "bundle-unreadable");
    await source.run(EXPORT, { projectId: PROJECT, directory: unreadable });
    const shard = join(target.objects, readdirSync(target.objects)[0]!);
    for (const name of readdirSync(shard)) rmSync(join(shard, name));
    chmodSync(shard, 0o500); chmodSync(target.objects, 0o500);
    try { await note(target.run(IMPORT, { projectId: PROJECT, directory: unreadable }, { key: "k6" })); } finally { chmodSync(target.objects, 0o700); chmodSync(shard, 0o700); }
    expect(answers.at(-1)).toMatchObject(refused("unavailable", "transfer_failed"));
    appendFileSync(join(directory, "project.json"), MARK);
    await note(target.run(IMPORT, { projectId: PROJECT, directory }, { key: "k7" }));
    expect(answers).toHaveLength(7);
    for (const i of [source, target]) {
      const kept = [answers, i.f.logs.lines, i.published, await i.rows("SELECT * FROM operation_idempotency"), await i.rows("SELECT * FROM controller_audit_events"),
        await i.rows("SELECT * FROM knowledge_history WHERE record_kind='project'")];
      const text = JSON.stringify(kept, (_key, value) => value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : value);
      expect(text).not.toContain(MARK);
      expect(text).not.toContain(i.f.root); expect(text).not.toContain("bundle-kept"); expect(text).not.toContain(directory);
    }
  });
});

it("declares each transfer retained, on the private socket and offline alone", async () => {
  const i = await installation();
  for (const id of projectTransferIds) {
    const operation = i.operation(id) as unknown as AnyOperation & Mutation;
    expect(operation, id).toMatchObject({ kind: "mutation", retain: true, excludedListeners: ["api", "mcp", "worker"], effect: { mode: "admitted", commitPoint: "declared" } });
  }
});

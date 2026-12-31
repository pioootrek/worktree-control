// The transfer proof of the archive acceptance: the installed candidate reads the bundles of a released version, and
// that version refuses the candidate's. Only supported commands write; every failure is fixed text.
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, checkAdded, checkCreated, checkSame, parse, readBundle, RECORDS, summary } from "./package-archive-compare.mjs";

/** The one schema every export of the candidate names, in either format. Written out here, never read from the candidate. */
const CANDIDATE_SCHEMA = 64;
const NOTHING = Object.freeze(Object.fromEntries(RECORDS.map(key => [key, 0])));
const recordCounts = bundle => Object.fromEntries(RECORDS.map(key => [key, bundle.snapshot[key].length]));
/** The answer to an import that adds `added` and finds every other record of `bundle` present. */
const imported = (bundle, added = NOTHING) => ({ ...summary(bundle), added: { ...added }, present: Object.fromEntries(Object.entries(recordCounts(bundle)).map(([key, count]) => [key, count - added[key]])) });
/** The refusals of a transfer that has changed nothing, with their categories. */
const REFUSALS = Object.freeze({
  bundle_author_missing: "conflict", bundle_integrity: "invalid_request", bundle_project_mismatch: "conflict", bundle_record_conflict: "conflict",
  bundle_unsupported: "invalid_request", project_archived: "conflict", project_exists: "conflict",
});
/** The authentication methods of the released history, exactly, and the other closed ones, which these fixtures never hold. */
const METHODS = Object.freeze(["agent_token", "owner_session"]);
const METHODS_NOT_COVERED = Object.freeze(["installation_token", "none", "provider_session", "worker_token"]);
/** How the candidate reads the released owner approval: as consent where it was given, as attribution only where a bundle brought it. */
const CONSENT = Object.freeze({
  source: Object.freeze({ ownerConsent: "approved", approvalMethod: "owner_session", findings: Object.freeze([]) }),
  twin: Object.freeze({ ownerConsent: "approved_method_not_accepted", approvalMethod: "owner_session", findings: Object.freeze(["consent_approval_imported"]) }),
});
const lastLine = text => text.trimEnd().split("\n").at(-1);

/** The candidate's CLI on one instance, offline, as its local operator. */
function candidate(ctx, instance) {
  let exports = 0;
  const json = async (args, problem) => {
    const { status, stdout } = await ctx.modern(instance, args);
    check(status === 0, `${problem} failed`);
    return parse(stdout, `${problem} returned no JSON`);
  };
  return {
    json,
    async projects(expected, problem) {
      const { items, nextCursor } = await json(["projects", "list", "--limit", "50"], "project list");
      check(Array.isArray(items) && nextCursor === null && isDeepStrictEqual(items.map(item => item.projectId).sort(), [...expected].sort()), problem);
    },
    async transfer(args, expected, problem) {
      check(isDeepStrictEqual(await json(["transfer", ...args], problem), expected), `${problem} reported another result`);
    },
    async refused(args, reason, problem) {
      const { status, stdout, stderr } = await ctx.modern(instance, ["transfer", ...args]);
      check(status === 1 && stdout === "", `${problem} was not refused`);
      const { error } = parse(lastLine(stderr), `${problem} refusal is unreadable`);
      check(error?.reason === reason && error.category === REFUSALS[reason] && error.effect === "not_started", `${problem} was refused for another reason`);
    },
    async exported(projectId, problem) {
      const directory = join(ctx.root, "transfers", `${instance.name}-${++exports}`);
      const answer = await json(["transfer", "export", projectId, directory], problem), bundle = await readBundle(directory);
      check(isDeepStrictEqual(answer, summary(bundle)), `${problem} reported another result`);
      check(bundle.manifest.schemaVersion === CANDIDATE_SCHEMA, `${problem} names another schema`);
      return bundle;
    },
  };
}

/** An export's data is canonical, so equal hashes are equal projects, history and import markers included. */
const checkUnchanged = async (client, before, problem) =>
  check((await client.exported(before.manifest.projectId, problem)).manifest.data.sha256 === before.manifest.data.sha256, `${problem} shows a change`);

/** The released bundles hold what the comparisons are about; a poorer fixture would let them pass without proof. */
function checkReleased(version, fixtures, { rich, empty, gone, shared, edited }) {
  for (const [bundle, projectId, status] of [[rich, fixtures.rich, "active"], [empty, fixtures.empty, "active"], [gone, fixtures.gone, "archived"], [shared, fixtures.shared, "active"], [edited, fixtures.shared, "active"]]) {
    const { manifest, snapshot } = bundle;
    check(manifest.formatVersion === 1 && manifest.applicationVersion === version && manifest.projectId === projectId && snapshot.project.status === status, "released bundle has another origin or status");
    check(!snapshot.requiredPrincipals.includes("operator"), "released bundle names the reserved author");
  }
  const { threads, replies, tasks, memories, relations, attachments, history, requiredPrincipals } = rich.snapshot;
  check([threads, replies, tasks, memories, relations, attachments].every(rows => rows.length > 0) && requiredPrincipals.length > 1, "rich bundle lacks a record kind or a second author");
  const recorded = new Set(history.map(entry => entry.record_id));
  check([threads, replies, tasks, memories, relations].flat().every(row => recorded.has(row.id)), "rich bundle lacks the history of a record");
  check(history.some(entry => entry.record_kind === "task" && entry.operation === "updated" && entry.previous_json !== null), "rich bundle lacks an earlier task revision");
  check(memories.some(memory => {
    const approval = memory.status === "active" && memory.approval_json && parse(memory.approval_json, "rich bundle approval is unreadable");
    return approval && history.some(entry => entry.record_id === memory.id && entry.operation === "approved" && entry.revision === approval.revision && entry.principal_id === approval.principalId);
  }), "rich bundle lacks an approved memory with its history");
  check(attachments.some(row => /[^ -~]/.test(row.filename)), "rich bundle lacks an attachment with a non-ASCII name");
  check(isDeepStrictEqual([...new Set(history.map(entry => entry.authentication_method))].sort(), METHODS), "rich bundle history has other authentication methods");
  // The released reader, which knows no author of the source, can import this one.
  check(RECORDS.every(key => empty.snapshot[key].length === 0) && empty.snapshot.requiredPrincipals.length === 0, "empty bundle holds a record or names an author");
  check(gone.snapshot.threads.length > 0 && gone.snapshot.history.some(entry => entry.record_kind === "project" && entry.operation === "archived"), "archived bundle lacks its thread or project history");
  const [before] = shared.snapshot.tasks, [after] = edited.snapshot.tasks;
  check(shared.snapshot.tasks.length === 1 && shared.snapshot.threads.length === 1 && edited.snapshot.tasks.length === 1
    && isDeepStrictEqual(edited.snapshot.threads, shared.snapshot.threads) && after.id === before.id && after.revision > before.revision && after.title !== before.title, "shared bundles do not differ by one task revision");
}

/**
 * The one task state of the rich bundle with its task, as `task_state` must answer them: it cites the decision that an
 * owner session approved at its current revision. Null for 0.1.1, which has no task states.
 */
function releasedTaskState(version, { snapshot: { tasks, memories, history } }) {
  if (version === "0.1.1") {
    check(tasks.every(task => !Object.hasOwn(task, "current_state_json")), "release without task states exported one");
    return null;
  }
  const stated = tasks.filter(task => typeof task.current_state_json === "string");
  check(stated.length === 1, "rich bundle does not hold exactly one task state");
  const [row] = stated, state = parse(row.current_state_json, "rich bundle task state is unreadable");
  const reference = state?.ownerDecision?.state === "recorded" ? state.ownerDecision.decisionRef : undefined;
  const decision = memories.find(memory => memory.id === reference?.id);
  check(decision?.category === "decision" && decision.status === "active" && decision.revision === reference.revision
    && parse(decision.approval_json, "rich bundle approval is unreadable")?.revision === reference.revision
    && history.some(entry => entry.record_kind === "memory" && entry.record_id === decision.id && entry.operation === "approved"
      && entry.revision === reference.revision && entry.authentication_method === "owner_session"), "rich task state does not cite a current owner decision");
  return { state, task: { id: row.id, projectId: row.project_id, title: row.title, status: row.status, priority: row.priority, revision: row.revision,
    createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at } };
}

/** The candidate reads the released state unchanged and derives exactly `consent` from it. No-op for a release without states. */
async function checkTaskState(client, released, consent, problem) {
  if (!released) return;
  const view = await client.json(["knowledge", "task_state", "--json", JSON.stringify({ projectId: released.task.projectId, taskId: released.task.id })], problem);
  check(view?.stateUnreadable === false && isDeepStrictEqual(view.task, released.task) && isDeepStrictEqual(view.state, released.state), `${problem} shows another task or state`);
  const { ownerConsent, approvalMethod, findings } = view.assessment ?? {};
  check(Array.isArray(findings) && isDeepStrictEqual({ ownerConsent, approvalMethod, findings: findings.map(finding => finding?.code) }, consent), `${problem} shows another owner consent`);
}

/** Damaged copies of a released bundle. Records stay as the release wrote them: one byte or the format number changes. */
async function damagedCopies(ctx, bundle) {
  const copy = async (name, file, change) => {
    const directory = join(ctx.root, "transfers", name), path = join(directory, file);
    await cp(bundle.directory, directory, { recursive: true, errorOnExist: true, force: false });
    await writeFile(path, change(await readFile(path)));
    return directory;
  };
  const flipped = bytes => { bytes[bytes.length >> 1] ^= 1; return bytes; };
  return {
    data: await copy("damaged-data", "project.json", flipped),
    attachment: await copy("damaged-attachment", join("attachments", bundle.manifest.attachments[0].file), flipped),
    format: await copy("unknown-format", "manifest.json", bytes => JSON.stringify({ ...JSON.parse(bytes.toString("utf8")), formatVersion: 3 })),
  };
}

/** A project the candidate's own operator wrote, with an approval and a file: format 2 from its first export. */
async function operatorProject(fresh) {
  const { project } = await fresh.json(["projects", "create", "--name", "Projekt operatora"], "operator project creation");
  check(typeof project?.projectId === "string", "operator project creation returned no project");
  const write = async (operation, input) => {
    const answer = await fresh.json(["knowledge", operation, "--json", JSON.stringify({ projectId: project.projectId, ...input })], "operator record creation");
    const record = answer.thread ?? answer.value?.task ?? answer.value;
    check(typeof record?.id === "string", "operator record creation returned no record");
    return record;
  };
  await write("create_thread", { title: "W\u0105tek", body: "tre\u015b\u0107 \u{1f4a5} \u2028" });
  const task = await write("create_task", { title: "Zadanie", description: "opis" });
  const memory = await write("create_memory", { title: "Decyzja", body: "zgoda", category: "decision", tags: ["a"], legacyId: null, sources: [{ kind: "task", id: task.id, revision: task.revision }] });
  await write("approve_memory", { memoryId: memory.id, expectedRevision: memory.revision });
  const data = Buffer.from([0, 255, 13, 10, 197, 188]);
  await write("create_attachment", { recordKind: "task", recordId: task.id, filename: "za\u0142\u0105cznik.bin", mediaType: "application/octet-stream",
    dataBase64: data.toString("base64"), sha256: createHash("sha256").update(data).digest("hex") });
  const bundle = await fresh.exported(project.projectId, "operator project export");
  check(bundle.manifest.formatVersion === 2 && bundle.snapshot.history.every(entry => entry.principal_id === "operator" && entry.authentication_method === "local_lock"), "operator project is not exported as format 2");
  return bundle;
}

/**
 * The released version refuses the candidate's bundles by their version: format 1 for its newer schema, and format 2
 * already as a manifest, whose format is the literal 1 there. That second answer is the one for any malformed manifest,
 * so the manifest must otherwise have the shape the release writes. It runs on an installation of its own, which
 * no candidate ever opens. `accepted` is the released twin of the first refused bundle: the same project, which names
 * no author. The same command and owner session import it after the refusals, so neither the session, the
 * installation nor the project caused them, and none of them had written that project.
 */
async function checkReleasedRefuses(ctx, newer, accepted) {
  const directory = join(ctx.root, "reader"), instance = Object.freeze({ name: "reader", data: join(directory, "data"), state: join(directory, "state"), home: join(directory, "home") });
  const bootstrap = await ctx.legacy(instance, ["identity", "bootstrap-owner"]);
  check(bootstrap.status === 0, "released reader bootstrap failed");
  const { token } = parse(bootstrap.stdout, "released reader bootstrap returned no JSON");
  check(typeof token === "string" && token.length > 0, "released reader bootstrap returned no session");
  const shape = manifest => [manifest, manifest.data, manifest.counts].map(value => Object.keys(value).sort());
  const read = bundle => ctx.legacy(instance, ["backup", "import-project", bundle.directory], { WORKTREE_CONTROL_OWNER_TOKEN: token });
  for (const bundle of newer) {
    const { formatVersion, schemaVersion } = bundle.manifest;
    check(isDeepStrictEqual(shape(bundle.manifest), shape(accepted.manifest)) && schemaVersion > accepted.manifest.schemaVersion, "newer bundle differs from a released one in more than its version");
    const { status, stderr } = await read(bundle);
    check(status === 1, "released version did not refuse a newer bundle");
    const error = formatVersion === 1 ? "Unsupported knowledge export version." : "Invalid knowledge export manifest.";
    check(isDeepStrictEqual(parse(lastLine(stderr), "released refusal is unreadable"), { code: "invalid_request", error }), "released version refused a newer bundle for another reason");
  }
  const { status, stdout } = await read(accepted);
  check(status === 0 && isDeepStrictEqual(parse(stdout, "released import returned no JSON"), accepted.manifest), "released version did not import its own bundle");
}

/** Returns what the run covered, as fixed values of this file only. */
export async function checkArchives(ctx, fixtures) {
  await mkdir(join(ctx.root, "transfers"), { mode: 0o700 });
  const released = { rich: await readBundle(fixtures.bRich), empty: await readBundle(fixtures.bEmpty), gone: await readBundle(fixtures.bGone), shared: await readBundle(fixtures.bShared), edited: await readBundle(fixtures.bEdited) };
  checkReleased(ctx.version, fixtures, released);
  const { rich, empty, gone, shared, edited } = released, taskState = releasedTaskState(ctx.version, rich);
  const source = candidate(ctx, ctx.source), twin = candidate(ctx, ctx.twin), fresh = candidate(ctx, ctx.fresh);

  // The upgrade keeps every record, history entry and attachment byte, and the format.
  await ctx.upgrade(ctx.source);
  await source.projects([fixtures.rich, fixtures.empty, fixtures.gone, fixtures.shared], "upgraded source has other projects");
  const upgraded = {};
  for (const [key, before] of [["rich", rich], ["empty", empty], ["gone", gone], ["shared", edited]]) {
    const after = upgraded[key] = await source.exported(fixtures[key], "upgraded source export");
    check(after.manifest.formatVersion === 1 && after.manifest.schemaVersion > before.manifest.schemaVersion, "upgraded source export has another format or an old schema");
    checkSame(before, after, "upgrade changed a project");
  }
  await checkTaskState(source, taskState, CONSENT.source, "upgraded source task state");

  // An installation that knows none of the authors.
  await fresh.json(["auth", "token", "generate"], "fresh installation token");
  await fresh.refused(["create", rich.directory], "bundle_author_missing", "bundle with unknown authors");
  await fresh.projects([], "refused bundle left a project");
  const operator = await operatorProject(fresh);

  await checkReleasedRefuses(ctx, [upgraded.empty, upgraded.rich, operator], empty);

  // The twin holds the authors and the shared project as it was before the source went on.
  await ctx.upgrade(ctx.twin);
  // Resuming the fence of a restored installation removed its token.
  await twin.json(["auth", "token", "generate"], "twin installation token");
  await twin.projects([fixtures.shared], "upgraded twin has other projects");
  const sharedBefore = await twin.exported(fixtures.shared, "twin export");
  check(sharedBefore.manifest.formatVersion === 1 && sharedBefore.snapshot.threads.length === 0, "twin is not from before the shared thread");

  const damaged = await damagedCopies(ctx, rich);
  await twin.refused(["create", damaged.data], "bundle_integrity", "bundle with changed data");
  await twin.refused(["create", damaged.attachment], "bundle_integrity", "bundle with a changed attachment");
  await twin.refused(["create", damaged.format], "bundle_unsupported", "bundle of an unknown format");
  await twin.refused(["create", gone.directory], "project_archived", "archived bundle");
  await twin.projects([fixtures.shared], "refused bundle left a project");

  // A project created from a released bundle, complete, and the same after every replay.
  await twin.transfer(["create", rich.directory], summary(rich), "rich project creation");
  const richCreated = await twin.exported(fixtures.rich, "created project export");
  checkCreated(rich, richCreated);
  await checkTaskState(twin, taskState, CONSENT.twin, "imported task state");
  await twin.refused(["create", rich.directory], "project_exists", "second creation");
  for (const bundle of [rich, upgraded.rich, richCreated]) await twin.transfer(["import", fixtures.rich, bundle.directory], imported(bundle), "replayed import");
  await checkUnchanged(twin, richCreated, "export after replays");
  await checkTaskState(twin, taskState, CONSENT.twin, "task state after replays");
  await twin.transfer(["create", empty.directory], summary(empty), "empty project creation");
  checkCreated(empty, await twin.exported(fixtures.empty, "created empty project export"));
  await twin.transfer(["create", operator.directory], summary(operator), "format 2 project creation");
  checkCreated(operator, await twin.exported(operator.manifest.projectId, "created format 2 project export"));

  // An existing project: a conflict writes nothing, not even the thread it could add; then exactly that thread is added.
  await twin.refused(["import", fixtures.shared, edited.directory], "bundle_record_conflict", "bundle with a diverged record");
  await twin.refused(["import", fixtures.shared, rich.directory], "bundle_project_mismatch", "bundle of another project");
  await checkUnchanged(twin, sharedBefore, "export after refused imports");
  await twin.transfer(["import", fixtures.shared, shared.directory], imported(shared, { ...NOTHING, threads: 1 }), "additive import");
  const sharedAfter = await twin.exported(fixtures.shared, "extended project export");
  checkAdded(sharedBefore, shared, sharedAfter);
  await twin.transfer(["import", fixtures.shared, shared.directory], imported(shared), "repeated additive import");
  await twin.refused(["import", fixtures.shared, edited.directory], "bundle_record_conflict", "diverged bundle after the import");
  await checkUnchanged(twin, sharedAfter, "export after repeated imports");

  // The way back: the source takes the twin's format 2 bundle, holds every record already and stays as it was, format 1.
  await source.transfer(["import", fixtures.rich, richCreated.directory], imported(richCreated), "import back into the source");
  await checkUnchanged(source, upgraded.rich, "source export after the import back");
  await checkTaskState(source, taskState, CONSENT.source, "source task state after the import back");
  // Only a released archival or link writes project history. Restored, that project carries it into a creation.
  await source.json(["projects", "restore", fixtures.gone, "--expected-revision", String(gone.snapshot.project.revision)], "project restoration");
  const restored = await source.exported(fixtures.gone, "restored project export");
  check(isDeepStrictEqual(restored.snapshot.history.slice(0, gone.snapshot.history.length), gone.snapshot.history) && restored.snapshot.history.length === gone.snapshot.history.length + 1, "restoration changed the released history");
  await twin.transfer(["create", restored.directory], summary(restored), "restored project creation");
  checkCreated(restored, await twin.exported(fixtures.gone, "created restored project export"));
  await twin.projects([fixtures.shared, fixtures.rich, fixtures.empty, fixtures.gone, operator.manifest.projectId], "twin holds other projects at the end");
  return { historyMethods: METHODS, historyMethodsNotCovered: METHODS_NOT_COVERED, taskState: taskState ? CONSENT : "not_in_release" };
}

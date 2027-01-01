// The way back from the cutover: a released version refuses the database the candidate upgraded and changes nothing, and
// it runs again in an installation of its own, restored from the backup the candidate took first. A backup of the same
// state by the released version is the control. Only installed CLIs write; every failure is fixed text of this file.
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, checkSame, parse, readBundle } from "./package-archive-compare.mjs";
import { seedArchives } from "./package-archive-seed.mjs";
import { upgrade } from "./package-cutover-upgrade.mjs";

/** The schemas as literals: read from a package, they would only agree with themselves. */
const CANDIDATE_SCHEMA = 64;
const SCHEMAS = new Map([["0.1.1", 28], ["0.2.0", 49]]);
const HASH = /^[0-9a-f]{64}$/;
const TREE_ENTRIES = 1_000;

/**
 * The refusals of 0.1.1 and 0.2.0, word for word from their sources. Both read at most one registry row more than they
 * know, so any newer database is refused by the number of its rows, before its fence. Only `auth fence inspect` of 0.2.0
 * hides that reason: it answers every failed opening with the code of a pending fence.
 */
const SCHEMA_REFUSED = "Unsupported or unrecognized database schema. Use a compatible release or inspect an isolated copy; the source was not migrated.";
const MANIFEST_REFUSED = "Unsupported or invalid backup manifest (types, paths, versions or limits).";
const INSPECTION_REFUSED = JSON.stringify({ code: "security_fence_pending", error: "Security checkpoint publication is unconfirmed; use protected offline auth fence inspect." });
/** 0.2.0 on its own database when the fence does not recognise the installation, as after a copy or a restore. */
export const FENCE_REFUSED = "security_fence_recovery_required: Use protected offline auth fence inspect, then establish or resume with its current preflight. Preserve recovery evidence.";
const CREDENTIAL_REFUSED = JSON.stringify({ code: "invalid_credential", error: "An active knowledge credential is required." });

const digest = data => createHash("sha256").update(data).digest("hex");
const lastLine = text => text.trimEnd().split("\n").at(-1);

/** Whether a command failed with exactly this last line and answered nothing. */
export const refusedWith = line => ({ status, stdout, stderr }) => status === 1 && stdout === "" && lastLine(stderr) === line;

/**
 * What the released version must refuse on a copy of the upgraded database. `destination` is where its backup would go.
 * `newer` is a backup tree of the candidate's schema, or null.
 */
export function releasedRefusals(baseline, destination, newer) {
  const schema = refusedWith(SCHEMA_REFUSED);
  return [
    { args: ["auth", "status"], expected: schema },
    { args: ["identity", "recover-owner"], expected: schema },
    { args: ["backup", "create", destination], expected: schema },
    ...(baseline === "0.2.0" ? [{ args: ["auth", "fence", "inspect"], expected: refusedWith(INSPECTION_REFUSED) }] : []),
    ...(newer === null ? [] : [{ args: ["backup", "restore", newer], expected: refusedWith(MANIFEST_REFUSED) }]),
    { args: ["start"], expected: schema },
  ];
}

/**
 * Every entry of a backup tree: a digest for a file, null for a directory. Links and special files are refused, and so is
 * a root that is a link or lies behind one, before anything is read through it.
 */
export async function treeDigests(root) {
  let direct;
  try { direct = (await lstat(root)).isDirectory() && await realpath(root) === root; } catch { throw new Error("archive: backup tree is unreadable"); }
  check(direct, "backup tree is not a directory at its own path");
  const entries = {};
  let count = 0;
  const walk = async (directory, prefix) => {
    let listed;
    try { listed = await readdir(directory, { withFileTypes: true }); } catch { throw new Error("archive: backup tree is unreadable"); }
    for (const each of listed) {
      check(++count <= TREE_ENTRIES, "backup tree has too many entries");
      check(each.isFile() || each.isDirectory(), "backup tree holds a link or a special file");
      const path = join(directory, each.name), name = `${prefix}${each.name}`;
      if (each.isDirectory()) { entries[name] = null; await walk(path, `${name}/`); continue; }
      try { entries[name] = digest(await readFile(path)); } catch { throw new Error("archive: backup tree is unreadable"); }
    }
  };
  await walk(root, "");
  return entries;
}

/** A backup tree below the private root that holds the expected schema, with the digests of its files. */
export async function readTree(ctx, path, schema) {
  const inside = typeof path === "string" && isAbsolute(path) ? relative(ctx.root, path) : "";
  check(inside && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside), "backup tree is outside the private root");
  const files = await treeDigests(path);
  let text;
  try { text = await readFile(join(path, "manifest.json"), "utf8"); } catch { throw new Error("archive: backup manifest is unreadable"); }
  const manifest = parse(text, "backup manifest is unreadable");
  check(manifest?.formatVersion === 1 && manifest.database?.schemaVersion === schema, "backup tree has another format or schema");
  check(files["state.sqlite3"] === manifest.database.sha256 && Array.isArray(manifest.attachments), "backup tree does not match its manifest");
  return { path, files, attachments: manifest.attachments };
}

/** Every table by row count and digest, and the catalogue. Values stay in here. */
export function databaseContents(db) {
  const catalogue = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
  const tables = {};
  for (const { type, name } of catalogue) {
    if (type !== "table") continue;
    const rows = db.prepare(`SELECT * FROM "${name.replaceAll("\"", "\"\"")}"`).raw().all().map(row => JSON.stringify(row)).sort();
    tables[name] = { rows: rows.length, sha256: digest(JSON.stringify(rows)) };
  }
  return { catalogue: digest(JSON.stringify(catalogue)), tables };
}
const count = (db, source, ...values) => db.prepare(`SELECT count(*) AS n FROM ${source}`).get(...values).n;
const authority = db => ({
  credentials: count(db, "principal_credentials"),
  active: count(db, "principal_credentials WHERE status <> 'revoked' OR revoked_at IS NULL"),
  grants: count(db, "knowledge_project_grants"),
  activeGrants: count(db, "knowledge_project_grants WHERE revoked_at IS NULL"),
});
const laterRecords = ({ threadId, laterProject }) => db => ({
  threads: count(db, "knowledge_threads WHERE id = ?", threadId), projects: count(db, "knowledge_projects WHERE id = ?", laterProject),
});

/** One installed CLI on one instance. `problem` is always a literal of this file. */
export function client(ctx, pkg, instance) {
  const json = async (args, problem, env) => {
    const { status, stdout } = await ctx.run(pkg, instance, args, env);
    check(status === 0, `${problem} failed`);
    return parse(stdout, `${problem} returned no JSON`);
  };
  const knowledge = (operation, input, token) => ctx.run(pkg, instance, ["knowledge", operation, "--json", JSON.stringify(input)], { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: token });
  return {
    json,
    /** The next four need the released controller running on this instance. */
    async reads(token, record, problem) {
      const { status, stdout } = await knowledge("thread", record, token);
      check(status === 0 && parse(stdout, problem)?.id === record.threadId, problem);
    },
    async refuses(token, record, problem) {
      check(refusedWith(CREDENTIAL_REFUSED)(await knowledge("thread", record, token)), problem);
    },
    async lacks(token, record, problem) {
      const { status, stdout, stderr } = await knowledge("thread", record, token);
      check(status === 1 && stdout === "" && parse(lastLine(stderr), problem)?.code === "not_found", problem);
    },
    async writes(token, projectId, problem) {
      const { status, stdout } = await knowledge("create_thread", { projectId, title: "Po powrocie", body: "nowy zapis", idempotencyKey: randomUUID() }, token);
      check(status === 0, problem);
      const answer = parse(stdout, problem);
      check(typeof answer?.value?.id === "string" && answer.replayed === false, problem);
      return { projectId, threadId: answer.value.id };
    },
  };
}
const secret = (value, problem) => { check(typeof value === "string" && value.length > 0, problem); return value; };

const ownerSession = (answer, name) => ({ id: secret(answer?.credential?.id, `${name} returned no credential`), token: secret(answer?.token, `${name} returned no session`) });

/**
 * The seed's way to the released CLI, which keeps the answer to the one owner bootstrap of `source`. The seed does not
 * hand that session out, and no later owner recovery ends it. Answers pass through unchanged.
 */
export function captureBootstrap(run, source) {
  const answers = [];
  return {
    async legacy(instance, args, env) {
      const result = await run(instance, args, env);
      if (instance === source && args[0] === "identity" && args[1] === "bootstrap-owner" && result.status === 0) answers.push(result.stdout);
      return result;
    },
    session() {
      check(answers.length === 1, "seed did not bootstrap exactly one owner session");
      return ownerSession(parse(answers[0], "owner bootstrap returned no JSON"), "owner bootstrap");
    },
  };
}

/** The tokens the released installation accepts before the upgrade. `owners` are its bootstrap and its recovery session. */
const seededTokens = ({ installation, owners, agent }) => [installation, ...owners.map(({ token }) => token), agent];
/** The tokens a returned installation must refuse: all of those, and the one issued after the upgrade. */
export const endedTokens = (seeded, later) => [...seededTokens(seeded), later.installation];

/** Fills `source` with the released version, and gives it the credentials whose later fate the case follows. */
async function seed(ctx, baseline, source) {
  const twin = await ctx.instance("twin"), bootstrap = captureBootstrap((instance, args, env) => ctx.run(baseline, instance, args, env), source);
  const fixtures = await seedArchives(Object.freeze({ root: ctx.root, version: baseline, source, twin,
    legacy: bootstrap.legacy,
    serveLegacy: (instance, action) => ctx.serve(baseline, instance, [], action) }));
  // The bundles the release exported from the final state of each project.
  const bundles = [await readBundle(fixtures.bRich), await readBundle(fixtures.bEmpty), await readBundle(fixtures.bGone), await readBundle(fixtures.bEdited)];
  const [rich] = bundles, thread = rich.snapshot.threads[0]?.id;
  check(typeof thread === "string" && rich.objects.size > 0, "seeded project lacks a thread or an attachment");

  const old = client(ctx, baseline, source);
  // A recovery adds a session and leaves the bootstrap session active, so the case follows both.
  const first = bootstrap.session(), recovered = ownerSession(await old.json(["identity", "recover-owner"], "owner recovery"), "owner recovery");
  check(first.id !== recovered.id && first.token !== recovered.token, "owner recovery returned the bootstrap session");
  const env = { WORKTREE_CONTROL_OWNER_TOKEN: recovered.token };
  const { principals } = await old.json(["identity", "list-agents"], "agent list", env);
  check(Array.isArray(principals) && principals.length === 1, "seeded installation does not hold one agent");
  const agentId = secret(principals[0]?.id, "agent list names no agent");
  const issued = await old.json(["identity", "issue-agent-token", "--principal-id", agentId, "--label", "return"], "agent token", env);
  const installation = secret((await old.json(["auth", "token", "rotate"], "installation token rotation")).token, "rotation returned no installation token");
  return { bundles, thread: { projectId: rich.manifest.projectId, threadId: thread }, agentId, owners: [first, recovered], agent: secret(issued.token, "agent token was not returned"), installation };
}

/** What the installation goes on to do with the candidate: one record, one project, and a new installation token. */
async function goOn(ctx, source, seeded) {
  const candidate = client(ctx, "candidate", source);
  const threadId = await ctx.serve("candidate", source, [], async () => {
    const { thread } = await candidate.json(["knowledge", "create_thread", "--json", JSON.stringify({ projectId: seeded.thread.projectId, title: "Po aktualizacji", body: "tylko u kandydata" })], "later record");
    return secret(thread?.id, "later record was not returned");
  });
  const { project } = await candidate.json(["projects", "create", "--name", "Po aktualizacji"], "later project");
  const laterProject = secret(project?.projectId, "later project was not returned");
  const { token } = await candidate.json(["auth", "token", "rotate"], "later token rotation");
  check(secret(token, "later rotation returned no token") !== seeded.installation, "later rotation kept the token");
  return { threadId, laterProject, installation: token };
}

/** A restored 0.2.0 installation is fenced. Only its own protected resume opens it, and that ends every old credential. */
export async function resumeFence(ctx, baseline, instance, old) {
  check(refusedWith(FENCE_REFUSED)(await ctx.run(baseline, instance, ["auth", "status"])), "restored installation was not fenced");
  const fence = await old.json(["auth", "fence", "inspect"], "restored fence inspection");
  check(fence.code === "security_fence_recovery_required" && fence.trusted === false && fence.establishmentAllowed === false
    && fence.schemaVersion === SCHEMAS.get(baseline) && HASH.test(fence.preflight), "restored fence is not in its expected state");
  const resumed = await old.json(["auth", "fence", "resume", "--expect", fence.preflight, "--mode", "token"], "restored fence resume");
  check(resumed.code === "security_fence_current" && resumed.trusted === true && resumed.changed === true && resumed.quarantined === true
    && resumed.schemaVersion === SCHEMAS.get(baseline), "restored fence was not resumed");
  const held = await ctx.read(instance, authority);
  check(held.credentials > 0 && held.grants > 0 && held.active === 0 && held.activeGrants === 0, "resume left an old credential or grant");
  return secret((await old.json(["auth", "token", "generate"], "returned installation token")).token, "returned installation has no token");
}

/**
 * 0.1.1 has no fence: the copy brings back every credential of its backup, also those the upgraded installation has
 * ended since. That is proven here as the documented consequence, and so are the operator's own revocations after it.
 */
export async function revokeRestored(ctx, baseline, instance, seeded, later) {
  const old = client(ctx, baseline, instance);
  await ctx.serve(baseline, instance, [], async () => {
    for (const token of seededTokens(seeded)) await old.reads(token, seeded.thread, "restored credential does not work as the backup holds it");
    await old.refuses(later.installation, seeded.thread, "restored installation accepts the later token");
  });
  const token = secret((await old.json(["auth", "token", "rotate"], "returned token rotation")).token, "returned installation has no token");
  const env = { WORKTREE_CONTROL_OWNER_TOKEN: token };
  const { credentials } = await old.json(["identity", "list-agent-tokens", "--principal-id", seeded.agentId], "restored agent tokens", env);
  check(Array.isArray(credentials), "restored agent tokens were not listed");
  const stale = credentials.filter(each => each?.status === "active").map(each => secret(each.id, "restored agent token has no ID"));
  check(stale.length > 0, "restored installation holds no active agent token");
  for (const id of [...stale, ...seeded.owners.map(owner => owner.id)]) {
    check((await old.json(["identity", "revoke-token", "--credential-id", id], "restored credential revocation", env)).revoked === true, "restored credential was not revoked");
  }
  // Of every kind, so also a session that this case does not know. The installation token is not among these records.
  const held = await ctx.read(instance, authority);
  check(held.credentials > 0 && held.active === 0, "revocation left an active credential");
  return token;
}

/**
 * The released version in a new installation from one backup tree: every table as before the upgrade, its projects and
 * files unchanged, nothing from after the backup, no old credential, and two orderly starts with a write between them.
 */
async function returnFrom(ctx, baseline, name, tree, { before, seeded, later }) {
  const instance = await ctx.instance(name), old = client(ctx, baseline, instance), started = performance.now();
  const restored = await ctx.run(baseline, instance, ["backup", "restore", tree.path]);
  check(restored.status === 0 && restored.stdout.trim() === "Backup restored.", "released version did not restore the backup");
  const restoreMs = Math.round(performance.now() - started);
  check(isDeepStrictEqual(await ctx.read(instance, databaseContents), before), "restored database differs from the one before the upgrade");

  const token = baseline === "0.2.0" ? await resumeFence(ctx, baseline, instance, old) : await revokeRestored(ctx, baseline, instance, seeded, later);

  const exports = join(ctx.root, "return", name);
  await mkdir(exports, { mode: 0o700 });
  for (const [index, bundle] of seeded.bundles.entries()) {
    const directory = join(exports, String(index));
    await old.json(["backup", "export-project", bundle.manifest.projectId, directory], "returned project export", { WORKTREE_CONTROL_OWNER_TOKEN: token });
    const after = await readBundle(directory);
    checkSame(bundle, after, "returned project differs from the one before the upgrade");
    // The release's export is canonical, so the same version writes the same bytes again.
    check(after.manifest.data.sha256 === bundle.manifest.data.sha256 && after.manifest.schemaVersion === SCHEMAS.get(baseline), "returned project export has other bytes");
  }

  const written = await ctx.serve(baseline, instance, [], async () => {
    for (const ended of endedTokens(seeded, later)) await old.refuses(ended, seeded.thread, "returned installation accepts an ended credential");
    await old.reads(token, seeded.thread, "returned installation lacks an earlier record");
    await old.lacks(token, { projectId: seeded.thread.projectId, threadId: later.threadId }, "returned installation answers for a later record");
    return old.writes(token, seeded.thread.projectId, "returned installation does not write");
  });
  await ctx.serve(baseline, instance, [], () => old.reads(token, written, "returned installation lost its new record"));
  check(isDeepStrictEqual(await ctx.read(instance, laterRecords(later)), { threads: 0, projects: 0 }), "returned database holds a later record");
  return restoreMs;
}

/** The released binary still works on its own copy from before the upgrade: the refusals come from the database. */
async function checkOldCopy(ctx, baseline, copy, seeded) {
  const old = client(ctx, baseline, copy);
  if (baseline === "0.1.1") {
    check((await old.json(["auth", "status"], "earlier copy status")).mode === "token", "earlier copy has another mode");
    await ctx.serve(baseline, copy, [], () => old.reads(seeded.agent, seeded.thread, "earlier copy lacks its record"));
    return;
  }
  // 0.2.0 binds its fence to the file, so a copy is fenced. It names the fence here, and the schema on the upgraded one.
  const fence = await old.json(["auth", "fence", "inspect"], "earlier copy inspection");
  check(fence.code === "security_fence_recovery_required" && fence.schemaVersion === SCHEMAS.get(baseline), "earlier copy is not recognised");
  check(refusedWith(FENCE_REFUSED)(await ctx.run(baseline, copy, ["auth", "status"])), "earlier copy was refused for another reason");
}

/** Returns what the run covered: counters, booleans, timings and schema numbers only. */
export async function checkReturn(ctx, baseline) {
  const schema = SCHEMAS.get(baseline);
  check(schema !== undefined, "unsupported return baseline");
  const area = join(ctx.root, "return"), refusedArea = join(area, "refused");
  await mkdir(area, { mode: 0o700 });
  await mkdir(refusedArea, { mode: 0o700 });

  const source = await ctx.instance("source"), old = client(ctx, baseline, source);
  const seeded = await seed(ctx, baseline, source);
  await ctx.serve(baseline, source, [], async () => {
    for (const token of seededTokens(seeded)) await old.reads(token, seeded.thread, "seeded credential does not work");
  });
  const control = join(area, "control");
  await old.json(["backup", "create", control], "control backup");
  const controlTree = await readTree(ctx, control, schema);
  const before = await ctx.read(source, databaseContents), earlier = await ctx.clone(source, "earlier");

  const { backup, establishmentBackup, applyMs } = await upgrade(ctx, source, schema);
  // From 0.1.1 the backup before the establishment is the way back. The one before the upgrade already has the new schema.
  const pre = baseline === "0.1.1" ? establishmentBackup : backup;
  const tree = await readTree(ctx, pre, schema);
  check(basename(pre).startsWith(baseline === "0.1.1" ? "pre-establishment-v28-" : "pre-upgrade-v49-"), "candidate backup has another origin");
  check(tree.attachments.length > 0 && isDeepStrictEqual(tree.attachments, controlTree.attachments), "candidate backup holds other attachments than the control");
  const newer = baseline === "0.1.1" ? await readTree(ctx, backup, CANDIDATE_SCHEMA) : null;

  const later = await goOn(ctx, source, seeded);
  check(isDeepStrictEqual(await ctx.read(source, laterRecords(later)), { threads: 1, projects: 1 }), "upgraded database lacks a later record");
  const ended = await ctx.read(source, authority);
  check(ended.credentials > 0 && ended.active === 0 && ended.activeGrants === 0, "upgrade left an old credential or grant");
  // The one property by which the released versions refuse it: more registry rows than they know, under the same marks.
  const registry = await ctx.read(source, db => ({ rows: count(db, "schema_migrations"), marks: [db.pragma("application_id", { simple: true }), db.pragma("user_version", { simple: true })] }));
  check(isDeepStrictEqual(registry, { rows: CANDIDATE_SCHEMA, marks: [0, 0] }), "upgraded database has another registry");
  const upgraded = await ctx.files(source);

  const refused = await ctx.clone(source, "refused"), refusals = releasedRefusals(baseline, join(refusedArea, "copy"), newer?.path ?? null);
  for (const { args, expected } of refusals) await ctx.refusalProbe(baseline, refused, args, expected);
  check((await readdir(refusedArea)).length === 0, "refused backup left files");
  await checkOldCopy(ctx, baseline, earlier, seeded);

  const state = { before, seeded, later };
  const controlRestoreMs = await returnFrom(ctx, baseline, "back-control", controlTree, state);
  const restoreMs = await returnFrom(ctx, baseline, "back", tree, state);

  for (const each of [controlTree, tree, ...(newer ? [newer] : [])]) check(isDeepStrictEqual(await treeDigests(each.path), each.files), "a restore changed its backup");
  check(isDeepStrictEqual(await ctx.files(source), upgraded), "the way back changed the upgraded installation");
  return {
    baseline, sourceSchema: schema, upgradedSchema: CANDIDATE_SCHEMA, refusals: refusals.length, newerBackupRefused: newer !== null,
    returns: 2, tables: Object.keys(before.tables).length, projects: seeded.bundles.length, attachments: tree.attachments.length,
    laterRecordsLost: 2, credentialsRefused: endedTokens(seeded, later).length, fenceResumed: baseline === "0.2.0", restoredCredentialsWorkedUntilRevoked: baseline === "0.1.1",
    applyMs, restoreMs, controlRestoreMs,
  };
}

// One synthetic 0.2.0 installation with a project ID the candidate refuses, written by the installed release alone. The
// release generates every ID itself, so this one enters the way a real one does: through an imported project export,
// whose ID was edited before. Only that input is edited. Two export schedules are recorded and none ever runs.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, parse, readBundle, RECORDS } from "./package-archive-compare.mjs";
import { client } from "./package-cutover-seed.mjs";

const BASELINE = "0.2.0", SCHEMA = 49;
const GRANTS = "knowledge:read,knowledge:write,knowledge:export,attachments:read,attachments:write";
const OWNER_GRANTS = `${GRANTS},knowledge:approve,knowledge:import`;
/**
 * The schedule policy of 0.2.0 names a project by letters, digits, underscores and dashes only, and the candidate wants
 * a letter or a digit first. So only an ID like this one is scheduled there and refused here. A leading dash would be
 * read as an option.
 */
const LEGACY_ID = "_synthetic-legacy-project";
const SCOPE = "knowledge-discussions", TARGET = "synthetic", LEDGER = "user-schedules.json";
/** The longest interval the release accepts. The first run would be due after it, long after this case has ended. */
const INTERVAL_SECONDS = 30 * 86_400, DAY_MS = 86_400_000;
const GENERATION = /^[0-9a-f]{32}$/;
/** Real bytes, among them every byte value, so no text decoding on the way can go unnoticed. */
const OBJECTS = Object.freeze({
  thread: Buffer.from(Array.from({ length: 1024 }, (_, index) => index % 256)),
  task: Buffer.from([0, 255, 13, 10]),
});
const digest = data => createHash("sha256").update(data).digest("hex");
const text = (value, problem) => { check(typeof value === "string" && value !== "", problem); return value; };

/** The released CLI. The owner session and the agent token travel in the environment only. `step` is always a literal. */
function released(ctx, instance) {
  const run = async (step, args, env = {}) => {
    const { status, stdout } = await ctx.run(BASELINE, instance, args, env);
    check(status === 0, `repair seed ${step} failed`);
    return stdout;
  };
  const json = async (step, args, env) => parse(await run(step, args, env), `repair seed ${step} returned no JSON`);
  /** A content write. Its value is the record, or for a task derived from a thread, that task. */
  const write = async (step, operation, input, token) => {
    const answer = await json(step, ["knowledge", operation, "--json", JSON.stringify({ ...input, idempotencyKey: randomUUID() })], { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: token });
    const record = answer?.value?.task ?? answer?.value;
    check(typeof record?.id === "string" && answer.replayed === false, `repair seed ${step} was not stored`);
    return record;
  };
  return { run, json, write };
}

/**
 * Writes the export of an empty project again, as a project with the given ID and name, into the new `directory`. An
 * empty project of 0.2.0 has no record and no history, so its ID stands in two places only.
 */
export async function writeEditedDonor({ manifest, snapshot, objects }, directory, { id, name }) {
  check(manifest.formatVersion === 1 && manifest.schemaVersion === SCHEMA && snapshot.project.status === "active", "repair seed donor has another format or state");
  check([...RECORDS, "history", "requiredPrincipals"].every(key => snapshot[key]?.length === 0) && objects.size === 0, "repair seed donor is not empty");
  const data = Buffer.from(JSON.stringify({ ...snapshot, project: { ...snapshot.project, id, name } }));
  const edited = { ...manifest, projectId: id, data: { ...manifest.data, size: data.length, sha256: digest(data) } };
  try {
    await mkdir(directory, { mode: 0o700 });
    await writeFile(join(directory, "project.json"), data, { mode: 0o600, flag: "wx" });
    await writeFile(join(directory, "manifest.json"), JSON.stringify(edited, null, 2), { mode: 0o600, flag: "wx" });
  } catch { throw new Error("archive: repair seed donor could not be written"); }
}

async function exportProject(cli, projectId, directory, env) {
  const manifest = await cli.json("project export", ["backup", "export-project", projectId, directory], env);
  const bundle = await readBundle(directory);
  check(manifest?.projectId === projectId && bundle.manifest.projectId === projectId && bundle.manifest.formatVersion === 1
    && bundle.manifest.applicationVersion === BASELINE && bundle.manifest.schemaVersion === SCHEMA, "repair seed export is another project or format");
  return bundle;
}

/** A thread, a task derived from it, their relation, and one attachment with real bytes on each of the two. */
async function writeRecords(cli, projectId, token) {
  const thread = await cli.write("thread", "create_thread", { projectId, title: "W\u0105tek", body: "przed napraw\u0105 \u{1f469}\u200d\u{1f467}" }, token);
  const task = await cli.write("task", "task_from_thread", { projectId, threadId: thread.id, title: "Zadanie", description: "z w\u0105tku" }, token);
  for (const [recordKind, recordId, filename] of [["thread", thread.id, "za\u017c\u00f3\u0142\u0107.bin"], ["task", task.id, "\u8cc7\u6599.bin"]]) {
    const data = OBJECTS[recordKind];
    await cli.write("attachment", "create_attachment", { projectId, recordKind, recordId, filename, mediaType: "application/octet-stream",
      dataBase64: data.toString("base64"), sha256: digest(data) }, token);
  }
}

/** The settings of the two schedules: A is on, on the refused ID. B is off, on the valid one. */
const configurations = (oldId, validId) => [
  { projectId: oldId, scope: SCOPE, targetId: TARGET, enabled: true, intervalSeconds: INTERVAL_SECONDS, retainCount: 3, retainDays: 14 },
  { projectId: validId, scope: SCOPE, targetId: TARGET, enabled: false, intervalSeconds: INTERVAL_SECONDS / 2, retainCount: 5, retainDays: 21 },
];

/** Saves both schedules as the owner and returns the overview the release then gives, unchanged. */
async function saveSchedules(api, ownerId, oldId, validId) {
  const overview = () => api("schedule overview", "GET", "/api/user-backups", 200);
  const { mutationGeneration, schedules } = await overview() ?? {};
  check(GENERATION.test(mutationGeneration) && schedules?.length === 0, "repair seed starts with another schedule ledger");
  const wanted = configurations(oldId, validId).map(configuration => ({ id: randomUUID(), configuration }));
  for (const { id, configuration } of wanted) {
    const saved = await api("schedule save", "POST", "/api/user-backups", 200, { action: "save", id, version: 0,
      idempotencyKey: `usm1:${mutationGeneration}:${id}:0:${randomUUID().replaceAll("-", "")}`, configuration });
    check(saved?.id === id && saved.version === 1, "repair seed schedule was not saved");
  }
  const final = await overview(), nextAt = final?.schedules?.[0]?.nextAt;
  check(isDeepStrictEqual(final?.schedules, wanted.map(({ id, configuration }, index) => ({ ...configuration, id, ownerId, version: 1,
    nextAt: index === 0 ? nextAt : null, reason: index === 0 ? null : "disabled", lastResult: null, retention: "idle" }))), "repair seed schedules differ from the saved ones");
  check(typeof nextAt === "string" && Date.parse(nextAt) > Date.now() + 29 * DAY_MS, "repair seed schedule could run during the case");
  check(final.mutationGeneration === mutationGeneration && isDeepStrictEqual(final.artifacts, []), "repair seed has an export run");
  return final;
}

/** What the stopped installation recorded: the two schedules, one receipt each, no run, and nothing in the target. */
async function checkNothingRan(ctx, source, target, overview) {
  const bytes = await ctx.readLedger(source, LEDGER);
  check(bytes !== null, "repair seed left no schedule ledger");
  const payload = parse(bytes.toString("utf8"), "repair seed schedule ledger is unreadable")?.payload;
  const ids = overview.schedules.map(({ id }) => id);
  check(payload?.format === 2 && payload.mutationGeneration === overview.mutationGeneration
    && isDeepStrictEqual(payload.schedules?.map(each => each.id), ids) && isDeepStrictEqual(payload.mutations?.map(each => each.response?.id), ids)
    && isDeepStrictEqual(payload.executions, []), "repair seed schedule ledger holds other records");
  let written;
  try { written = await readdir(target); } catch { throw new Error("archive: repair seed export target is unreadable"); }
  check(written.length === 0, "repair seed exported to its target");
}

/**
 * Fills the new `source` with the installed 0.2.0 and leaves it stopped: an owner and an agent with credentials and
 * grants, a valid project, a project under an ID the candidate refuses, with records and two attachments, and two
 * schedules without a run. Returns both IDs, the released export of the refused project, and the schedule overview.
 */
export async function seedRepair(ctx, source) {
  const area = join(ctx.root, "repair-seed"), target = join(source.home, "exports");
  try { for (const each of [area, target]) await mkdir(each, { mode: 0o700 }); } catch { throw new Error("archive: repair seed directory could not be created"); }
  const cli = released(ctx, source);
  const session = await cli.json("owner bootstrap", ["identity", "bootstrap-owner"]);
  const ownerToken = text(session?.token, "repair seed has no owner session"), ownerId = text(session.principalId, "repair seed has no owner");
  const owner = { WORKTREE_CONTROL_OWNER_TOKEN: ownerToken };
  const agentId = text((await cli.json("agent creation", ["identity", "create-agent"], owner))?.principal?.id, "repair seed has no agent");
  const agentToken = text((await cli.json("agent token", ["identity", "issue-agent-token", "--principal-id", agentId, "--label", "repair"], owner))?.token, "repair seed has no agent token");
  // The service start refuses to issue a first token, so the installation gets one while it is stopped.
  text((await cli.json("installation token", ["auth", "token", "generate"]))?.token, "repair seed has no installation token");
  const grant = async projectId => {
    for (const [principal, permissions] of [[agentId, GRANTS], [ownerId, OWNER_GRANTS]]) {
      await cli.run("project grant", ["identity", "grant-knowledge", "--principal-id", principal, "--project-id", projectId, "--permissions", permissions], owner);
    }
  };

  const validId = text((await cli.json("project creation", ["identity", "create-knowledge-project", "--name", "Synthetic valid"], owner))?.project?.id, "repair seed has no valid project");
  await grant(validId);
  // The valid project is still empty, so its export is the donor of the other one.
  const donor = await exportProject(cli, validId, join(area, "donor"), owner), edited = join(area, "edited");
  await writeEditedDonor(donor, edited, { id: LEGACY_ID, name: "Synthetic legacy" });
  check((await readBundle(edited)).manifest.projectId === LEGACY_ID, "repair seed donor kept its ID");
  check((await cli.json("project import", ["backup", "import-project", edited], owner))?.projectId === LEGACY_ID, "repair seed imported another project");
  await grant(LEGACY_ID);

  const policy = ["--user-backup-enabled", "--user-backup-scopes", SCOPE, "--user-backup-projects", `${LEGACY_ID},${validId}`, "--user-backup-target", `${TARGET}=${target}`];
  const overview = await ctx.serve(BASELINE, source, policy, async ({ url }) => {
    await writeRecords(cli, LEGACY_ID, agentToken);
    return saveSchedules(client(url, ownerToken), ownerId, LEGACY_ID, validId);
  });
  await checkNothingRan(ctx, source, target, overview);

  const bundle = await exportProject(cli, LEGACY_ID, join(area, "legacy"), owner), { snapshot, objects } = bundle;
  check(["threads", "tasks", "relations"].every(key => snapshot[key].length === 1) && snapshot.attachments.length === 2
    && isDeepStrictEqual(new Set(objects.keys()), new Set(Object.values(OBJECTS).map(digest))), "repair seed export lacks a record or an attachment");
  return { oldId: LEGACY_ID, validId, bundle, overview };
}

/**
 * Checks the overview a returned 0.2.0 gives its recovered owner against `expected`, the overview of the seed: the same
 * schedules in their order, under the same mutation generation, each stopped because its credential and its restore
 * generation are not the current ones. With `expected` null, the installation must have no schedule at all.
 */
export function checkReturnedSchedules(overview, expected) {
  check(GENERATION.test(overview?.mutationGeneration) && Array.isArray(overview.schedules) && Array.isArray(overview.artifacts), "returned schedule overview is unreadable");
  check(overview.artifacts.length === 0 && overview.schedules.every(each => each?.lastResult === null), "returned installation has an export run");
  if (expected === null) {
    check(overview.schedules.length === 0, "returned installation has a schedule");
    return;
  }
  check(expected?.schedules?.length === 2, "seeded schedule overview is unreadable");
  check(overview.mutationGeneration === expected.mutationGeneration, "returned schedules have another mutation generation");
  check(overview.schedules.every(({ reason }) => reason === "forbidden"), "returned schedule is not refused as forbidden");
  check(isDeepStrictEqual(overview.schedules, expected.schedules.map(each => ({ ...each, reason: "forbidden" }))), "returned schedules differ from the seeded ones");
}

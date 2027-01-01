// One synthetic 0.2.0 installation with a provisioned remote worker, written by the installed release alone. The broker
// creates the worker and gets its token. The worker installation imports the broker's worker identity and gets none.
// Nothing here listens for a worker or assigns work. Every failure is fixed text and never holds an identifier, a path,
// a credential or an answer.
import { constants } from "node:fs";
import { mkdtemp, open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { check, parse } from "./package-archive-compare.mjs";
import { client, createRepository, released } from "./package-cutover-seed.mjs";

const BASELINE = "0.2.0";
/** Only configured, as in the other seeds. The registration has no server at all. */
const PROJECT_PORT = 21_874;
const WORKER = Object.freeze({ id: "cutover-worker", name: "Cutover worker" });
const REMOTE = Object.freeze({ id: "cutover-remote", name: "Cutover remote", sourceRemote: "origin" });
const PRESETS = Object.freeze(["node:test"]);
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", ID = new RegExp(`^${UUID}$`);
/** The two kinds of credential the release issues here. The first group is the stored identifier. */
const IDENTITY = new RegExp(`^wts_(${UUID})_[0-9a-f]{64}$`), INSTALLATION = new RegExp(`^wsi_(${UUID})_[0-9a-f]{64}$`);
/** A token file holds one identity credential and a line feed. */
const TOKEN_BYTES = 4 + 36 + 1 + 64 + 1;
/** Far more than the one line of four identifiers that the release prints. */
const ANSWER_CHARACTERS = 1_024;

const matching = (value, shape, problem) => { check(typeof value === "string" && shape.test(value), problem); return value; };

/** The worker token from the file the release wrote: private, of the exact size and shape. Every check is of the opened file. */
async function readToken(path) {
  let stat, text = "";
  try {
    // A link is refused, and a pipe does not block the opening.
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      stat = await handle.stat();
      if (stat.isFile() && stat.size === TOKEN_BYTES) {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(TOKEN_BYTES + 1), 0, TOKEN_BYTES + 1, 0);
        text = buffer.toString("latin1", 0, bytesRead);
      }
    } finally { await handle.close(); }
  } catch { throw new Error("archive: worker seed token file is unreadable"); }
  check(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600, "worker seed token file is not private");
  check(text.length === TOKEN_BYTES && text.endsWith("\n"), "worker seed token file has another size");
  return matching(text.slice(0, -1), IDENTITY, "worker seed token file holds no worker token");
}

/**
 * Fills the new `instance` with the installed 0.2.0 and leaves it stopped in token mode, with an owner, one registration
 * without a server and the provisioned worker. Without `importedPrincipalId` it is the broker, whose owner may submit work
 * and whose worker has a token. With the broker's `workerPrincipalId` it is the worker's own installation, without callers,
 * and its `workerToken` and `credentialId` are null. The provision file stays in a private directory of `ctx.root` outside
 * the instances, beside the broker's token file. The returned tokens are secrets of this installation. Unit tests alone
 * replace `repository`.
 */
export async function seedWorker(ctx, instance, importedPrincipalId = null, { repository = createRepository } = {}) {
  const imported = importedPrincipalId !== null;
  if (imported) matching(importedPrincipalId, ID, "worker seed has an unusable imported worker");
  const cli = released(ctx, BASELINE, instance);
  const session = await cli.json("worker owner bootstrap", ["identity", "bootstrap-owner"]);
  const ownerToken = matching(session?.token, IDENTITY, "worker seed has no owner session");
  const ownerId = matching(session.principalId, ID, "worker seed has no owner");
  // The service start refuses to issue a first token, so the installation gets one while it is stopped.
  const installationToken = matching((await cli.json("worker installation token", ["auth", "token", "generate"]))?.token, INSTALLATION, "worker seed has no installation token");

  const directory = await repository(instance.home, "worker");
  const registrationId = await ctx.serve(BASELINE, instance, [], async ({ url }) => {
    const answer = await client(url, installationToken)("worker registration", "POST", "/api/projects", 201,
      { name: "synthetic-worker", repositoryPath: directory, port: PROJECT_PORT, launchPreset: "none" });
    check(answer?.project?.launchPreset === "none", "worker seed registration has a server");
    return matching(answer.project.id, ID, "worker seed has no registration");
  });

  let provisionFile, workerTokenFile;
  try {
    const area = await mkdtemp(join(ctx.root, "worker-seed-"));
    provisionFile = join(area, "provision.json");
    workerTokenFile = join(area, "worker-token");
    await writeFile(provisionFile, JSON.stringify({
      project: REMOTE, worker: imported ? { ...WORKER, principalId: importedPrincipalId } : WORKER,
      localProjectId: registrationId, presetIds: PRESETS, callerPrincipalIds: imported ? [] : [ownerId],
      ...(imported ? {} : { workerTokenFile }),
    }), { mode: 0o600, flag: "wx" });
  } catch { throw new Error("archive: worker seed provision file could not be written"); }

  // The release takes its controller lock for this, so the controller above has to be stopped. Both streams are looked at.
  const { status, stdout, stderr } = await ctx.run(BASELINE, instance, ["remote-verification", "provision", "--file", provisionFile], { WORKTREE_CONTROL_OWNER_TOKEN: ownerToken });
  check(status === 0, "worker seed provisioning failed");
  check(stdout.length <= ANSWER_CHARACTERS, "worker seed provisioning answered too much");
  const answer = parse(stdout, "worker seed provisioning returned no JSON");
  const workerPrincipalId = matching(answer?.workerPrincipalId, ID, "worker seed has no worker");
  check(workerPrincipalId !== ownerId && (!imported || workerPrincipalId === importedPrincipalId), "worker seed provisioned another worker");
  const workerToken = imported ? null : await readToken(workerTokenFile), credentialId = imported ? null : IDENTITY.exec(workerToken)[1];
  // The same bytes again, so the answer holds nothing else. The token is in its file alone.
  check(stdout === `${JSON.stringify({ projectId: REMOTE.id, workerId: WORKER.id, workerPrincipalId, credentialId })}\n`, "worker seed provisioning answered differently");
  check([ownerToken, installationToken, workerToken].every(token => token === null || !stderr.includes(token)), "worker seed provisioning printed a credential");

  return { workerId: WORKER.id, workerName: WORKER.name, workerPrincipalId, remoteId: REMOTE.id, registrationId, ownerId, ownerToken, installationToken, workerToken, credentialId, provisionFile };
}

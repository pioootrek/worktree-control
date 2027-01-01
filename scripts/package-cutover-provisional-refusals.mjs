// What the last provisional build and the candidate refuse of each other at schema 64. Their registries differ in the
// checksum of step 50 alone. The candidate names that history, and the provisional build, which has no code for it, fails as
// it does for any other schema. Each command is probed on one clone, and every failure is fixed text of this file.
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check } from "./package-archive-compare.mjs";
import { refusedWith } from "./package-cutover-return.mjs";

/** Who is probed on a clone of which source. The provisional build wrote the first two, the candidate the last. */
const PROBED = new Map([["fresh", "candidate"], ["upgraded", "candidate"], ["frozen", "provisional"]]);
/** A hash of the right form. No plan is read before the refusal, so none has to match. */
const HASH = "0".repeat(64);
/** A mapping the candidate accepts as written: it reads this file before it opens the database. */
const MAPPING = JSON.stringify({ format: 1, projects: [{ from: "_synthetic-old", to: "synthetic-new" }] });

/** The candidate's one answer to this history, word for word from its sources. It names no state, commit or detail. */
const HISTORY_REFUSED = JSON.stringify({
  code: "upgrade_history_unrecognized",
  error: "upgrade_history_unrecognized: Unsupported or unrecognized database schema (migration checksum or name): the migration history recorded in the database is not one this release recognizes, so it neither opens nor upgrades it. "
    + "The database was not changed, and running the command again gives the same refusal. "
    + "Keep the database, its witness and backups; use a compatible release, restore a backup that this release verifies, if one exists, or have the database reviewed before anything else is run on it. Next step: none.",
  nextStep: "none",
});
/** An offline backup gives only the codes of the backups, so it hides the reason. It fails before its commit point. */
const BACKUP_REFUSED = JSON.stringify({ error: { category: "unavailable", status: 503, reason: "backup_failed", retry: "none", effect: "not_started" } });

/** The same mismatch in the provisional build, which throws a plain error: the upgrade and the fence each give their general failure. */
const PROVISIONAL_UPGRADE_REFUSED = JSON.stringify({
  code: "upgrade_failed", error: "The upgrade command failed. Nothing about the cause is reported; run upgrade inspect before another attempt.", nextStep: "upgrade inspect",
});
const PROVISIONAL_FENCE_REFUSED = JSON.stringify({ code: "security_fence_pending", error: "Security checkpoint publication is unconfirmed; use protected offline auth fence inspect." });
/** Only its start prints the error itself. */
const PROVISIONAL_START_REFUSED = "Unsupported or unrecognized database schema (migration checksum or name). Use a compatible release or inspect an isolated copy; the source was not migrated.";

/** Every probe of the candidate. `mapping` is a valid mapping file, and `backups` an empty directory that must stay empty. */
export const candidateRefusals = (mapping, backups) => [
  { args: ["upgrade", "inspect"], line: HISTORY_REFUSED, problem: "candidate upgrade inspect gave another refusal" },
  { args: ["upgrade", "apply", "--expect", HASH, "--backup-dir", backups], line: HISTORY_REFUSED, problem: "candidate upgrade apply gave another refusal" },
  { args: ["project-ids", "inspect"], line: HISTORY_REFUSED, problem: "candidate project-ids inspect gave another refusal" },
  { args: ["project-ids", "inspect", "--mapping", mapping], line: HISTORY_REFUSED, problem: "candidate project-ids mapping gave another refusal" },
  { args: ["project-ids", "apply", "--expect", HASH, "--backup-dir", backups], line: HISTORY_REFUSED, problem: "candidate project-ids apply gave another refusal" },
  { args: ["project-ids", "imports"], line: HISTORY_REFUSED, problem: "candidate project-ids imports gave another refusal" },
  { args: ["auth", "fence", "inspect"], line: HISTORY_REFUSED, problem: "candidate auth fence inspect gave another refusal" },
  { args: ["auth", "status"], line: HISTORY_REFUSED, problem: "candidate auth status gave another refusal" },
  { args: ["backup", "create", join(backups, "copy")], line: BACKUP_REFUSED, problem: "candidate backup create gave another refusal" },
  { args: ["start"], line: HISTORY_REFUSED, problem: "candidate start gave another refusal" },
];
/** Every probe of the provisional build. */
export const provisionalRefusals = () => [
  { args: ["upgrade", "inspect"], line: PROVISIONAL_UPGRADE_REFUSED, problem: "provisional upgrade inspect gave another refusal" },
  { args: ["auth", "fence", "inspect"], line: PROVISIONAL_FENCE_REFUSED, problem: "provisional auth fence inspect gave another refusal" },
  { args: ["start"], line: PROVISIONAL_START_REFUSED, problem: "provisional start gave another refusal" },
];

/** The mapping file and the backup directory of one run, private, below the root and outside every instance. */
async function privateInputs(ctx, kind) {
  try {
    const mapping = join(await mkdtemp(join(ctx.root, `refusal-input-${kind}-`)), "mapping.json"), backups = await mkdtemp(join(ctx.root, `refusal-backups-${kind}-`));
    await writeFile(mapping, MAPPING, { mode: 0o600, flag: "wx" });
    return { mapping, backups };
  } catch { throw new Error("archive: refusal inputs could not be created"); }
}
async function checkNoBackup(backups) {
  let names;
  try { names = await readdir(backups); } catch { throw new Error("archive: refusal backup directory is unreadable"); }
  check(names.length === 0, "refused command left a backup");
}

/**
 * Probes one clone of the stopped `source` and returns how many commands it refused. `kind` names what wrote the source:
 * `fresh` and `upgraded` are schema 64 of the provisional build, where the candidate must refuse every command, and
 * `frozen` is schema 64 of the candidate, where the provisional build must. The source must never have been restored: a
 * copied restore journal names another path and is refused before the schema.
 *
 * The runtime checks the exit code and every file of the clone around each command. Here each command must give its own
 * exact last line and no answer, no backup may appear, and source and clone must end as the source began.
 */
export async function checkRefusals(ctx, source, kind) {
  const pkg = PROBED.get(kind);
  check(pkg !== undefined, "unknown source of a refusal check");
  const before = await ctx.files(source), probe = await ctx.clone(source, `probe-${kind}`);
  const inputs = pkg === "candidate" ? await privateInputs(ctx, kind) : null;
  const refusals = inputs ? candidateRefusals(inputs.mapping, inputs.backups) : provisionalRefusals();
  for (const { args, line, problem } of refusals) {
    const refused = refusedWith(line);
    // Failing in here names the command; its output goes no further.
    await ctx.refusalProbe(pkg, probe, args, output => { check(refused(output), problem); return true; });
    if (inputs) await checkNoBackup(inputs.backups);
  }
  check(isDeepStrictEqual(await ctx.files(probe), before), "refused clone differs from its source");
  check(isDeepStrictEqual(await ctx.files(source), before), "refusal check changed its source");
  return refusals.length;
}

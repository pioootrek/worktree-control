import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type Database from "better-sqlite3";
import type { StoredTestIntent, TestRunOrigin } from "@/server/state-store";
import type { TestRun } from "@/shared/contracts";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
const generation = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const credential = z.string().min(1).max(512).refine(value => !value.includes("\0"));
const principal = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("account"), accountId: id }),
  z.strictObject({ kind: z.literal("installation") }),
  z.strictObject({ kind: z.literal("operator") }),
]);
const session = z.strictObject({
  id: z.string().uuid(), generation: generation.positive(),
  binding: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("credential"), credentialId: credential, generation,
      path: z.enum(["installation_token", "anonymous_installation", "provider_session", "agent_token"]),
    }),
    z.strictObject({
      kind: z.literal("local_operator"), installationId: z.string().regex(/^[0-9a-f]{64}$/), actor: z.literal("operator"),
      via: z.literal("unix"), mode: z.enum(["open", "token", "better-auth"]), policyGeneration: generation,
    }),
  ]),
});
const originSchema = z.strictObject({
  registrationId: id, projectId: id.nullable(), mappingVersion: generation.positive(), reservationId: z.string().uuid().nullable(),
  principal, session, args: z.array(z.string().min(1).max(256)).max(32),
  intent: z.strictObject({
    principal, credentialId: credential, credentialGeneration: generation, projectId: id.nullable(),
    worktree: z.string().min(1).max(2048), preset: z.string().min(1).max(160), key: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
    digest: z.string().regex(/^[0-9a-f]{64}$/), digestVersion: generation.positive(),
  }).nullable(),
});

function invalid(): never { throw new Error("Invalid test run origin."); }

/** Never reconstruct a missing credential or digest. The registry checks the saved digest and version. */
function checked(value: unknown): TestRunOrigin {
  const result = originSchema.safeParse(value);
  if (!result.success) return invalid();
  const origin = result.data, binding = origin.session.binding, intent = origin.intent;
  if (binding.kind === "local_operator") {
    if (intent || origin.principal.kind !== (binding.mode === "better-auth" ? "operator" : "installation")) invalid();
  } else {
    const account = binding.path === "provider_session" || binding.path === "agent_token";
    if (origin.principal.kind !== (account ? "account" : "installation")) invalid();
    if (intent && (binding.credentialId !== intent.credentialId || binding.generation !== intent.credentialGeneration
      || origin.projectId !== intent.projectId || !isDeepStrictEqual(origin.principal, intent.principal))) invalid();
  }
  return origin;
}

type Row = { run_id: string; origin_json: string; registration: string | null; summary: string | null;
  worktree: string | null; preset: string | null };
const select = `SELECT o.run_id,o.origin_json,r.project_id AS registration,s.project_id AS summary,
  r.worktree_path AS worktree,r.preset_id AS preset FROM test_run_origins o
  LEFT JOIN test_runs r ON r.id=o.run_id LEFT JOIN test_run_summaries s ON s.run_id=o.run_id`;

function decode(row: Row): TestRunOrigin {
  const origin = checked(JSON.parse(row.origin_json));
  if (JSON.stringify(origin) !== row.origin_json || (row.registration ?? row.summary) !== origin.registrationId
    || (row.summary !== null && row.summary !== origin.registrationId)
    || (origin.intent && row.registration !== null && (origin.intent.worktree !== row.worktree || origin.intent.preset !== row.preset))) invalid();
  return origin;
}

export function readTestRunOrigin(database: Database.Database, runId: string): TestRunOrigin | null {
  const row = database.prepare(`${select} WHERE o.run_id=?`).get(runId) as Row | undefined;
  return row ? decode(row) : null;
}

export function findTestRunIntents(database: Database.Database, credentialId: string, generation: number, key: string): StoredTestIntent[] {
  const rows = database.prepare(`${select} WHERE o.credential_id=? AND o.credential_generation=? AND o.intent_key=? LIMIT 2`)
    .all(credentialId, generation, key) as Row[];
  return rows.map(row => {
    const origin = decode(row), intent = origin.intent;
    if (!intent || intent.credentialId !== credentialId || intent.credentialGeneration !== generation || intent.key !== key) return invalid();
    return { ...origin, intent, runId: row.run_id };
  });
}

/** Inside saveTestRun's owner transaction. The index is the final duplicate guard. */
export function insertTestRunOrigin(database: Database.Database, run: TestRun, value: TestRunOrigin, key?: string): void {
  const origin = checked(value), intent = origin.intent;
  if (run.projectId !== origin.registrationId || run.phase !== "queued"
    || (origin.session.binding.kind === "credential" && intent?.key !== key)
    || (intent && (intent.worktree !== run.worktreePath || intent.preset !== run.presetId))) invalid();
  database.prepare(`INSERT INTO test_run_origins(run_id,credential_id,credential_generation,intent_key,origin_json)
    VALUES(?,?,?,?,?)`).run(run.id, intent?.credentialId ?? null, intent?.credentialGeneration ?? null, intent?.key ?? null, JSON.stringify(origin));
}

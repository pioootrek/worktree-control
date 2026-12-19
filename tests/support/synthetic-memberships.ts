import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { acquireControllerLock } from "../../src/server/controller-lock";
import { resolveAppPaths } from "../../src/server/paths";
import { SqliteStateStore } from "../../src/server/sqlite-store";
import { ownedFixtureDatabase } from "../../src/server/unmanaged-sqlite-fixture";
import { humanKnowledgeSetSchema, type HumanKnowledgeMembership, type HumanKnowledgeSet } from "../../src/shared/contracts/human-accounts";
import { runtimeMembershipSetSchema, type RuntimeMembership, type RuntimeMembershipSet } from "../../src/shared/contracts/runtime-memberships";

/** Stored audit actor of the seeded memberships: the label the retired local-operator action recorded. */
const FIXTURE_ACTOR = "local-admin";

/**
 * Test-only setup for the built-controller HTTPS and integration fixtures:
 * the legacy human runtime memberships and human Knowledge memberships that
 * the deferred runtime and Knowledge consumers still read. Their production
 * writers, the provider `runtime-access` and `knowledge-access`
 * list/set/revoke actions, are retired (D3-1b, dispositions 11.29 to 11.34);
 * project roles are administered only by `role.list`, `role.grant` and
 * `role.revoke`, and nothing here touches them.
 *
 * Each membership is parsed with the same strict contract schema the retired
 * action used, then written by the store's own compare-and-set writer inside
 * one admitted core phase. Nothing is inserted directly and nothing is granted
 * implicitly: every authority recheck stays in the product code, and the
 * writer itself refuses a missing or inactive human, a missing or inactive
 * project and a stale revision.
 *
 * A registration's parent project has no production writer until D3-3 owns
 * the registration mapping. `registrationParents` sets the parent of one
 * parentless fixture registration to one active project with the statement of
 * the upgrade's attach act: one advance of the mapping clock, then one guarded
 * UPDATE through the store's own owned handle, inside one admitted core phase
 * and one transaction. It writes no grant, role or membership: what an account
 * may do there still comes only from `role.grant`.
 *
 * It runs only on a stopped fixture installation: the directories must be
 * the `data` and `state` children of a `worktree-control-integration-*`
 * directory directly under the system temporary directory, and the
 * controller lock is held for the whole write, so it refuses while a
 * controller runs and never reaches a real or restored installation.
 */
export interface SyntheticRegistrationParent { registrationId: string; projectId: string }
export interface SyntheticMembershipInput {
  runtime?: readonly unknown[];
  knowledge?: readonly unknown[];
  registrationParents?: readonly SyntheticRegistrationParent[];
}
export interface SyntheticMembershipResult {
  runtime: RuntimeMembership[];
  knowledge: HumanKnowledgeMembership[];
  /** The stored mapping after each write: the parent and a mapping version equal to the advanced clock. */
  registrationParents: Array<SyntheticRegistrationParent & { mappingVersion: number }>;
}

const MAPPING_CLOCK = "(SELECT value FROM project_mapping_clock WHERE singleton=1)";
const FIXTURE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/;

function parseParent(value: unknown): SyntheticRegistrationParent {
  const keys = value !== null && typeof value === "object" ? Reflect.ownKeys(value).map(String).sort() : [];
  const { registrationId, projectId } = (value ?? {}) as Partial<SyntheticRegistrationParent>;
  if (keys.join() !== "projectId,registrationId" || typeof registrationId !== "string" || typeof projectId !== "string"
    || !FIXTURE_ID.test(registrationId) || !FIXTURE_ID.test(projectId)) {
    throw new Error("Synthetic registration parent input is not one registration ID and one project ID.");
  }
  return { registrationId, projectId };
}

/** Refuses a missing, already parented or unknown registration and a missing or archived project; writes one row or nothing. */
function attachParent(database: ReturnType<typeof ownedFixtureDatabase>, { registrationId, projectId }: SyntheticRegistrationParent) {
  return database.transaction(() => {
    const refuse = (): never => { throw new Error("Synthetic registration parent refused: the registration must be parentless and the project active."); };
    const row = database.prepare("SELECT parent_project_id AS parent FROM projects WHERE id=?").get(registrationId) as { parent: unknown } | undefined;
    if (!row || row.parent !== null) refuse();
    if (!database.prepare("SELECT 1 FROM knowledge_projects WHERE id=? AND status='active'").get(projectId)) refuse();
    if (database.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run().changes !== 1) refuse();
    if (database.prepare(`UPDATE projects SET incarnation=CASE WHEN incarnation=0 THEN ${MAPPING_CLOCK} ELSE incarnation END,mapping_version=${MAPPING_CLOCK},parent_project_id=? WHERE id=? AND parent_project_id IS NULL`)
      .run(projectId, registrationId).changes !== 1) refuse();
    const after = database.prepare(`SELECT parent_project_id AS parent,mapping_version AS version,${MAPPING_CLOCK} AS clock FROM projects WHERE id=?`)
      .get(registrationId) as { parent: unknown; version: unknown; clock: unknown };
    if (after.parent !== projectId || typeof after.version !== "number" || after.version !== after.clock) refuse();
    return { registrationId, projectId, mappingVersion: after.version as number };
  })();
}

function assertFixtureDirectories(paths: { base: string; data: string; state: string }): void {
  const base = resolve(paths.base);
  if (dirname(base) !== resolve(tmpdir()) || !basename(base).startsWith("worktree-control-integration-")
    || resolve(paths.data) !== join(base, "data") || resolve(paths.state) !== join(base, "state")) {
    throw new Error("Synthetic memberships are written only into a stopped fixture installation.");
  }
}

export async function writeSyntheticMemberships(paths: { base: string; data: string; state: string }, input: SyntheticMembershipInput): Promise<SyntheticMembershipResult> {
  assertFixtureDirectories(paths);
  // Every input is refused before the lock or the store is touched.
  const parse = <T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new Error("Synthetic membership input does not match the strict contract schema.");
    return parsed.data;
  };
  const runtime = (input.runtime ?? []).map(value => parse<RuntimeMembershipSet>(runtimeMembershipSetSchema, value));
  const knowledge = (input.knowledge ?? []).map(value => parse<HumanKnowledgeSet>(humanKnowledgeSetSchema, value));
  const parents = (input.registrationParents ?? []).map(parseParent);
  const appPaths = resolveAppPaths(paths.data, paths.state, { environment: {} });
  const lock = acquireControllerLock(appPaths.controllerLockPath);
  let store: SqliteStateStore | null = null;
  try {
    store = SqliteStateStore.open(appPaths.databasePath, lock);
    const owned = store, now = () => new Date().toISOString();
    const result: SyntheticMembershipResult = { runtime: [], knowledge: [], registrationParents: [] };
    for (const value of runtime) result.runtime.push(await owned.admission.run(() => owned.runtimeMemberships().saveRuntimeMembership(value, FIXTURE_ACTOR, now())));
    for (const value of knowledge) result.knowledge.push(await owned.admission.run(() => owned.humanAccounts().saveHumanMembership(value, FIXTURE_ACTOR, now())));
    // The borrowed view of the store's guarded sole handle; the store closes it.
    const database = ownedFixtureDatabase(owned);
    for (const value of parents) result.registrationParents.push(await owned.admission.run(() => attachParent(database, value)));
    return result;
  } finally {
    try { await store?.closeAfterDrain(); } finally { lock.release(); }
  }
}

import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { acquireControllerLock } from "../../src/server/controller-lock";
import { resolveAppPaths } from "../../src/server/paths";
import { SqliteStateStore } from "../../src/server/sqlite-store";
import { humanKnowledgeSetSchema, type HumanKnowledgeMembership, type HumanKnowledgeSet } from "../../src/shared/contracts/human-accounts";
import { runtimeMembershipSetSchema, type RuntimeMembership, type RuntimeMembershipSet } from "../../src/shared/contracts/runtime-memberships";
import { humanAccounts, runtimeMemberships } from "./stored-state";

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
 * A registration's parent project is not written here: the fixtures create
 * every project and registration through `project.create` (D3-3b), which
 * owns the registration mapping.
 *
 * It runs only on a stopped fixture installation: the directories must be
 * the `data` and `state` children of a `worktree-control-integration-*`
 * directory directly under the system temporary directory, and the
 * controller lock is held for the whole write, so it refuses while a
 * controller runs and never reaches a real or restored installation.
 */
export interface SyntheticMembershipInput {
  runtime?: readonly unknown[];
  knowledge?: readonly unknown[];
}
export interface SyntheticMembershipResult {
  runtime: RuntimeMembership[];
  knowledge: HumanKnowledgeMembership[];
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
  const appPaths = resolveAppPaths(paths.data, paths.state, { environment: {} });
  const lock = acquireControllerLock(appPaths.controllerLockPath);
  let store: SqliteStateStore | null = null;
  try {
    store = SqliteStateStore.open(appPaths.databasePath, lock);
    const owned = store, now = () => new Date().toISOString();
    const result: SyntheticMembershipResult = { runtime: [], knowledge: [] };
    for (const value of runtime) result.runtime.push(await owned.admission.run(() => runtimeMemberships(owned).saveRuntimeMembership(value, FIXTURE_ACTOR, now())));
    for (const value of knowledge) result.knowledge.push(await owned.admission.run(() => humanAccounts(owned).saveHumanMembership(value, FIXTURE_ACTOR, now())));
    return result;
  } finally {
    try { await store?.closeAfterDrain(); } finally { lock.release(); }
  }
}

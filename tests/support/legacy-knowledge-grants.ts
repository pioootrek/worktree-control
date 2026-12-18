import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { authenticateOfflineActor } from "../../src/cli/offline-actor";
import { acquireControllerLock } from "../../src/server/controller-lock";
import { legacyKnowledgeAccess } from "../../src/server/infrastructure/sqlite/fixtures/token-mode-identity";
import { IdentityError, type AuthenticatedPrincipal, type IdentityService, type KnowledgePermission } from "../../src/server/modules/identity";
import { resolveAppPaths } from "../../src/server/paths";
import { SqliteStateStore } from "../../src/server/sqlite-store";

/**
 * The temporary directory prefixes of the fixtures whose stores the offline
 * helpers may open: `startControllerFixture` (`integration`) and the full CLI
 * remote recovery fixture (`remote-recovery`). Nothing else is ever opened.
 */
const FIXTURE_PREFIXES = { integration: "worktree-control-integration-", "remote-recovery": "wtc-full-cli-recovery-" } as const;
export type FixtureKind = keyof typeof FIXTURE_PREFIXES;

export interface LegacyKnowledgeGrantInput { principalId: string; projectId: string; permissions: readonly KnowledgePermission[] }
export interface LegacyKnowledgeGrant { principalId: string; projectId: string; permissions: string[]; revokedAt: string | null }
export interface FixtureDirectories { data: string; state: string }

/**
 * Test-only legacy Knowledge grants for the built-controller integration
 * fixture. The legacy Knowledge consumers (HTTP, MCP and CLI Knowledge, user
 * export schedules) still read the per-agent grant rows until D3-2, but their
 * administration (`grant-knowledge`, `revoke-knowledge-grant`,
 * `list-knowledge-grants`) was removed in D3-1b and is refused on every
 * transport. So the fixture writes those rows offline, while its controller is
 * stopped, through the store's own writers ({@link legacyKnowledgeAccess}: their
 * transactions, audit events and the removed writers' checks), never raw SQL.
 *
 * - The author is the current installation actor, authenticated from the
 *   fixture's installation token by the offline CLI's own resolver
 *   (`authenticateOfflineActor`, persisted mode); a stale token (for example
 *   the one from before a restore), an agent token or open mode is refused
 *   before any write.
 * - It opens only a fixture's own temporary directories and holds the
 *   controller lock for the whole call, so it refuses while a controller runs.
 * - It proves nothing about how access is granted: every Knowledge request is
 *   checked by the running controller as before. Historical agent tokens come
 *   from `legacy-agent-tokens.ts` under the same rules.
 */
export function writeLegacyKnowledgeGrants(directories: FixtureDirectories, installationToken: string, grants: readonly LegacyKnowledgeGrantInput[]): LegacyKnowledgeGrant[] {
  if (!grants.length) throw new Error("No legacy Knowledge grant to write.");
  return withFixtureInstallation(directories, installationToken, "writes legacy grants", "integration",
    (store, identity, actor) => {
      const access = legacyKnowledgeAccess(store, identity, actor);
      return grants.map(input => access.grant(input.principalId, input.projectId, input.permissions));
    });
}

/** Revokes one active legacy grant through the same writer, as the current installation actor. */
export function revokeLegacyKnowledgeGrant(directories: FixtureDirectories, installationToken: string, principalId: string, projectId: string): LegacyKnowledgeGrant {
  return withFixtureInstallation(directories, installationToken, "writes legacy grants", "integration",
    (store, identity, actor) => legacyKnowledgeAccess(store, identity, actor).revokeGrant(principalId, projectId));
}

/** The stored legacy grant rows of one principal, active and revoked, read under the same lock. */
export function readLegacyKnowledgeGrants(directories: FixtureDirectories, principalId: string): LegacyKnowledgeGrant[] {
  return withFixtureStore(directories, "integration", store => store.listKnowledgeProjectGrants(principalId));
}

/**
 * Runs `operate` as the current installation actor of a stopped synthetic
 * fixture: the directories are checked, the controller lock is held for the
 * whole call, and the actor is authenticated from `installationToken` by the
 * offline CLI's own resolver under the persisted mode. Anything but the current
 * installation token of a token-mode store is refused before `operate` runs;
 * the error starts with "Only the current installation token".
 */
export function withFixtureInstallation<T>(
  directories: FixtureDirectories,
  installationToken: string,
  purpose: string,
  kind: FixtureKind,
  operate: (store: SqliteStateStore, identity: IdentityService, actor: AuthenticatedPrincipal) => T,
): T {
  return withFixtureStore(directories, kind, store => {
    let authenticated: ReturnType<typeof authenticateOfflineActor> | undefined;
    try { authenticated = authenticateOfflineActor(store, installationToken); }
    catch (error) { if (!(error instanceof IdentityError && error.code === "invalid_credential")) throw error; }
    if (authenticated?.actor.principalKind !== "installation" || authenticated.actor.authenticationMethod !== "installation_token") {
      throw new Error(`Only the current installation token of a token-mode fixture ${purpose}.`);
    }
    return operate(store, authenticated.identity, authenticated.actor);
  });
}

/** Opens the store of a stopped synthetic fixture under its controller lock. */
export function withFixtureStore<T>(directories: FixtureDirectories, kind: FixtureKind, operate: (store: SqliteStateStore) => T): T {
  assertFixtureDirectories(directories, kind);
  const paths = resolveAppPaths(directories.data, directories.state, { environment: {} });
  const lock = acquireControllerLock(paths.controllerLockPath);
  let store: SqliteStateStore | null = null;
  try {
    store = SqliteStateStore.open(paths.databasePath, lock);
    return operate(store);
  } finally {
    store?.close();
    lock.release();
  }
}

/**
 * The temporary parents a fixture of this kind is created in: the system
 * temporary directory, and for the remote recovery fixture also the private
 * canonical parent it validates itself (`WTC_RECOVERY_PARENT`).
 */
function fixtureParents(kind: FixtureKind): string[] {
  const parents = [realpathSync(tmpdir())];
  const recoveryParent = process.env.WTC_RECOVERY_PARENT;
  if (kind === "remote-recovery" && recoveryParent) parents.push(realpathSync(recoveryParent));
  return parents;
}

/**
 * Both directories are distinct siblings inside one fixture's own temporary
 * base: `<base>/data` and `<base>/state` for the integration fixture,
 * `<base>/<installation>/data` and `.../state` for the remote recovery one.
 */
function assertFixtureDirectories(directories: FixtureDirectories, kind: FixtureKind): void {
  const prefix = FIXTURE_PREFIXES[kind];
  const parents = fixtureParents(kind);
  const located = [directories.data, directories.state].map((directory): { real: string; base: string; container: string } => {
    const real = realpathSync(directory);
    for (const parent of parents) {
      const path = relative(parent, real);
      const [base] = path.split(sep);
      if (path && !isAbsolute(path) && base && base !== ".." && base.startsWith(prefix) && path !== base) {
        return { real, base: join(parent, base), container: dirname(real) };
      }
    }
    throw new Error("Legacy fixture authority is written only into a synthetic fixture's own temporary directories.");
  });
  const [data, state] = located;
  if (!data || !state || data.base !== state.base || data.container !== state.container || data.real === state.real) {
    throw new Error("The data and state directories belong to different fixtures.");
  }
}

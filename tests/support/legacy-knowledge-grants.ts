import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { authenticateOfflineActor } from "../../src/cli/offline-actor";
import { acquireControllerLock } from "../../src/server/controller-lock";
import { legacyKnowledgeAccess, type LegacyKnowledgeAccess } from "../../src/server/infrastructure/sqlite/fixtures/token-mode-identity";
import { IdentityError, type KnowledgePermission } from "../../src/server/modules/identity";
import { resolveAppPaths } from "../../src/server/paths";
import { SqliteStateStore } from "../../src/server/sqlite-store";

/** The temporary directory prefix of `startControllerFixture`; nothing else is ever opened. */
const FIXTURE_PREFIX = "worktree-control-integration-";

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
 * - It proves nothing about how access is granted: tokens are still issued by
 *   the installation over the supported HTTP route, and every Knowledge
 *   request is checked by the running controller as before.
 */
export function writeLegacyKnowledgeGrants(directories: FixtureDirectories, installationToken: string, grants: readonly LegacyKnowledgeGrantInput[]): LegacyKnowledgeGrant[] {
  if (!grants.length) throw new Error("No legacy Knowledge grant to write.");
  return withInstallation(directories, installationToken, access => grants.map(input => access.grant(input.principalId, input.projectId, input.permissions)));
}

/** Revokes one active legacy grant through the same writer, as the current installation actor. */
export function revokeLegacyKnowledgeGrant(directories: FixtureDirectories, installationToken: string, principalId: string, projectId: string): LegacyKnowledgeGrant {
  return withInstallation(directories, installationToken, access => access.revokeGrant(principalId, projectId));
}

/** The stored legacy grant rows of one principal, active and revoked, read under the same lock. */
export function readLegacyKnowledgeGrants(directories: FixtureDirectories, principalId: string): LegacyKnowledgeGrant[] {
  return withStore(directories, store => store.listKnowledgeProjectGrants(principalId));
}

function withInstallation<T>(directories: FixtureDirectories, installationToken: string, write: (access: LegacyKnowledgeAccess) => T): T {
  return withStore(directories, store => {
    let authenticated: ReturnType<typeof authenticateOfflineActor> | undefined;
    try { authenticated = authenticateOfflineActor(store, installationToken); }
    catch (error) { if (!(error instanceof IdentityError && error.code === "invalid_credential")) throw error; }
    if (authenticated?.actor.principalKind !== "installation" || authenticated.actor.authenticationMethod !== "installation_token") {
      throw new Error("Only the current installation token of a token-mode fixture writes legacy grants.");
    }
    return write(legacyKnowledgeAccess(store, authenticated.identity, authenticated.actor));
  });
}

function withStore<T>(directories: FixtureDirectories, operate: (store: SqliteStateStore) => T): T {
  assertFixtureDirectories(directories);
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

/** Both directories lie inside one integration fixture's own temporary base. */
function assertFixtureDirectories(directories: FixtureDirectories): void {
  const root = realpathSync(tmpdir());
  const bases = [directories.data, directories.state].map(directory => {
    const path = relative(root, realpathSync(directory));
    const [base] = path.split(sep);
    if (!path || isAbsolute(path) || !base || base === ".." || !base.startsWith(FIXTURE_PREFIX) || path === base) {
      throw new Error("Legacy grants are written only into an integration fixture's own temporary directories.");
    }
    return base;
  });
  if (bases[0] !== bases[1]) throw new Error("The data and state directories belong to different fixtures.");
}

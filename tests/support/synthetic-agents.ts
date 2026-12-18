import { randomUUID } from "node:crypto";
import { acquireControllerLock } from "../../src/server/controller-lock";
import { resolveAppPaths } from "../../src/server/paths";
import { SqliteStateStore } from "../../src/server/sqlite-store";

/** Audit author of the seeded rows; no production writer uses it. */
const FIXTURE_AUTHOR = "integration-fixture";
export const MAX_SYNTHETIC_AGENTS = 8;

/**
 * Test-only setup for the built-controller integration fixture. No command
 * creates an agent any more (D3-1a): the shared `account.create` exists only in
 * better-auth, which these token-mode suites do not use. So before the first
 * controller start this writes `count` active agent principals through the
 * store's own writer, as the sandbox's private step does, and nothing else:
 * no credential, grant, role, enrollment or session. The token and Knowledge
 * grant administration were removed (D3-1c, D3-1b), so the historical agent
 * tokens and legacy grant rows the deferred token-mode consumers still read
 * come from `legacy-agent-tokens.ts` and `legacy-knowledge-grants.ts`,
 * offline and as the current installation actor.
 *
 * It runs only on the fixture's own temporary directories, holding the
 * controller lock (so it refuses while a controller runs), and only while the
 * database holds no principal but the installation authority, so it never
 * reaches a restored or reused installation.
 */
export function seedSyntheticAgents(dataDirectory: string, stateDirectory: string, count: number): string[] {
  if (!Number.isInteger(count) || count < 1 || count > MAX_SYNTHETIC_AGENTS) {
    throw new Error(`The fixture seeds 1 to ${MAX_SYNTHETIC_AGENTS} synthetic agents.`);
  }
  const paths = resolveAppPaths(dataDirectory, stateDirectory, { environment: {} });
  const lock = acquireControllerLock(paths.controllerLockPath);
  let store: SqliteStateStore | null = null;
  try {
    store = SqliteStateStore.open(paths.databasePath, lock);
    if (store.listPrincipals().some(principal => principal.kind !== "installation")) {
      throw new Error("Synthetic agents are seeded only into a fresh fixture installation.");
    }
    const ids = Array.from({ length: count }, () => randomUUID());
    for (const id of ids) store.savePrincipal({ id, kind: "agent", status: "active" }, FIXTURE_AUTHOR);
    return ids;
  } finally {
    store?.close();
    lock.release();
  }
}

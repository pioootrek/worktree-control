import type { AuthenticatedPrincipal, IdentityService } from "@/server/modules/identity";
import {
  runHubImportAsAuthor,
  type ExecuteHubImportInput,
  type HubImportBatch,
  type HubImportExecutionStore,
  type ReadHubImportSourceFile,
  type VerifyHubImportPlan,
} from "./hub-import-execution";

/**
 * Test-only: the credential-based Hub import entry point the released builds
 * shipped before schema 56, for suites that need batches of earlier authors
 * and methods (an installation or legacy principal with `token`, `open` or
 * another credential method) as migration, resume, replay and denial
 * evidence. It checks `identity.requireOwnerSession(actor)`, then runs the
 * production coordinator with the actor's principal and method as the author.
 * It takes no controller lock and checks none.
 *
 * Production code imports neither this file nor the coordinator directly: the
 * CLI and every composition use `executeLocalHubImport` from the module index,
 * as the reserved operator under the held lock. `hub-import-local-lock.test.ts`
 * fails when a production source reaches this file, directly or through other
 * files.
 */
export function executeHubImport(
  store: HubImportExecutionStore,
  identity: Pick<IdentityService, "requireOwnerSession">,
  actor: AuthenticatedPrincipal,
  input: ExecuteHubImportInput,
  clock?: () => string,
  verifyPlan?: VerifyHubImportPlan,
  readSourceFile?: ReadHubImportSourceFile,
): HubImportBatch {
  identity.requireOwnerSession(actor);
  return runHubImportAsAuthor(store, { principalId: actor.principalId, authenticationMethod: actor.authenticationMethod }, input, clock, verifyPlan, readSourceFile);
}

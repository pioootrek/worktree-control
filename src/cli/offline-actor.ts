import { AuthenticationService, resolveControllerAuthentication } from "../server/modules/authentication";
import { IdentityError, IdentityService, type AuthenticatedPrincipal } from "../server/modules/identity";
import type { SqliteStateStore } from "../server/sqlite-store";

/**
 * Authenticates an offline CLI caller under the persisted mode with the same
 * resolver as the online transports: anonymous installation authority in open
 * mode, which ignores any credential; the installation token or an agent or
 * worker credential in token mode; an agent token only in better-auth. A
 * caller without a credential in a protected mode receives
 * `missingCredential` instead of a generic error.
 *
 * Holding the stopped-controller lock grants no authority by itself. There is
 * no offline owner credential any more (D3-1a): a historical owner session is
 * refused like any invalid credential, and a refused credential is never
 * retried anonymously or as another principal.
 */
export function authenticateOfflineActor(store: SqliteStateStore, token: string | undefined, missingCredential?: string): { identity: IdentityService; actor: AuthenticatedPrincipal } {
  const authentication = new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline");
  const identity = new IdentityService(store, undefined, undefined, undefined, authentication, store);
  const result = resolveControllerAuthentication({ authentication, identity }, { bearer: token ?? null, legacySecretValid: () => false });
  if (!result || result.kind === "legacy") {
    if (!token && missingCredential) throw new Error(missingCredential);
    throw new IdentityError("invalid_credential", "Nieprawidłowe lub nieaktywne poświadczenie.");
  }
  return { identity, actor: result.actor };
}

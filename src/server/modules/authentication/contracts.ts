import type { AuthenticationMode } from "@/shared/contracts/authentication-modes";

/** Installation-wide authentication policy selected by the local administrator. The retired `legacy` value exists only in historical readers. */
export type { AuthenticationMode };

/** Server-only verifier of the installation token. Never return this shape from a transport. */
export interface InstallationTokenRecord {
  id: string;
  prefix: string;
  verifierHash: string;
  createdAt: string;
}

export interface AuthenticationPolicy {
  mode: AuthenticationMode;
  token: InstallationTokenRecord | null;
  /** Increments on every token rotation so derived sessions can detect invalidation. */
  generation: number;
  /**
   * Written only by the explicit upgrade of a legacy-mode installation, with
   * mode `token` and no token: the operator must run `auth token generate`
   * offline before anything starts or selects a mode. Issuing that token
   * removes it. A new or quarantined installation never carries it.
   */
  requiresTokenGeneration?: true;
}

/** Private CLI/admin status, never an unauthenticated public DTO. */
export interface AuthenticationStatus {
  /** Active in a controller, configured in an offline invocation. */
  mode: AuthenticationMode;
  activeMode: AuthenticationMode | null;
  configuredMode: AuthenticationMode;
  restartRequired: boolean;
  token: Pick<InstallationTokenRecord, "id" | "prefix" | "createdAt"> | null;
  generation: number;
  /** Present only while a converted installation waits for `auth token generate`. */
  requiresTokenGeneration?: true;
}

export interface AuthenticationStore {
  getAuthenticationPolicy(): AuthenticationPolicy;
  saveAuthenticationPolicy(policy: AuthenticationPolicy, event: string, actor: string): void;
}

/** Fixed principal ID of the installation authority, created by migration 25. */
export const INSTALLATION_PRINCIPAL_ID = "installation";

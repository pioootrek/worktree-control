import { createHash, timingSafeEqual } from "node:crypto";
import { authenticationModes, type AuthenticationMode } from "@/shared/contracts/operations";
import { classifyBearer, type AcceptedPath } from "../acceptance";
import type { CredentialIdentity, CredentialVerifier, VerifiedCredential } from "../authentication-context";
import { isInstallationTokenId, isInstant, isVerifierHash, noAnswer, settled } from "./credential-values";

/** Structural policy port on the store owner's admitted connection. No write or connection ownership. */
export interface InstallationPolicy {
  readonly mode: AuthenticationMode;
  readonly generation: number;
  readonly token: { readonly id: string; readonly prefix: string; readonly verifierHash: string; readonly createdAt: string } | null;
  /** An installation that waits for its operator's token (`auth token generate`) answers no caller. */
  readonly requiresTokenGeneration?: true;
}
export interface InstallationPolicyReader { getAuthenticationPolicy(): InstallationPolicy }
export interface InstallationVerifierOptions { mode: AuthenticationMode; reader: InstallationPolicyReader }

// Outside the 36-character lowercase hex/hyphen token-ID grammar. Also a
// different accepted path, so anonymous and token identities cannot collide.
const ANONYMOUS_CREDENTIAL_ID = "anonymous-installation";
const DUMMY_HASH = Buffer.alloc(32);
const FINGERPRINT_VERSION = "wtc-installation-credential-v2";

/**
 * Installation and anonymous halves, using the listener's immutable active
 * mode. The stored mode is validated but only selects the next controller
 * start. AuthenticationService.setMode and the policy writer preserve the
 * authentication generation, so a pending selection does not end contexts.
 * Token facts and generation are read on every verify and current call.
 * Identity is token ID (or the fixed anonymous ID) and a versioned fingerprint
 * of active mode, authentication generation and, for tokens, all token facts.
 * current returns a fresh identity; the boundary compares it with the mint baseline.
 * A throw, thenable or malformed policy is no answer. No usage is written.
 */
export class InstallationVerifier implements CredentialVerifier {
  readonly #mode: AuthenticationMode;
  readonly #reader: InstallationPolicyReader;
  constructor(options: InstallationVerifierOptions) {
    if (!(authenticationModes as readonly string[]).includes(options?.mode)
      || typeof options?.reader?.getAuthenticationPolicy !== "function") throw new TypeError("Invalid installation verifier options.");
    this.#mode = options.mode;
    this.#reader = options.reader;
  }

  verify(path: AcceptedPath, secret: string | null): VerifiedCredential | null {
    try {
      if (path !== "installation_token" && path !== "anonymous_installation") return null;
      const policy = this.#policy();
      if (!policy) return null;
      if (path === "anonymous_installation") return secret === null && this.#mode === "open" ? this.#answer(path, policy) : null;
      if (typeof secret !== "string") return null;
      const expected = policy.token ? Buffer.from(policy.token.verifierHash, "hex") : DUMMY_HASH;
      const supplied = createHash("sha256").update(secret, "utf8").digest();
      const matches = expected.length === supplied.length && timingSafeEqual(expected, supplied);
      return this.#mode === "token" && policy.token && classifyBearer(secret) === "installation_token"
        && secret.slice(4, 40) === policy.token.id && matches ? this.#answer(path, policy) : null;
    } catch (error) { return noAnswer(error); }
  }

  current(identity: CredentialIdentity): VerifiedCredential | null {
    try {
      if (typeof identity !== "object" || identity === null) return null;
      const { path, credentialId, generation } = identity;
      if ((path !== "installation_token" && path !== "anonymous_installation") || !Number.isSafeInteger(generation)) return null;
      const policy = this.#policy();
      if (!policy) return null;
      if (path === "anonymous_installation") return this.#mode === "open" && credentialId === ANONYMOUS_CREDENTIAL_ID ? this.#answer(path, policy) : null;
      return this.#mode === "token" && policy.token?.id === credentialId ? this.#answer(path, policy) : null;
    } catch (error) { return noAnswer(error); }
  }

  #policy(): InstallationPolicy | null {
    const row = settled(this.#reader.getAuthenticationPolicy());
    if (typeof row !== "object" || row === null) return null;
    const { mode, generation, token: rawToken, requiresTokenGeneration } = row;
    if (requiresTokenGeneration !== undefined) return null;
    if (!authenticationModes.includes(mode) || !Number.isSafeInteger(generation) || generation < 0) return null;
    if (rawToken === null) return { mode, generation, token: null };
    const token = settled(rawToken);
    if (typeof token !== "object" || token === null) return null;
    const { id, prefix, verifierHash, createdAt } = token;
    if (!isInstallationTokenId(id) || prefix !== `wsi_${id}` || !isVerifierHash(verifierHash) || !isInstant(createdAt)) return null;
    return { mode, generation, token: { id, prefix, verifierHash, createdAt } };
  }

  /**
   * UTF-8 JSON.stringify of the ordered array below, without whitespace;
   * SHA-256, first six digest bytes as an unsigned big-endian integer.
   * Anonymous identities depend only on active mode and authentication generation.
   */
  #fingerprint(path: "installation_token" | "anonymous_installation", policy: InstallationPolicy): number {
    const facts = [FINGERPRINT_VERSION, this.#mode, policy.generation];
    if (path === "installation_token") {
      const token = policy.token!;
      facts.push(token.id, token.prefix, token.verifierHash, token.createdAt);
    }
    return createHash("sha256").update(JSON.stringify(facts), "utf8").digest().readUIntBE(0, 6);
  }

  #answer(path: "installation_token" | "anonymous_installation", policy: InstallationPolicy): VerifiedCredential {
    return { identity: { path, credentialId: path === "installation_token" ? policy.token!.id : ANONYMOUS_CREDENTIAL_ID, generation: this.#fingerprint(path, policy) },
      actor: { kind: "installation" }, evidence: null, coordinationSession: null };
  }
}

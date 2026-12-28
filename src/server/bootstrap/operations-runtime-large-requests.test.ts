// test-tier: heavy (durable SQLite stores)
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthenticationRequestBudget } from "./authentication-request-budget";
import { buildOperationsRuntime, type OperationsRuntimeOptions } from "./operations-runtime";
import { SqliteStateStore } from "../infrastructure/sqlite/sqlite-state-store";
import { resolveAppPaths } from "../paths";
import { storedCredentials } from "../../../tests/support/stored-state";

/**
 * Local credential utilities. Bootstrap is no approved importer of the
 * operations module (`src/server/modules/operations/unmounted.test.ts`), so
 * the presented-credential shape is taken from the composition's own check
 * and the bearer classes follow the acceptance grammar: 105 characters,
 * `wsi_` or `wts_`, a UUID, `_`, and 64 hexadecimal digits.
 */
type Presented = Parameters<Extract<ReturnType<typeof buildOperationsRuntime>, { supported: true }>["largeRequestCredentials"]>[1];
const NOW = Date.parse("2026-11-18T12:00:00.000Z");
const iso = (time: number) => new Date(time).toISOString();
const hash = (secret: string) => createHash("sha256").update(secret, "utf8").digest("hex");
const token = (prefix: "wts" | "wsi", id: string = randomUUID()) => `${prefix}_${id}_${randomBytes(32).toString("hex")}`;
const bearerClass = (secret: string) => secret.length !== 105 ? "unrecognized" as const
  : /^wsi_[0-9a-f-]{36}_[0-9a-f]{64}$/.test(secret) ? "installation_token" as const
    : /^wts_[0-9a-f-]{36}_[0-9a-f]{64}$/.test(secret) ? "agent_token" as const : "unrecognized" as const;
const presentedBearer = (secret: string): Presented => ({
  bearers: [{ class: bearerClass(secret), secret }], providerSession: null, legacySecret: false, browserHeaders: false,
});
const none = (): Presented => ({ bearers: [], providerSession: null, legacySecret: false, browserHeaders: false });

/**
 * The credential-only check a large API or MCP request passes before it
 * takes a shared large slot (D3-2c), over the real composition and a strict
 * SQLite store in token and better-auth mode: a missing, invalid or revoked
 * credential is refused with its own public error, a valid one is admitted,
 * and the unix listener is refused. The composition is frozen;
 * that the check runs no separate mint is observed on the real listeners.
 */

const roots: string[] = [], stores: SqliteStateStore[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture(mode: "token" | "better-auth" = "token",
  listeners: OperationsRuntimeOptions["listeners"] = { api: () => true, mcp: () => true, worker: () => true, unix: () => true }) {
  const root = mkdtempSync(join(tmpdir(), "operations-large-requests-")); roots.push(root);
  const store = new SqliteStateStore(resolveAppPaths(join(root, "data")).databasePath, undefined, { admission: "strict" }); stores.push(store);
  const installationSecret = token("wsi"), credentialId = randomUUID(), agentSecret = token("wts", credentialId);
  const credential = { id: credentialId, principalId: "agent", kind: "agent_token" as const, label: "fixture", tokenPrefix: `wts_${credentialId}`,
    verifierHash: hash(agentSecret), status: "active" as const, expiresAt: null, createdAt: iso(NOW), revokedAt: null, lastUsedAt: null };
  await store.admission.run(() => {
    const policy = store.getAuthenticationPolicy();
    store.saveAuthenticationPolicy({ ...policy, mode,
      token: { id: installationSecret.slice(4, 40), prefix: installationSecret.slice(0, 40), verifierHash: hash(installationSecret), createdAt: iso(NOW) } }, "fixture", "fixture");
    store.savePrincipal({ id: "agent", kind: "agent", status: "active" }, "fixture");
    storedCredentials(store).saveCredential(credential, "fixture");
  });
  const built = buildOperationsRuntime({ store, activeMode: mode, now: () => NOW, logs: { controller: vi.fn() }, listeners,
    eligibility: { controllerEligible: () => true, providerSessionEligible: () => false }, provider: null,
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    requestBudget: new AuthenticationRequestBudget(16, 4) });
  if (!built.supported) throw new Error("expected a supported mode");
  // Revoked through the store's own revocation, which must find the credential active.
  const revoke = async () => { expect(await store.admission.run(() => storedCredentials(store).revokeCredential(credentialId, iso(NOW), "fixture")), "revocation").toBe(true); };
  return { store, runtime: built, installationSecret, agentSecret, revoke };
}

const refusal = (category: string, reason: string, status: number) => ({ ok: false, error: expect.objectContaining({ category, reason, status }) });

describe("large-request credential check (D3-2c)", () => {
  it.each(["api", "mcp"] as const)("%s in token mode: refuses a missing, invalid or unaccepted credential with 401 and admits a valid one", async listener => {
    const f = await fixture("token");
    expect(f.runtime.largeRequestCredentials(listener, none(), null)).toEqual(refusal("unauthenticated", "credential_required", 401));
    expect(f.runtime.largeRequestCredentials(listener, presentedBearer(token("wsi")), null)).toEqual(refusal("unauthenticated", expect.any(String), 401));
    expect(f.runtime.largeRequestCredentials(listener, presentedBearer(f.agentSecret), null)).toEqual(refusal("unauthenticated", "credential_not_accepted_here", 401));
    expect(f.runtime.largeRequestCredentials(listener, presentedBearer(f.installationSecret), null)).toEqual({ ok: true });
  });

  it.each(["api", "mcp"] as const)("%s in better-auth mode: admits an active agent token and refuses an unknown one or the installation token", async listener => {
    const f = await fixture("better-auth");
    expect(f.runtime.largeRequestCredentials(listener, none(), null)).toEqual(refusal("unauthenticated", "credential_required", 401));
    expect(f.runtime.largeRequestCredentials(listener, presentedBearer(token("wts")), null)).toEqual(refusal("unauthenticated", expect.any(String), 401));
    expect(f.runtime.largeRequestCredentials(listener, presentedBearer(f.installationSecret), null)).toEqual(refusal("unauthenticated", "installation_token_in_account_mode", 401));
    expect(f.runtime.largeRequestCredentials(listener, presentedBearer(f.agentSecret), null)).toEqual({ ok: true });
  });

  it("refuses an agent token revoked since it was issued", async () => {
    const f = await fixture("better-auth");
    expect(f.runtime.largeRequestCredentials("mcp", presentedBearer(f.agentSecret), null)).toEqual({ ok: true });
    await f.revoke();
    expect(f.runtime.largeRequestCredentials("mcp", presentedBearer(f.agentSecret), null)).toMatchObject({ ok: false, error: { category: "unauthenticated", status: 401 } });
    expect(f.runtime.largeRequestCredentials("api", presentedBearer(f.agentSecret), null)).toMatchObject({ ok: false, error: { category: "unauthenticated", status: 401 } });
  });

  it("admits a worker as the token of its mode", async () => {
    const token_ = await fixture("token"), accounts = await fixture("better-auth");
    expect(token_.runtime.largeRequestCredentials("worker", none(), null)).toEqual(refusal("unauthenticated", "credential_required", 401));
    expect(token_.runtime.largeRequestCredentials("worker", presentedBearer(token_.agentSecret), null)).toEqual(refusal("unauthenticated", "credential_not_accepted_here", 401));
    expect(token_.runtime.largeRequestCredentials("worker", presentedBearer(token_.installationSecret), null)).toEqual({ ok: true });
    expect(accounts.runtime.largeRequestCredentials("worker", presentedBearer(accounts.installationSecret), null)).toEqual(refusal("unauthenticated", "installation_token_in_account_mode", 401));
    expect(accounts.runtime.largeRequestCredentials("worker", presentedBearer(accounts.agentSecret), null)).toEqual({ ok: true });
  });

  it("checks no unix request and refuses on a closed listener", async () => {
    const f = await fixture("token", { api: () => false, mcp: () => true, worker: () => true, unix: () => true });
    for (const listener of ["unix", "offline"]) {
      expect(f.runtime.largeRequestCredentials(listener as "api", presentedBearer(f.installationSecret), null))
        .toEqual(refusal("unauthenticated", "large_request_listener_excluded", 401));
    }
    expect(f.runtime.largeRequestCredentials("api", presentedBearer(f.installationSecret), null)).toMatchObject({ ok: false, error: { status: 401 } });
    expect(f.runtime.largeRequestCredentials("mcp", presentedBearer(f.installationSecret), null)).toEqual({ ok: true });
  });

  it("answers contention as busy without queueing, and touches no coordination storage", async () => {
    const f = await fixture("better-auth");
    const sessions = vi.spyOn(f.store, "coordinationSessions");
    // The store's getter answers a fresh object each time: pin one so its members can be observed.
    const admission = f.store.admission;
    vi.spyOn(f.store, "admission", "get").mockReturnValue(admission);
    const tryRun = vi.spyOn(admission, "tryRun").mockReturnValueOnce({ ran: false });
    const run = vi.spyOn(admission, "run");
    expect(f.runtime.largeRequestCredentials("mcp", presentedBearer(f.agentSecret), null)).toEqual(refusal("busy", "admission_refused", 503));
    expect(f.runtime.largeRequestCredentials("mcp", presentedBearer(f.agentSecret), null)).toEqual({ ok: true });
    expect(tryRun).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
    expect(sessions).not.toHaveBeenCalled();
  });
});

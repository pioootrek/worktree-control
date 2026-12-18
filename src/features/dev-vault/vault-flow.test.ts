import { afterEach, describe, expect, it, vi } from "vitest";
import { FAKE_DOTENV, vaultFixture } from "@/server/modules/dev-vault/test-fixture";
import { devVaultFailure, executeDevVault } from "@/server/transports/dev-vault";
import { DevVaultOperations } from "@/server/modules/dev-vault";
import { ProjectLifecycle } from "@/server/modules/lifecycle";
import { ProcessManager } from "@/server/process-manager";
import { resolveControllerAuthentication } from "@/server/modules/authentication/controller-authentication";
import type { AuthenticatedPrincipal } from "@/server/modules/identity";
import { OwnerVaultSession } from "./owner-session";
import {
  grantState, requestState, VaultClientError, vaultGrantSchema, vaultInspectSchema, vaultListSchema, vaultProfileSchema, vaultReadSchema, vaultRequestSchema, vaultRequestsSchema,
} from "./vault-model";

/** Fake, fixture-only values. No real credential or key material is used. */
const FAKE_VALUE = "FAKE_DEV_ONLY_VALUE_987654321";
const FAKE_PATCH = "FAKE_DEV_PATCH_NAME=FAKE_DEV_PATCH_VALUE_123";
const VALUES = ["FAKE_DEV_KEY_NAME", FAKE_VALUE];
/**
 * Test-only sentinel for the synthetic historical owner session (`f.owner`).
 * Owner sessions were retired (D3-1a): no such credential is stored or
 * issued, the real identity service refuses this string, and only the
 * historical mock route below admits it, for `f.vault` tests. It is not a
 * login and not a product path.
 */
const HISTORICAL_OWNER_SESSION = "wts_historical-owner-session-test-sentinel";
let fixture: ReturnType<typeof vaultFixture> | null = null;
afterEach(() => { vi.restoreAllMocks(); fixture?.close(); fixture = null; });

/** What `/api/identity` once described for the historical owner session; built by the test, never by the identity service. */
function historicalOwnerIdentity(f: ReturnType<typeof vaultFixture>) {
  return {
    principal: { id: f.owner.principalId, kind: "owner", status: "active" },
    credential: { id: f.owner.credentialId, kind: "owner_session", label: "Historical owner session (test stand-in)", expiresAt: null },
    knowledgeGrants: [],
  };
}

/**
 * Routes the browser client's requests to the controller service, as the HTTP route does.
 *
 * - `product`: every bearer goes through the controller's own resolution
 *   (`resolveControllerAuthentication` over the real authentication and
 *   identity services) to `f.productVault`, the Vault as the controller
 *   composes it.
 * - `historical`: the explicit historical mock route. It admits exactly one
 *   extra bearer, {@link HISTORICAL_OWNER_SESSION}, as `f.owner`, and sends
 *   every call to `f.vault`, the Vault with the fixture's isolated
 *   retired-owner stand-in. Every other bearer is resolved as in `product`.
 */
function controllerFetch(f: ReturnType<typeof vaultFixture>, route: "historical" | "product" = "historical") {
  const lifecycle = new ProjectLifecycle(f.store, new ProcessManager());
  const vault = new DevVaultOperations(route === "historical" ? f.vault : f.productVault, lifecycle);
  let expireNextProof = false;
  const calls: Array<{ path: string; authorization: string; body: string }> = [];
  let dropNextResponse: "headers" | "body" | null = null;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", Date: new Date(f.now).toUTCString() } });
  const send: typeof fetch = async (input, init) => {
    const path = new URL(String(input), "http://127.0.0.1:3410").pathname;
    const authorization = new Headers(init?.headers).get("Authorization") ?? "";
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ path, authorization, body });
    const bearer = authorization.replace(/^Bearer /, "") || null;
    const historical = route === "historical" && bearer === HISTORICAL_OWNER_SESSION;
    const resolved = historical ? null : resolveControllerAuthentication({ authentication: f.authentication, identity: f.identity }, { bearer, legacySecretValid: () => false });
    const actor: AuthenticatedPrincipal | null = historical ? f.owner : resolved?.kind === "legacy" ? null : resolved?.actor ?? null;
    if (!actor) return json(401, { error: "invalid" });
    if (path === "/api/identity") {
      if (historical) return json(200, historicalOwnerIdentity(f));
      try { return json(200, f.identity.describeIdentity(actor)); } catch { return json(401, { error: "invalid" }); }
    }
    // The vault never reads account administration (D3-1a removed its label lookup); any such call is a defect.
    if (path.startsWith("/api/identity/admin") || path.startsWith("/api/operations/")) return json(404, { error: "not a vault route" });
    let response: Response;
    try {
      let release!: () => void;
      const blocking = new Promise<void>(resolve => { release = resolve; });
      const gate = expireNextProof ? lifecycle.serialized(f.project.id, async () => blocking) : null;
      const executing = executeDevVault(vault, JSON.parse(body), actor);
      if (gate) { expireNextProof = false; f.advance(61_000); release(); }
      response = json(200, await executing);
    }
    catch (error) { const failure = devVaultFailure(error); response = json(failure.status, failure.body); }
    if (dropNextResponse) {
      const mode = dropNextResponse; dropNextResponse = null;
      if (mode === "headers") throw new TypeError("connection reset after commit");
      return new Response(new ReadableStream({ start(stream) { stream.error(new TypeError("body connection reset after commit")); } }), { status: response.status });
    }
    return response;
  };
  return { send, calls, expireNextProof: () => { expireNextProof = true; }, dropNextResponse: (mode: "headers" | "body" = "headers") => { dropNextResponse = mode; } };
}

/** Spies on every store read that lists or looks up accounts or their tokens; the Vault flow must call none. */
function accountLookups(f: ReturnType<typeof vaultFixture>) {
  return (["accountAdministration", "humanAccounts", "listPrincipals", "listPrincipalCredentials"] as const).map(name => vi.spyOn(f.store, name));
}

async function connected(browserOffset = 0, serverMillis = 0) {
  const f = fixture = vaultFixture();
  f.advance(serverMillis);
  const controller = controllerFetch(f);
  const session = new OwnerVaultSession({ fetch: controller.send, now: () => Date.parse(f.now) + browserOffset });
  const pem = f.pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  await session.connect(HISTORICAL_OWNER_SESSION, pem);
  const run = (intent: string, operation: Parameters<OwnerVaultSession["run"]>[2]) => session.run(f.project.id, intent, operation);
  const code = (promise: Promise<unknown>) => promise.then(() => "ok", (error: unknown) => error instanceof VaultClientError ? error.code : "other");
  return { f, controller, session, pem, run, code };
}

// The owner path below is the historical owner-session path, reached only through
// the explicit historical mock route and the fixture's retired-owner stand-in
// (`f.vault`). It keeps the browser's signing, retry, expiry, refusal and privacy
// behaviour proven; the last group shows the controller's composition refuses it.
describe("historical owner-session GUI vault flow (test-only stand-in)", () => {
  it("requires the historical owner session and its matching key before signing anything", async () => {
    const f = fixture = vaultFixture();
    const controller = controllerFetch(f);
    const session = new OwnerVaultSession({ fetch: controller.send, now: () => Date.parse(f.now) });
    const pem = f.pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const reason = (promise: Promise<unknown>) => promise.then(() => "ok", (error: unknown) => error instanceof VaultClientError ? error.code : "other");
    expect(await reason(session.connect(f.first.token, pem))).toBe("not_owner_session");
    expect(await reason(session.connect("wts_not-a-real-token", pem))).toBe("session_invalid");
    expect(session.connected).toBe(false);
    expect(await reason(session.run(f.project.id, "list", { operation: "list" }))).toBe("locked");
    // The sentinel is admitted by this route only: the real identity service refuses it.
    expect(() => f.identity.authenticateBearer(HISTORICAL_OWNER_SESSION)).toThrow();
    // A key that does not match the controller's verifier connects locally but every operation is denied.
    const wrongKey = (await import("node:crypto")).generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    await session.connect(HISTORICAL_OWNER_SESSION, wrongKey);
    expect(await reason(session.run(f.project.id, "list", { operation: "list" }))).toBe("vault_denied");
    expect(controller.calls.filter(call => call.path === "/api/dev-vault")).toHaveLength(1);
  });

  it("imports fake DEV values, lists metadata only, and returns values only for an explicit signed read", async () => {
    const { f, controller, run, pem } = await connected();
    const imported = vaultProfileSchema.parse(await run("import", { operation: "import", dotenv: "FAKE_GUI_NAME=FAKE_GUI_VALUE_42" }));
    expect(imported.revision).toBe(1);
    const list = await run("list", { operation: "list" });
    expect(JSON.stringify(list)).not.toContain("FAKE_GUI_VALUE_42");
    expect(JSON.stringify(list)).not.toContain(FAKE_VALUE);
    expect(vaultListSchema.parse(list).profiles.map(profile => profile.profileId).sort()).toEqual([f.imported.profileId, imported.profileId].sort());
    const read = vaultReadSchema.parse(await run(`read:${imported.profileId}:1`, { operation: "read", profileId: imported.profileId, revision: 1 }));
    expect(read.environment).toEqual({ FAKE_GUI_NAME: "FAKE_GUI_VALUE_42" });
    // The private key never leaves the browser; only the historical session sentinel is a bearer.
    const pemBody = pem.split("\n").slice(1, -2).join("");
    for (const call of controller.calls) {
      expect(call.body).not.toContain("PRIVATE KEY");
      expect(call.body).not.toContain(pemBody);
      expect(call.authorization).toBe(`Bearer ${HISTORICAL_OWNER_SESSION}`);
    }
    // Server parse failures surface only as a fixed code; no line, name or value text.
    const failure = await run("import", { operation: "import", dotenv: "export FAKE_BAD=FAKE_BAD_VALUE" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(VaultClientError);
    expect((failure as VaultClientError).code).toBe("vault_invalid_request");
    expect(String((failure as Error).message)).toBe("vault_invalid_request");
  });

  it("inspects a write patch and conservatively marks its timed grant stale after the revision advances", async () => {
    const { f, run, code } = await connected();
    const request = f.request("write", { dotenv: FAKE_PATCH, source: "inline-dotenv" });
    const listed = vaultRequestsSchema.parse(await run("requests", { operation: "requests" }));
    expect(JSON.stringify(listed)).not.toContain("FAKE_DEV_PATCH");
    const pending = listed.requests.find(item => item.id === request.id)!;
    expect(requestState(pending, [{ ...f.imported, createdAt: f.now, updatedAt: f.now }], Date.parse(f.now))).toBe("pending");
    const inspected = vaultInspectSchema.parse(await run(`inspect:${request.id}`, { operation: "inspect-request", requestId: request.id }));
    expect(inspected.proposal).toEqual({ FAKE_DEV_PATCH_NAME: "FAKE_DEV_PATCH_VALUE_123" });
    const grant = vaultGrantSchema.parse(await run("approve", { operation: "approve", requestId: request.id, revision: request.revision, lifetime: "15-minutes" }));
    expect(grant.lifetime).toBe("15-minutes");
    // The agent applies the immutable patch; the second write, even within 15 minutes, conflicts.
    f.execute({ operation: "write", grantId: grant.id }, f.first.actor);
    expect(() => f.execute({ operation: "write", grantId: grant.id }, f.first.actor)).toThrow("vault_conflict");
    const after = vaultRequestsSchema.parse(await run("requests", { operation: "requests" }));
    const profiles = vaultListSchema.parse(await run("list", { operation: "list" })).profiles;
    expect(profiles.find(profile => profile.profileId === f.imported.profileId)!.revision).toBe(2);
    expect(grantState(after.grants.find(item => item.id === grant.id)!, after.requests.find(item => item.id === request.id), profiles, Date.parse(f.now))).toBe("stale");
    // A request whose revision was overtaken by an owner update is stale; approval conflicts.
    const late = vaultRequestSchema.parse(f.request("read", { revision: 2 }));
    await run("update", { operation: "update", profileId: f.imported.profileId, revision: 2, dotenv: "FAKE_OWNER_UPDATE=FAKE_OWNER_VALUE" });
    const updated = vaultListSchema.parse(await run("list", { operation: "list" })).profiles;
    expect(requestState(late, updated, Date.parse(f.now))).toBe("stale");
    expect(await code(run("approve-late", { operation: "approve", requestId: late.id, revision: 2, lifetime: "once" }))).toBe("vault_conflict");
  });

  it.each(["once", "15-minutes", "until-revoked"] as const)("does not claim an unused %s write was applied after an owner update", async lifetime => {
    const { f, run } = await connected();
    const request = f.request("write", { dotenv: FAKE_PATCH, source: "inline-dotenv" });
    const grant = f.approve(request, lifetime);
    await run("update", { operation: "update", ...f.imported, dotenv: "FAKE_OWNER_UPDATE=FAKE_OWNER_VALUE" });
    const after = vaultRequestsSchema.parse(await run("requests", { operation: "requests" }));
    const profiles = vaultListSchema.parse(await run("list", { operation: "list" })).profiles;
    const currentGrant = after.grants.find(item => item.id === grant.id)!;
    expect(currentGrant.consumedBy).toBeNull();
    expect(grantState(currentGrant, after.requests.find(item => item.id === request.id), profiles, Date.parse(f.now))).toBe("stale");
  });

  it("keeps read, write and use independent, and rejects, revokes and expires safely", async () => {
    const { f, run, code, controller, session } = await connected();
    const read = f.request("read"), use = f.request("use", { binding: { commit: "a".repeat(40), presetId: "node:test", commandDigest: "b".repeat(64), workerId: "00000000-0000-4000-8000-0000000000aa" } });
    const rejected = f.request("write", { dotenv: FAKE_PATCH, source: "inline-dotenv" });
    const readGrant = vaultGrantSchema.parse(await run("approve-read", { operation: "approve", requestId: read.id, revision: 1, lifetime: "until-revoked" }));
    const useGrant = vaultGrantSchema.parse(await run("approve-use", { operation: "approve", requestId: use.id, revision: 1, lifetime: "once" }));
    expect(await code(run("reject", { operation: "reject", requestId: rejected.id }))).toBe("ok");
    // A read grant cannot write or use; a use grant never delivers values.
    expect(() => f.execute({ operation: "write", grantId: readGrant.id }, f.first.actor)).toThrow("vault_denied");
    expect(() => f.execute({ operation: "use", ...f.imported, grantId: useGrant.id, binding: (use as unknown as { binding: unknown }).binding }, f.first.actor)).toThrow("vault_use_unavailable");
    expect((f.execute({ operation: "read", ...f.imported, grantId: readGrant.id }, f.first.actor) as { environment: Record<string, string> }).environment).toEqual({ FAKE_DEV_KEY_NAME: FAKE_VALUE });
    // Another credential of a different agent cannot use the grant.
    expect(() => f.execute({ operation: "read", ...f.imported, grantId: readGrant.id }, f.second.actor)).toThrow("vault_denied");
    expect(await code(run("revoke", { operation: "revoke", grantId: readGrant.id }))).toBe("ok");
    expect(() => f.execute({ operation: "read", ...f.imported, grantId: readGrant.id }, f.first.actor)).toThrow("vault_denied");
    // Rejected requests cannot be approved later; expired ones are denied.
    expect(await code(run("approve-rejected", { operation: "approve", requestId: rejected.id, revision: 1, lifetime: "once" }))).toBe("vault_denied");
    const expiring = vaultRequestSchema.parse(f.request("read"));
    f.advance(16 * 60_000);
    expect(requestState(expiring, [{ ...f.imported, createdAt: f.now, updatedAt: f.now }], Date.parse(f.now))).toBe("expired");
    expect(await code(run("approve-expired", { operation: "approve", requestId: expiring.id, revision: 1, lifetime: "once" }))).toBe("vault_denied");
    // The owner session reads no account or token metadata: no identity administration or account operation was called.
    expect(controller.calls.filter(call => call.path.startsWith("/api/identity/admin") || call.path.startsWith("/api/operations/"))).toEqual([]);
    session.lock();
    expect(session.ownerToken()).toBeNull();
    expect(await code(run("list", { operation: "list" }))).toBe("locked");
  });

  it.each([[2000, 0], [2000, 999], [-2000, 0], [0, 500], [2999, 500]])("signs acceptable proofs with browser offset %i ms and server fraction %i ms", async (offset, fraction) => {
    const { f, run, controller } = await connected(offset, fraction);
    expect(vaultListSchema.parse(await run("list", { operation: "list" })).profiles).toHaveLength(1);
    const call = controller.calls.find(call => call.path === "/api/dev-vault")!;
    const age = Date.parse(f.now) - Date.parse(JSON.parse(call.body).proof.issuedAt);
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThanOrEqual(2000);
  });

  it.each([false, true])("re-signs a queued expired import without duplicating a previous uncertain commit (%s)", async lostResponse => {
    const { f, run, controller, session, code } = await connected();
    const operation = { operation: "import" as const, dotenv: FAKE_DOTENV };
    if (lostResponse) {
      controller.dropNextResponse("body");
      expect(await code(run("import", operation))).toBe("transport");
    }
    const before = f.store.devVault.load(f.project.id);
    controller.expireNextProof();
    expect(await code(run("import", operation))).toBe("vault_proof_expired");
    expect(session.connected).toBe(true);
    expect(f.store.devVault.load(f.project.id)).toEqual(before);
    const recovered = vaultProfileSchema.parse(await run("import", operation));
    const attempts = controller.calls.filter(call => call.path === "/api/dev-vault").map(call => JSON.parse(call.body));
    expect(attempts).toHaveLength(lostResponse ? 3 : 2);
    expect(new Set(attempts.map(call => call.command.operationId)).size).toBe(1);
    expect(attempts.at(-1).proof.issuedAt).not.toBe(attempts.at(-2).proof.issuedAt);
    const profiles = vaultListSchema.parse(await run("list", { operation: "list" })).profiles;
    expect(profiles).toHaveLength(2);
    expect(profiles.some(profile => profile.profileId === recovered.profileId)).toBe(true);
  });

  it.each(["headers", "body"] as const)("retries an import interrupted during %s with the same operation ID", async mode => {
    const { f, run, controller } = await connected();
    controller.dropNextResponse(mode);
    const first = await run("import", { operation: "import", dotenv: FAKE_DOTENV }).catch((error: unknown) => error);
    expect((first as VaultClientError).code).toBe("transport");
    const retried = vaultProfileSchema.parse(await run("import", { operation: "import", dotenv: FAKE_DOTENV }));
    const sent = controller.calls.filter(call => call.path === "/api/dev-vault" && call.body.includes("\"import\"")).map(call => JSON.parse(call.body).command.operationId);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe(sent[1]);
    expect(vaultListSchema.parse(await run("list", { operation: "list" })).profiles).toHaveLength(2);
    expect(retried.profileId).not.toBe(f.imported.profileId);
    // A different draft is a new operation.
    await run("import", { operation: "import", dotenv: "FAKE_OTHER=FAKE_OTHER_VALUE" });
    const ids = controller.calls.filter(call => call.path === "/api/dev-vault" && call.body.includes("\"import\"")).map(call => JSON.parse(call.body).command.operationId);
    expect(new Set(ids).size).toBe(2);
  });
});

// Present-day callers meet the Vault as the controller composes it: the real
// identity service and `f.productVault`, with no historical session admitted.
describe("present-day callers against the controller's Vault composition (D3-1a)", () => {
  const reason = (promise: Promise<unknown>) => promise.then(() => "ok", (error: unknown) => error instanceof VaultClientError ? error.code : "other");

  it("lets no current credential or the retired owner session unlock signing, and looks up no account", async () => {
    const f = fixture = vaultFixture();
    const controller = controllerFetch(f, "product");
    const lookups = accountLookups(f);
    const session = new OwnerVaultSession({ fetch: controller.send, now: () => Date.parse(f.now) });
    const pem = f.pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    expect(() => f.identity.authenticateBearer(HISTORICAL_OWNER_SESSION)).toThrow();
    const attempts: Array<[string, string]> = [
      // The retired historical session and an owner-session-shaped token are no credentials at all.
      [HISTORICAL_OWNER_SESSION, "session_invalid"], ["wts_retired-owner-session-never-issued", "session_invalid"],
      // Real present-day credentials authenticate, but none is an owner session.
      [f.first.token, "not_owner_session"], [f.second.token, "not_owner_session"], [f.installationToken, "not_owner_session"],
    ];
    for (const [token, expected] of attempts) {
      expect(await reason(session.connect(token, pem))).toBe(expected);
      expect(session.connected).toBe(false);
      expect(session.ownerToken()).toBeNull();
      expect(await reason(session.run(f.project.id, "list", { operation: "list" }))).toBe("locked");
    }
    // Each attempt only asked who the bearer is; nothing was signed or sent to the Vault or account administration.
    expect(controller.calls.map(call => call.path)).toEqual(attempts.map(() => "/api/identity"));
    for (const call of controller.calls) expect(call.body).toBe("");
    for (const lookup of lookups) expect(lookup).not.toHaveBeenCalled();
  });

  it("refuses signed owner commands from current callers and the retired session without effects or plaintext; agents keep their own actions", async () => {
    const f = fixture = vaultFixture();
    // Historical fixture state: an approved read grant and a pending request of the first agent.
    const grant = f.approve(f.request("read"), "until-revoked"), pending = f.request("read");
    const controller = controllerFetch(f, "product");
    const lookups = accountLookups(f);
    const before = f.store.devVault.load(f.project.id);
    const post = async (token: string, body: unknown) => {
      const response = await controller.send("/api/dev-vault", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, text: await response.text() };
    };
    const ownerOnly: Record<string, unknown>[] = [
      { operation: "list" }, { operation: "audit" }, { operation: "read", ...f.imported },
      { operation: "import", dotenv: "FAKE_REFUSED_NAME=FAKE_REFUSED_VALUE" }, { operation: "update", ...f.imported, dotenv: "FAKE_REFUSED_NAME=FAKE_REFUSED_VALUE" },
      { operation: "inspect-request", requestId: pending.id }, { operation: "approve", requestId: pending.id, revision: pending.revision, lifetime: "until-revoked" },
      { operation: "reject", requestId: pending.id }, { operation: "revoke", grantId: grant.id },
    ];
    const callers: Array<[string, Parameters<typeof f.proof>[1], number]> = [
      [f.first.token, f.first.actor, 403], [f.installationToken, f.installation, 403],
      // An authentic proof for the retired session does not make its bearer a credential.
      [HISTORICAL_OWNER_SESSION, f.owner, 401],
    ];
    for (const input of ownerOnly) {
      for (const [token, signer, status] of callers) {
        const command = f.command(input);
        for (const body of [{ command, proof: f.proof(command, signer) }, { command }]) {
          const refused = await post(token, body);
          expect(refused.status).toBe(status);
          if (status === 403) expect(JSON.parse(refused.text).code).toBe("vault_denied");
          for (const value of [...VALUES, "FAKE_REFUSED_NAME", "FAKE_REFUSED_VALUE", pending.id]) expect(refused.text).not.toContain(value);
        }
      }
    }
    expect(f.store.devVault.load(f.project.id)).toEqual(before);

    // Positive controls through the same composition: an agent requests, lists only its own requests and reads with its grant.
    const created = await post(f.first.token, { command: f.command({ operation: "request", ...f.imported, permission: "read" }) });
    expect(created.status).toBe(200);
    const ownRequest = vaultRequestSchema.parse(JSON.parse(created.text).result);
    const othersRequest = await post(f.second.token, { command: f.command({ operation: "request", ...f.imported, permission: "read" }) });
    expect(othersRequest.status).toBe(200);
    const listed = await post(f.first.token, { command: f.command({ operation: "requests" }) });
    expect(listed.status).toBe(200);
    const ownIds = vaultRequestsSchema.parse(JSON.parse(listed.text).result).requests.map(request => request.id);
    expect(ownIds).toEqual(expect.arrayContaining([ownRequest.id, pending.id]));
    expect(ownIds).not.toContain(vaultRequestSchema.parse(JSON.parse(othersRequest.text).result).id);
    const read = { command: f.command({ operation: "read", ...f.imported, grantId: grant.id }) };
    const granted = await post(f.first.token, read);
    expect(granted.status).toBe(200);
    expect(vaultReadSchema.parse(JSON.parse(granted.text).result).environment).toEqual({ FAKE_DEV_KEY_NAME: FAKE_VALUE });
    // The grant stays bound to its requester.
    const foreign = await post(f.second.token, { command: f.command({ operation: "read", ...f.imported, grantId: grant.id }) });
    expect(foreign.status).toBe(403);
    for (const value of VALUES) expect(foreign.text).not.toContain(value);
    expect(controller.calls.filter(call => call.path !== "/api/dev-vault")).toEqual([]);
    for (const lookup of lookups) expect(lookup).not.toHaveBeenCalled();
  });
});

// test-tier: heavy (durable SQLite stores)
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import type { AuthenticationProviderQueries } from "@/server/infrastructure/sqlite/authentication-provider-queries";
import { AuthenticationProviderRuntime, startAuthenticationProvider, type LocalAdministrationHooks } from "./provider-runtime";
import {
  AUTHENTICATION_PROVIDER_CONTRACT_VERSION, type AuthenticationProviderHost, type AuthenticationProviderInstance, type AuthenticationProviderModule,
  type AuthenticationProviderReadiness, type LocalAdministrationControl, type LocalProvisionInput, type LocalRecoveryInput, type ProviderSubjectMapping, type VerifiedProviderSession,
} from "./provider-contract";
import type { ProviderSessionState } from "./account-protection";
import { SessionIssuance } from "./session-issuance";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, opened };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** Real single-connection borrowing, with controlled provider claims and committed state. */
function fixture(supported = true) {
  const root = mkdtempSync(join(tmpdir(), "provider-runtime-"));
  const store = new SqliteStateStore(join(root, "state.sqlite3"));
  const storage = store.authenticationProviderStorage();
  const createdAt = new Date(Date.now() - 1_000).toISOString();
  const deadline = new Date(Date.now() + 60_000).toISOString();
  const session: VerifiedProviderSession = { providerId: "better-auth", sessionId: "fixture-session", subject: "fixture-subject", createdAt,
    expiresAt: new Date(Date.now() + 120_000).toISOString(), authentication: { method: "password", factors: 1 } };
  const state: ProviderSessionState = { principalKind: "human", principalId: "fixture-person", mappingLinkedAt: createdAt,
    subject: session.subject, createdAt, expiresAt: session.expiresAt, currentBinding: null,
    evidence: { sessionId: session.sessionId, subject: session.subject, method: "password", authenticatedAt: createdAt, originalDeadline: deadline,
      generation: 1, policyRevision: 1, credential: null, credentialBinding: null, attemptId: "fixture-attempt" },
    account: { generation: 1, policyRevision: 1, totpSelected: false, passkeySelected: false, consistent: true } };
  vi.spyOn(storage, "currentSession").mockReturnValue(state);
  const subjects = storage.subjects("better-auth");
  vi.spyOn(subjects, "resolveActivePrincipal").mockReturnValue(state.principalId);
  const resolveSession = vi.fn<AuthenticationProviderInstance["resolveSession"]>().mockResolvedValue(session);
  const instance: AuthenticationProviderInstance = {
    initialize: vi.fn(), handle: vi.fn(), signOut: vi.fn(), resolveSession, provisionLocal: vi.fn(), recoverLocal: vi.fn(),
    revokeSession: vi.fn(), revokeSubjectSessions: vi.fn(), dispose: vi.fn(async () => {}),
  };
  const provider: AuthenticationProviderModule = { providerId: "better-auth", contractVersion: AUTHENTICATION_PROVIDER_CONTRACT_VERSION,
    storageRevision: 3, implementationVersion: "0.0.0-proof.5", create: () => instance };
  const runtime = new AuthenticationProviderRuntime({ entry: "unused", providerId: "better-auth", storage,
    options: { baseURL: "https://fixture.invalid/api/auth", secret: "fixture-only-signing-secret-unused", clientIpHeader: "x-fixture-ip" } }, provider, instance, storage.createProviderConnection(), subjects,
    new AsyncLocalStorage(), { providerId: provider.providerId, implementationVersion: provider.implementationVersion, schema: "verified",
      library: { name: "better-auth", version: supported ? "1.7.14" : "unsupported" } }, storage.protection("better-auth"), undefined,
    new SessionIssuance(storage.sessionIssuance(), null));
  cleanups.push(async () => { try { await runtime.dispose(); } finally { store.close(); rmSync(root, { recursive: true, force: true }); } });
  return { runtime, storage, resolveSession, session, state, deadline };
}

describe("provider runtime session eligibility", () => {
  it("is synchronous, current and not cached", () => {
    const { runtime, storage } = fixture();
    expect(runtime.isSessionAuthorityEligible()).toBe(true);
    const available = vi.spyOn(storage, "available").mockReturnValue(false);
    expect(runtime.isSessionAuthorityEligible()).toBe(false);
    available.mockReturnValue(true);
    expect(runtime.isSessionAuthorityEligible()).toBe(true);
  });

  it("refuses as soon as disposal starts", async () => {
    const { runtime } = fixture();
    const disposal = runtime.dispose();
    expect(runtime.isSessionAuthorityEligible()).toBe(false);
    await disposal;
    expect(runtime.isSessionAuthorityEligible()).toBe(false);
  });

  it("refuses unsupported session authority without consulting storage", () => {
    const { runtime, storage } = fixture(false);
    const available = vi.spyOn(storage, "available");
    expect(runtime.isSessionAuthorityEligible()).toBe(false);
    expect(available).not.toHaveBeenCalled();
  });

  it("absorbs a storage check that throws", () => {
    const { runtime, storage } = fixture();
    vi.spyOn(storage, "available").mockImplementation(() => { throw new Error("fixture storage failure"); });
    expect(runtime.isSessionAuthorityEligible()).toBe(false);
  });

  it.each([1, "true", null, undefined, {}, Promise.resolve(true)])("refuses a non-boolean storage answer (%s)", answer => {
    const { runtime, storage } = fixture();
    vi.spyOn(storage, "available").mockReturnValue(answer as boolean);
    expect(runtime.isSessionAuthorityEligible()).toBe(false);
  });

  it("handles a rejected thenable without returning a promise", async () => {
    const { runtime, storage } = fixture();
    vi.spyOn(storage, "available").mockReturnValue(Promise.reject(new Error("fixture failure")) as unknown as boolean);
    expect(runtime.isSessionAuthorityEligible()).toBe(false);
    await Promise.resolve();
  });
});

describe("request-scoped provider session resolution", () => {
  it("returns resolve's public value and forwards the same headers under one borrow", async () => {
    const { runtime, storage, resolveSession, session, state, deadline } = fixture();
    const headers = new Headers();
    const expected = await runtime.resolve(headers);
    const borrow = vi.spyOn(storage, "borrow");
    const request = runtime.resolveRequest(headers);
    await expect(request.result).resolves.toEqual(expected);
    await request.settled;
    expect(expected).toEqual({ session: { ...session, expiresAt: deadline }, principalId: state.principalId });
    expect(resolveSession).toHaveBeenLastCalledWith(headers);
    expect(borrow).toHaveBeenCalledOnce();
    const actor = await runtime.authenticateRequest(headers).result;
    expect(actor).toMatchObject({ principalId: state.principalId, principalKind: "human", authenticationMethod: "provider_session" });
    expect(runtime.isCurrentProviderSession(actor!, new Date().toISOString())).toBe(true);
  });

  it.each(["resolveRequest", "authenticateRequest"] as const)("%s returns null when the provider finds no session", async method => {
    const { runtime, resolveSession } = fixture();
    resolveSession.mockResolvedValue(null);
    const request = runtime[method](new Headers());
    await expect(request.result).resolves.toBeNull();
    await request.settled;
    await expect(runtime.resolve(new Headers())).resolves.toBeNull();
  });

  it.each(["resolveRequest", "authenticateRequest"] as const)("%s cancels queued work without entering the provider", async method => {
    const { runtime, storage, resolveSession } = fixture();
    const entered = gate(), resume = gate();
    const held = storage.borrow(async () => { entered.open(); await resume.opened; });
    await entered.opened;
    try {
      const abort = new AbortController();
      const request = runtime[method](new Headers(), { signal: abort.signal });
      abort.abort();
      await expect(request.result).rejects.toMatchObject({ name: "ExclusiveConnectionError", code: "cancelled" });
      await request.settled;
      expect(resolveSession).not.toHaveBeenCalled();
    } finally { resume.open(); await held; }
    expect(resolveSession).not.toHaveBeenCalled();
  });

  it.each(["resolveRequest", "authenticateRequest"] as const)("%s retains started work after abort until the provider returns", async method => {
    const { runtime, resolveSession, session } = fixture();
    const entered = gate(), resume = gate();
    resolveSession.mockImplementationOnce(async () => { entered.open(); await resume.opened; return session; });
    const abort = new AbortController();
    const request = runtime[method](new Headers(), { signal: abort.signal });
    let resultFinished = false, settled = false;
    void request.result.finally(() => { resultFinished = true; });
    void request.settled.then(() => { settled = true; });
    try {
      await entered.opened;
      abort.abort();
      await Promise.resolve();
      expect(resultFinished).toBe(false);
      expect(settled).toBe(false);
    } finally { resume.open(); }
    expect(await request.result).not.toBeNull();
    await request.settled;
    expect(settled).toBe(true);
  });

  it.each(["resolveRequest", "authenticateRequest"] as const)("%s keeps settled pending after a borrow rejects before its execution ends", async method => {
    const { runtime, storage, resolveSession, session } = fixture();
    const entered = gate(), resume = gate();
    resolveSession.mockImplementationOnce(async () => { entered.open(); await resume.opened; return session; });
    const abort = new AbortController();
    const borrow = storage.borrow.bind(storage);
    // Model the gate's early public failure while the real single borrow still owns execution.
    vi.spyOn(storage, "borrow").mockImplementationOnce((operation, options) => Promise.race([
      borrow(operation, options),
      new Promise<never>((_, reject) => { abort.signal.addEventListener("abort", () => {
        reject(Object.assign(new Error("Fixture borrow cancelled."), { name: "ExclusiveConnectionError", code: "cancelled" }));
      }, { once: true }); }),
    ]));
    const request = runtime[method](new Headers(), { signal: abort.signal });
    let settled = false;
    void request.settled.then(() => { settled = true; });
    try {
      await entered.opened;
      abort.abort();
      await expect(request.result).rejects.toMatchObject({ code: "cancelled" });
      expect(settled).toBe(false);
    } finally { resume.open(); }
    await request.settled;
    expect(settled).toBe(true);
  });

  it.each(["resolveRequest", "authenticateRequest"] as const)("%s discards a result completed after disposal starts", async method => {
    const { runtime, resolveSession, session } = fixture();
    const entered = gate(), resume = gate();
    resolveSession.mockImplementationOnce(async () => { entered.open(); await resume.opened; return session; });
    const request = runtime[method](new Headers());
    let disposal: Promise<void> | undefined;
    try { await entered.opened; disposal = runtime.dispose(); } finally { resume.open(); }
    await expect(request.result).resolves.toBeNull();
    await request.settled;
    await disposal;
  });

  it.each(["resolveRequest", "authenticateRequest"] as const)("%s discards a result when storage becomes unavailable", async method => {
    const { runtime, storage, resolveSession, session } = fixture();
    const entered = gate(), resume = gate();
    resolveSession.mockImplementationOnce(async () => { entered.open(); await resume.opened; return session; });
    const request = runtime[method](new Headers());
    try { await entered.opened; vi.spyOn(storage, "available").mockReturnValue(false); } finally { resume.open(); }
    await expect(request.result).resolves.toBeNull();
    await request.settled;
  });

  it("rejects unsupported authority immediately while legacy resolve retains its password-only fallback", async () => {
    const { runtime, storage, resolveSession, state } = fixture(false);
    const borrow = vi.spyOn(storage, "borrow");
    for (const method of ["resolveRequest", "authenticateRequest"] as const) {
      const request = runtime[method](new Headers());
      let settled = false;
      void request.settled.then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(true);
      await expect(request.result).rejects.toMatchObject({ code: "provider_unavailable" });
    }
    expect(borrow).not.toHaveBeenCalled();
    expect(resolveSession).not.toHaveBeenCalled();
    await expect(runtime.resolve(new Headers())).resolves.toMatchObject({ principalId: state.principalId, session: { authentication: { method: "password", factors: 1 } } });
  });
});

const PRINCIPAL = "fixture-person";
const SUBJECT = "fixture-subject";
const ACTOR = "fixture-operator";
const EMAIL = "Person@Fixture.Invalid";
const PASSWORD = "fixture-password-0123";
const REVISION = "0123456789abcdef0123456789abcdef";
const LINKED_AT = "2026-12-18T00:00:00.000Z";
/** A provider-connection write the tests can count. Never a real audit event. */
const MARK = "INSERT INTO controller_audit_events(event_type, actor, details_json, created_at) VALUES ('fixture.provider_write', 'fixture', '{}', '2026-12-18T00:00:00.000Z')";
type Step = "commit" | "recheck" | "beforeCommit" | "begin" | "write" | "link" | "record" | "sqlCommit" | "session" | "relink";
const PROVISION: Step[] = ["commit", "begin", "recheck", "write", "link", "record", "beforeCommit", "sqlCommit"];
const RECOVERY: Step[] = ["commit", "begin", "recheck", "write", "record", "beforeCommit", "sqlCommit"];
type Script = (input: LocalProvisionInput | LocalRecoveryInput) => Promise<unknown>;

/**
 * A provider started through the real load path after import, on a real store,
 * so the runtime's gated connection and host apply. Principal and mapping reads
 * are controlled; transaction state, sessions and audit rows are real.
 */
async function administration(options: { readiness?: Partial<Record<keyof AuthenticationProviderReadiness, unknown>>; linked?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "provider-administration-"));
  const store = new SqliteStateStore(join(root, "state.sqlite3"));
  // Filled once the load succeeds; the cleanup disposes it before the store closes, either way.
  const started: { runtime?: AuthenticationProviderRuntime } = {};
  cleanups.push(async () => { try { await started.runtime?.dispose(); } finally { store.close(); rmSync(root, { recursive: true, force: true }); } });
  const storage = store.authenticationProviderStorage();
  const subjects = storage.subjects("better-auth") as AuthenticationProviderQueries;
  vi.spyOn(storage, "subjects").mockReturnValue(subjects);
  const linked = (): ProviderSubjectMapping => ({ providerId: "better-auth", subject: SUBJECT, principalId: PRINCIPAL, status: "active", linkedAt: LINKED_AT, revokedAt: null });
  const world: { mapping: ProviderSubjectMapping | null; kind: "human" | null; emailInUse: boolean } = { mapping: options.linked ? linked() : null, kind: "human", emailInUse: false };
  vi.spyOn(subjects, "activeAccountKind").mockImplementation(() => world.kind);
  vi.spyOn(subjects, "hasSubjectHistory").mockImplementation(() => world.mapping !== null);
  vi.spyOn(subjects, "findByPrincipal").mockImplementation(() => world.mapping);
  vi.spyOn(subjects, "resolveActivePrincipal").mockImplementation(subject => (world.mapping?.subject === subject ? world.mapping.principalId : null));
  vi.spyOn(subjects, "emailInUse").mockImplementation(() => world.emailInUse);
  vi.spyOn(subjects, "link").mockImplementation(value => (world.mapping = { ...linked(), subject: value.subject, principalId: value.principalId }));
  let host!: AuthenticationProviderHost;
  const exec = (sql: string) => host.connection.prepare(sql).run([]);
  const act = (input: LocalProvisionInput | LocalRecoveryInput, step: Step) => {
    const control = input.administration as LocalAdministrationControl;
    const event = "newPassword" in input ? "authentication.provider.password_recovered" : "authentication.provider.account_provisioned";
    switch (step) {
      case "commit": case "recheck": case "beforeCommit": control[step](); break;
      case "begin": exec("begin"); break;
      case "write": exec(MARK); break;
      case "sqlCommit": exec("commit"); break;
      case "link": host.subjects.link({ subject: SUBJECT, principalId: input.principalId, actor: input.actor }); break;
      case "record": host.subjects.record(event, { subject: SUBJECT, principalId: input.principalId, actor: input.actor }); break;
      case "session": host.protection.recordPasswordSession({ sessionId: "fixture-session", subject: SUBJECT, attemptId: "fixture-attempt", now: Date.now() }); break;
      case "relink": world.mapping = { ...linked(), linkedAt: "2026-12-18T00:00:01.000Z" }; break;
    }
  };
  /** Runs steps like a provider would, rolling back what it opened when one throws. */
  const scripted = async (input: LocalProvisionInput | LocalRecoveryInput, steps: Step[]) => {
    try { for (const step of steps) act(input, step); } catch (error) {
      try { exec("rollback"); } catch { /* Nothing was open. */ }
      throw error;
    }
    return { subject: SUBJECT };
  };
  const script: { run: Script } = { run: async () => ({ subject: SUBJECT }) };
  const readiness = { providerId: "better-auth", implementationVersion: "0.0.0-proof.5", library: { name: "better-auth", version: "1.7.14" }, schema: "verified",
    localFactorReset: "v1", localAdministration: "v1", ...options.readiness } as AuthenticationProviderReadiness;
  const instance = {
    initialize: vi.fn(async () => readiness), handle: vi.fn(), signOut: vi.fn(), resolveSession: vi.fn(), revokeSession: vi.fn(), revokeSubjectSessions: vi.fn(), dispose: vi.fn(async () => {}),
    provisionLocal: vi.fn((input: LocalProvisionInput) => script.run(input) as Promise<{ subject: string }>),
    recoverLocal: vi.fn(async (input: LocalRecoveryInput) => { await script.run(input); }),
    recoverLocalWithFactorReset: vi.fn(async (input: LocalRecoveryInput) => { await script.run(input); return { totp: false, passkeys: 0 }; }),
  } satisfies AuthenticationProviderInstance;
  const provider: AuthenticationProviderModule = { providerId: "better-auth", contractVersion: AUTHENTICATION_PROVIDER_CONTRACT_VERSION,
    storageRevision: storage.storageRevision, implementationVersion: "0.0.0-proof.5", create: value => { host = value; return instance; } };
  const runtime = await startAuthenticationProvider({ authenticationProvider: provider }, { entry: "unused", providerId: "better-auth", storage,
    options: { baseURL: "https://fixture.invalid/api/auth", secret: "fixture-only-signing-secret-unused", clientIpHeader: "x-fixture-ip" } });
  started.runtime = runtime;
  const calls: string[] = [];
  const hooks = (overrides: Partial<LocalAdministrationHooks> = {}): LocalAdministrationHooks => ({
    revision: REVISION, authenticationMethod: "provider_session",
    commit: vi.fn(() => { calls.push(`commit:${subjects.inTransaction()}`); }),
    recheck: vi.fn(() => { calls.push(`recheck:${subjects.inTransaction()}`); }),
    ...overrides,
  });
  /** Committed rows only, read in a borrow of their own. */
  const rows = async (where: string) => {
    const reader = storage.createProviderConnection();
    try { return await storage.borrow(async () => reader.prepare(`SELECT event_type, actor, details_json FROM controller_audit_events WHERE ${where} ORDER BY id`).all([]) as Array<{ event_type: string; actor: string; details_json: string }>); }
    finally { reader.close(); }
  };
  const marks = async () => (await rows("event_type = 'fixture.provider_write'")).length;
  const audits = async () => rows("event_type LIKE 'authentication.provider.%'");
  return { runtime, storage, subjects, world, instance, script, scripted, hooks, calls, marks, audits };
}

const provision = { principalId: PRINCIPAL, email: EMAIL, name: "Person", password: PASSWORD, actor: ACTOR };
const recovery = { principalId: PRINCIPAL, newPassword: PASSWORD, actor: ACTOR };

describe("hooked local administration", () => {
  it("crosses outside the transaction, rechecks at entry and audits the revision and method with the change", async () => {
    const f = await administration();
    f.script.run = input => f.scripted(input, PROVISION);
    await expect(f.runtime.provisionLocal(provision, f.hooks())).resolves.toEqual({ subject: SUBJECT });
    expect(f.calls).toEqual(["commit:false", "recheck:true"]);
    expect(await f.marks()).toBe(1);
    const audits = await f.audits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ event_type: "authentication.provider.account_provisioned", actor: ACTOR });
    // IDs, revision and method only: never the email, name or password.
    expect(JSON.parse(audits[0]!.details_json)).toEqual({ providerId: "better-auth", subject: SUBJECT, principalId: PRINCIPAL, revision: REVISION, authenticationMethod: "provider_session" });
    expect(f.instance.provisionLocal.mock.calls[0]![0]).toMatchObject({ ...provision, administration: expect.any(Object) });
  });

  it("recovers through the same decision points and records the revision on each event", async () => {
    const f = await administration({ linked: true });
    f.script.run = input => f.scripted(input, RECOVERY);
    await expect(f.runtime.recoverLocal(recovery, f.hooks())).resolves.toBeUndefined();
    expect(f.calls).toEqual(["commit:false", "recheck:true"]);
    expect((await f.audits()).map(row => [row.event_type, JSON.parse(row.details_json).revision])).toEqual([["authentication.provider.password_recovered", REVISION]]);
    f.script.run = input => f.scripted(input, ["commit", "begin", "recheck", "record", "beforeCommit", "sqlCommit"]);
    await expect(f.runtime.recoverLocal({ ...recovery, factors: "reset" }, f.hooks())).rejects.toMatchObject({ code: "provider_failed" });
  });

  it.each<[string, Step[]]>([
    ["opens its transaction before commit", ["begin", "commit", "recheck", "write", "link", "record", "beforeCommit", "sqlCommit"]],
    ["writes before commit", ["write", "commit", "begin", "recheck", "link", "record", "beforeCommit", "sqlCommit"]],
    ["skips recheck", ["commit", "begin", "write", "link", "record", "beforeCommit", "sqlCommit"]],
    ["rechecks before commit", ["recheck", "commit", "begin", "write", "link", "record", "beforeCommit", "sqlCommit"]],
    ["rechecks outside its transaction", ["commit", "recheck", "begin", "write", "link", "record", "beforeCommit", "sqlCommit"]],
    ["links before recheck", ["commit", "begin", "link", "recheck", "write", "record", "beforeCommit", "sqlCommit"]],
    ["commits twice", ["commit", "commit", "begin", "recheck", "write", "link", "record", "beforeCommit", "sqlCommit"]],
    ["records before it links", ["commit", "begin", "recheck", "write", "record", "link", "beforeCommit", "sqlCommit"]],
    ["skips its audit", ["commit", "begin", "recheck", "write", "link", "beforeCommit", "sqlCommit"]],
    ["issues a session", ["commit", "begin", "recheck", "write", "link", "session", "record", "beforeCommit", "sqlCommit"]],
    ["commits without beforeCommit", ["commit", "begin", "recheck", "write", "link", "record", "sqlCommit"]],
    ["writes after beforeCommit", ["commit", "begin", "recheck", "link", "record", "beforeCommit", "write", "sqlCommit"]],
    ["ignores every decision point", []],
  ])("fails closed and commits nothing when the provider %s", async (_name, steps) => {
    const f = await administration();
    f.script.run = input => f.scripted(input, steps);
    const hooks = f.hooks();
    await expect(f.runtime.provisionLocal(provision, hooks)).rejects.toMatchObject({ name: "AuthenticationProviderError", code: "provider_failed", committed: false });
    expect(await f.marks()).toBe(0);
    expect(await f.audits()).toEqual([]);
    expect((hooks.commit as ReturnType<typeof vi.fn>).mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("returns the caller's own refusal from recheck and rolls back", async () => {
    const f = await administration();
    f.script.run = input => f.scripted(input, PROVISION);
    const refusal = new Error("fixture caller refusal");
    const hooks = f.hooks({ recheck: vi.fn(() => { throw refusal; }) });
    await expect(f.runtime.provisionLocal(provision, hooks)).rejects.toBe(refusal);
    expect(hooks.commit).toHaveBeenCalledOnce();
    expect(await f.marks()).toBe(0);
    expect(await f.audits()).toEqual([]);
  });

  it("returns the caller's own refusal from commit before the provider opens anything", async () => {
    const f = await administration();
    f.script.run = input => f.scripted(input, PROVISION);
    const refusal = new Error("fixture caller refusal");
    const hooks = f.hooks({ commit: vi.fn(() => { throw refusal; }) });
    await expect(f.runtime.provisionLocal(provision, hooks)).rejects.toBe(refusal);
    expect(hooks.recheck).not.toHaveBeenCalled();
    expect(f.subjects.link).not.toHaveBeenCalled();
    expect(await f.marks()).toBe(0);
  });

  it("refuses an asynchronous caller hook", async () => {
    const f = await administration();
    f.script.run = input => f.scripted(input, PROVISION);
    const hooks = f.hooks({ commit: vi.fn(() => Promise.resolve() as unknown as void) });
    await expect(f.runtime.provisionLocal(provision, hooks)).rejects.toMatchObject({ code: "provider_failed" });
    expect(await f.marks()).toBe(0);
  });

  it("refuses a decision point called after the provider returned", async () => {
    const f = await administration();
    let late: LocalAdministrationControl | undefined;
    f.script.run = async input => { late = input.administration; return { subject: SUBJECT }; };
    const hooks = f.hooks();
    await expect(f.runtime.provisionLocal(provision, hooks)).rejects.toMatchObject({ code: "provider_failed" });
    expect(() => late!.commit()).toThrow();
    expect(hooks.commit).not.toHaveBeenCalled();
  });

  it("never reports a failure after COMMIT as a refusal", async () => {
    const f = await administration();
    f.script.run = async input => { await f.scripted(input, PROVISION); throw new Error("fixture failure after commit"); };
    await expect(f.runtime.provisionLocal(provision, f.hooks())).rejects.toMatchObject({ code: "outcome_committed", committed: true });
    expect(await f.marks()).toBe(1);
  });

  it("refuses a recovery whose mapping changed after crossing, before any write", async () => {
    const f = await administration({ linked: true });
    f.script.run = input => f.scripted(input, ["commit", "begin", "relink", "recheck", "write", "record", "beforeCommit", "sqlCommit"]);
    const hooks = f.hooks();
    await expect(f.runtime.recoverLocal(recovery, hooks)).rejects.toMatchObject({ code: "subject_conflict" });
    expect(hooks.commit).toHaveBeenCalledOnce();
    expect(hooks.recheck).not.toHaveBeenCalled();
    expect(await f.marks()).toBe(0);
  });

  it.each<[string, (world: Awaited<ReturnType<typeof administration>>["world"]) => void]>([
    ["email_in_use", world => { world.emailInUse = true; }],
    ["subject_conflict", world => { world.mapping = { providerId: "better-auth", subject: "other", principalId: PRINCIPAL, status: "revoked", linkedAt: LINKED_AT, revokedAt: LINKED_AT }; }],
    ["principal_unavailable", world => { world.kind = null; }],
  ])("refuses enrollment with %s before any decision point", async (code, arrange) => {
    const f = await administration();
    arrange(f.world);
    f.script.run = input => f.scripted(input, PROVISION);
    const hooks = f.hooks();
    await expect(f.runtime.provisionLocal(provision, hooks)).rejects.toMatchObject({ code });
    expect(f.instance.provisionLocal).not.toHaveBeenCalled();
    expect(hooks.commit).not.toHaveBeenCalled();
  });

  it("refuses unlinked recovery and an unsupported factor reset before any decision point", async () => {
    const f = await administration();
    const hooks = f.hooks();
    await expect(f.runtime.recoverLocal(recovery, hooks)).rejects.toMatchObject({ code: "not_linked" });
    const old = await administration({ linked: true, readiness: { localFactorReset: undefined } });
    await expect(old.runtime.recoverLocal({ ...recovery, factors: "reset" }, old.hooks())).rejects.toMatchObject({ code: "recovery_unavailable" });
    expect(f.instance.recoverLocal).not.toHaveBeenCalled();
    expect(old.instance.recoverLocalWithFactorReset).not.toHaveBeenCalled();
    expect(hooks.commit).not.toHaveBeenCalled();
  });

  it("refuses a provider without the capability before any borrow, and keeps its low-level calls", async () => {
    const f = await administration({ linked: false, readiness: { localAdministration: undefined } });
    const borrow = vi.spyOn(f.storage, "borrow");
    const hooks = f.hooks();
    expect(f.runtime.supportsLocalAdministration).toBe(false);
    await expect(f.runtime.provisionLocal(provision, hooks)).rejects.toMatchObject({ code: "provider_unavailable" });
    await expect(f.runtime.recoverLocal(recovery, hooks)).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(borrow).not.toHaveBeenCalled();
    expect(hooks.commit).not.toHaveBeenCalled();
    // The original call shape still reaches the provider, without decision points even if a caller passes some.
    const injected = { ...provision, administration: { commit() {}, recheck() {}, beforeCommit() {} } };
    await expect(f.runtime.provisionLocal(injected)).resolves.toEqual({ subject: SUBJECT });
    expect(f.instance.provisionLocal).toHaveBeenCalledWith(provision);
  });

  it("refuses an unknown capability value at load", async () => {
    await expect(administration({ readiness: { localAdministration: "v2" } })).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  it.each<[string, Partial<LocalAdministrationHooks>, Partial<typeof provision>]>([
    ["a malformed revision", { revision: "0123456789ABCDEF0123456789ABCDEF" }, {}],
    ["a malformed method", { authenticationMethod: "Provider Session" }, {}],
    ["a short password", {}, { password: "short-pass" }],
    ["an invalid email", {}, { email: "not an email" }],
  ])("refuses %s as invalid input", async (_name, hooks, input) => {
    const f = await administration();
    await expect(f.runtime.provisionLocal({ ...provision, ...input }, f.hooks(hooks))).rejects.toMatchObject({ code: "invalid_input" });
    expect(f.instance.provisionLocal).not.toHaveBeenCalled();
  });

  it("honours cancellation until the change crosses", async () => {
    const f = await administration();
    const aborted = new AbortController(); aborted.abort();
    await expect(f.runtime.provisionLocal(provision, f.hooks({ signal: aborted.signal }))).rejects.toMatchObject({ code: "cancelled" });
    const entered = gate(), resume = gate(), abort = new AbortController();
    f.script.run = async input => { entered.open(); await resume.opened; return f.scripted(input, PROVISION); };
    const hooks = f.hooks({ signal: abort.signal });
    const pending = f.runtime.provisionLocal(provision, hooks);
    await entered.opened;
    abort.abort();
    resume.open();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    expect(hooks.commit).not.toHaveBeenCalled();
    expect(await f.marks()).toBe(0);
  });
});

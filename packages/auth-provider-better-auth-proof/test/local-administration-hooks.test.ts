import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalAdministrationHooks } from "@/server/modules/authentication";
import { cleanupRoots, Client, count, HUMAN_EMAIL, HUMAN_PASSWORD, loadProof, readCommitted, storeFixture } from "./fixture";
import { seedHuman } from "./account-seeds";

/**
 * The pinned proof calls the controller's decision points in provisioning and
 * recovery (`localAdministration: "v1"`). Caller hooks run in the real borrow,
 * refusals roll back the native transaction, and audits carry the revision.
 */
const REVISION = "fedcba9876543210fedcba9876543210";
const METHOD = "provider_session";
const NEXT_PASSWORD = "fixture-administered-password-2";
/**
 * One fixed documentation-range client address per test. The provider's
 * sign-in limit (5 a minute) counts per address and path in a store shared by
 * every runtime in this file, so a shared address would refuse a later test's
 * proof with 429. No test signs in more than three times.
 */
const IP = { enroll: "203.0.113.130", recover: "203.0.113.131", refusedRecheck: "203.0.113.132" } as const;
const opened: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of opened.splice(0).reverse()) await close(); cleanupRoots(); });

async function proof() {
  const base = storeFixture();
  const other = seedHuman(base.store);
  const { runtime, evidence } = await loadProof(base.store);
  opened.push(async () => { try { await runtime.dispose(); } finally { base.store.close(); } });
  const subjects = base.store.authenticationProviderStorage().subjects("better-auth");
  const calls: string[] = [];
  const hooks = (overrides: Partial<LocalAdministrationHooks> = {}): LocalAdministrationHooks => ({
    revision: REVISION, authenticationMethod: METHOD,
    commit: vi.fn(() => { calls.push(`commit:${subjects.inTransaction?.()}`); }),
    recheck: vi.fn(() => { calls.push(`recheck:${subjects.inTransaction?.()}`); }),
    ...overrides,
  });
  const audits = () => readCommitted(base.path, database => database.prepare("SELECT event_type, actor, details_json FROM controller_audit_events WHERE event_type LIKE 'authentication.provider.%' ORDER BY id").all() as Array<{ event_type: string; actor: string; details_json: string }>);
  const enroll = (extra: Partial<LocalAdministrationHooks> = {}, principalId = base.human.principalId, email = HUMAN_EMAIL) =>
    runtime.provisionLocal({ principalId, email, name: "Human", password: HUMAN_PASSWORD, actor: "fixture-operator" }, hooks(extra));
  return { ...base, other, runtime, evidence, calls, hooks, audits, enroll };
}

describe("hooked local administration on the pinned proof", () => {
  it("declares the capability and enrolls through ordered decision points without a session", async () => {
    const f = await proof();
    expect(f.runtime.readiness.localAdministration).toBe("v1");
    expect(f.runtime.supportsLocalAdministration).toBe(true);
    const { subject } = await f.enroll();
    expect(f.calls).toEqual(["commit:false", "recheck:true"]);
    expect(count(f.path, "authentication_ba_session")).toBe(0);
    expect(readCommitted(f.path, database => database.prepare("SELECT subject, principal_id, status FROM authentication_provider_subjects").all()))
      .toEqual([{ subject, principal_id: f.human.principalId, status: "active" }]);
    const audits = f.audits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ event_type: "authentication.provider.account_provisioned", actor: "fixture-operator" });
    expect(JSON.parse(audits[0]!.details_json)).toEqual({ providerId: "better-auth", subject, principalId: f.human.principalId, revision: REVISION, authenticationMethod: METHOD });
    expect(audits[0]!.details_json).not.toContain(HUMAN_EMAIL);
    expect(audits[0]!.details_json).not.toContain(HUMAN_PASSWORD);
    // The enrolled password works through the ordinary sign-in.
    expect((await new Client(f.runtime, IP.enroll).signIn()).status).toBe(200);
  });

  it.each(["commit", "recheck"] as const)("returns the caller's %s refusal and leaves no account behind", async hook => {
    const f = await proof();
    const refusal = new Error(`fixture ${hook} refusal`);
    const refuse = vi.fn(() => { throw refusal; });
    const hooks: Partial<LocalAdministrationHooks> = hook === "commit" ? { commit: refuse } : { recheck: refuse };
    await expect(f.enroll(hooks)).rejects.toBe(refusal);
    for (const table of ["authentication_ba_user", "authentication_ba_account", "authentication_provider_subjects"]) expect(count(f.path, table)).toBe(0);
    expect(f.audits()).toEqual([]);
    expect(f.calls).toEqual(hook === "recheck" ? ["commit:false"] : []);
    // Nothing partial blocks a later enrollment.
    await expect(f.enroll()).resolves.toMatchObject({ subject: expect.any(String) });
  });

  it("refuses an email already in use before any decision point", async () => {
    const f = await proof();
    await f.enroll();
    f.calls.length = 0;
    await expect(f.enroll({}, f.other, ` ${HUMAN_EMAIL.toUpperCase()} `)).rejects.toMatchObject({ code: "email_in_use" });
    expect(f.calls).toEqual([]);
    expect(count(f.path, "authentication_ba_user")).toBe(1);
  });

  it("recovers with preserved factors, ends every session, notifies and audits the revision", async () => {
    const f = await proof();
    const { subject } = await f.enroll();
    const client = new Client(f.runtime, IP.recover);
    expect((await client.signIn()).status).toBe(200);
    expect(await client.resolve()).not.toBeNull();
    f.calls.length = 0;
    await expect(f.runtime.recoverLocal({ principalId: f.human.principalId, newPassword: NEXT_PASSWORD, actor: "fixture-operator" }, f.hooks())).resolves.toBeUndefined();
    expect(f.calls).toEqual(["commit:false", "recheck:true"]);
    expect(count(f.path, "authentication_ba_session")).toBe(0);
    expect(await client.resolve()).toBeNull();
    expect(f.evidence.events).toContainEqual({ kind: "subject", providerId: "better-auth", subject });
    expect(f.audits().map(row => [row.event_type, JSON.parse(row.details_json)])).toEqual([
      ["authentication.provider.account_provisioned", expect.objectContaining({ revision: REVISION })],
      ["authentication.provider.password_recovered", { providerId: "better-auth", subject, principalId: f.human.principalId, revision: REVISION, authenticationMethod: METHOD }],
    ]);
    expect((await new Client(f.runtime, IP.recover).signIn()).status).toBe(401);
    expect((await new Client(f.runtime, IP.recover).signIn(NEXT_PASSWORD)).status).toBe(200);
  });

  it("resets factors under the same revision", async () => {
    const f = await proof();
    await f.enroll();
    await expect(f.runtime.recoverLocal({ principalId: f.human.principalId, newPassword: NEXT_PASSWORD, actor: "fixture-operator", factors: "reset" }, f.hooks()))
      .resolves.toEqual({ totp: false, passkeys: 0 });
    expect(f.audits().slice(1).map(row => [row.event_type, JSON.parse(row.details_json).revision])).toEqual([
      ["authentication.provider.password_recovered", REVISION], ["authentication.provider.factors_reset", REVISION],
    ]);
  });

  it("keeps the password and sessions when the caller refuses at recheck", async () => {
    const f = await proof();
    await f.enroll();
    const client = new Client(f.runtime, IP.refusedRecheck);
    expect((await client.signIn()).status).toBe(200);
    const refusal = new Error("fixture recovery refusal");
    await expect(f.runtime.recoverLocal({ principalId: f.human.principalId, newPassword: NEXT_PASSWORD, actor: "fixture-operator" },
      f.hooks({ recheck: vi.fn(() => { throw refusal; }) }))).rejects.toBe(refusal);
    expect(await client.resolve()).not.toBeNull();
    expect(f.audits()).toHaveLength(1);
    expect((await new Client(f.runtime, IP.refusedRecheck).signIn()).status).toBe(200);
  });

  it("keeps the low-level calls without decision points", async () => {
    const f = await proof();
    await f.runtime.provisionLocal({ principalId: f.human.principalId, email: HUMAN_EMAIL, name: "Human", password: HUMAN_PASSWORD, actor: "fixture" });
    await f.runtime.recoverLocal({ principalId: f.human.principalId, newPassword: NEXT_PASSWORD, actor: "fixture" });
    expect(f.audits().map(row => JSON.parse(row.details_json))).toEqual([
      expect.not.objectContaining({ revision: expect.anything() }), expect.not.objectContaining({ revision: expect.anything() }),
    ]);
  });
});

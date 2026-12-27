import { afterEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import type { ProviderSessionActor } from "@/server/modules/identity";
import { ProjectLifecycle } from "@/server/modules/lifecycle";
import { ProcessManager } from "@/server/process-manager";
import type { ProviderSqliteConnection } from "@/server/modules/authentication";
import type { ProofFaultInjection } from "../src/index";
import { Client, loadProof, HUMAN_EMAIL, HUMAN_PASSWORD } from "./fixture";
import { cleanupStrictRoots, closeStrictProof, gate, strictProof } from "./strict-fixture";
import { currentProviderActor } from "./legacy-knowledge-probes";

afterEach(cleanupStrictRoots);
let ip = 100;
async function fixture(faults: ProofFaultInjection = {}, options = {}, clock: () => string = () => new Date().toISOString()) {
  const f = await strictProof(faults, options);
  const { subject } = await f.runtime.provisionLocal({ principalId: f.human.principalId, email: HUMAN_EMAIL,
    name: "Human", password: HUMAN_PASSWORD, actor: "test" });
  const client = new Client(f.runtime, `198.51.100.${ip++}`);
  expect((await client.signIn()).status).toBe(200);
  const evidence = (await client.resolve())!;
  const actor = (await f.runtime.authenticate(new Headers({ cookie: client.cookieHeader() })))!;
  expect(actor).not.toBeNull();
  return { ...f, subject, client, sessionId: evidence.session.sessionId, actor, clock };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
/**
 * The probe of these proofs (legacy-knowledge-probes.ts): whether a runtime-issued actor is current, in one admitted
 * phase. The cookie operations that act for such a session are proven over HTTP in browser-authentication.test.ts.
 */
const current = (f: Fixture, actor: ProviderSessionActor, runtime: Fixture["runtime"] = f.runtime) => currentProviderActor(f.store.admission, runtime, actor, f.clock);
const denied = (pending: Promise<unknown>, code = "invalid_credential") => expect(pending).rejects.toMatchObject({ code });

/** A deterministic FIFO fence on the sole connection. The mutation uses the guarded provider facade. */
async function fence(f: Fixture, mutation?: (connection: ProviderSqliteConnection) => void, rollback = false) {
  const storage = f.store.authenticationProviderStorage(), connection = storage.createProviderConnection();
  const entered = gate(), release = gate();
  const pending = storage.borrow(async () => {
    connection.prepare("BEGIN IMMEDIATE").run([]);
    mutation?.(connection);
    entered.open(); await release.opened;
    connection.prepare(rollback ? "ROLLBACK" : "COMMIT").run([]);
  }).finally(() => connection.close());
  await entered.opened;
  return { release: release.open, pending };
}

describe("runtime-issued provider-session actors", () => {
  it("caps an actor at its original expiry even if the stored session extends; a fresh sign-in gets fresh evidence", async () => {
    let now = new Date().toISOString();
    const f = await fixture({}, {}, () => now);
    try {
      const evidence = (await f.client.resolve())!;
      now = new Date(Date.parse(evidence.session.expiresAt) + 1).toISOString();
      const hold = await fence(f, connection => connection.prepare('UPDATE authentication_ba_session SET expiresAt=? WHERE id=?')
        .run([new Date(Date.parse(now) + 60_000).toISOString(), f.sessionId]));
      hold.release(); await hold.pending;
      await denied(current(f, f.actor));
      // The stored extension changes nothing: the original deadline is immutable evidence.
      const extended = (await f.runtime.authenticate(new Headers({ cookie: f.client.cookieHeader() })))!;
      await denied(current(f, extended));
      const signedIn = new Client(f.runtime, "198.51.100.250");
      expect((await signedIn.signIn()).status).toBe(200);
      const fresh = (await f.runtime.authenticate(new Headers({ cookie: signedIn.cookieHeader() })))!;
      expect(fresh).not.toBeNull();
      expect(await current(f, fresh)).toEqual({ principal: { id: f.human.principalId, kind: "human" } });
    } finally { await closeStrictProof(f); }
  });

  it("fails closed when the sole owner begins drain", async () => {
    const f = await fixture();
    const entered = gate(), release = gate();
    let holding: Promise<unknown> | undefined, closing: Promise<void> | undefined;
    try {
      expect(await current(f, f.actor)).toMatchObject({ principal: { id: f.human.principalId } });
      holding = f.run(async () => { entered.open(); await release.opened; });
      await entered.opened;
      closing = f.store.closeAfterDrain();
      await denied(current(f, f.actor));
    } finally { release.open(); await holding; await closing; await closeStrictProof(f); }
  });

  it("exposes only safe actor metadata", async () => {
    const f = await fixture();
    try {
      expect(await current(f, f.actor)).toEqual({ principal: { id: f.human.principalId, kind: "human" } });
      const publicData = JSON.stringify({ actor: f.actor, logs: f.evidence.logs });
      for (const secret of [HUMAN_EMAIL, HUMAN_PASSWORD, f.client.cookieHeader(), f.sessionId, f.subject]) expect(publicData).not.toContain(secret);
      expect(Object.isFrozen(f.actor)).toBe(true);
      expect(f.actor.credentialId).toBeNull();
    } finally { await closeStrictProof(f); }
  });

  it("rejects raw evidence, cloned references, substituted actor fields and actors issued by another runtime", async () => {
    const f = await fixture();
    try {
      const raw = await f.client.resolve();
      // Raw resolution evidence is no actor: no consumer of provider actors accepts it, and it carries no principal.
      expect(raw).not.toHaveProperty("principalKind"); expect(raw).not.toHaveProperty("authenticationMethod");
      for (const forged of [{ ...f.actor }, structuredClone(f.actor), { ...f.actor, principalId: "installation" },
        { ...f.actor, authenticationMethod: "owner_session" }, { ...f.actor, principalKind: "installation", authenticationMethod: "none" }]) {
        await denied(current(f, forged as ProviderSessionActor));
      }
      expect(() => Object.assign(f.actor, { principalId: "installation" })).toThrow();
      const other = await loadProof(f.store);
      try {
        const foreign = (await other.runtime.authenticate(new Headers({ cookie: f.client.cookieHeader() })))!;
        await denied(current(f, foreign));
        await denied(current(f, f.actor, other.runtime));
        // Negative control: each runtime's own actor holds on it.
        expect(await current(f, foreign, other.runtime)).toMatchObject({ principal: { id: f.human.principalId } });
      } finally { await other.runtime.dispose(); }
      expect(await current(f, f.actor)).toMatchObject({ principal: { id: f.human.principalId } });
    } finally { await closeStrictProof(f); }
  });

  it("refuses an unverified validity adapter and never accepts old actors after runtime replacement", async () => {
    const f = await fixture();
    try {
      const incompatible = await loadProof(f.store, undefined, fileURLToPath(new URL("./loader-fixtures/synchronous-handle.mjs", import.meta.url)));
      try { await expect(incompatible.runtime.authenticate(new Headers())).rejects.toMatchObject({ code: "provider_unavailable" }); }
      finally { await incompatible.runtime.dispose(); }
      await f.runtime.dispose();
      const replacement = await loadProof(f.store);
      try {
        const fresh = (await replacement.runtime.authenticate(new Headers({ cookie: f.client.cookieHeader() })))!;
        await denied(current(f, f.actor, replacement.runtime));
        await denied(current(f, f.actor));
        // The actor the replacement issued is current on it.
        expect(await current(f, fresh, replacement.runtime)).toMatchObject({ principal: { id: f.human.principalId } });
      } finally { await replacement.runtime.dispose(); }
    } finally { await closeStrictProof(f); }
  });

  it.each(["session", "all", "recovery", "reset", "signout"])("denies a retained actor after actual pinned-provider %s revocation commits, even with failed notification", async kind => {
    const f = await fixture();
    try {
      expect(await current(f, f.actor)).toMatchObject({ principal: { id: f.human.principalId } });
      f.evidence.failInvalidation = true;
      const hold = await fence(f);
      let revocation: Promise<unknown>;
      if (kind === "session") revocation = f.runtime.revokeSession(f.sessionId);
      else if (kind === "all") revocation = f.runtime.revokePrincipalSessions(f.human.principalId);
      else if (kind === "recovery") revocation = f.runtime.recoverLocal({ principalId: f.human.principalId, newPassword: "fixture-recovered-password-2", actor: "local-test" });
      else if (kind === "signout") revocation = f.client.call("/sign-out");
      else {
        // Reset delivery and its request are library operations, queued before the application.
        revocation = (async () => {
          await f.client.call("/request-password-reset", { body: { email: HUMAN_EMAIL } });
          return f.client.call("/reset-password", { body: { token: f.evidence.resets[0]!.token, newPassword: "fixture-reset-password-2" } });
        })();
      }
      const revoked = revocation.catch(error => error);
      // For reset, finish the request/reset pair before queuing the application; other paths prove FIFO admission.
      if (kind === "reset") { hold.release(); await hold.pending; await revoked; }
      const pending = current(f, f.actor);
      const rejection = denied(pending);
      if (kind !== "reset") {
        expect(f.store.admissionSnapshot()).toMatchObject({ queuedProviders: 1, queuedCore: 1 });
        hold.release(); await hold.pending; await revoked;
      }
      await rejection;
      await denied(current(f, f.actor));
    } finally { await closeStrictProof(f); }
  });

  it.each(["mapping", "principal", "subject", "principal-substitution"])("rechecks the committed %s in the next admitted phase", async kind => {
    const f = await fixture();
    try {
      expect(await current(f, f.actor)).toMatchObject({ principal: { id: f.human.principalId } });
      const hold = await fence(f, connection => {
        if (kind === "mapping") connection.prepare("UPDATE authentication_provider_subjects SET status='revoked',revoked_at=? WHERE subject=?").run([new Date().toISOString(), f.subject]);
        if (kind === "principal") connection.prepare("UPDATE remote_principals SET status='revoked' WHERE id=?").run([f.actor.principalId]);
        if (kind === "subject") {
          connection.prepare('INSERT INTO authentication_ba_user(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,0,?,?)').run(["swapped", "Other", "other@fixture.invalid", new Date().toISOString(), new Date().toISOString()]);
          // Even a new active subject mapped to the SAME principal cannot
          // replace the originally verified session subject.
          connection.prepare("UPDATE authentication_provider_subjects SET status='revoked',revoked_at=? WHERE subject=?").run([new Date().toISOString(), f.subject]);
          connection.prepare("INSERT INTO authentication_provider_subjects VALUES('better-auth','swapped',?,'active',?,NULL)").run([f.actor.principalId, new Date().toISOString()]);
          connection.prepare('UPDATE authentication_ba_session SET userId=? WHERE id=?').run(["swapped", f.sessionId]);
        }
        if (kind === "principal-substitution") {
          connection.prepare("INSERT INTO remote_principals VALUES('other-human','human','active')").run([]);
          connection.prepare("UPDATE authentication_provider_subjects SET principal_id='other-human' WHERE subject=?").run([f.subject]);
        }
      });
      const pending = current(f, f.actor);
      const rejection = denied(pending);
      expect(f.store.admissionSnapshot()).toMatchObject({ queuedCore: 1 });
      hold.release(); await hold.pending; await rejection;
      await denied(current(f, f.actor));
    } finally { await closeStrictProof(f); }
  });

  it("does not invent a committed revocation when actual recovery rolls back", async () => {
    const faults: ProofFaultInjection = {}, f = await fixture(faults), entered = gate(), release = gate();
    try {
      faults.beforeRecoveryCommit = async () => { entered.open(); await release.opened; throw new Error("rollback"); };
      const recovery = f.runtime.recoverLocal({ principalId: f.actor.principalId, newPassword: "fixture-rollback-password-2", actor: "test" }).catch(error => error);
      await entered.opened;
      const pending = current(f, f.actor);
      expect(f.store.admissionSnapshot()).toMatchObject({ queuedCore: 1 });
      release.open(); expect(await recovery).toMatchObject({ code: "provider_failed" });
      expect(await pending).toMatchObject({ principal: { id: f.human.principalId } });
      expect(f.evidence.events).toEqual([]);
    } finally { release.open(); await closeStrictProof(f); }
  });

  it.each(["malformed", "numeric", "expired", "created-substitution"])("rejects %s stored timestamps instead of permissive date parsing", async kind => {
    const f = await fixture();
    try {
      const hold = await fence(f, connection => {
        if (kind === "created-substitution") connection.prepare('UPDATE authentication_ba_session SET createdAt=? WHERE id=?').run(["2026-01-01T00:00:00.000Z", f.sessionId]);
        else connection.prepare('UPDATE authentication_ba_session SET expiresAt=? WHERE id=?')
          .run([kind === "malformed" ? "2026-99-99T00:00:00.000Z" : kind === "numeric" ? Date.now() + 100_000 : "2026-01-01T00:00:00.000Z", f.sessionId]);
      });
      const rejection = denied(current(f, f.actor));
      hold.release(); await hold.pending; await rejection;
    } finally { await closeStrictProof(f); }
  });

  it("denies expiry and disposal during admission waits", async () => {
    let now = new Date().toISOString();
    const f = await fixture({}, {}, () => now);
    try {
      const hold = await fence(f);
      const rejection = denied(current(f, f.actor));
      now = new Date(Date.now() + 9 * 60 * 60_000).toISOString();
      hold.release(); await hold.pending; await rejection;
      now = new Date().toISOString();
      // Negative control: with the clock back, the same actor holds again.
      expect(await current(f, f.actor)).toMatchObject({ principal: { id: f.human.principalId } });
      const next = await fence(f);
      const disposed = denied(current(f, f.actor));
      const disposing = f.runtime.dispose();
      next.release(); await next.pending; await disposing; await disposed;
    } finally { await closeStrictProof(f); }
  });

  it("rejects previously issued authority after a provider borrow times out and after replacement", async () => {
    const faults: ProofFaultInjection = {}, f = await fixture(faults, { borrowTimeoutMs: 1000 });
    const release = gate(), entered = gate();
    try {
      faults.beforeRecoveryCommit = async () => { entered.open(); await release.opened; };
      const recovery = f.runtime.recoverLocal({ principalId: f.actor.principalId, newPassword: "fixture-timeout-password-2", actor: "test" }).catch(error => error);
      await entered.opened;
      const rejection = denied(current(f, f.actor));
      expect(await recovery).toMatchObject({ code: "expired" });
      await rejection;
      release.open();
    } finally { release.open(); await closeStrictProof(f); }
  });

  it("revalidates after idle and an actual project-lock wait before the next admitted phase", async () => {
    const f = await fixture();
    const lifecycle = new ProjectLifecycle(f.store, new ProcessManager());
    const entered = gate(), release = gate();
    try {
      expect(await current(f, f.actor)).toMatchObject({ principal: { id: f.human.principalId } });
      const first = lifecycle.serialized("test-lock", async () => {
        entered.open(); await f.store.admission.idle(() => release.opened);
      });
      await entered.opened;
      const pending = lifecycle.serialized("test-lock", () => current(f, f.actor));
      const rejection = denied(pending);
      expect(f.store.admissionSnapshot().coreActive).toBe(0);
      await f.runtime.revokeSession(f.sessionId);
      release.open(); await first; await rejection;
      // A fresh actor is valid until the idle phase commits another revocation.
      expect((await f.client.signIn()).status).toBe(200);
      const actor = (await f.runtime.authenticate(new Headers({ cookie: f.client.cookieHeader() })))!;
      const holds = () => f.runtime.isCurrentProviderSession(actor, f.clock());
      expect(await f.run(async () => {
        const before = holds();
        await f.store.admission.idle(() => f.runtime.revokePrincipalSessions(actor.principalId));
        return [before, holds()];
      })).toEqual([true, false]);
    } finally { release.open(); await lifecycle.closeAndDrain(); await closeStrictProof(f); }
  });
});

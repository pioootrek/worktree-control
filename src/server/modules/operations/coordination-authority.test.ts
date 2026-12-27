import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AuthenticationMode } from "@/shared/contracts/operations";
import { SecurityFenceError } from "@/server/infrastructure/sqlite/security-fence";
import {
  createListenerBoundary, currentAuthority, currentAuthorityWithCredential, isListenerClosure, matchesCoordinationPurpose,
  mintOfflineContext, type AuthenticationContext,
} from "./authentication-context";
import {
  claimCoordinationIssuer, coordinationFacts, createCoordinationSecret,
  type CoordinationPresentation, type CoordinationRow, type CoordinationStore,
} from "./coordination-authority";
import { OperationError } from "./errors";
import { A, credentialSession, FakeVerifier, presented } from "./operations-fixture";

const INSTALLATION = "a".repeat(64);
const T0 = 1_800_000_000_000;
const FIRST_USE = 120_000;
const IDLE = 3_600_000;
const LIFETIME = 28_800_000;
const RECEIPT = 120_000;

const failure = (call: () => unknown): string => {
  try { call(); } catch (error) { return error instanceof OperationError ? `${error.category}:${error.reason}` : `${(error as Error).name}`; }
  return "ok";
};

const sameRow = (left: CoordinationRow, right: CoordinationRow) =>
  (Object.keys(left) as Array<keyof CoordinationRow>).every(key => left[key] === right[key]);

/** In-memory double of the session store's semantics: exact-row writes, deadlines, receipts and observed expiry. */
class MemoryStore implements CoordinationStore {
  readonly rows = new Map<string, CoordinationRow>();
  /** Every `expire` call, made or refused. */
  readonly expiries: Array<{ id: string; now: number }> = [];
  installationId = INSTALLATION;
  policyGeneration = 0;
  policy() { return { installationId: this.installationId, policyGeneration: this.policyGeneration }; }
  read(id: string): CoordinationRow | null { const row = this.rows.get(id); return row ? { ...row } : null; }
  capacity(): boolean { return true; }
  create(row: CoordinationRow): void {
    if (this.rows.has(row.id)) throw new Error("duplicate");
    this.rows.set(row.id, { ...row });
  }
  renew(row: CoordinationRow, now: number): CoordinationRow {
    const current = this.#live(row, now);
    if (current.firstUsedAt !== null) current.expiresAt = this.#extended(current, now);
    return { ...current };
  }
  use(row: CoordinationRow, now: number): CoordinationRow {
    const current = this.#live(row, now);
    current.firstUsedAt ??= now;
    current.lastActivityAt = now;
    current.expiresAt = this.#extended(current, now);
    return { ...current };
  }
  close(row: CoordinationRow, now: number): CoordinationRow {
    const current = this.#exact(row);
    if (current.closedAt !== null) {
      if (now >= current.retainUntil!) throw new Error("receipt_expired");
      return { ...current };
    }
    if (now >= current.expiresAt) throw new Error("not_live");
    current.closedAt = now;
    current.retainUntil = now + RECEIPT;
    return { ...current };
  }
  /** The exact stored row, still at or past its deadline and not under a reversed clock, is deleted; anything else throws. */
  expire(row: CoordinationRow, now: number): void {
    this.expiries.push({ id: row.id, now });
    const current = this.#exact(row);
    if (now < Math.max(current.createdAt, current.firstUsedAt ?? 0, current.lastActivityAt ?? 0, current.closedAt ?? 0)) throw new Error("clock_reversal");
    if (now < (current.closedAt === null ? current.expiresAt : current.retainUntil!)) throw new Error("not_expired");
    this.rows.delete(row.id);
  }
  tamper(id: string, change: Partial<CoordinationRow>): void { this.rows.set(id, { ...this.rows.get(id)!, ...change }); }
  #exact(row: CoordinationRow): CoordinationRow {
    const current = this.rows.get(row.id);
    if (!current || !sameRow(current, row)) throw new Error("stale_row");
    return current;
  }
  #live(row: CoordinationRow, now: number): CoordinationRow {
    const current = this.#exact(row);
    if (current.closedAt !== null || now >= current.expiresAt) throw new Error("not_live");
    return current;
  }
  #extended(row: CoordinationRow, now: number): number {
    return Math.max(row.expiresAt, Math.min(now + IDLE, row.createdAt + LIFETIME));
  }
}

type Binding = Pick<CoordinationRow, "mode" | "listener" | "actorKind" | "accountId" | "path" | "credentialId" | "credentialGeneration">;
const botOnMcp: Binding = { mode: "better-auth", listener: "mcp", actorKind: "agent", accountId: "bot", path: "agent_token", credentialId: "c-bot", credentialGeneration: 1 };
const operatorOnUnix: Binding = { mode: "better-auth", listener: "unix", actorKind: "operator", accountId: null, path: "operator_unix", credentialId: null, credentialGeneration: null };
const anonymousOnMcp: Binding = { mode: "open", listener: "mcp", actorKind: "installation", accountId: null, path: "anonymous_installation", credentialId: "anonymous-installation", credentialGeneration: 1 };

function world() {
  const verifier = new FakeVerifier();
  const store = new MemoryStore();
  const clock = { now: T0 };
  const listener = { open: true };
  const bot = { kind: "agent" as const, accountId: A("bot") };
  verifier.register("token-bot", "agent_token", "c-bot", bot);
  verifier.register("token-bot-2", "agent_token", "c-bot-2", bot);
  verifier.register(null, "anonymous_installation", "anonymous-installation", { kind: "installation" });
  const boundary = (mode: AuthenticationMode, on: "api" | "mcp" | "worker" | "unix", coordination = true) => createListenerBoundary({
    mode, listener: on, verifier, open: () => listener.open,
    ...(coordination ? { coordination: { store, now: () => clock.now } } : {}),
  });
  /** Stores a fresh session row for `binding` at the current time. */
  const issue = (binding: Binding = botOnMcp) => {
    const { id, secret, verifier: hash } = createCoordinationSecret();
    const row: CoordinationRow = {
      id, generation: 1, verifier: hash, installationId: store.installationId, policyGeneration: store.policyGeneration, ...binding,
      createdAt: clock.now, firstUsedAt: null, lastActivityAt: null, expiresAt: clock.now + FIRST_USE, closedAt: null, retainUntil: null,
    };
    store.create(row);
    return { id, secret };
  };
  const asBot = (secret = "token-bot") => presented({ bearers: [{ class: "agent_token", secret }] });
  const mcp = (presentation?: CoordinationPresentation, credential = asBot()) => boundary("better-auth", "mcp").mint(credential, presentation);
  const unix = (presentation?: CoordinationPresentation) => boundary("better-auth", "unix").mint(presented(), presentation);
  return { verifier, store, clock, listener, boundary, issue, asBot, mcp, unix };
}

describe("contexts without a presentation", () => {
  it("mint and revalidate exactly as before, with the verifier's own session and no coordination facts", () => {
    const w = world();
    const session = credentialSession("s-1", "agent_token", "c-bot");
    w.verifier.register("token-s", "agent_token", "c-bot", { kind: "agent", accountId: A("bot") }, { session });
    const context = w.mcp(undefined, w.asBot("token-s"));
    const authority = currentAuthority(context);
    expect(authority.coordinationSession).toEqual(session);
    expect(context.revalidate().actor).toEqual({ kind: "agent", accountId: "bot" });
    expect(failure(() => coordinationFacts(authority))).toBe("unauthenticated:coordination_facts_unavailable");
    expect(matchesCoordinationPurpose(context)).toBe(true);
    for (const purpose of ["open", "renew", "close"] as const) {
      expect(matchesCoordinationPurpose(context, purpose)).toBe(false);
      expect(failure(() => currentAuthorityWithCredential(context, purpose))).toBe("unauthenticated:coordination_purpose_mismatch");
    }
    expect(currentAuthorityWithCredential(context).credential).toEqual({ credentialId: "c-bot", generation: 1 });
  });

  it("refuses every coordination purpose for an offline context, which never presents a session", () => {
    const offline = mintOfflineContext({ mode: "better-auth", lockHeld: () => true });
    expect(currentAuthority(offline).actor).toEqual({ kind: "operator", via: "offline" });
    for (const purpose of ["open", "renew", "close"] as const) {
      expect(matchesCoordinationPurpose(offline, purpose)).toBe(false);
      expect(failure(() => currentAuthorityWithCredential(offline, purpose))).toBe("unauthenticated:coordination_purpose_mismatch");
    }
  });

  it("defers a forged context to revalidation and refuses an unknown purpose", () => {
    const w = world();
    expect(matchesCoordinationPurpose({ mode: "better-auth", listener: "mcp" }, "renew")).toBe(true);
    expect(failure(() => currentAuthorityWithCredential({}, "renew"))).toBe("unauthenticated:unrecognized_context");
    const context = w.mcp();
    expect(matchesCoordinationPurpose(context, "bogus" as never)).toBe(false);
    expect(failure(() => currentAuthorityWithCredential(context, "bogus" as never))).toBe("unauthenticated:coordination_purpose_mismatch");
  });
});

describe("the presentation boundary", () => {
  it("refuses a presentation on a boundary without a coordination store and on the worker listener", () => {
    const w = world();
    const { secret } = w.issue();
    expect(failure(() => w.boundary("better-auth", "mcp", false).mint(w.asBot(), { kind: "active", secret }))).toBe("unauthenticated:coordination_unavailable");
    expect(failure(() => w.boundary("better-auth", "worker").mint(w.asBot(), { kind: "open" }))).toBe("unauthenticated:coordination_listener_excluded");
    expect(failure(() => w.boundary("better-auth", "worker").mint(w.asBot()))).toBe("ok");
  });

  it("refuses a malformed coordination option when the boundary is created", () => {
    const w = world();
    const withoutExpire = Object.fromEntries(["policy", "read", "capacity", "create", "renew", "use", "close"].map(method => [method, () => undefined]));
    for (const coordination of [null, {}, { store: w.store }, { store: {}, now: () => T0 }, { store: { ...w.store, close: 1 }, now: () => T0 },
      { store: withoutExpire, now: () => T0 }, { store: { ...withoutExpire, expire: true }, now: () => T0 }]) {
      expect(() => createListenerBoundary({ mode: "better-auth", listener: "mcp", verifier: w.verifier, open: () => true, coordination: coordination as never }))
        .toThrow(TypeError);
    }
  });

  it("refuses malformed presentations before the credential is verified", () => {
    const w = world();
    const { secret, id } = w.issue();
    let verifies = 0;
    const verify = w.verifier.verify.bind(w.verifier);
    w.verifier.verify = (...args) => { verifies++; return verify(...args); };
    const getter = { kind: "active" } as Record<string, unknown>;
    Object.defineProperty(getter, "secret", { enumerable: true, get: () => secret });
    const throwing = new Proxy({}, { getOwnPropertyDescriptor: () => { throw new Error("trap"); }, ownKeys: () => { throw new Error("trap"); } });
    class Presentation { kind = "active"; secret = secret; }
    for (const presentation of [
      null, "active", [], {}, { kind: "renew", secret }, { kind: "open", secret }, { kind: "active" }, { kind: "close", secret: 5 },
      { kind: "active", secret, extra: true }, { kind: "active", secret: secret.toUpperCase() }, { kind: "active", secret: `${secret}\n` },
      { kind: "active", secret: secret.replace("wcs_", "wts_") }, { kind: "active", secret: `wcs_${`${id.slice(0, 14)}1${id.slice(15)}`}_${secret.slice(-64)}` },
      { kind: "active", secret: secret.slice(0, -1) }, getter, throwing, new Presentation(), Object.assign(Object.create(null), { kind: "open", x: 1 }),
    ]) {
      expect(failure(() => w.mcp(presentation as never))).toBe("unauthenticated:invalid_coordination_presentation");
    }
    expect(verifies).toBe(0);
  });

  it("refuses duplicate evidence: the session secret, or any coordination secret, presented as a credential", () => {
    const w = world();
    const { secret } = w.issue();
    w.verifier.register(secret, "agent_token", "c-bot", { kind: "agent", accountId: A("bot") });
    expect(failure(() => w.mcp({ kind: "active", secret }, w.asBot(secret)))).toBe("unauthenticated:invalid_coordination_presentation");
    expect(failure(() => w.mcp({ kind: "open" }, w.asBot(secret)))).toBe("unauthenticated:invalid_coordination_presentation");
    const other = w.issue();
    expect(failure(() => w.mcp({ kind: "close", secret: other.secret }, w.asBot(secret)))).toBe("unauthenticated:invalid_coordination_presentation");
  });

  it("still refuses an invalid credential and a rejected combination with their own reasons", () => {
    const w = world();
    const { secret } = w.issue();
    expect(failure(() => w.mcp({ kind: "active", secret }, w.asBot("unknown")))).toBe("unauthenticated:invalid_credential");
    expect(failure(() => w.mcp({ kind: "active", secret }, presented()))).toBe("unauthenticated:credential_required");
  });

  it("refuses a verifier answer that already carries a session, at mint and when it gains one later", () => {
    const w = world();
    const session = credentialSession("s-1", "agent_token", "c-bot");
    w.verifier.register("token-s", "agent_token", "c-bot", { kind: "agent", accountId: A("bot") }, { session });
    expect(failure(() => w.mcp({ kind: "open" }, w.asBot("token-s")))).toBe("unauthenticated:coordination_session_conflict");
    const fresh = world();
    const { secret } = fresh.issue();
    const context = fresh.mcp({ kind: "active", secret });
    fresh.verifier.update("agent_token", "c-bot", current => ({ ...current, coordinationSession: credentialSession("s-2", "agent_token", "c-bot") }));
    expect(failure(() => currentAuthority(context))).toBe("unauthenticated:coordination_session_changed");
  });

  it("refuses an unknown session and a wrong secret for a stored session alike", () => {
    const w = world();
    const { secret } = w.issue();
    const wrong = `${secret.slice(0, -1)}${secret.endsWith("0") ? "1" : "0"}`;
    expect(failure(() => w.mcp({ kind: "active", secret: wrong }))).toBe("unauthenticated:invalid_coordination_session");
    expect(failure(() => w.mcp({ kind: "active", secret: createCoordinationSecret().secret }))).toBe("unauthenticated:invalid_coordination_session");
  });

  it("refuses an unavailable, malformed or asynchronous store and clock", () => {
    const cases: Array<(w: ReturnType<typeof world>) => void> = [
      w => { w.store.read = () => { throw new Error("disk"); }; },
      w => { w.store.read = (() => Promise.resolve(null)) as never; },
      w => { w.store.policy = (() => Promise.resolve({ installationId: INSTALLATION, policyGeneration: 0 })) as never; },
      w => { w.store.policy = () => ({ installationId: "A".repeat(64), policyGeneration: 0 }); },
      w => { w.clock.now = Number.NaN; },
      w => { const id = [...w.store.rows.keys()][0]!; w.store.tamper(id, { expiresAt: T0 + FIRST_USE + 1 }); },
    ];
    for (const change of cases) {
      const w = world();
      const { secret } = w.issue();
      change(w);
      expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:coordination_unavailable");
    }
  });

  it("does not call a session unusable when the database cannot answer: the same session goes on afterwards", () => {
    for (const port of ["read", "policy"] as const) {
      const w = world(), { secret } = w.issue();
      const answers = w.store[port];
      w.store[port] = () => { throw new SecurityFenceError("security_fence_pending"); };
      expect(failure(() => w.mcp({ kind: "active", secret })), port).toBe("unavailable:database_unavailable");
      w.store[port] = answers as never;
      expect(failure(() => w.mcp({ kind: "active", secret })), port).toBe("ok");
    }
  });
});

describe("open presentations", () => {
  it("are dedicated to coordination.open and confer no session", () => {
    const w = world();
    const context = w.mcp({ kind: "open" });
    expect(failure(() => currentAuthority(context))).toBe("unauthenticated:coordination_purpose_mismatch");
    expect(failure(() => context.revalidate())).toBe("unauthenticated:coordination_purpose_mismatch");
    expect(failure(() => currentAuthorityWithCredential(context))).toBe("unauthenticated:coordination_purpose_mismatch");
    for (const purpose of ["renew", "close"] as const) expect(failure(() => currentAuthorityWithCredential(context, purpose))).toBe("unauthenticated:coordination_purpose_mismatch");
    expect(matchesCoordinationPurpose(context)).toBe(false);
    expect(matchesCoordinationPurpose(context, "open")).toBe(true);
    const { authority, credential } = currentAuthorityWithCredential(context, "open");
    expect(authority.coordinationSession).toBeNull();
    expect(credential).toEqual({ credentialId: "c-bot", generation: 1 });
    const facts = coordinationFacts(authority);
    expect(facts).toMatchObject({
      kind: "open", row: null, installationId: INSTALLATION, policyGeneration: 0,
      binding: { kind: "credential", path: "agent_token", credentialId: "c-bot", generation: 1 },
    });
    expect(facts.store).toBe(w.store);
    expect(Object.isFrozen(facts) && Object.isFrozen(facts.binding)).toBe(true);
  });

  it("bind the open to the live policy of the mint", () => {
    const w = world();
    const context = w.mcp({ kind: "open" });
    w.store.policyGeneration = 1;
    expect(failure(() => currentAuthorityWithCredential(context, "open"))).toBe("unauthenticated:coordination_session_changed");
  });

  it("bind the online unix operator to the checkpoint installation, active mode and policy generation", () => {
    const w = world();
    w.store.policyGeneration = 4;
    const { authority, credential } = currentAuthorityWithCredential(w.unix({ kind: "open" }), "open");
    expect(credential).toBeNull();
    expect(coordinationFacts(authority).binding).toEqual({
      kind: "local_operator", installationId: INSTALLATION, actor: "operator", via: "unix", mode: "better-auth", policyGeneration: 4,
    });
  });
});

describe("active presentations", () => {
  it("carry the session reference for ordinary work and renewal, never the secret", () => {
    const w = world();
    const { id, secret } = w.issue();
    const context = w.mcp({ kind: "active", secret });
    const authority = currentAuthority(context);
    const binding = { kind: "credential", path: "agent_token", credentialId: "c-bot", generation: 1 };
    expect(authority.coordinationSession).toEqual({ id, generation: 1, binding });
    expect(Object.keys(authority).sort()).toEqual(["actor", "coordinationSession", "evidence", "listener", "mode"]);
    const facts = coordinationFacts(authority);
    expect(facts.kind).toBe("active");
    expect(facts.row).toEqual(w.store.read(id));
    expect(Object.isFrozen(facts.row)).toBe(true);
    expect(JSON.stringify({ ...facts, store: null })).not.toContain(secret.slice(-64));
    expect(JSON.stringify(authority)).not.toContain(secret.slice(-64));
    expect(failure(() => coordinationFacts({ ...authority }))).toBe("unauthenticated:coordination_facts_unavailable");
    const again = currentAuthority(context);
    expect(again).not.toBe(authority);
    expect(coordinationFacts(again)).not.toBe(facts);
    expect(currentAuthorityWithCredential(context, "renew").authority.coordinationSession).toEqual({ id, generation: 1, binding });
    expect(matchesCoordinationPurpose(context)).toBe(true);
    expect(matchesCoordinationPurpose(context, "renew")).toBe(true);
    for (const purpose of ["open", "close"] as const) {
      expect(matchesCoordinationPurpose(context, purpose)).toBe(false);
      expect(failure(() => currentAuthorityWithCredential(context, purpose))).toBe("unauthenticated:coordination_purpose_mismatch");
    }
  });

  it("follow use and renewal of the same identity without reviving an expired session", () => {
    const w = world();
    const { id, secret } = w.issue();
    const context = w.mcp({ kind: "active", secret });
    w.clock.now = T0 + FIRST_USE - 1;
    const used = w.store.use(coordinationFacts(currentAuthority(context)).row!, w.clock.now);
    expect(used.expiresAt).toBe(w.clock.now + IDLE);
    w.clock.now += 10_000;
    w.store.renew(coordinationFacts(currentAuthorityWithCredential(context, "renew").authority).row!, w.clock.now);
    expect(coordinationFacts(currentAuthority(context)).row!.expiresAt).toBe(w.clock.now + IDLE);
    expect(currentAuthority(context).coordinationSession).toMatchObject({ id, generation: 1 });
    w.clock.now += IDLE;
    expect(failure(() => currentAuthority(context))).toBe("unauthenticated:coordination_session_not_live");
    // The observed expiry removed the row: a new presentation finds no session.
    expect(w.store.rows.has(id)).toBe(false);
    expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:invalid_coordination_session");
  });

  it("expire an unused session 120 seconds after creation", () => {
    const w = world();
    const { secret } = w.issue();
    const context = w.mcp({ kind: "active", secret });
    w.clock.now = T0 + FIRST_USE - 1;
    expect(failure(() => currentAuthority(context))).toBe("ok");
    w.clock.now = T0 + FIRST_USE;
    expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:coordination_session_not_live");
    expect(failure(() => currentAuthority(context))).toBe("unauthenticated:coordination_session_changed");
  });

  it("end at the absolute lifetime however often the session is used", () => {
    const w = world();
    const { id, secret } = w.issue();
    for (let at = T0; at < T0 + LIFETIME; at += 50 * 60_000) w.store.use(w.store.read(id)!, at);
    expect(w.store.read(id)!.expiresAt).toBe(T0 + LIFETIME);
    w.clock.now = T0 + LIFETIME - 1;
    const context = w.mcp({ kind: "active", secret });
    w.clock.now = T0 + LIFETIME;
    expect(failure(() => currentAuthority(context))).toBe("unauthenticated:coordination_session_not_live");
  });

  it("refuse a session whose recorded times are later than the clock", () => {
    const w = world();
    const { id, secret } = w.issue();
    w.store.use(w.store.read(id)!, T0 + 1_000);
    expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:coordination_session_not_live");
  });

  it("are refused after a close, and the closed session is never active again", () => {
    const w = world();
    const { id, secret } = w.issue();
    const context = w.mcp({ kind: "active", secret });
    w.clock.now += 1_000;
    w.store.close(w.store.read(id)!, w.clock.now);
    expect(failure(() => currentAuthority(context))).toBe("unauthenticated:coordination_session_not_live");
    expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:coordination_session_not_live");
  });
});

describe("close presentations", () => {
  const closing = () => {
    const w = world();
    const { id, secret } = w.issue();
    w.clock.now += 1_000;
    w.store.use(w.store.read(id)!, w.clock.now);
    return { ...w, id, secret };
  };

  it("are dedicated to coordination.close and confer no session, on an active row", () => {
    const w = closing();
    const context = w.mcp({ kind: "close", secret: w.secret });
    for (const call of [() => currentAuthority(context), () => context.revalidate(), () => currentAuthorityWithCredential(context),
      () => currentAuthorityWithCredential(context, "renew"), () => currentAuthorityWithCredential(context, "open")]) {
      expect(failure(call)).toBe("unauthenticated:coordination_purpose_mismatch");
    }
    expect(matchesCoordinationPurpose(context)).toBe(false);
    expect(matchesCoordinationPurpose(context, "close")).toBe(true);
    const { authority } = currentAuthorityWithCredential(context, "close");
    expect(authority.coordinationSession).toBeNull();
    expect(coordinationFacts(authority)).toMatchObject({ kind: "close", row: { id: w.id, closedAt: null } });
  });

  it("follow their own close, a repeated close and a concurrent close of the same session through its receipt", () => {
    const w = closing();
    const first = w.mcp({ kind: "close", secret: w.secret });
    const second = w.mcp({ kind: "close", secret: w.secret });
    w.clock.now += 1_000;
    const closed = w.store.close(coordinationFacts(currentAuthorityWithCredential(first, "close").authority).row!, w.clock.now);
    expect(closed.closedAt).toBe(w.clock.now);
    const after = coordinationFacts(currentAuthorityWithCredential(first, "close").authority).row!;
    expect(after).toEqual(closed);
    const concurrent = coordinationFacts(currentAuthorityWithCredential(second, "close").authority).row!;
    expect(w.store.close(concurrent, w.clock.now + 1)).toEqual(closed);
    const repeat = w.mcp({ kind: "close", secret: w.secret });
    expect(coordinationFacts(currentAuthorityWithCredential(repeat, "close").authority).row).toEqual(closed);
    expect(failure(() => w.mcp({ kind: "active", secret: w.secret }))).toBe("unauthenticated:coordination_session_not_live");
    w.clock.now = closed.closedAt! + RECEIPT;
    expect(failure(() => currentAuthorityWithCredential(first, "close"))).toBe("unauthenticated:coordination_session_not_live");
    expect(failure(() => w.mcp({ kind: "close", secret: w.secret }))).toBe("unauthenticated:invalid_coordination_session");
  });

  it("never let a closed session regress to active, and refuse a swept receipt", () => {
    const w = closing();
    const context = w.mcp({ kind: "close", secret: w.secret });
    const closed = w.store.close(w.store.read(w.id)!, w.clock.now);
    expect(failure(() => currentAuthorityWithCredential(context, "close"))).toBe("ok");
    w.store.tamper(w.id, { closedAt: null, retainUntil: null });
    expect(failure(() => currentAuthorityWithCredential(context, "close"))).toBe("unauthenticated:coordination_session_changed");
    w.store.rows.set(w.id, closed);
    expect(failure(() => currentAuthorityWithCredential(context, "close"))).toBe("ok");
    w.store.rows.delete(w.id);
    expect(failure(() => currentAuthorityWithCredential(context, "close"))).toBe("unauthenticated:coordination_session_changed");
  });

  it("refuse an expired, never-closed session", () => {
    const w = closing();
    const context = w.mcp({ kind: "close", secret: w.secret });
    w.clock.now += IDLE;
    expect(failure(() => currentAuthorityWithCredential(context, "close"))).toBe("unauthenticated:coordination_session_not_live");
  });
});

describe("observed expiry", () => {
  type World = ReturnType<typeof world>;
  /** A session for `presentation` that ends at `deadline`: an unused row, a used row, or a close receipt. */
  const states: Record<string, (w: World) => { id: string; secret: string; kind: "active" | "close"; purpose: "renew" | "close"; deadline: number }> = {
    unused: w => ({ ...w.issue(), kind: "active", purpose: "renew", deadline: T0 + FIRST_USE }),
    used: w => {
      const session = w.issue();
      w.clock.now += 1_000;
      return { ...session, kind: "active", purpose: "renew", deadline: w.store.use(w.store.read(session.id)!, w.clock.now).expiresAt };
    },
    receipt: w => {
      const session = w.issue();
      w.clock.now += 1_000;
      w.store.use(w.store.read(session.id)!, w.clock.now);
      w.clock.now += 1_000;
      return { ...session, kind: "close", purpose: "close", deadline: w.store.close(w.store.read(session.id)!, w.clock.now).retainUntil! };
    },
  };

  it("removes the exact row once an existing context observes its deadline, so T−1 revives and extends nothing", () => {
    for (const [name, state] of Object.entries(states)) {
      const w = world();
      const session = state(w);
      const presentation = { kind: session.kind, secret: session.secret };
      const context = w.mcp(presentation);
      const phase = () => currentAuthorityWithCredential(context, session.purpose);
      w.clock.now = session.deadline - 1;
      expect(failure(phase), name).toBe("ok");
      const before = w.store.read(session.id)!;
      expect(w.store.expiries, name).toEqual([]);
      w.clock.now = session.deadline;
      expect(failure(phase), name).toBe("unauthenticated:coordination_session_not_live");
      expect(w.store.expiries, name).toEqual([{ id: session.id, now: session.deadline }]);
      expect(w.store.rows.has(session.id), name).toBe(false);
      w.clock.now = session.deadline - 1;
      expect(failure(phase), name).toBe("unauthenticated:coordination_session_changed");
      expect(failure(() => w.mcp(presentation)), name).toBe("unauthenticated:invalid_coordination_session");
      expect(() => w.store.use(before, w.clock.now), name).toThrow("stale_row");
      expect(() => w.store.renew(before, w.clock.now), name).toThrow("stale_row");
      expect(w.store.expiries, name).toHaveLength(1);
    }
  });

  it("removes it when a new presentation observes the deadline at mint, for new and pre-existing contexts at T−1", () => {
    for (const [name, state] of Object.entries(states)) {
      const w = world();
      const session = state(w);
      const presentation = { kind: session.kind, secret: session.secret };
      const existing = w.mcp(presentation);
      w.clock.now = session.deadline;
      expect(failure(() => w.mcp(presentation)), name).toBe("unauthenticated:coordination_session_not_live");
      expect(w.store.expiries, name).toEqual([{ id: session.id, now: session.deadline }]);
      expect(w.store.rows.has(session.id), name).toBe(false);
      w.clock.now = session.deadline - 1;
      expect(failure(() => w.mcp(presentation)), name).toBe("unauthenticated:invalid_coordination_session");
      expect(failure(() => currentAuthorityWithCredential(existing, session.purpose)), name).toBe("unauthenticated:coordination_session_changed");
      expect(w.store.expiries, name).toHaveLength(1);
    }
  });

  it("removes the row at the later of the mint's and its first phase's observations, and never when the row is gone", () => {
    const deadline = T0 + FIRST_USE;
    for (const step of [-1, 1]) {
      const w = world();
      const { id, secret } = w.issue();
      w.clock.now = step < 0 ? deadline : deadline - 1;
      // The clock moves between the mint's observation and its first phase's.
      const read = w.store.read.bind(w.store);
      let reads = 0;
      w.store.read = (key: string) => { const row = read(key); if (reads++ === 0) w.clock.now += step; return row; };
      expect(failure(() => w.mcp({ kind: "active", secret })), String(step)).toBe("unauthenticated:coordination_session_not_live");
      expect(w.store.expiries, String(step)).toEqual([{ id, now: deadline }]);
      expect(w.store.rows.has(id), String(step)).toBe(false);
      w.store.read = read;
      w.clock.now = deadline - 1;
      expect(failure(() => w.mcp({ kind: "active", secret })), String(step)).toBe("unauthenticated:invalid_coordination_session");
    }
    // The mint observed the expiry; the row is gone by its first phase: refused as expired, nothing written.
    const w = world();
    const { id, secret } = w.issue();
    w.clock.now = deadline;
    const read = w.store.read.bind(w.store);
    let reads = 0;
    w.store.read = (key: string) => { const row = read(key); if (reads++ === 0) w.store.rows.delete(id); return row; };
    expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:coordination_session_not_live");
    expect(w.store.expiries).toEqual([]);
  });

  it("never writes at mint before its first phase checked the listener: closed unix, MCP and API listeners at the deadline", () => {
    const w = world();
    const operator = w.issue(operatorOnUnix);
    const onMcp = w.issue();
    const onApi = w.issue({ ...botOnMcp, listener: "api" });
    const mints = [
      () => w.unix({ kind: "active", secret: operator.secret }),
      () => w.mcp({ kind: "close", secret: onMcp.secret }),
      () => w.boundary("better-auth", "api").mint(w.asBot(), { kind: "active", secret: onApi.secret }),
    ];
    w.clock.now = T0 + FIRST_USE;
    w.listener.open = false;
    for (const mint of mints) expect(failure(mint)).toBe("unauthenticated:listener_closed");
    expect(w.store.expiries).toEqual([]);
    expect(w.store.rows.size).toBe(3);
    w.listener.open = true;
    for (const mint of mints) expect(failure(mint)).toBe("unauthenticated:coordination_session_not_live");
    expect(w.store.expiries.map(entry => entry.id)).toEqual([operator.id, onMcp.id, onApi.id]);
    expect(w.store.rows.size).toBe(0);
  });

  it("never writes at mint for a credential revoked or rotated between its verification and the first phase", () => {
    const changes: Array<(w: World) => void> = [
      w => { w.verifier.revoke("agent_token", "c-bot"); },
      w => { w.verifier.update("agent_token", "c-bot", current => ({ ...current, identity: { ...current.identity, generation: 2 } })); },
      w => { w.verifier.update("agent_token", "c-bot", current => ({ ...current, actor: { kind: "agent", accountId: A("eve") } })); },
    ];
    for (const change of changes) {
      const w = world();
      const { id, secret } = w.issue();
      w.clock.now = T0 + FIRST_USE;
      const verify = w.verifier.verify.bind(w.verifier);
      w.verifier.verify = (...args) => { const answer = verify(...args); change(w); return answer; };
      expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:credential_no_longer_valid");
      expect(w.store.expiries).toEqual([]);
      expect(w.store.rows.has(id)).toBe(true);
    }
  });

  it("applies the same rule to the unix operator", () => {
    const w = world();
    const { id, secret } = w.issue(operatorOnUnix);
    const context = w.unix({ kind: "active", secret });
    w.clock.now = T0 + FIRST_USE;
    expect(failure(() => currentAuthority(context))).toBe("unauthenticated:coordination_session_not_live");
    expect(w.store.rows.has(id)).toBe(false);
    w.clock.now -= 1;
    expect(failure(() => w.unix({ kind: "active", secret }))).toBe("unauthenticated:invalid_coordination_session");
  });

  it("leaves a still-retained receipt presented as active, and removes it once its retention elapsed", () => {
    const w = world();
    const { id, secret } = w.issue();
    const active = w.mcp({ kind: "active", secret });
    w.clock.now += 1_000;
    const closed = w.store.close(w.store.read(id)!, w.clock.now);
    w.clock.now = closed.retainUntil! - 1;
    expect(failure(() => currentAuthority(active))).toBe("unauthenticated:coordination_session_not_live");
    expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:coordination_session_not_live");
    expect(w.store.expiries).toEqual([]);
    expect(w.store.read(id)).toEqual(closed);
    w.clock.now = closed.retainUntil!;
    expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:coordination_session_not_live");
    expect(w.store.expiries).toEqual([{ id, now: closed.retainUntil! }]);
    expect(w.store.rows.has(id)).toBe(false);
  });

  it("never removes a row for a wrong secret, another binding, a stale credential, another policy or a changed row", () => {
    const w = world();
    const { id, secret } = w.issue();
    const context = w.mcp({ kind: "active", secret });
    w.clock.now = T0 + FIRST_USE;
    const wrong = `${secret.slice(0, -1)}${secret.endsWith("0") ? "1" : "0"}`;
    expect(failure(() => w.mcp({ kind: "active", secret: wrong }))).toBe("unauthenticated:invalid_coordination_session");
    expect(failure(() => w.mcp({ kind: "close", secret: wrong }))).toBe("unauthenticated:invalid_coordination_session");
    expect(failure(() => w.mcp({ kind: "active", secret }, w.asBot("token-bot-2")))).toBe("unauthenticated:invalid_coordination_session");
    expect(failure(() => w.boundary("better-auth", "api").mint(w.asBot(), { kind: "active", secret }))).toBe("unauthenticated:invalid_coordination_session");
    expect(failure(() => w.unix({ kind: "active", secret }))).toBe("unauthenticated:invalid_coordination_session");
    expect(failure(() => w.mcp({ kind: "active", secret }, w.asBot("unknown")))).toBe("unauthenticated:invalid_credential");
    w.store.policyGeneration = 1;
    expect(failure(() => currentAuthority(context))).toBe("unauthenticated:coordination_session_changed");
    expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:invalid_coordination_session");
    w.store.policyGeneration = 0;
    w.listener.open = false;
    expect(isListenerClosure((() => { try { currentAuthority(context); } catch (error) { return error; } })())).toBe(true);
    w.listener.open = true;
    w.verifier.update("agent_token", "c-bot", current => ({ ...current, identity: { ...current.identity, generation: 2 } }));
    expect(failure(() => currentAuthority(context))).toBe("unauthenticated:credential_no_longer_valid");
    expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:invalid_coordination_session");
    expect(w.store.expiries).toEqual([]);
    expect(w.store.rows.has(id)).toBe(true);
    // A row whose immutable identity changed under an existing context is refused as changed, never removed.
    const fresh = world();
    const session = fresh.issue();
    const existing = fresh.mcp({ kind: "active", secret: session.secret });
    fresh.store.tamper(session.id, { verifier: "f".repeat(64) });
    fresh.clock.now = T0 + FIRST_USE;
    expect(failure(() => currentAuthority(existing))).toBe("unauthenticated:coordination_session_changed");
    expect(failure(() => fresh.mcp({ kind: "active", secret: session.secret }))).toBe("unauthenticated:invalid_coordination_session");
    expect(fresh.store.expiries).toEqual([]);
    expect(fresh.store.rows.has(session.id)).toBe(true);
  });

  it("writes nothing on a valid read or under a reversed clock", () => {
    const w = world();
    const { id, secret } = w.issue();
    const context = w.mcp({ kind: "active", secret });
    const stored = w.store.read(id)!;
    for (const at of [T0, T0 + 1, T0 + FIRST_USE - 1]) {
      w.clock.now = at;
      expect(failure(() => currentAuthority(context))).toBe("ok");
      expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("ok");
      expect(failure(() => currentAuthorityWithCredential(w.mcp({ kind: "close", secret }), "close"))).toBe("ok");
    }
    expect(w.store.expiries).toEqual([]);
    expect(w.store.read(id)).toEqual(stored);
    w.store.use(stored, T0 + 1_000);
    w.clock.now = T0 + 999;
    expect(failure(() => currentAuthority(context))).toBe("unauthenticated:coordination_session_not_live");
    expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:coordination_session_not_live");
    expect(failure(() => w.mcp({ kind: "close", secret }))).toBe("unauthenticated:coordination_session_not_live");
    expect(w.store.expiries).toEqual([]);
    expect(w.store.rows.has(id)).toBe(true);
  });

  it("authenticates nothing when the cleanup throws, answers a thenable or answers a value", () => {
    const failures: Array<(store: MemoryStore) => void> = [
      store => { store.expire = () => { throw new Error("disk"); }; },
      store => { store.expire = (() => Promise.reject(new Error("late"))) as never; },
      store => { store.expire = (() => Promise.resolve()) as never; },
      store => { store.expire = (() => true) as never; },
    ];
    for (const fail of failures) {
      const w = world();
      const { id, secret } = w.issue();
      const context = w.mcp({ kind: "active", secret });
      const closing = w.mcp({ kind: "close", secret });
      fail(w.store);
      w.clock.now = T0 + FIRST_USE;
      expect(failure(() => currentAuthority(context))).toBe("unauthenticated:coordination_unavailable");
      expect(failure(() => currentAuthorityWithCredential(closing, "close"))).toBe("unauthenticated:coordination_unavailable");
      expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:coordination_unavailable");
      expect(w.store.rows.has(id)).toBe(true);
    }
  });
});

describe("the original binding and baseline", () => {
  it("refuses another credential of the same account, another listener and another mode", () => {
    const w = world();
    const { secret } = w.issue();
    expect(failure(() => w.mcp({ kind: "active", secret }, w.asBot("token-bot-2")))).toBe("unauthenticated:invalid_coordination_session");
    expect(failure(() => w.boundary("better-auth", "api").mint(w.asBot(), { kind: "active", secret }))).toBe("unauthenticated:invalid_coordination_session");
    const operator = w.issue({ ...operatorOnUnix, mode: "token" });
    expect(failure(() => w.unix({ kind: "active", secret: operator.secret }))).toBe("unauthenticated:invalid_coordination_session");
  });

  it("refuses a credential row on the unix listener and an operator row behind a credential", () => {
    const w = world();
    const credential = w.issue();
    const operator = w.issue(operatorOnUnix);
    expect(failure(() => w.unix({ kind: "active", secret: credential.secret }))).toBe("unauthenticated:invalid_coordination_session");
    expect(failure(() => w.mcp({ kind: "active", secret: operator.secret }))).toBe("unauthenticated:invalid_coordination_session");
  });

  it("ends with revocation and rotation of the credential", () => {
    const w = world();
    const { secret } = w.issue();
    const context = w.mcp({ kind: "active", secret });
    w.verifier.update("agent_token", "c-bot", current => ({ ...current, identity: { ...current.identity, generation: 2 } }));
    expect(failure(() => currentAuthority(context))).toBe("unauthenticated:credential_no_longer_valid");
    expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:invalid_coordination_session");
    w.verifier.revoke("agent_token", "c-bot");
    expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:invalid_credential");
  });

  it("ends with a change of the policy generation or installation, for new and existing contexts", () => {
    for (const change of [(s: MemoryStore) => { s.policyGeneration = 1; }, (s: MemoryStore) => { s.installationId = "b".repeat(64); }]) {
      const w = world();
      const { secret } = w.issue();
      const operator = w.issue(operatorOnUnix);
      const contexts = [w.mcp({ kind: "active", secret }), w.unix({ kind: "active", secret: operator.secret })];
      change(w.store);
      for (const context of contexts) expect(failure(() => currentAuthority(context))).toBe("unauthenticated:coordination_session_changed");
      expect(failure(() => w.mcp({ kind: "active", secret }))).toBe("unauthenticated:invalid_coordination_session");
      expect(failure(() => w.unix({ kind: "active", secret: operator.secret }))).toBe("unauthenticated:invalid_coordination_session");
    }
  });

  it("refuses a stored row whose immutable identity changed, or whose expiry went back", () => {
    const changes: Array<Partial<CoordinationRow>> = [
      { createdAt: T0 - 1, expiresAt: T0 - 1 + FIRST_USE }, { generation: 2 }, { verifier: "f".repeat(64) },
      { credentialGeneration: 0 }, { credentialId: "c-bot-2" }, { accountId: "eve" }, { listener: "api" },
    ];
    for (const change of changes) {
      const w = world();
      const { id, secret } = w.issue();
      const context = w.mcp({ kind: "active", secret });
      w.store.tamper(id, change);
      expect(failure(() => currentAuthority(context))).toBe("unauthenticated:coordination_session_changed");
    }
    const w = world();
    const { id, secret } = w.issue();
    w.store.use(w.store.read(id)!, T0);
    const context = w.mcp({ kind: "active", secret });
    w.store.tamper(id, { expiresAt: T0 + IDLE - 1 });
    expect(failure(() => currentAuthority(context))).toBe("unauthenticated:coordination_session_changed");
  });

  it("binds anonymous open mode to the anonymous installation identity", () => {
    const w = world();
    const { id, secret } = w.issue(anonymousOnMcp);
    const context = w.boundary("open", "mcp").mint(presented(), { kind: "active", secret });
    expect(currentAuthority(context)).toMatchObject({
      actor: { kind: "installation" }, mode: "open",
      coordinationSession: { id, generation: 1, binding: { kind: "credential", path: "anonymous_installation", credentialId: "anonymous-installation", generation: 1 } },
    });
    expect(failure(() => w.boundary("open", "api").mint(presented(), { kind: "active", secret }))).toBe("unauthenticated:invalid_coordination_session");
    w.verifier.update("anonymous_installation", "anonymous-installation", current => ({ ...current, identity: { ...current.identity, generation: 9 } }));
    expect(failure(() => currentAuthority(context))).toBe("unauthenticated:credential_no_longer_valid");
  });

  it("binds the unix operator to the live boundary without a credential", () => {
    const w = world();
    const { id, secret } = w.issue(operatorOnUnix);
    const context = w.unix({ kind: "active", secret });
    const { authority, credential } = currentAuthorityWithCredential(context, "renew");
    expect(credential).toBeNull();
    expect(authority).toMatchObject({
      actor: { kind: "operator", via: "unix" }, listener: "unix",
      coordinationSession: { id, generation: 1, binding: { kind: "local_operator", installationId: INSTALLATION, actor: "operator", via: "unix", mode: "better-auth", policyGeneration: 0 } },
    });
    w.listener.open = false;
    let thrown: unknown;
    try { currentAuthority(context); } catch (error) { thrown = error; }
    expect(isListenerClosure(thrown)).toBe(true);
    expect(failure(() => w.unix({ kind: "active", secret }))).toBe("unauthenticated:listener_closed");
    w.listener.open = true;
    expect(failure(() => w.unix({ kind: "active", secret }))).toBe("ok");
  });

  it("isolates two sessions of the same credential", () => {
    const w = world();
    const first = w.issue();
    const second = w.issue();
    const a = w.mcp({ kind: "active", secret: first.secret });
    const b = w.mcp({ kind: "close", secret: second.secret });
    w.store.close(w.store.read(second.id)!, w.clock.now);
    expect(currentAuthority(a).coordinationSession).toMatchObject({ id: first.id });
    expect(coordinationFacts(currentAuthorityWithCredential(b, "close").authority).row).toMatchObject({ id: second.id });
    expect(failure(() => currentAuthorityWithCredential(a, "close"))).toBe("unauthenticated:coordination_purpose_mismatch");
  });
});

describe("secrets and the facts registry", () => {
  it("creates wcs_<UUID v4>_<64 hex> secrets with a SHA-256 verifier of the whole wire string", () => {
    const one = createCoordinationSecret(), two = createCoordinationSecret();
    expect(one.secret).toMatch(/^wcs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}_[0-9a-f]{64}$/);
    expect(one.secret.slice(4, 40)).toBe(one.id);
    expect(one.verifier).toBe(createHash("sha256").update(one.secret).digest("hex"));
    expect(two.id).not.toBe(one.id);
  });

  it("hands out the facts issuer only once, to the listener boundary module", () => {
    expect(() => claimCoordinationIssuer()).toThrow();
  });

  it("gives facts only to authorities issued for a presentation", () => {
    const w = world();
    const context: AuthenticationContext = w.mcp();
    expect(failure(() => coordinationFacts(currentAuthority(context)))).toBe("unauthenticated:coordination_facts_unavailable");
    expect(failure(() => coordinationFacts(null as never))).toBe("unauthenticated:coordination_facts_unavailable");
  });
});

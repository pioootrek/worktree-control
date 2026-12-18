// test-tier: heavy (durable SQLite stores)
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { FRESH_LOGIN_WINDOW_MS, type AccountEnrollInput, type AccountRecoverInput } from "@/shared/contracts/operations";
import { iso, none, NOW, presentedBearer } from "./adapters/credential-verifier-fixture";
import {
  ACCOUNT_PROVIDER_OPERATION_IDS, assertAccountProviderTarget, createAccountProviderOperations, isAccountProviderInput, isReleasedAccountProviderResult,
  type AccountProviderHooks, type AccountProviderOperationPorts, type AccountProviderPort,
} from "./account-provider";
import type { AuthenticationContext } from "./authentication-context";
import { OperationError } from "./errors";
import * as operations from "./index";
import { knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";
import { OperationRegistry, type Operation } from "./operation";
import { OperationRunner, type OperationRuntime } from "./runner";

/**
 * D3-1d: `account.enroll` and `account.recover` as operation definitions.
 * The provider is a fake port here; the real provider, its hashing, mapping
 * and audit are covered by the provider suites. Two layers:
 *
 * - the handler over a fake declared-provider scope: parsing, the hook order,
 *   the author and target checks and what reaches the port;
 * - the runner over the real store, its retention and a provider decision
 *   that requires the store's actual borrow (outside a transaction at
 *   `commit`, inside one at `recheck`), as bootstrap supplies it: authority,
 *   replay, retention and write errors.
 */
type OperationId = typeof ACCOUNT_PROVIDER_OPERATION_IDS[number];
type Row = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMutation = Operation<any, any, any>;
interface Run { run(input: unknown, scope: unknown): Promise<unknown> }

const PASSWORD = "Correct horse battery 1";
const NEW_PASSWORD = "  another long pass phrase  ";
const REVISION = /^[0-9a-f]{32}$/;
const enrollInput = (accountId = "hana") => ({ accountId, email: "  Hana.Example@Example.ORG ", name: "  Hana  Example ", password: PASSWORD });
const recoverInput = (accountId = "hana", factors?: "preserve" | "reset") => ({ accountId, newPassword: NEW_PASSWORD, ...(factors ? { factors } : {}) });
const inputs: Record<OperationId, (accountId?: string) => object> = { "account.enroll": enrollInput, "account.recover": recoverInput };

const reasonOf = async (pending: unknown): Promise<string> => {
  try { await pending; return "ok"; } catch (error) {
    return error instanceof OperationError ? `${error.category}:${error.reason}` : `untyped:${String((error as Error)?.message)}`;
  }
};
const refusal = (category: string, status: number, reason: string, retry: string, effect: string | null) => ({ ok: false, error: { category, status, reason, retry, effect } });
const before = (category: string, status: number, reason: string, retry = "none") => refusal(category, status, reason, retry, "not_started");
const errorOf = (result: unknown) => (result as { error?: { category: string; reason: string; effect: string | null; retry: string } }).error;

// ---------------------------------------------------------------------------
// Handler over a fake scope

const OPERATOR = Object.freeze({ actor: { kind: "operator", via: "unix" }, mode: "better-auth", listener: "unix", evidence: null, coordinationSession: null });
const ADA = Object.freeze({ actor: { kind: "human", accountId: "ada" }, mode: "better-auth", listener: "api", evidence: { authenticatedAt: NOW }, coordinationSession: null });
const ROWS: Readonly<Record<string, unknown>> = Object.freeze({
  operator: { kind: "operator", status: "active" }, ada: { kind: "human", status: "active" }, hana: { kind: "human", status: "active" },
  sleepy: { kind: "human", status: "revoked" }, bot: { kind: "agent", status: "active" }, "worker-1": { kind: "worker", status: "active" },
  installation: { kind: "installation", status: "active" }, "old-owner": { kind: "owner", status: "active" }, broken: { kind: "robot", status: "active" },
});

function unit(script: (input: unknown, hooks: AccountProviderHooks) => unknown, options: { rows?: Record<string, unknown>; revision?: () => unknown; provider?: null } = {}) {
  const log: string[] = [];
  const rows = { ...ROWS, ...options.rows };
  const store = { principal(id: string) { log.push(`read:${id}`); const row = rows[id]; if (row instanceof Error) throw row; return row ?? null; } };
  const seen: Array<{ operation: string; input: unknown; hooks: AccountProviderHooks }> = [];
  const port: AccountProviderPort = {
    enroll(input, hooks) { seen.push({ operation: "enroll", input, hooks }); return script(input, hooks) as Promise<void>; },
    recover(input, hooks) { seen.push({ operation: "recover", input, hooks }); return script(input, hooks) as Promise<void>; },
  };
  const revision = options.revision ?? (() => { log.push("revision"); return "0123456789abcdef0123456789abcdef"; });
  const ops = createAccountProviderOperations({ store, revision: revision as () => string, provider: options.provider === null ? null : port });
  const scope = (over: Record<string, unknown> = {}) => ({
    authority: OPERATOR, resources: {}, now: NOW, signal: undefined,
    commit() { log.push("scope.commit"); }, recheck() { log.push("scope.recheck"); }, ...over,
  });
  const call = (id: OperationId, raw: object, over: Record<string, unknown> = {}) => {
    const operation = id === "account.enroll" ? ops.enroll : ops.recover;
    return (operation.effect as unknown as Run).run(operation.parse(raw), scope(over));
  };
  return { log, seen, ops, call, scope };
}
/** The provider the hooks expect: hash, then `commit`, then the transaction with `recheck`. */
const honest = async (_input: unknown, hooks: AccountProviderHooks) => { await Promise.resolve(); hooks.commit(); await Promise.resolve(); hooks.recheck(); };

describe("provider account operations: definitions", () => {
  it("are human-only, fresh-login installation accounts:manage provider mutations; retained, declared and secret-bearing; exported for bootstrap and the CLI", () => {
    const { ops } = unit(honest);
    expect(ACCOUNT_PROVIDER_OPERATION_IDS).toEqual(["account.enroll", "account.recover"]);
    for (const [id, operation] of [["account.enroll", ops.enroll], ["account.recover", ops.recover]] as const) {
      expect(operation).toMatchObject({ id, kind: "mutation", requiresAccounts: true, excludedListeners: ["worker"], retain: true,
        effect: { mode: "provider", commitPoint: "declared" } });
      expect(operation.requirement).toEqual({ require: { kind: "installation", permission: "accounts:manage" }, agents: false, freshLogin: true });
      expect(operation.publicKeys).toEqual(["accountId", "revision"]);
      expect(typeof operation.secret?.receipt).toBe("function");
      expect(Object.isFrozen(operation)).toBe(true);
    }
    // Each concrete definition with its own parsed input: neither declares a resource.
    expect(ops.enroll.resources(ops.enroll.parse(enrollInput()))).toEqual({});
    expect(ops.recover.resources(ops.recover.parse(recoverInput()))).toEqual({});
    expect(operations.ACCOUNT_PROVIDER_OPERATION_IDS).toBe(ACCOUNT_PROVIDER_OPERATION_IDS);
    expect(operations.createAccountProviderOperations).toBe(createAccountProviderOperations);
    expect(operations.isReleasedAccountProviderResult).toBe(isReleasedAccountProviderResult);
    expect(operations.isAccountProviderInput).toBe(isAccountProviderInput);
    expect(operations.assertAccountProviderTarget).toBe(assertAccountProviderTarget);
    const store = { principal: () => null }, revision = () => "0".repeat(32), provider = { enroll: async () => {}, recover: async () => {} };
    for (const ports of [undefined, {}, { store: {}, revision, provider }, { store, provider }, { store, revision }, { store, revision, provider: { enroll: async () => {} } }]) {
      expect(() => createAccountProviderOperations(ports as unknown as AccountProviderOperationPorts), JSON.stringify(ports)).toThrow(TypeError);
    }
    expect(() => createAccountProviderOperations({ store, revision, provider: null })).not.toThrow();
  });

  it("parses enrollment strictly: a trimmed lowercase email, a trimmed name and the password exactly as given", () => {
    const { ops } = unit(honest);
    const parse = (raw: unknown) => { try { return ops.enroll.parse(raw) as unknown; } catch (error) { return `${(error as OperationError).category}:${(error as OperationError).reason}`; } };
    const parsed = parse(enrollInput()) as AccountEnrollInput;
    expect(parsed).toEqual({ accountId: "hana", email: "hana.example@example.org", name: "Hana  Example", password: PASSWORD });
    expect(Object.keys(parsed)).toEqual(["accountId", "email", "name", "password"]);
    expect(Object.isFrozen(parsed)).toBe(true);
    // The password is never trimmed or normalized: surrounding spaces, controls and combining forms are kept.
    for (const password of [" ".repeat(12), "x".repeat(256), `\t${"é".repeat(11)}`, "e\u0301".repeat(6), "😀".repeat(6), "😀".repeat(128)]) {
      expect(parse({ ...enrollInput(), password }), JSON.stringify(password)).toMatchObject({ password });
    }
    for (const password of ["x".repeat(11), "x".repeat(257), "😀".repeat(129), `${"x".repeat(12)}\ud800`, `\udc00${"x".repeat(12)}`, "", null, 1, ["x".repeat(12)], undefined]) {
      expect(parse({ ...enrollInput(), password }), JSON.stringify(password)).toBe("invalid_request:invalid_password");
    }
    expect(parse({ ...enrollInput(), email: "a@b" })).toMatchObject({ email: "a@b" });
    expect(parse({ ...enrollInput(), email: `${"a".repeat(1020)}@b.c` })).toMatchObject({ email: `${"a".repeat(1020)}@b.c` });
    for (const email of ["", "   ", "plain", "@b", "a@", "a@@b", "a@b@c", "a b@c", "a@b c", `${"a".repeat(1021)}@b.c`, "a@b\u0000", "\ta@b", "a@b\u0085", "a\ud800@b",
      // Lowercasing can lengthen: U+0130 becomes two code units.
      `${"\u0130".repeat(600)}@b`, null, 1, {}, undefined]) {
      expect(parse({ ...enrollInput(), email }), JSON.stringify(email)).toBe("invalid_request:invalid_email");
    }
    expect(parse({ ...enrollInput(), name: ` ${"n".repeat(1024)} ` })).toMatchObject({ name: "n".repeat(1024) });
    for (const name of ["", "  ", "n".repeat(1025), "line\nbreak", "nul\u0000", "del\u007f", "\udc00", null, 7, undefined]) {
      expect(parse({ ...enrollInput(), name }), JSON.stringify(name)).toBe("invalid_request:invalid_name");
    }
    for (const accountId of ["", "../a", 1, null, "a b", "x".repeat(161), undefined]) {
      expect(parse({ ...enrollInput(), accountId }), String(accountId)).toBe("invalid_request:invalid_account_id");
    }
    for (const extra of ["newPassword", "factors", "kind", "subject", "revision", "status", "idempotencyKey", "passwordHash"]) {
      expect(parse({ ...enrollInput(), [extra]: "x" }), extra).toBe("invalid_request:unexpected_input");
    }
    for (const raw of [null, [], "x", 1, Object.create(enrollInput())]) expect(parse(raw), JSON.stringify(raw)).toBe("invalid_request:invalid_input");
    expect(parse(Object.defineProperty(enrollInput(), "password", { get: () => PASSWORD, enumerable: true }))).toBe("invalid_request:invalid_input");
  });

  it("parses recovery strictly: the new password exactly as given and factors preserved unless a reset is named", () => {
    const { ops } = unit(honest);
    const parse = (raw: unknown) => { try { return ops.recover.parse(raw) as unknown; } catch (error) { return `${(error as OperationError).category}:${(error as OperationError).reason}`; } };
    const parsed = parse(recoverInput()) as AccountRecoverInput;
    expect(parsed).toEqual({ accountId: "hana", newPassword: NEW_PASSWORD, factors: "preserve" });
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(parse(recoverInput("hana", "preserve"))).toMatchObject({ factors: "preserve" });
    expect(parse(recoverInput("hana", "reset"))).toMatchObject({ factors: "reset" });
    for (const factors of [null, "", "RESET", "keep", true, 0, ["reset"]]) {
      expect(parse({ ...recoverInput(), factors }), JSON.stringify(factors)).toBe("invalid_request:invalid_factors");
    }
    for (const newPassword of ["x".repeat(11), "x".repeat(257), `${"x".repeat(12)}\udbff`, null, undefined]) {
      expect(parse({ ...recoverInput(), newPassword }), JSON.stringify(newPassword)).toBe("invalid_request:invalid_password");
    }
    for (const extra of ["password", "email", "name", "enable", "status", "removed"]) {
      expect(parse({ ...recoverInput(), [extra]: "x" }), extra).toBe("invalid_request:unexpected_input");
    }
    expect(parse({ newPassword: NEW_PASSWORD })).toBe("invalid_request:invalid_account_id");
  });

  it("checks released receipts and whole inputs for the CLI by the same static rules", () => {
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(isReleasedAccountProviderResult(id, { accountId: "hana", revision: "a".repeat(32) }), id).toBe(true);
      for (const value of [{ accountId: "hana" }, { accountId: "hana", revision: "A".repeat(32) }, { accountId: "hana", revision: "a".repeat(31) },
        { accountId: "operator", revision: "a".repeat(32) }, { accountId: "../x", revision: "a".repeat(32) },
        { accountId: "hana", revision: "a".repeat(32), password: PASSWORD }, { accountId: "hana", revision: "a".repeat(32), email: "a@b" },
        { accountId: "hana", revision: "a".repeat(32), factors: "reset" }, null, [], "hana"]) {
        expect(isReleasedAccountProviderResult(id, value), `${id} ${JSON.stringify(value)}`).toBe(false);
      }
      expect(isAccountProviderInput(id, inputs[id]()), id).toBe(true);
      // The CLI adds the positional account ID; the protected part alone is not a whole input.
      const protectedPart = Object.fromEntries(Object.entries(inputs[id]()).filter(([key]) => key !== "accountId"));
      expect(isAccountProviderInput(id, protectedPart), id).toBe(false);
      expect(isAccountProviderInput(id, { ...inputs[id](), extra: 1 }), id).toBe(false);
    }
    expect(isAccountProviderInput("account.recover", recoverInput("hana", "reset"))).toBe(true);
    expect(isAccountProviderInput("account.enroll", recoverInput())).toBe(false);
    for (const id of ["account.create", "account.token_issue", "toString", "__proto__", "constructor", ""]) {
      expect(isReleasedAccountProviderResult(id, { accountId: "hana", revision: "a".repeat(32) }), id).toBe(false);
      expect(isAccountProviderInput(id, enrollInput()), id).toBe(false);
    }
  });
});

describe("provider account operations: handler and hooks", () => {
  it("hands the port a frozen exact input, the trusted author and a fresh revision; checks run inside the hooks around the runner's decisions", async () => {
    const { log, seen, call } = unit(honest);
    expect(await call("account.enroll", enrollInput())).toEqual({ accountId: "hana", revision: "0123456789abcdef0123456789abcdef" });
    // Nothing reads the store outside a hook: the author and target before the runner's commit, and again after its recheck.
    expect(log).toEqual(["revision", "read:operator", "read:hana", "scope.commit", "scope.recheck", "read:operator", "read:hana"]);
    expect(seen).toHaveLength(1);
    const [{ input, hooks }] = seen;
    expect(input).toEqual({ accountId: "hana", email: "hana.example@example.org", name: "Hana  Example", password: PASSWORD });
    expect(Object.isFrozen(input) && Object.isFrozen(hooks) && Object.isFrozen(hooks.author)).toBe(true);
    expect(Object.keys(hooks).sort()).toEqual(["author", "commit", "recheck", "revision"]);
    expect(hooks.author).toEqual({ principalId: "operator", authenticationMethod: "local_socket" });
    log.length = 0;
    const signal = new AbortController().signal;
    expect(await call("account.recover", recoverInput(), { authority: ADA, signal })).toMatchObject({ accountId: "hana", revision: REVISION });
    expect(seen[1].input).toEqual({ accountId: "hana", newPassword: NEW_PASSWORD, factors: "preserve" });
    expect(seen[1].hooks.author).toEqual({ principalId: "ada", authenticationMethod: "provider_session" });
    expect(seen[1].hooks.signal).toBe(signal);
    // Self-recovery is allowed.
    expect(await call("account.recover", recoverInput("ada", "reset"), { authority: ADA })).toMatchObject({ accountId: "ada" });
    expect(seen[2].input).toMatchObject({ factors: "reset" });
  });

  it("answers provider_unavailable without a provider, and refuses a malformed scope or revision, before the store or any port", async () => {
    const none = unit(honest, { provider: null });
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) expect(await reasonOf(none.call(id, inputs[id]())), id).toBe("unavailable:provider_unavailable");
    expect(none.log).toEqual([]);
    const bare = unit(honest);
    expect(await reasonOf(bare.call("account.enroll", enrollInput(), { recheck: undefined }))).toBe("internal:invalid_provider_scope");
    expect(await reasonOf(bare.call("account.enroll", enrollInput(), { authority: { ...OPERATOR, listener: "api" } }))).toBe("internal:author_unavailable");
    expect(bare.seen).toEqual([]);
    for (const revision of [() => "", () => "A".repeat(32), () => "a".repeat(31), () => "a".repeat(33), () => 7, () => { throw new Error("entropy"); }, () => Promise.resolve("a".repeat(32))]) {
      const t = unit(honest, { revision });
      expect(await reasonOf(t.call("account.enroll", enrollInput())), String(revision)).toBe("internal:revision_failed");
      expect(t.seen).toEqual([]);
      expect(t.log).toEqual([]);
    }
  });

  it("refuses the author and the target in the commit hook before the runner's commit, and keeps that refusal whatever the provider rejects with", async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["nobody", {}, "not_found:account_not_found"], ["worker-1", {}, "not_found:account_not_found"], ["installation", {}, "not_found:account_not_found"],
      ["operator", {}, "not_found:account_not_found"], ["old-owner", {}, "not_found:account_not_found"], ["bot", {}, "invalid_request:invalid_account_kind"],
      ["sleepy", {}, "conflict:account_disabled"], ["broken", {}, "internal:invalid_stored_account"],
      ["hana", { hana: new Error("disk") }, "internal:principal_read_failed"], ["hana", { hana: Promise.resolve(ROWS.hana) }, "internal:principal_read_failed"],
      ["hana", { operator: null }, "internal:author_unverified"], ["hana", { operator: { kind: "operator", status: "revoked" } }, "internal:author_unverified"],
      ["hana", { operator: { kind: "human", status: "active" } }, "internal:author_unverified"],
    ];
    // A provider that sanitizes every error it sees into its own.
    const sanitizing = async (_input: unknown, hooks: AccountProviderHooks) => {
      await Promise.resolve();
      try { hooks.commit(); } catch { throw new Error("provider failure: password rejected"); }
      hooks.recheck();
    };
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      for (const [target, rows, expected] of cases) {
        const t = unit(sanitizing, { rows });
        expect(await reasonOf(t.call(id, inputs[id](target))), `${id} ${target}`).toBe(expected);
        expect(t.log, `${id} ${target}`).not.toContain("scope.commit");
      }
    }
    // The runner's own refusal at the commit point is rethrown as the same object, also through a sanitizing provider.
    const denial = new OperationError("login_stale", "fresh_login_required");
    let thrown: unknown;
    const t = unit(sanitizing);
    await t.call("account.enroll", enrollInput(), { commit() { throw denial; } }).catch(error => { thrown = error; });
    expect(thrown).toBe(denial);
    // So is its refusal inside the transaction.
    const late = new OperationError("forbidden", "permission_denied");
    const r = unit(async (_input, hooks) => { await Promise.resolve(); hooks.commit(); try { hooks.recheck(); } catch { throw new Error("rolled back"); } });
    await r.call("account.recover", recoverInput(), { recheck() { throw late; } }).catch(error => { thrown = error; });
    expect(thrown).toBe(late);
    expect(r.log).toEqual(["revision", "read:operator", "read:hana", "scope.commit"]);
  });

  it("rechecks the target inside the transaction, after the runner's recheck", async () => {
    const store: Record<string, unknown> = { ...ROWS };
    const ops = createAccountProviderOperations({
      store: { principal: (id: string) => store[id] ?? null }, revision: () => "f".repeat(32),
      provider: { enroll: async () => {}, async recover(_input, hooks) { await Promise.resolve(); hooks.commit(); store.hana = { kind: "human", status: "revoked" }; hooks.recheck(); } },
    });
    const log: string[] = [];
    const scope = { authority: OPERATOR, resources: {}, now: NOW, signal: undefined, commit: () => log.push("commit"), recheck: () => log.push("recheck") };
    expect(await reasonOf((ops.recover.effect as unknown as Run).run(ops.recover.parse(recoverInput()), scope))).toBe("conflict:account_disabled");
    expect(log).toEqual(["commit", "recheck"]);
  });

  it("treats a provider that breaks the hook contract as internal, and closes the hooks once the handler settled", async () => {
    let kept: AccountProviderHooks | undefined;
    const scripts: Array<[string, (input: unknown, hooks: AccountProviderHooks) => unknown, string]> = [
      ["recheck before commit", async (_i, h) => { h.recheck(); }, "internal:provider_hook_order"],
      ["commit twice", async (_i, h) => { h.commit(); h.commit(); }, "internal:provider_hook_order"],
      ["recheck twice", async (_i, h) => { h.commit(); h.recheck(); h.recheck(); }, "internal:provider_hook_order"],
      ["no recheck", async (_i, h) => { h.commit(); }, "internal:provider_hook_skipped"],
      ["refusal ignored", async (_i, h) => { h.commit(); h.recheck(); try { h.commit(); } catch { /* ignored */ } }, "internal:provider_hook_skipped"],
      ["not asynchronous", (_i, h) => { h.commit(); h.recheck(); return undefined; }, "internal:provider_not_asynchronous"],
      ["a result", async (_i, h) => { h.commit(); h.recheck(); return { subject: "s" }; }, "internal:provider_result_invalid"],
      ["synchronous throw", () => { throw new OperationError("conflict", "subject_conflict"); }, "conflict:subject_conflict"],
      ["typed rejection", async () => { throw new OperationError("conflict", "email_in_use"); }, "conflict:email_in_use"],
      ["untyped rejection", async () => { throw new Error(`hash failed for ${PASSWORD}`); }, `untyped:hash failed for ${PASSWORD}`],
      ["keeps its hooks", async (_i, h) => { kept = h; h.commit(); h.recheck(); }, "ok"],
    ];
    for (const [name, script, expected] of scripts) expect(await reasonOf(unit(script).call("account.enroll", enrollInput())), name).toBe(expected);
    // The untyped rejection reaches only the runner, which releases `internal`/`unexpected_failure` (covered below).
    expect(() => kept!.commit()).toThrow(expect.objectContaining({ category: "internal", reason: "provider_hooks_closed" }));
    expect(() => kept!.recheck()).toThrow(expect.objectContaining({ category: "internal", reason: "provider_hooks_closed" }));
    // Resolved without crossing: the handler returns, and the runner reports the missing commit point as an unknown outcome (below).
    const skipped = unit(async () => {});
    expect(await skipped.call("account.enroll", enrollInput())).toMatchObject({ accountId: "hana" });
    expect(skipped.log).not.toContain("scope.commit");
  });

  it("preflight: assertAccountProviderTarget applies the same author and target rules to hooks.author", () => {
    const store = { principal: (id: string) => ROWS[id] ?? null };
    const check = (target: string, author: unknown) => {
      try { assertAccountProviderTarget(store, target, author as never); return "ok"; } catch (error) { return `${(error as OperationError).category}:${(error as OperationError).reason}`; }
    };
    expect(check("hana", { principalId: "operator", authenticationMethod: "local_socket" })).toBe("ok");
    expect(check("hana", { principalId: "operator", authenticationMethod: "local_lock" })).toBe("ok");
    expect(check("hana", { principalId: "ada", authenticationMethod: "provider_session" })).toBe("ok");
    expect(check("ada", { principalId: "ada", authenticationMethod: "provider_session" })).toBe("ok");
    expect(check("bot", { principalId: "ada", authenticationMethod: "provider_session" })).toBe("invalid_request:invalid_account_kind");
    expect(check("sleepy", { principalId: "ada", authenticationMethod: "provider_session" })).toBe("conflict:account_disabled");
    expect(check("nobody", { principalId: "ada", authenticationMethod: "provider_session" })).toBe("not_found:account_not_found");
    for (const author of [{ principalId: "ada", authenticationMethod: "local_socket" }, { principalId: "operator", authenticationMethod: "provider_session" },
      { principalId: "bot", authenticationMethod: "provider_session" }, { principalId: "ada", authenticationMethod: "toString" }, { principalId: "ada" }, null, {}]) {
      expect(check("hana", author), JSON.stringify(author)).toBe("internal:author_unverified");
    }
  });
});

// ---------------------------------------------------------------------------
// Runner over the real store

const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, iso(NOW)),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};
const fixtures: KnowledgeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.cleanup(); });

/** How the fake provider misbehaves for the next call. Every SQL step runs inside `runControllerOperation` of its borrow. */
interface Behaviour {
  /** Inside the borrow after the hash, before `commit`. */
  before?: () => void;
  /** Inside the borrow after `commit`, before the transaction. */
  between?: () => void;
  reject?: "before" | "after-commit" | "in-transaction";
  error?: unknown;
  /** Rejects with its own generic error whatever happened. */
  sanitize?: boolean;
  skipCommit?: boolean;
  skipRecheck?: boolean;
}

async function world(mode: Mode = "better-auth", setup: { provider?: null } = {}) {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", grants }); fixtures.push(f);
  const built = buildOperationsRuntime(f.runtimeOptions());
  if (!built.supported) throw new Error("expected a supported mode");
  const c = built;
  const storage = f.store.authenticationProviderStorage();
  const decisions: string[] = [];
  /** As bootstrap supplies it: the actual borrow, outside a transaction at `commit` and inside one at `recheck`. */
  const providerDecision = (phase: "commit" | "recheck", decide: () => void): void => {
    decisions.push(phase);
    if (!storage.operationActive()) throw new OperationError("internal", "provider_borrow_inactive");
    if (f.database.inTransaction !== (phase === "recheck")) throw new OperationError("internal", "provider_transaction_state");
    storage.runControllerOperation(decide);
  };
  const runtime = { ...c.runtime, idempotency: f.retention!.idempotency, fingerprintKey: new Uint8Array(f.retention!.fingerprintKey), providerDecision } as OperationRuntime;
  const runner = new OperationRunner(runtime);
  const ledger: Array<{ operation: string; accountId: string; revision: string; author: unknown; factors?: string }> = [];
  const calls: Array<{ operation: string; input: Row }> = [];
  let behaviour: Behaviour = {};
  const fake = (operation: "enroll" | "recover") => async (input: AccountEnrollInput | AccountRecoverInput, hooks: AccountProviderHooks): Promise<void> => {
    const b = behaviour;
    behaviour = {};
    calls.push({ operation, input: { ...input } });
    try {
      await f.store.admission.outside(() => storage.borrow(async () => {
        await new Promise(resolve => setTimeout(resolve, 0)); // the password hash
        if (b.reject === "before") throw b.error;
        if (b.before) storage.runControllerOperation(b.before);
        if (!b.skipCommit) storage.runControllerOperation(() => hooks.commit());
        await Promise.resolve();
        if (b.between) storage.runControllerOperation(b.between);
        if (b.reject === "after-commit") throw b.error;
        storage.runControllerOperation(() => f.database.transaction(() => {
          if (!b.skipRecheck) hooks.recheck();
          if (b.reject === "in-transaction") throw b.error;
          ledger.push({ operation, accountId: input.accountId, revision: hooks.revision, author: hooks.author,
            ...("factors" in input ? { factors: input.factors } : {}) });
        })());
      }));
    } catch (error) { throw b.sanitize ? new Error("provider failure") : error; }
  };
  const provider: AccountProviderPort = { enroll: fake("enroll"), recover: fake("recover") };
  const registry = new OperationRegistry();
  const ops = createAccountProviderOperations({ store: f.store.accountAdministration(), revision: () => randomBytes(16).toString("hex"),
    provider: setup.provider === null ? null : provider });
  const registered: Record<OperationId, AnyMutation> = { "account.enroll": registry.register(ops.enroll), "account.recover": registry.register(ops.recover) };
  const mint = async (listener: "api" | "mcp" | "unix", presented = none(), session: Parameters<typeof c.mint>[2] = null) => {
    const minted = await c.mint(listener, presented, session, {});
    if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  const unix = () => mint("unix");
  const offline = async () => {
    const minted = await c.mintOffline(() => true, {});
    if (!minted.ok) throw new Error(`offline mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  const run = (id: OperationId, context: AuthenticationContext, raw: unknown, key?: string, next: Behaviour = {}) => {
    behaviour = next;
    return runner.run(registered[id], context, raw, key === undefined ? {} : { idempotencyKey: key });
  };
  const sql = (statement: string, ...values: unknown[]) => f.admitted(() => f.database.prepare(statement).run(...values));
  const all = (statement: string, ...values: unknown[]) => f.admitted(() => f.database.prepare(statement).all(...values) as Row[]);
  const admin = (id: string) => sql("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'admin','installation',NULL,?)", id, iso(NOW));
  const person = async (id: string, options: { admin?: boolean } = {}) => {
    const h = await f.human(id);
    if (options.admin) await admin(id);
    return { ...h, context: () => mint("api", h.presented, h.session) };
  };
  const retained = () => all("SELECT idempotency_key,state,fingerprint,resources_json,result_json FROM operation_idempotency ORDER BY idempotency_key");
  return { f, c, runner, registry, decisions, ledger, calls, mint, unix, offline, run, sql, all, admin, person, retained };
}

describe("provider account operations: better-auth only, never the worker listener", () => {
  it.each(["open", "token"] as const)("%s: every caller, the operator included, gets accounts_not_enabled before the provider or any record", async mode => {
    const { f, mint, unix, offline, run, calls, decisions } = await world(mode);
    const installation = mode === "token" ? await mint("api", presentedBearer(f.installationSecret)) : await mint("api");
    for (const context of [installation, await unix(), await offline()]) {
      for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
        expect(await run(id, context, inputs[id]()), id).toEqual(before("unavailable", 503, "accounts_not_enabled"));
        expect(await run(id, context, inputs[id](), `k-${id}`), id).toEqual(before("unavailable", 503, "accounts_not_enabled"));
      }
    }
    expect(calls).toEqual([]);
    expect(decisions).toEqual([]);
    expect(await f.records()).toEqual([]);
  });

  it("is not registered on the worker listener; a worker context is refused before parsing", async () => {
    const { f, c, registry, run, calls } = await world();
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(registry.availableOn(id, "worker"), id).toBe(false);
      for (const listener of ["api", "unix", "mcp", "offline"] as const) expect(registry.availableOn(id, listener), `${id} ${listener}`).toBe(true);
    }
    const minted = await c.mint("worker", await f.agent("worker-agent"), null, {});
    if (!minted.ok) throw new Error(minted.error.reason);
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(errorOf(await run(id, minted.context, { invalid: true })), id).toMatchObject({ category: "not_found", reason: "operation_not_registered" });
    }
    expect(calls).toEqual([]);
  });
});

describe("provider account operations: authority", () => {
  it("refuses agents and humans without accounts:manage or a fresh login before the provider; the operator and fresh admins proceed, also on themselves", async () => {
    const { f, mint, unix, offline, run, admin, person, calls, ledger } = await world();
    await person("hana");
    const robot = await mint("api", await f.agent("robot"));
    await admin("robot");
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(errorOf(await run(id, robot, inputs[id]())), id).toMatchObject({ category: "forbidden", reason: "human_only", effect: "not_started" });
    }
    const plain = await (await person("pat")).context();
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(errorOf(await run(id, plain, inputs[id]())), id).toMatchObject({ category: "forbidden", reason: "permission_denied", effect: "not_started" });
    }
    expect(calls).toEqual([]);
    const ada = await (await person("ada", { admin: true })).context();
    expect(await run("account.recover", ada, recoverInput("hana"))).toMatchObject({ ok: true, replayed: false, value: { accountId: "hana" } });
    // Self-recovery under the same requirement.
    expect(await run("account.recover", ada, recoverInput("ada", "reset"))).toMatchObject({ ok: true, value: { accountId: "ada" } });
    expect(await run("account.enroll", await unix(), enrollInput())).toMatchObject({ ok: true });
    expect(await run("account.recover", await offline(), recoverInput())).toMatchObject({ ok: true });
    expect(ledger.map(entry => [entry.operation, entry.accountId, entry.author])).toEqual([
      ["recover", "hana", { principalId: "ada", authenticationMethod: "provider_session" }],
      ["recover", "ada", { principalId: "ada", authenticationMethod: "provider_session" }],
      ["enroll", "hana", { principalId: "operator", authenticationMethod: "local_socket" }],
      ["recover", "hana", { principalId: "operator", authenticationMethod: "local_lock" }],
    ]);
    f.clock.now += FRESH_LOGIN_WINDOW_MS + 1;
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(await run(id, ada, inputs[id]()), id).toEqual(before("login_stale", 403, "fresh_login_required", "reauthenticate"));
    }
    expect(ledger).toHaveLength(4);
  });

  it("decides again at the commit point inside the borrow: a login gone stale during the hash is refused before anything is written", async () => {
    const { f, run, person, decisions, ledger } = await world();
    await person("hana");
    const ada = await (await person("ada", { admin: true })).context();
    const stale = await run("account.recover", ada, recoverInput(), "stale", { before: () => { f.clock.now += FRESH_LOGIN_WINDOW_MS + 1; } });
    expect(stale).toEqual(before("login_stale", 403, "fresh_login_required", "reauthenticate"));
    expect(decisions).toEqual(["commit"]);
    expect(ledger).toEqual([]);
    expect(await f.records()).toEqual([]);
  });

  it("refuses a missing, non-account, agent or disabled target inside the commit hook, before the started record", async () => {
    const { f, unix, run, sql, person, ledger } = await world();
    await person("hana");
    await sql("INSERT INTO remote_principals(id,kind,status) VALUES('bot','agent','active')");
    await f.admitted(() => { f.store.saveRemotePrincipal({ id: "worker-1", kind: "worker", status: "active" }, "fixture"); });
    await person("sleepy");
    await sql("UPDATE remote_principals SET status='revoked' WHERE id='sleepy'");
    const operator = await unix();
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      for (const accountId of ["nobody", "worker-1", "installation", "operator"]) {
        expect(await run(id, operator, inputs[id](accountId), `${id}-${accountId}`), `${id} ${accountId}`).toEqual(before("not_found", 404, "account_not_found"));
      }
      expect(await run(id, operator, inputs[id]("bot"), `${id}-bot`)).toEqual(before("invalid_request", 400, "invalid_account_kind"));
      expect(await run(id, operator, inputs[id]("sleepy"), `${id}-sleepy`)).toEqual(before("conflict", 409, "account_disabled"));
      // A provider that replaces every error with its own still yields the precise refusal.
      expect(await run(id, operator, inputs[id]("bot"), undefined, { sanitize: true })).toEqual(before("invalid_request", 400, "invalid_account_kind"));
    }
    expect(ledger).toEqual([]);
    expect(await f.records()).toEqual([]);
  });

  it("answers provider_unavailable without a provider, after authorization", async () => {
    const { unix, run, person, mint, f } = await world("better-auth", { provider: null });
    await person("hana");
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) expect(await run(id, await unix(), inputs[id](), `none-${id}`), id).toEqual(before("unavailable", 503, "provider_unavailable"));
    const robot = await mint("api", await f.agent("robot"));
    expect(errorOf(await run("account.enroll", robot, enrollInput()))).toMatchObject({ category: "forbidden", reason: "human_only" });
    expect(await f.records()).toEqual([]);
  });
});

describe("provider account operations: receipts, replay and retention", () => {
  it("releases and retains exactly { accountId, revision }; the revision is the one the provider audits, and nothing stored holds a secret", async () => {
    const { f, unix, run, person, ledger, calls, retained, decisions } = await world();
    await person("hana");
    const operator = await unix();
    const first = await run("account.enroll", operator, enrollInput(), "enroll-1");
    if (!first.ok) throw new Error(JSON.stringify(first.error));
    expect(Object.keys(first.value as object)).toEqual(["accountId", "revision"]);
    expect(first).toEqual({ ok: true, replayed: false, value: { accountId: "hana", revision: expect.stringMatching(REVISION) } });
    const receipt = first.value as { accountId: string; revision: string };
    expect(ledger).toEqual([{ operation: "enroll", accountId: "hana", revision: receipt.revision, author: { principalId: "operator", authenticationMethod: "local_socket" } }]);
    expect(calls).toEqual([{ operation: "enroll", input: { accountId: "hana", email: "hana.example@example.org", name: "Hana  Example", password: PASSWORD } }]);
    expect(decisions).toEqual(["commit", "recheck"]);
    const [row] = await retained();
    expect(row).toMatchObject({ idempotency_key: "enroll-1", state: "completed", fingerprint: expect.stringMatching(/^hmac-sha256:v1:[0-9a-f]{64}$/) });
    expect(JSON.parse(String(row.result_json))).toEqual(receipt);
    const recovered = await run("account.recover", operator, recoverInput("hana", "reset"), "recover-1");
    expect(recovered).toMatchObject({ ok: true, value: { accountId: "hana", revision: expect.stringMatching(REVISION) } });
    expect((recovered as { value: { revision: string } }).value.revision).not.toBe(receipt.revision);
    expect(ledger[1]).toMatchObject({ operation: "recover", factors: "reset", revision: (recovered as { value: { revision: string } }).value.revision });
    // Neither the rows nor any copy of the database hold the password, the email or the name.
    const image = await f.admitted(() => f.database.serialize().toString("latin1"));
    const files = [f.store.canonicalDatabasePath, `${f.store.canonicalDatabasePath}-wal`].filter(path => existsSync(path)).map(path => readFileSync(path).toString("latin1"));
    for (const copy of [JSON.stringify(await retained()), image, ...files]) {
      for (const secret of [PASSWORD, NEW_PASSWORD.trim(), "hana.example@example.org", "Hana.Example", "Hana  Example"]) expect(copy).not.toContain(secret);
    }
  });

  it("a replay is reauthorized and releases the receipt alone without calling the provider; another input under the key conflicts", async () => {
    const { f, run, person, ledger, sql, unix } = await world();
    await person("hana");
    const adaPerson = await person("ada", { admin: true });
    const ada = await adaPerson.context();
    const first = await run("account.recover", ada, recoverInput(), "replay");
    if (!first.ok) throw new Error(JSON.stringify(first.error));
    const replay = await run("account.recover", ada, recoverInput(), "replay");
    expect(replay).toEqual({ ok: true, replayed: true, value: first.value });
    expect(ledger).toHaveLength(1);
    expect(JSON.stringify(replay)).not.toMatch(/password|preserve|factors|email/i);
    // The default and an explicit `preserve` are different requests under one key.
    expect(errorOf(await run("account.recover", ada, recoverInput("hana", "preserve"), "replay"))).toMatchObject({ category: "conflict", reason: "idempotency_conflict" });
    expect(errorOf(await run("account.recover", ada, { ...recoverInput(), newPassword: "a different password" }, "replay"))).toMatchObject({ category: "conflict", reason: "idempotency_conflict" });
    expect(ledger).toHaveLength(1);
    await sql("DELETE FROM account_grants WHERE account_id='ada'");
    const denied = await run("account.recover", ada, recoverInput(), "replay");
    expect(errorOf(denied)).toMatchObject({ category: "forbidden", reason: "permission_denied" });
    expect(JSON.stringify(denied)).not.toContain((first.value as { revision: string }).revision);
    // A replay names the original change only: a later change does not alter it.
    const later = await run("account.recover", await unix(), recoverInput(), "later");
    expect(later).toMatchObject({ ok: true });
    await sql("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('ada','admin','installation',NULL,?)", iso(NOW));
    expect(await run("account.recover", ada, recoverInput(), "replay")).toEqual({ ok: true, replayed: true, value: first.value });
    f.provider.store.sessions.delete(adaPerson.session.sessionId);
    expect(errorOf(await run("account.recover", ada, recoverInput(), "replay"))).toMatchObject({ category: "unauthenticated" });
  });
});

describe("provider account operations: write errors", () => {
  it("before the commit point: a safe provider refusal keeps its category, anything else is internal, and nothing is retained", async () => {
    const { f, unix, run, person, ledger } = await world();
    await person("hana");
    const operator = await unix();
    expect(await run("account.enroll", operator, enrollInput(), "conflict", { reject: "before", error: new OperationError("conflict", "subject_conflict") }))
      .toEqual(before("conflict", 409, "subject_conflict"));
    expect(await run("account.recover", operator, recoverInput(), "unlinked", { reject: "before", error: new OperationError("conflict", "not_linked") }))
      .toEqual(before("conflict", 409, "not_linked"));
    const leaked = await run("account.enroll", operator, enrollInput(), "untyped", { reject: "before", error: new Error(`bcrypt failed on ${PASSWORD}`) });
    expect(leaked).toEqual(before("internal", 500, "unexpected_failure"));
    expect(JSON.stringify(leaked)).not.toContain(PASSWORD);
    expect(ledger).toEqual([]);
    expect(await f.records()).toEqual([]);
    expect(await run("account.enroll", operator, enrollInput(), "conflict")).toMatchObject({ ok: true });
  });

  it("past the commit point: a failed write, a skipped recheck or a target changed before the transaction is an unknown outcome, never not_started", async () => {
    const { f, unix, run, person, sql, ledger } = await world();
    await person("hana");
    const operator = await unix();
    const unknown = (reason: string) => refusal("outcome_unknown", 409, reason, "inspect_first", "unknown");
    expect(await run("account.recover", operator, recoverInput(), "write", { reject: "in-transaction", error: new Error(`disk full ${NEW_PASSWORD}`) }))
      .toEqual(unknown("effect_interrupted"));
    expect(await run("account.recover", operator, recoverInput(), "after", { reject: "after-commit", error: new OperationError("conflict", "subject_conflict") }))
      .toMatchObject({ ok: false, error: { category: "outcome_unknown", effect: "unknown", retry: "inspect_first" } });
    expect(await run("account.recover", operator, recoverInput(), "skip", { skipRecheck: true })).toEqual(unknown("provider_hook_skipped"));
    expect(await run("account.recover", operator, recoverInput(), "changed", {
      between: () => { f.database.prepare("UPDATE remote_principals SET status='revoked' WHERE id='hana'").run(); } }))
      .toMatchObject({ ok: false, error: { reason: "account_disabled", effect: "unknown", retry: "inspect_first" } });
    await sql("UPDATE remote_principals SET status='active' WHERE id='hana'");
    // Resolved without its commit point: the runner cannot know what the provider did.
    expect(await run("account.enroll", operator, enrollInput(), "nocommit", { skipCommit: true, skipRecheck: true })).toEqual(unknown("commit_point_not_declared"));
    // Only the two providers that skipped hooks wrote (in the fake): the skipped recheck and the missing commit.
    expect(ledger.map(entry => entry.operation)).toEqual(["recover", "enroll"]);
    // A recheck without a commit is refused before anything crossed; the fake's transaction rolls back.
    expect(await run("account.enroll", operator, enrollInput(), "order", { skipCommit: true })).toEqual(before("internal", 500, "provider_hook_order"));
    expect(await f.records()).toEqual(["after operator unknown", "changed operator unknown", "nocommit operator unknown", "skip operator unknown", "write operator unknown"]);
    // An unknown record replays as unknown and never reaches the provider again.
    expect(errorOf(await run("account.recover", operator, recoverInput(), "write"))).toMatchObject({ effect: "unknown" });
    expect(ledger).toHaveLength(2);
  });
});

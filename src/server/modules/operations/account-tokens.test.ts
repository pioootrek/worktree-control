// test-tier: heavy (durable SQLite stores)
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { FRESH_LOGIN_WINDOW_MS } from "@/shared/contracts/operations";
import { hash, iso, none, NOW, presentedBearer, token as bearer } from "./adapters/credential-verifier-fixture";
import {
  ACCOUNT_TOKEN_DEFAULT_LABEL, ACCOUNT_TOKEN_LABEL_LENGTH, createAccountTokenOperations, isReleasedTokenResult, TOKEN_OPERATION_IDS,
  type AccountTokenOperationPorts, type AccountTokenStore,
} from "./account-tokens";
import type { AuthenticationContext } from "./authentication-context";
import * as operations from "./index";
import { knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";
import type { Operation } from "./operation";
import { storedCredentials } from "../../../../tests/support/stored-state";

/**
 * D3-1c: `account.token_issue` and `account.token_revoke` over the real
 * store, the real composition (registry, runner, grants, verifiers and
 * retention) and synthetic accounts in isolated temporary paths. Durable rows
 * are read through the real gate; tokens are proven by minting with them.
 */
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

type Composition = Extract<ReturnType<typeof buildOperationsRuntime>, { supported: true }>;
type Row = Record<string, unknown>;
type TokenOperationId = typeof TOKEN_OPERATION_IDS[number];
interface Issued { accountId: string; tokenId: string; expiresAt: string | null; token?: string }

async function world(mode: Mode = "better-auth", setup: { retention?: boolean } = {}) {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", ...setup, grants }); fixtures.push(f);
  const built = buildOperationsRuntime(f.runtimeOptions());
  if (!built.supported) throw new Error("expected a supported mode");
  const c: Composition = built;
  const mint = async (listener: "api" | "mcp" | "unix", presented = none(), session: Parameters<Composition["mint"]>[2] = null) => {
    const minted = await c.mint(listener, presented, session, {});
    if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  /** Whether a wire token mints an agent context now. */
  const usable = async (secret: string) => (await c.mint("api", presentedBearer(secret), null, {})).ok;
  const offline = async () => {
    const minted = await c.mintOffline(() => true, {});
    if (!minted.ok) throw new Error(`offline mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const op = (id: TokenOperationId): Operation<any, any, any> => {
    const operation = c.registry.get(id);
    if (!operation || operation.kind !== "mutation") throw new Error(`${id} is not a registered mutation`);
    return operation;
  };
  const run = (id: TokenOperationId, context: AuthenticationContext, raw: unknown, key?: string) =>
    c.runner.run(op(id), context, raw, key === undefined ? {} : { idempotencyKey: key });
  /** An issue that must succeed; returns the released value. */
  const issue = async (context: AuthenticationContext, raw: unknown, key?: string): Promise<Issued> => {
    const result = await run("account.token_issue", context, raw, key);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.value as Issued;
  };
  const sql = (statement: string, ...values: unknown[]) => f.admitted(() => f.database.prepare(statement).run(...values));
  const all = (statement: string, ...values: unknown[]) => f.admitted(() => f.database.prepare(statement).all(...values) as Row[]);
  const admin = (id: string) => sql("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'admin','installation',NULL,?)", id, iso(NOW));
  /** A human with a fresh provider session, optionally an installation admin; returns its context. */
  const person = async (id: string, options: { admin?: boolean; roles?: ReadonlyArray<[string, string]> } = {}) => {
    const h = await f.human(id, options.roles ?? []);
    if (options.admin) await admin(id);
    return { ...h, context: () => mint("api", h.presented, h.session) };
  };
  /** An agent account with no token. */
  const agent = (id: string, status: "active" | "revoked" = "active") => sql("INSERT INTO remote_principals(id,kind,status) VALUES(?,'agent',?)", id, status);
  const credentials = (principal: string) => all(`SELECT id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at
    FROM principal_credentials WHERE principal_id=? ORDER BY created_at,id`, principal);
  const active = (principal: string) => all("SELECT id FROM principal_credentials WHERE principal_id=? AND status='active' ORDER BY id", principal).then(rows => rows.map(row => row.id));
  const audits = () => all("SELECT event_type,actor,details_json FROM controller_audit_events WHERE event_type LIKE 'account.token%' ORDER BY id")
    .then(rows => rows.map(row => ({ event_type: row.event_type, actor: row.actor, raw: String(row.details_json), details: JSON.parse(String(row.details_json)) as Row })));
  const retained = () => all("SELECT idempotency_key,state,fingerprint,resources_json,result_json FROM operation_idempotency ORDER BY idempotency_key");
  /** The fault-injection definitions over the real store port, with optional overrides. */
  const custom = (overrides: Partial<AccountTokenStore> = {}, ports: Partial<Omit<AccountTokenOperationPorts, "store">> = {}) =>
    createAccountTokenOperations({ store: { ...f.store.accountAdministration(), ...overrides } as AccountTokenStore, id: ports.id ?? randomUUID,
      secret: ports.secret ?? (() => bearer("wts").slice(41)) });
  return { f, c, mint, usable, offline, op, run, issue, sql, all, admin, person, agent, credentials, active, audits, retained, custom };
}

const refusal = (category: string, status: number, reason: string, retry: string, effect: string | null) => ({ ok: false, error: { category, status, reason, retry, effect } });
const before = (category: string, status: number, reason: string, retry = "none") => refusal(category, status, reason, retry, "not_started");
const notEnabled = () => refusal("unavailable", 503, "accounts_not_enabled", "none", "not_started");
const errorOf = (result: unknown) => (result as { error?: { category: string; reason: string; effect: string | null } }).error;
const TOKEN = /^wts_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})_([0-9a-f]{64})$/;
const UUID = "0b8e3d1e-7d4c-4a5f-9a1b-2c3d4e5f6a7b";
const inputs: Record<TokenOperationId, unknown> = { "account.token_issue": { accountId: "bot" }, "account.token_revoke": { accountId: "bot", tokenId: UUID } };

describe("token operations: definitions", () => {
  it("are mounted, human-only, fresh-login installation accounts:manage mutations; retained, declared, and only the issue is secret-bearing", async () => {
    const { op } = await world();
    expect(TOKEN_OPERATION_IDS).toEqual(["account.token_issue", "account.token_revoke"]);
    for (const id of TOKEN_OPERATION_IDS) {
      const operation = op(id);
      expect(operation).toMatchObject({ id, kind: "mutation", requiresAccounts: true, excludedListeners: ["worker"], retain: true,
        effect: { mode: "admitted", commitPoint: "declared" } });
      expect(operation.requirement).toEqual({ require: { kind: "installation", permission: "accounts:manage" }, agents: false, freshLogin: true });
      expect(operation.resources(operation.parse(inputs[id]))).toEqual({});
      expect(operation.kind === "mutation" && operation.secret !== undefined, id).toBe(id === "account.token_issue");
    }
    expect(op("account.token_issue").publicKeys).toEqual(["accountId", "tokenId", "expiresAt", "token"]);
    expect(op("account.token_revoke").publicKeys).toEqual(["accountId", "tokenId", "changed"]);
    // The CLI reaches both through the module index.
    expect(operations.TOKEN_OPERATION_IDS).toBe(TOKEN_OPERATION_IDS);
    expect(operations.isReleasedTokenResult).toBe(isReleasedTokenResult);
    expect(operations.createAccountTokenOperations).toBe(createAccountTokenOperations);
    expect(() => createAccountTokenOperations({ store: {} as AccountTokenStore, id: randomUUID, secret: () => "" })).toThrow(TypeError);
    expect(() => createAccountTokenOperations({ store: { principal() {}, agentToken() {}, issueToken() {}, revokeToken() {} }, id: randomUUID } as never)).toThrow(TypeError);
  });

  it("parses strict input: a default or trimmed label, a canonical expiry, a lowercase token ID, nothing else", async () => {
    const { op } = await world();
    const parse = (id: TokenOperationId, raw: unknown) => {
      try { return op(id).parse(raw) as unknown; } catch (error) { return `${(error as { category: string }).category}:${(error as { reason: string }).reason}`; }
    };
    expect(parse("account.token_issue", { accountId: "bot" })).toEqual({ accountId: "bot", label: ACCOUNT_TOKEN_DEFAULT_LABEL, expiresAt: null });
    expect(ACCOUNT_TOKEN_DEFAULT_LABEL).toBe("Agent token");
    expect(parse("account.token_issue", { accountId: "bot", label: "  ci runner  ", expiresAt: null })).toEqual({ accountId: "bot", label: "ci runner", expiresAt: null });
    expect(parse("account.token_issue", { accountId: "bot", label: "x".repeat(ACCOUNT_TOKEN_LABEL_LENGTH) })).toMatchObject({ label: "x".repeat(120) });
    expect(parse("account.token_issue", { accountId: "bot", label: ` ${"x".repeat(120)} ` })).toMatchObject({ label: "x".repeat(120) });
    // UTF-16 code units: 60 astral characters are 120 units, 61 are too many.
    expect(parse("account.token_issue", { accountId: "bot", label: "😀".repeat(60) })).toMatchObject({ label: "😀".repeat(60) });
    // Only the format is checked here: whether the expiry is in the future is decided by the effect, so an old receipt replays.
    expect(parse("account.token_issue", { accountId: "bot", expiresAt: "2000-01-01T00:00:00.000Z" })).toMatchObject({ expiresAt: "2000-01-01T00:00:00.000Z" });
    for (const label of ["", "   ", "x".repeat(121), "😀".repeat(61), "tab\there", "line\nbreak", "nul\u0000", "del\u007f", "c1\u0085", "\ud800 lone", "lone \udc00", null, 7, ["x"], {}]) {
      expect(parse("account.token_issue", { accountId: "bot", label }), JSON.stringify(label)).toBe("invalid_request:invalid_token_label");
    }
    for (const expiresAt of ["2026-12-18T12:00:00Z", "2026-12-18T12:00:00.000z", "2026-02-30T00:00:00.000Z", "2026-12-18 12:00:00.000Z", "+012026-12-18T12:00:00.000Z",
      "", 1_800_000_000_000, false, {}]) {
      expect(parse("account.token_issue", { accountId: "bot", expiresAt }), JSON.stringify(expiresAt)).toBe("invalid_request:invalid_token_expiry");
    }
    expect(parse("account.token_revoke", { accountId: "bot", tokenId: UUID })).toEqual({ accountId: "bot", tokenId: UUID });
    for (const tokenId of [UUID.toUpperCase(), UUID.slice(1), `${UUID}0`, UUID.replace(/-/g, ""), "x".repeat(36), "", null, 1]) {
      expect(parse("account.token_revoke", { accountId: "bot", tokenId }), String(tokenId)).toBe("invalid_request:invalid_token_id");
    }
    for (const id of TOKEN_OPERATION_IDS) {
      for (const accountId of ["", "../a", 1, null, "a b", "x".repeat(161), undefined]) {
        expect(parse(id, { ...(inputs[id] as object), accountId }), `${id} ${String(accountId)}`).toBe("invalid_request:invalid_account_id");
      }
      // No token, verifier, status, kind or key can be supplied.
      for (const extra of ["token", "secret", "verifierHash", "status", "kind", "idempotencyKey", "changed", ...(id === "account.token_revoke" ? ["label", "expiresAt"] : ["tokenId"])]) {
        expect(parse(id, { ...(inputs[id] as object), [extra]: "x" }), `${id} ${extra}`).toBe("invalid_request:unexpected_input");
      }
      for (const raw of [null, [], "x", 1, Object.create({ accountId: "bot" })]) expect(parse(id, raw), `${id} ${JSON.stringify(raw)}`).toBe("invalid_request:invalid_input");
      expect(parse(id, Object.defineProperty({ ...(inputs[id] as object) }, "accountId", { get: () => "bot", enumerable: true })), id).toBe("invalid_request:invalid_input");
    }
  });
});

describe("token operations: better-auth only, never the worker listener", () => {
  it.each(["open", "token"] as const)("%s: every caller, the operator and the installation included, gets accounts_not_enabled before any record or write", async mode => {
    const { f, mint, offline, run, all } = await world(mode);
    const installation = mode === "token" ? await mint("api", presentedBearer(f.installationSecret)) : await mint("api");
    const stored = await all("SELECT id,status FROM principal_credentials ORDER BY id");
    for (const context of [installation, await mint("unix"), await offline()]) {
      for (const id of TOKEN_OPERATION_IDS) {
        expect(await run(id, context, inputs[id]), id).toEqual(notEnabled());
        expect(await run(id, context, inputs[id], `k-${id}`), id).toEqual(notEnabled());
      }
    }
    expect(await f.records()).toEqual([]);
    expect(await all("SELECT id,status FROM principal_credentials ORDER BY id")).toEqual(stored);
  });

  it("is never registered on the worker listener; a worker-listener context is refused before its input is parsed", async () => {
    const { f, c, run } = await world();
    for (const id of TOKEN_OPERATION_IDS) {
      expect(c.registry.availableOn(id, "worker"), id).toBe(false);
      for (const listener of ["api", "unix", "mcp", "offline"] as const) expect(c.registry.availableOn(id, listener), `${id} ${listener}`).toBe(true);
    }
    const minted = await c.mint("worker", await f.agent("worker-agent"), null, {});
    if (!minted.ok) throw new Error(minted.error.reason);
    for (const id of TOKEN_OPERATION_IDS) {
      expect(errorOf(await run(id, minted.context, { invalid: true })), id).toMatchObject({ category: "not_found", reason: "operation_not_registered" });
      expect(errorOf(await run(id, minted.context, inputs[id], "worker-key")), id).toMatchObject({ category: "not_found", reason: "operation_not_registered" });
    }
    expect(await f.records()).toEqual([]);
  });
});

describe("token operations: authority", () => {
  it("refuses agents (human_only) even with the admin role stored, humans without accounts:manage, and a stale login; the operator is exempt", async () => {
    const { f, mint, offline, run, admin, person, agent, active } = await world();
    await agent("bot");
    const robot = await mint("api", await f.agent("robot"));
    await admin("robot");
    for (const id of TOKEN_OPERATION_IDS) expect(errorOf(await run(id, robot, inputs[id])), id).toMatchObject({ category: "forbidden", reason: "human_only", effect: "not_started" });
    const plain = await (await person("pat", { roles: [["maintainer", "project-a"]] })).context();
    for (const id of TOKEN_OPERATION_IDS) expect(errorOf(await run(id, plain, inputs[id])), id).toMatchObject({ category: "forbidden", reason: "permission_denied" });
    const ada = await (await person("ada", { admin: true })).context();
    expect(await run("account.token_issue", ada, { accountId: "bot" })).toMatchObject({ ok: true, replayed: false });
    f.clock.now += FRESH_LOGIN_WINDOW_MS + 1;
    for (const id of TOKEN_OPERATION_IDS) {
      expect(await run(id, ada, inputs[id]), id).toEqual(before("login_stale", 403, "fresh_login_required", "reauthenticate"));
    }
    expect(await run("account.token_issue", await mint("unix"), { accountId: "bot" })).toMatchObject({ ok: true });
    expect(await run("account.token_issue", await offline(), { accountId: "bot" })).toMatchObject({ ok: true });
    expect(await active("bot")).toHaveLength(1);
  });
});

describe("account.token_issue", () => {
  it("issues one token: delivered once, only its verifier stored, every older token revoked atomically and its contexts ended", async () => {
    const { f, mint, usable, issue, person, credentials, active, audits } = await world();
    const presented = await f.agent("bot", [["operator", "project-a"]]);
    const old = f.agents.get("bot")!;
    const background = await mint("api", presented);
    // A historical second active token (from an older issuer) is revoked as well.
    const legacyId = randomUUID(), legacy = bearer("wts", legacyId);
    await f.admitted(() => {
      storedCredentials(f.store).saveCredential({ id: legacyId, principalId: "bot", kind: "agent_token", label: "legacy", tokenPrefix: `wts_${legacyId}`, verifierHash: hash(legacy),
        status: "active", expiresAt: null, createdAt: iso(NOW - 1), revokedAt: null, lastUsedAt: null }, "fixture");
    });
    const ada = await (await person("ada", { admin: true })).context();
    const value = await issue(ada, { accountId: "bot" });
    expect(Object.keys(value)).toEqual(["accountId", "tokenId", "expiresAt", "token"]);
    const match = TOKEN.exec(value.token!);
    expect(match?.[1]).toBe(value.tokenId);
    expect(value).toEqual({ accountId: "bot", tokenId: value.tokenId, expiresAt: null, token: value.token });
    const rows = await credentials("bot");
    const fresh = rows.find(row => row.id === value.tokenId)!;
    expect(fresh).toEqual({ id: value.tokenId, kind: "agent_token", label: "Agent token", token_prefix: `wts_${value.tokenId}`, verifier_hash: hash(value.token!),
      status: "active", expires_at: null, created_at: iso(NOW), revoked_at: null, last_used_at: null });
    expect(rows.filter(row => row.id !== value.tokenId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "revoked", revoked_at: iso(NOW) }), expect.objectContaining({ status: "revoked", revoked_at: iso(NOW) })]));
    expect(await active("bot")).toEqual([value.tokenId]);
    // Nothing stored holds the token or its secret part.
    expect(JSON.stringify(rows)).not.toContain(value.token);
    expect(JSON.stringify(rows)).not.toContain(match![2]);
    // The new token authenticates as the agent; the old ones and their contexts no longer do.
    const minted = await mint("api", presentedBearer(value.token!));
    expect(await f.admitted(() => minted.revalidate())).toMatchObject({ actor: { kind: "agent", accountId: "bot" } });
    await expect(f.admitted(() => background.revalidate())).rejects.toMatchObject({ category: "unauthenticated" });
    expect(await usable(old)).toBe(false);
    expect(await usable(legacy)).toBe(false);
    const audit = await audits();
    expect(audit.map(row => [row.event_type, row.actor])).toEqual([["account.token_issued", "ada"]]);
    expect(audit[0].details).toMatchObject({ accountId: "bot", tokenId: value.tokenId, expiresAt: null, authenticationMethod: "provider_session" });
    for (const secret of [value.token!, match![2], hash(value.token!)]) expect(audit[0].raw).not.toContain(secret);
  });

  it("stores a trimmed label and an expiry, which ends the token's authority; an expiry not in the future is refused before the commit point", async () => {
    const { f, mint, usable, run, issue, agent, credentials, active } = await world();
    await agent("bot");
    const unix = await mint("unix");
    const value = await issue(unix, { accountId: "bot", label: "  nightly ci ", expiresAt: iso(NOW + 60_000) }, "expiring");
    expect(value).toMatchObject({ expiresAt: iso(NOW + 60_000) });
    expect(await credentials("bot")).toEqual([expect.objectContaining({ label: "nightly ci", expires_at: iso(NOW + 60_000), status: "active" })]);
    expect(await usable(value.token!)).toBe(true);
    f.clock.now = NOW + 60_000;
    expect(await usable(value.token!)).toBe(false);
    // The retained receipt still replays after the expiry passed: the future check belongs to the effect.
    const replay = await run("account.token_issue", await mint("unix"), { accountId: "bot", label: "  nightly ci ", expiresAt: iso(NOW + 60_000) }, "expiring");
    expect(replay).toEqual({ ok: true, replayed: true, value: { accountId: "bot", tokenId: value.tokenId, expiresAt: iso(NOW + 60_000) } });
    for (const [index, expiresAt] of [iso(NOW + 60_000), iso(NOW + 1)].entries()) {
      expect(await run("account.token_issue", await mint("unix"), { accountId: "bot", expiresAt }, `past-${index}`)).toEqual(before("invalid_request", 400, "invalid_token_expiry"));
    }
    expect(await f.records()).toEqual(["expiring operator completed"]);
    expect(await active("bot")).toEqual([value.tokenId]);
  });

  it("refuses a missing or non-account principal, a human and a disabled agent before the commit point, writing nothing", async () => {
    const { f, mint, run, sql, person, agent, all, audits } = await world();
    await person("hana");
    await agent("sleepy", "revoked");
    await f.admitted(() => { f.store.savePrincipal({ id: "worker-1", kind: "worker", status: "active" }, "fixture"); });
    const unix = await mint("unix");
    const stored = await all("SELECT id,status FROM principal_credentials ORDER BY id");
    for (const accountId of ["nobody", "worker-1", "installation", "operator"]) {
      expect(await run("account.token_issue", unix, { accountId }, `missing-${accountId}`), accountId).toEqual(before("not_found", 404, "account_not_found"));
    }
    expect(await run("account.token_issue", unix, { accountId: "hana" }, "human")).toEqual(before("invalid_request", 400, "invalid_token_recipient"));
    expect(await run("account.token_issue", unix, { accountId: "sleepy" }, "disabled")).toEqual(before("conflict", 409, "account_disabled"));
    expect(await f.records()).toEqual([]);
    expect(await all("SELECT id,status FROM principal_credentials ORDER BY id")).toEqual(stored);
    expect(await audits()).toEqual([]);
    // Re-enabled, the same agent may receive a token.
    await sql("UPDATE remote_principals SET status='active' WHERE id='sleepy'");
    expect(await run("account.token_issue", unix, { accountId: "sleepy" })).toMatchObject({ ok: true });
  });

  it("retains only the secret-free receipt, in the row and in every copy of the database, and a replay releases that receipt without the token", async () => {
    const { f, mint, run, issue, agent, retained, credentials } = await world();
    await agent("bot");
    const unix = await mint("unix");
    const raw = { accountId: "bot", label: "receipt label", expiresAt: iso(NOW + 3_600_000) };
    const value = await issue(unix, raw, "secret-safe");
    const secret = TOKEN.exec(value.token!)![2];
    const [row] = await retained();
    expect(row).toMatchObject({ idempotency_key: "secret-safe", state: "completed", fingerprint: expect.stringMatching(/^hmac-sha256:v1:[0-9a-f]{64}$/) });
    expect(JSON.parse(String(row.result_json))).toEqual({ accountId: "bot", tokenId: value.tokenId, expiresAt: iso(NOW + 3_600_000) });
    const text = JSON.stringify(row);
    for (const forbidden of [value.token!, secret, hash(value.token!), "receipt label"]) expect(text).not.toContain(forbidden);
    // A copy of the database (its serialized image, and its files on disk) never holds the token or its secret part.
    const image = await f.admitted(() => f.database.serialize().toString("latin1"));
    const files = [f.store.canonicalDatabasePath, `${f.store.canonicalDatabasePath}-wal`].filter(path => existsSync(path)).map(path => readFileSync(path).toString("latin1"));
    for (const copy of [image, ...files]) {
      expect(copy).not.toContain(value.token);
      expect(copy).not.toContain(secret);
    }
    const replay = await run("account.token_issue", unix, raw, "secret-safe");
    expect(replay).toEqual({ ok: true, replayed: true, value: { accountId: "bot", tokenId: value.tokenId, expiresAt: iso(NOW + 3_600_000) } });
    expect(Object.hasOwn((replay as { value: object }).value, "token")).toBe(false);
    expect(await credentials("bot")).toHaveLength(1);
    // A different input under the same key is a conflict, never a second token.
    expect(errorOf(await run("account.token_issue", unix, { accountId: "bot" }, "secret-safe"))).toMatchObject({ category: "conflict", reason: "idempotency_conflict" });
    expect(await credentials("bot")).toHaveLength(1);
  });

  it("a replay after a later rotation releases the old receipt only: it never reactivates, presents or revokes a token", async () => {
    const { mint, usable, run, issue, agent, active, credentials } = await world();
    await agent("bot");
    const unix = await mint("unix");
    const first = await issue(unix, { accountId: "bot" }, "rotate-1");
    const second = await issue(unix, { accountId: "bot" }, "rotate-2");
    expect(second.tokenId).not.toBe(first.tokenId);
    const snapshot = await credentials("bot");
    const replay = await run("account.token_issue", unix, { accountId: "bot" }, "rotate-1");
    expect(replay).toEqual({ ok: true, replayed: true, value: { accountId: "bot", tokenId: first.tokenId, expiresAt: null } });
    expect(JSON.stringify(replay)).not.toMatch(/wts_|"status"|"active"|"current"/);
    expect(await credentials("bot")).toEqual(snapshot);
    expect(await active("bot")).toEqual([second.tokenId]);
    expect(await usable(first.token!)).toBe(false);
    expect(await usable(second.token!)).toBe(true);
  });

  it("a lost delivery is never repeated by a replay; issuing again repairs it by replacing the token", async () => {
    const { f, c, mint, usable, run, issue, op, agent, active } = await world();
    await agent("bot");
    const unix = await mint("unix");
    let delivered: unknown = null;
    const lost = await f.release(c.runner, op("account.token_issue"), unix, { accountId: "bot" }, {
      idempotencyKey: "lost", commit(value) { delivered = value; throw new Error("connection reset"); } });
    expect(lost.result).toMatchObject({ status: "commit_failed" });
    // The one delivery attempt carried the token; the caller never received it.
    expect(delivered).toMatchObject({ accountId: "bot", token: expect.stringMatching(TOKEN) });
    const lostToken = (delivered as Issued).token!;
    expect(await active("bot")).toEqual([(delivered as Issued).tokenId]);
    const replay = await run("account.token_issue", unix, { accountId: "bot" }, "lost");
    expect(replay).toEqual({ ok: true, replayed: true, value: { accountId: "bot", tokenId: (delivered as Issued).tokenId, expiresAt: null } });
    // The repair: a new issue under a new key delivers a new token and ends the lost one.
    const repaired = await issue(unix, { accountId: "bot" }, "repair");
    expect(repaired.token).not.toBe(lostToken);
    expect(await active("bot")).toEqual([repaired.tokenId]);
    expect(await usable(lostToken)).toBe(false);
    expect(await usable(repaired.token!)).toBe(true);
    // Without a key nothing is retained: a lost answer is repaired the same way.
    const unkeyed = await f.release(c.runner, op("account.token_issue"), unix, { accountId: "bot" }, { commit() { throw new Error("gone"); } });
    expect(unkeyed.result).toMatchObject({ status: "commit_failed" });
    expect(await f.records()).toEqual(["lost operator completed", "repair operator completed"]);
  });

  it("reauthorizes a replay: a caller who lost the grant or the session gets no receipt", async () => {
    const { f, run, issue, person, agent, sql } = await world();
    await agent("bot");
    const adaPerson = await person("ada", { admin: true });
    const ada = await adaPerson.context();
    const first = await issue(ada, { accountId: "bot" }, "reauth");
    await sql("DELETE FROM account_grants WHERE account_id='ada'");
    const denied = await run("account.token_issue", ada, { accountId: "bot" }, "reauth");
    expect(errorOf(denied)).toMatchObject({ category: "forbidden", reason: "permission_denied" });
    expect(JSON.stringify(denied)).not.toContain(first.tokenId);
    await sql("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('ada','admin','installation',NULL,?)", iso(NOW));
    expect(await run("account.token_issue", ada, { accountId: "bot" }, "reauth")).toMatchObject({ ok: true, replayed: true, value: { tokenId: first.tokenId } });
    f.provider.store.sessions.delete(adaPerson.session.sessionId);
    expect(errorOf(await run("account.token_issue", ada, { accountId: "bot" }, "reauth"))).toMatchObject({ category: "unauthenticated" });
  });

  it("concurrent issues serialize: exactly one token stays active, and one key issues once", async () => {
    const { mint, usable, run, agent, active, credentials } = await world();
    await agent("bot");
    const unix = await mint("unix");
    const both = await Promise.all([run("account.token_issue", unix, { accountId: "bot" }, "race-a"), run("account.token_issue", unix, { accountId: "bot" }, "race-b")]);
    const values = both.map(result => { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value as Issued; });
    expect(values[0].tokenId).not.toBe(values[1].tokenId);
    const current = await active("bot");
    expect(current).toHaveLength(1);
    const winner = values.find(value => value.tokenId === current[0])!, loser = values.find(value => value.tokenId !== current[0])!;
    expect(await usable(winner.token!)).toBe(true);
    expect(await usable(loser.token!)).toBe(false);
    // The same key raced: one issue, at most one delivery of a token.
    const same = await Promise.all([run("account.token_issue", unix, { accountId: "bot" }, "race-same"), run("account.token_issue", unix, { accountId: "bot" }, "race-same")]);
    expect(await credentials("bot")).toHaveLength(3);
    const tokens = same.filter(result => result.ok && Object.hasOwn(result.value as object, "token"));
    expect(tokens).toHaveLength(1);
    for (const result of same) {
      if (result.ok) expect((result.value as Issued).tokenId).toBe((tokens[0] as { value: Issued }).value.tokenId);
      else expect(["conflict", "busy"]).toContain(result.error.category);
    }
  });

  it("refuses a failed or reused ID and a malformed secret before the commit point; a failed write is an unknown outcome that never delivers or falls back", async () => {
    const { c, f, mint, usable, agent, active, custom, credentials } = await world();
    const presented = await f.agent("bot");
    const old = f.agents.get("bot")!;
    const oldId = old.slice(4, 40);
    await agent("other");
    const unix = await mint("unix");
    const runWith = (operation: ReturnType<typeof custom>["issue"], key: string) => c.runner.run(operation, unix, { accountId: "bot" }, { idempotencyKey: key });
    for (const id of [() => UUID.toUpperCase(), () => "not-a-uuid", () => { throw new Error("entropy /secret"); }, () => Promise.resolve(randomUUID())]) {
      expect(await runWith(custom({}, { id: id as () => string }).issue, `id-${randomUUID()}`)).toEqual(before("internal", 500, "token_id_failed"));
    }
    // A generated ID that already names a token of the account.
    const reused = randomUUID();
    await f.admitted(() => {
      storedCredentials(f.store).saveCredential({ id: reused, principalId: "bot", kind: "agent_token", label: "older", tokenPrefix: `wts_${reused}`, verifierHash: hash(bearer("wts", reused)),
        status: "revoked", expiresAt: null, createdAt: iso(NOW - 10), revokedAt: iso(NOW - 5), lastUsedAt: null }, "fixture");
    });
    expect(await runWith(custom({}, { id: () => reused }).issue, "reused")).toEqual(before("internal", 500, "token_id_collision"));
    for (const secret of [() => "A".repeat(64), () => "0".repeat(63), () => `${"0".repeat(64)}_x`, () => { throw new Error("no entropy"); }]) {
      expect(await runWith(custom({}, { secret }).issue, `secret-${randomUUID()}`)).toEqual(before("internal", 500, "token_secret_failed"));
    }
    expect(await f.records()).toEqual([]);
    expect(await active("bot")).toEqual([oldId]);
    // Past the commit point a throwing or asynchronous write is an unknown outcome: no token is released, the key stays unknown.
    const issued: string[] = [];
    const remember = { secret: () => { const secret = bearer("wts").slice(41); issued.push(secret); return secret; } };
    for (const [key, issueToken] of [["write-throws", () => { throw new Error("disk full /secret"); }], ["write-async", () => Promise.resolve()]] as const) {
      const failed = await runWith(custom({ issueToken: issueToken as AccountTokenStore["issueToken"] }, remember).issue, key);
      expect(errorOf(failed)).toMatchObject({ category: "outcome_unknown", effect: "unknown" });
      for (const secret of issued) expect(JSON.stringify(failed)).not.toContain(secret);
      expect(JSON.stringify(failed)).not.toContain("disk full");
      expect(errorOf(await runWith(custom().issue, key))).toMatchObject({ category: "outcome_unknown", reason: "previous_attempt_outcome_unknown" });
    }
    expect(await f.records()).toEqual(["write-async operator unknown", "write-throws operator unknown"]);
    // Nothing was stored by the failed writes: the old token still works, no other credential appeared.
    expect(await active("bot")).toEqual([oldId]);
    expect(await usable(old)).toBe(true);
    expect((await credentials("bot")).map(row => row.id).sort()).toEqual([oldId, reused].sort());
    const still = await mint("api", presented);
    expect(await f.admitted(() => still.revalidate())).toMatchObject({ actor: { kind: "agent", accountId: "bot" } });
    // No fallback: a token of the right shape with the new ID and another secret, or another account's ID, authenticates nothing.
    const value = await (async () => { const result = await runWith(custom().issue, "works"); if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value as Issued; })();
    expect(await usable(value.token!)).toBe(true);
    expect(await usable(`wts_${value.tokenId}_${"0".repeat(64)}`)).toBe(false);
    expect(await usable(value.token!.replace(value.tokenId, randomUUID()))).toBe(false);
    expect(await active("other")).toEqual([]);
  });

  it("refuses a generated ID or verifier that any credential holds, and every answer but exactly false, before the commit point", async () => {
    const { c, f, mint, issue, sql, all, agent, active, audits, custom } = await world();
    await agent("bot"); await agent("other");
    const unix = await mint("unix");
    const mine = await issue(unix, { accountId: "bot" });
    const theirs = await issue(unix, { accountId: "other" });
    await f.admitted(() => { f.store.savePrincipal({ id: "worker-1", kind: "worker", status: "active" }, "fixture"); });
    const workerToken = randomUUID();
    await sql(`INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at)
      VALUES(?,'worker-1','worker_token','worker',?,?,'active',NULL,?,NULL,NULL)`, workerToken, `wts_${workerToken}`, hash(bearer("wts", workerToken)), iso(NOW));
    // A fresh ID whose token's verifier another account's credential already holds.
    const fresh = randomUUID(), secret = bearer("wts").slice(41), stray = randomUUID();
    await sql(`INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at)
      VALUES(?,'other','agent_token','stray',?,?,'revoked',NULL,?,?,NULL)`, stray, `wts_${stray}`, hash(`wts_${fresh}_${secret}`), iso(NOW - 10), iso(NOW - 5));
    const credentialsBefore = await all("SELECT * FROM principal_credentials ORDER BY id");
    const auditsBefore = await audits();
    const runWith = (operation: ReturnType<typeof custom>["issue"], key: string) => c.runner.run(operation, unix, { accountId: "bot" }, { idempotencyKey: key });
    const collisions: Array<[string, Partial<Omit<AccountTokenOperationPorts, "store">>]> = [
      ["own", { id: () => mine.tokenId }], ["other-account", { id: () => theirs.tokenId }], ["worker", { id: () => workerToken }],
      ["verifier", { id: () => fresh, secret: () => secret }]];
    for (const [key, ports] of collisions) {
      expect(await runWith(custom({}, ports).issue, `collision-${key}`), key).toEqual(before("internal", 500, "token_id_collision"));
    }
    const answers: Array<[string, AccountTokenStore["tokenBound"]]> = [
      ["one", () => 1], ["zero", () => 0], ["text", () => "false"], ["null", () => null], ["undefined", () => undefined], ["object", () => ({})],
      ["async", () => Promise.resolve(false)], ["throws", () => { throw new Error("locked /secret"); }]];
    for (const [key, tokenBound] of answers) {
      expect(await runWith(custom({ tokenBound }).issue, `answer-${key}`), key).toEqual(before("internal", 500, "token_read_failed"));
    }
    // No retained record, no audit, no credential change: the account's current token stays the active one.
    expect(await f.records()).toEqual([]);
    expect(await audits()).toEqual(auditsBefore);
    expect(await all("SELECT * FROM principal_credentials ORDER BY id")).toEqual(credentialsBefore);
    expect(await active("bot")).toEqual([mine.tokenId]);
    // The store is asked with the generated ID and the verifier only, never the token or its secret.
    const asked: unknown[][] = [];
    const real = f.store.accountAdministration();
    const issued = await runWith(custom({ tokenBound: (...args: [string, string]) => { asked.push(args); return real.tokenBound(...args); } }).issue, "asked");
    if (!issued.ok) throw new Error(JSON.stringify(issued.error));
    const value = issued.value as Issued;
    expect(asked).toEqual([[value.tokenId, hash(value.token!)]]);
    expect(JSON.stringify(asked)).not.toContain(value.token!.slice(41));
  });

  it("refuses a phase clock that no canonical instant writes before the commit point of an issue and a revoke", async () => {
    const { f, mint, run, issue, all, agent, audits } = await world();
    await agent("bot");
    const unix = await mint("unix");
    const value = await issue(unix, { accountId: "bot" });
    const credentialsBefore = await all("SELECT * FROM principal_credentials ORDER BY id");
    const auditsBefore = await audits();
    // Year 10000 (`+010000-…`), year -1 (`-000001-…`) and past the Date range: the store would refuse each past the commit point.
    // Unkeyed, so that the idempotency clock check cannot answer first.
    for (const now of [253_402_300_800_000, -62_167_219_200_001, 8.64e15 + 1]) {
      f.clock.now = now;
      expect(await run("account.token_issue", unix, { accountId: "bot" }), `issue ${now}`).toEqual(before("internal", 500, "invalid_phase_clock"));
      expect(await run("account.token_revoke", unix, { accountId: "bot", tokenId: value.tokenId }), `revoke ${now}`)
        .toEqual(before("internal", 500, "invalid_phase_clock"));
    }
    expect(await f.records()).toEqual([]);
    expect(await audits()).toEqual(auditsBefore);
    expect(await all("SELECT * FROM principal_credentials ORDER BY id")).toEqual(credentialsBefore);
    // The last millisecond of year 9999 is canonical and is recorded as such.
    f.clock.now = 253_402_300_799_999;
    expect(await run("account.token_revoke", unix, { accountId: "bot", tokenId: value.tokenId }))
      .toEqual({ ok: true, replayed: false, value: { accountId: "bot", tokenId: value.tokenId, changed: true } });
    expect(await all("SELECT revoked_at FROM principal_credentials WHERE id=?", value.tokenId)).toEqual([{ revoked_at: "9999-12-31T23:59:59.999Z" }]);
  });
});

describe("account.token_revoke", () => {
  it("revokes a known token, ending its contexts at once; a repeat changes nothing and writes no audit; a keyed revoke replays", async () => {
    const { f, mint, usable, run, issue, person, agent, active, audits, credentials } = await world();
    await agent("bot");
    const ada = await (await person("ada", { admin: true })).context();
    const value = await issue(ada, { accountId: "bot" });
    const context = await mint("api", presentedBearer(value.token!));
    expect(await run("account.token_revoke", ada, { accountId: "bot", tokenId: value.tokenId }, "revoke-1"))
      .toEqual({ ok: true, replayed: false, value: { accountId: "bot", tokenId: value.tokenId, changed: true } });
    await expect(f.admitted(() => context.revalidate())).rejects.toMatchObject({ category: "unauthenticated" });
    expect(await usable(value.token!)).toBe(false);
    expect(await active("bot")).toEqual([]);
    expect(await credentials("bot")).toEqual([expect.objectContaining({ id: value.tokenId, status: "revoked", revoked_at: iso(NOW) })]);
    expect(await run("account.token_revoke", ada, { accountId: "bot", tokenId: value.tokenId }, "revoke-1"))
      .toEqual({ ok: true, replayed: true, value: { accountId: "bot", tokenId: value.tokenId, changed: true } });
    expect(await run("account.token_revoke", ada, { accountId: "bot", tokenId: value.tokenId }))
      .toEqual({ ok: true, replayed: false, value: { accountId: "bot", tokenId: value.tokenId, changed: false } });
    const rows = await audits();
    expect(rows.map(row => [row.event_type, row.actor])).toEqual([["account.token_issued", "ada"], ["account.token_revoked", "ada"]]);
    expect(rows[1].details).toMatchObject({ accountId: "bot", tokenId: value.tokenId, authenticationMethod: "provider_session" });
    expect(rows[1].raw).not.toContain(value.token);
    // The retained revoke result is the released DTO itself.
    const [record] = (await f.admitted(() => f.database.prepare("SELECT result_json FROM operation_idempotency WHERE idempotency_key='revoke-1'").all() as Row[]));
    expect(JSON.parse(String(record.result_json))).toEqual({ accountId: "bot", tokenId: value.tokenId, changed: true });
  });

  it("revokes a token of a disabled account, and a revoked or superseded token without change", async () => {
    const { mint, run, issue, agent, sql, active } = await world();
    await agent("bot");
    const unix = await mint("unix");
    const first = await issue(unix, { accountId: "bot" });
    const second = await issue(unix, { accountId: "bot" });
    expect(await run("account.token_revoke", unix, { accountId: "bot", tokenId: first.tokenId })).toMatchObject({ ok: true, value: { changed: false } });
    // Disabled out of band, its token row still active: the revoke is allowed and changes it.
    await sql("UPDATE remote_principals SET status='revoked' WHERE id='bot'");
    expect(await run("account.token_revoke", unix, { accountId: "bot", tokenId: second.tokenId })).toMatchObject({ ok: true, value: { changed: true } });
    expect(await active("bot")).toEqual([]);
  });

  it("refuses a token that is unknown, of another account, of a worker or of a human before the commit point, writing nothing", async () => {
    const { f, mint, run, issue, sql, all, agent, person, audits } = await world();
    await agent("bot"); await agent("other");
    await person("hana");
    const unix = await mint("unix");
    const mine = await issue(unix, { accountId: "bot" });
    const theirs = await issue(unix, { accountId: "other" });
    await f.admitted(() => { f.store.savePrincipal({ id: "worker-1", kind: "worker", status: "active" }, "fixture"); });
    const workerToken = randomUUID();
    await sql(`INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at)
      VALUES(?,'worker-1','worker_token','worker',?,?,'active',NULL,?,NULL,NULL)`, workerToken, `wts_${workerToken}`, hash(bearer("wts", workerToken)), iso(NOW));
    const stored = await all("SELECT id,status,revoked_at FROM principal_credentials ORDER BY id");
    const auditCount = (await audits()).length;
    const cases: Array<[string, string]> = [["bot", randomUUID()], ["bot", theirs.tokenId], ["other", mine.tokenId], ["worker-1", workerToken], ["bot", workerToken],
      ["hana", mine.tokenId], ["nobody", mine.tokenId], ["installation", mine.tokenId], ["operator", mine.tokenId]];
    for (const [accountId, tokenId] of cases) {
      expect(await run("account.token_revoke", unix, { accountId, tokenId }, `nf-${accountId}-${tokenId}`), `${accountId} ${tokenId}`).toEqual(before("not_found", 404, "token_not_found"));
    }
    expect(await all("SELECT id,status,revoked_at FROM principal_credentials ORDER BY id")).toEqual(stored);
    expect(await audits()).toHaveLength(auditCount);
    expect((await f.records())).toEqual([]);
  });

  it("an outcome that disagrees with the phase's read, a thenable or a throw past the commit point is an unknown outcome", async () => {
    const { c, mint, issue, agent, custom, f } = await world();
    await agent("bot");
    const unix = await mint("unix");
    const value = await issue(unix, { accountId: "bot" });
    const input = { accountId: "bot", tokenId: value.tokenId };
    const faults: Array<[string, AccountTokenStore["revokeToken"]]> = [
      ["disagrees", () => ({ changed: false })], ["malformed", () => ({ changed: "yes" })], ["async", () => Promise.resolve({ changed: true })],
      ["throws", () => { throw new Error("locked /secret"); }]];
    for (const [key, revokeToken] of faults) {
      const result = await c.runner.run(custom({ revokeToken }).revoke, unix, input, { idempotencyKey: key });
      expect(errorOf(result), key).toMatchObject({ category: "outcome_unknown", effect: "unknown" });
    }
    expect(await f.records()).toEqual(["async operator unknown", "disagrees operator unknown", "malformed operator unknown", "throws operator unknown"]);
  });
});

describe("isReleasedTokenResult", () => {
  it("accepts exactly the released DTOs: the first issue response, its receipt, and a revoke result", () => {
    // A fixed ID with hexadecimal letters: its uppercase form always differs from it.
    const tokenId = UUID, token = bearer("wts", tokenId);
    const receipt = { accountId: "bot", tokenId, expiresAt: null };
    expect(isReleasedTokenResult("account.token_issue", { ...receipt, token })).toBe(true);
    expect(isReleasedTokenResult("account.token_issue", receipt)).toBe(true);
    expect(isReleasedTokenResult("account.token_issue", { ...receipt, expiresAt: iso(NOW) })).toBe(true);
    expect(isReleasedTokenResult("account.token_revoke", { accountId: "bot", tokenId, changed: false })).toBe(true);
    const wrong: Array<[string, unknown]> = [
      ["account.token_issue", { ...receipt, token: bearer("wts") }],
      ["account.token_issue", { ...receipt, token: token.toUpperCase() }],
      ["account.token_issue", { ...receipt, token: `${token}0` }],
      ["account.token_issue", { ...receipt, token: null }],
      ["account.token_issue", { ...receipt, extra: 1 }],
      ["account.token_issue", { ...receipt, status: "active" }],
      ["account.token_issue", { accountId: "bot", tokenId }],
      ["account.token_issue", { ...receipt, tokenId: tokenId.toUpperCase() }],
      ["account.token_issue", { ...receipt, expiresAt: "2026-12-18T12:00:00Z" }],
      ["account.token_issue", { ...receipt, accountId: "operator" }],
      ["account.token_issue", { ...receipt, accountId: "../x" }],
      ["account.token_issue", Object.defineProperty({ ...receipt }, "token", { get: () => token, enumerable: true })],
      ["account.token_issue", null], ["account.token_issue", "x"], ["account.token_issue", []],
      ["account.token_revoke", { accountId: "bot", tokenId, changed: "true" }],
      ["account.token_revoke", { accountId: "bot", tokenId, changed: true, token }],
      ["account.token_revoke", { ...receipt, token }],
      ["account.token_list", receipt], ["toString", receipt], ["__proto__", receipt],
    ];
    for (const [operationId, value] of wrong) expect(isReleasedTokenResult(operationId, value), `${operationId} ${JSON.stringify(value)}`).toBe(false);
  });
});

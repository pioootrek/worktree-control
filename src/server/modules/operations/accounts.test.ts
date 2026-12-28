// test-tier: heavy (durable SQLite stores)
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { CONTROLLER_AUTHENTICATION_POLICY } from "@/server/bootstrap/authentication-provider-lifetime";
import { ACCOUNT_ADMINISTRATION_GRANTS_LIMIT } from "@/server/infrastructure/sqlite/account-administration-queries";
import { ACCOUNT_GRANTS_READ_LIMIT } from "@/server/infrastructure/sqlite/account-grants-queries";
import { securityFenceRoot } from "@/server/infrastructure/sqlite/security-fence";
import { OPERATIONS_HTTP_LIMITS } from "@/server/transports/operations-http";
import { ACCOUNT_LIST_LIMIT, ACCOUNT_TOKENS_LIMIT, FRESH_LOGIN_WINDOW_MS } from "@/shared/contracts/operations";
import { hash, iso, none, NOW, presentedBearer, token } from "./adapters/credential-verifier-fixture";
import { ACCOUNT_DISABLE_SESSION_LIMIT, ACCOUNT_GET_GRANTS_LIMIT, createAccountOperations, type AccountAdministrationStore } from "./accounts";
import type { AuthenticationContext } from "./authentication-context";
import { knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";
import { OperationRegistry, type Operation } from "./operation";
import { storedCredentials } from "../../../../tests/support/stored-state";

/**
 * D3-1a: `account.list`, `account.get`, `account.create` and
 * `account.disable` over the real schema-57 store, the real composition
 * (registry, runner, grants, verifiers and retention) and synthetic accounts
 * in isolated temporary paths. Durable rows are read through the real gate.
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
const ACCOUNT_OPERATIONS = ["account.create", "account.disable", "account.get", "account.list"] as const;
type AccountOperationId = typeof ACCOUNT_OPERATIONS[number];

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
  const offline = async () => {
    const minted = await c.mintOffline(() => true, {});
    if (!minted.ok) throw new Error(`offline mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const op = (id: AccountOperationId): Operation<any, any, any> => {
    const operation = c.registry.get(id);
    if (!operation || operation.kind === "stream" || operation.kind === "query") throw new Error(`${id} is not a registered read or mutation`);
    return operation;
  };
  const run = (id: AccountOperationId, context: AuthenticationContext, raw: unknown, key?: string) =>
    c.runner.run(op(id), context, raw, key === undefined ? {} : { idempotencyKey: key });
  const sql = (statement: string, ...values: unknown[]) => f.admitted(() => f.database.prepare(statement).run(...values));
  const all = (statement: string, ...values: unknown[]) => f.admitted(() => f.database.prepare(statement).all(...values) as Row[]);
  const admin = (id: string) => sql("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'admin','installation',NULL,?)", id, iso(NOW));
  /** A human with a fresh provider session, optionally an installation admin; returns its context. */
  const person = async (id: string, options: { admin?: boolean; roles?: ReadonlyArray<[string, string]> } = {}) => {
    const h = await f.human(id, options.roles ?? []);
    if (options.admin) await admin(id);
    return { ...h, context: () => mint("api", h.presented, h.session) };
  };
  /** An agent principal with `count` tokens written through the store (the first one active and usable). */
  const agentWithTokens = async (id: string, count: number, at = NOW) => {
    const ids: string[] = [];
    await f.admitted(() => {
      f.store.savePrincipal({ id, kind: "agent", status: "active" }, "fixture");
      for (let index = 0; index < count; index++) {
        const credentialId = randomUUID(), secret = token("wts", credentialId);
        const revoked = index % 2 === 1;
        storedCredentials(f.store).saveCredential({ id: credentialId, principalId: id, kind: "agent_token", label: `token ${index}`, tokenPrefix: `wts_${credentialId}`,
          verifierHash: hash(secret), status: revoked ? "revoked" : "active", expiresAt: null, createdAt: iso(at + index * 1000),
          revokedAt: revoked ? iso(at + index * 1000 + 1) : null, lastUsedAt: index === 0 ? iso(at - 5000) : null }, "fixture");
        ids.push(credentialId);
      }
    });
    return ids;
  };
  const principals = () => all("SELECT id,kind,status FROM remote_principals WHERE kind IN ('human','agent') ORDER BY id");
  const audits = () => all("SELECT event_type,actor,details_json,created_at FROM controller_audit_events WHERE event_type LIKE 'account.%' ORDER BY id")
    .then(rows => rows.map((row): Row & { details: Row } => ({ event_type: row.event_type, actor: row.actor, created_at: row.created_at, details: JSON.parse(String(row.details_json)) as Row })));
  const activeAdmins = () => all(`SELECT p.id FROM remote_principals p JOIN account_grants g ON g.account_id=p.id
    WHERE g.role='admin' AND g.scope_kind='installation' AND p.kind='human' AND p.status='active' ORDER BY p.id`).then(rows => rows.map(row => row.id));
  return { f, c, mint, offline, op, run, sql, all, admin, person, agentWithTokens, principals, audits, activeAdmins };
}

const refusal = (category: string, status: number, reason: string, retry: string, effect: string | null) => ({ ok: false, error: { category, status, reason, retry, effect } });
const before = (category: string, status: number, reason: string, retry = "none") => refusal(category, status, reason, retry, "not_started");
const notEnabled = (effect: string | null) => refusal("unavailable", 503, "accounts_not_enabled", "none", effect);
const reasonOf = (result: unknown) => (result as { error?: { category: string; reason: string } }).error;
const effectOf = (id: AccountOperationId) => id === "account.create" || id === "account.disable" ? "not_started" : null;
const inputs: Record<AccountOperationId, unknown> = {
  "account.list": {}, "account.get": { accountId: "someone" }, "account.create": { kind: "agent" }, "account.disable": { accountId: "someone" },
};

describe("account operations: definitions", () => {
  it("are mounted, human-only installation accounts:manage operations; both mutations declared, retained and fresh-login", async () => {
    const { op } = await world();
    for (const id of ACCOUNT_OPERATIONS) {
      const operation = op(id);
      expect(operation).toMatchObject({ id, requiresAccounts: true, excludedListeners: ["worker"] });
      const mutation = id === "account.create" || id === "account.disable";
      expect(operation.requirement).toEqual({ require: { kind: "installation", permission: "accounts:manage" }, agents: false, ...(mutation ? { freshLogin: true } : {}) });
      expect(operation.kind).toBe(mutation ? "mutation" : "read");
      if (operation.kind === "mutation") {
        expect(operation).toMatchObject({ retain: true, effect: { mode: "admitted", commitPoint: "declared" } });
      }
      expect(operation.resources(operation.parse(inputs[id]))).toEqual({});
    }
  });

  it("registers requiresAccounts only as the literal true, and nothing else gains it", async () => {
    const { op } = await world();
    const base = op("account.list");
    for (const value of [false, "true", 1, null]) {
      expect(() => new OperationRegistry().register({ ...base, id: "fixture.accounts", requiresAccounts: value } as never), String(value)).toThrow(TypeError);
    }
    const registry = new OperationRegistry();
    registry.register({ ...base, id: "fixture.accounts" });
    expect(registry.get("fixture.accounts")).toMatchObject({ requiresAccounts: true });
    const plain = Object.fromEntries(Object.entries(base).filter(([key]) => key !== "requiresAccounts"));
    registry.register({ ...plain, id: "fixture.plain" } as never);
    expect(Object.hasOwn(registry.get("fixture.plain")!, "requiresAccounts")).toBe(false);
  });

  it("keeps every bound equal to the one it relies on", () => {
    expect(ACCOUNT_DISABLE_SESSION_LIMIT).toBe(CONTROLLER_AUTHENTICATION_POLICY.sessionRows);
    expect(ACCOUNT_GET_GRANTS_LIMIT).toBe(ACCOUNT_ADMINISTRATION_GRANTS_LIMIT);
    expect(ACCOUNT_GET_GRANTS_LIMIT).toBe(ACCOUNT_GRANTS_READ_LIMIT);
    expect(ACCOUNT_LIST_LIMIT).toBe(20);
  });

  it("parses strict input: unknown and inherited keys, wrong types and bounds are refused", async () => {
    const { op } = await world();
    const reason = (id: AccountOperationId, raw: unknown) => {
      try { op(id).parse(raw); return "accepted"; } catch (error) { return `${(error as { category: string }).category}:${(error as { reason: string }).reason}`; }
    };
    expect(op("account.list").parse({})).toEqual({ limit: 20, cursor: null });
    expect(op("account.list").parse({ limit: 1, cursor: "abc" })).toEqual({ limit: 1, cursor: "abc" });
    expect(op("account.list").parse({ limit: 20, cursor: null })).toEqual({ limit: 20, cursor: null });
    for (const limit of [0, 21, 1.5, "5", null, -1]) expect(reason("account.list", { limit }), String(limit)).toBe("invalid_request:invalid_limit");
    for (const cursor of ["", "../x", 7, {}, "x".repeat(161)]) expect(reason("account.list", { cursor }), String(cursor)).toBe("invalid_request:invalid_cursor");
    for (const id of ACCOUNT_OPERATIONS) {
      expect(reason(id, { ...(inputs[id] as object), extra: 1 }), id).toBe("invalid_request:unexpected_input");
      expect(reason(id, { ...(inputs[id] as object), idempotencyKey: "k" }), id).toBe("invalid_request:unexpected_input");
      for (const raw of [null, [], "x", 1, Object.create({ kind: "agent", accountId: "a" })]) {
        expect(["invalid_request:invalid_input", "invalid_request:invalid_account_id", "invalid_request:invalid_account_kind"], `${id} ${JSON.stringify(raw)}`).toContain(reason(id, raw));
      }
      expect(reason(id, Object.defineProperty({}, "kind", { get: () => "agent", enumerable: true })), id).toMatch(/^invalid_request:/);
    }
    for (const kind of ["owner", "worker", "installation", "operator", "Human", undefined, null]) expect(reason("account.create", { kind }), String(kind)).toBe("invalid_request:invalid_account_kind");
    // No token, role, label, enrollment or admin can be requested at creation.
    for (const extra of ["role", "roles", "admin", "token", "label", "enrollment", "accountId", "status"]) {
      expect(reason("account.create", { kind: "human", [extra]: true }), extra).toBe("invalid_request:unexpected_input");
    }
    for (const accountId of ["", "../a", 1, null, "a b", "x".repeat(161)]) {
      expect(reason("account.get", { accountId }), String(accountId)).toBe("invalid_request:invalid_account_id");
      expect(reason("account.disable", { accountId }), String(accountId)).toBe("invalid_request:invalid_account_id");
    }
  });
});

describe("account operations: better-auth only (OPEN-19)", () => {
  it.each(["open", "token"] as const)("%s: every caller, the operator and the installation included, gets accounts_not_enabled before any record or write", async mode => {
    const { f, mint, offline, run, principals, audits } = await world(mode);
    const installation = mode === "token" ? await mint("api", presentedBearer(f.installationSecret)) : await mint("api");
    const stored = await principals();
    for (const context of [installation, await mint("unix"), await offline()]) {
      for (const id of ACCOUNT_OPERATIONS) {
        expect(await run(id, context, inputs[id]), id).toEqual(notEnabled(effectOf(id)));
        if (id === "account.create" || id === "account.disable") expect(await run(id, context, inputs[id], `k-${id}`), id).toEqual(notEnabled("not_started"));
      }
    }
    expect(await f.records()).toEqual([]);
    expect(await principals()).toEqual(stored);
    expect(await audits()).toEqual([]);
  });

  it("an installation caller in token mode with a forged or revoked context is unauthenticated first, never accounts_not_enabled", async () => {
    const { f, mint, run } = await world("token");
    const installation = await mint("api", presentedBearer(f.installationSecret));
    const forged = { ...installation } as AuthenticationContext;
    for (const id of ACCOUNT_OPERATIONS) expect(reasonOf(await run(id, forged, inputs[id])), id).toMatchObject({ category: "unauthenticated" });
    // An unminted object is no context.
    for (const id of ACCOUNT_OPERATIONS) expect(reasonOf(await run(id, {} as AuthenticationContext, inputs[id])), id).toMatchObject({ category: "unauthenticated" });
  });

  it("keeps planning refusals first: invalid input and invalid key are invalid_request, a key offline without a store is idempotency_unavailable", async () => {
    const { mint, run } = await world("token");
    const unix = await mint("unix");
    expect(await run("account.create", unix, { kind: "nobody" })).toEqual(before("invalid_request", 400, "invalid_account_kind"));
    expect(await run("account.create", unix, { kind: "agent" }, "not a key")).toEqual(before("invalid_request", 400, "invalid_idempotency_key"));
    expect(await run("account.get", unix, { accountId: "" })).toEqual(refusal("invalid_request", 400, "invalid_account_id", "none", null));
    // Valid input on the same caller: the mode gate.
    expect(await run("account.create", unix, { kind: "agent" }, "valid-key")).toEqual(notEnabled("not_started"));

    const offlineWorld = await world("token", { retention: false });
    const lock = await offlineWorld.offline();
    expect(await offlineWorld.run("account.disable", lock, { accountId: "a" }, "k")).toEqual(before("unavailable", 503, "idempotency_unavailable"));
    expect(await offlineWorld.run("account.disable", lock, { accountId: "a" })).toEqual(notEnabled("not_started"));
    const betterAuthOffline = await world("better-auth", { retention: false });
    expect(await betterAuthOffline.run("account.create", await betterAuthOffline.offline(), { kind: "agent" }, "k")).toEqual(before("unavailable", 503, "idempotency_unavailable"));
  });

  it("is never registered on the worker listener; on MCP it is M†, which the request adapter filters, so the registry keeps it", async () => {
    const { f, c, run, principals } = await world();
    for (const id of ACCOUNT_OPERATIONS) {
      expect(c.registry.availableOn(id, "worker"), id).toBe(false);
      for (const listener of ["api", "unix", "mcp", "offline"] as const) expect(c.registry.availableOn(id, listener), `${id} ${listener}`).toBe(true);
    }
    // A worker-listener context is refused as unregistered before its input is parsed, also with a key.
    const minted = await c.mint("worker", await f.agent("worker-agent"), null, {});
    if (!minted.ok) throw new Error(minted.error.reason);
    const stored = await principals();
    for (const id of ACCOUNT_OPERATIONS) {
      expect(reasonOf(await run(id, minted.context, { invalid: true })), id).toMatchObject({ category: "not_found", reason: "operation_not_registered" });
      expect(reasonOf(await run(id, minted.context, inputs[id], "worker-key")), id).toMatchObject({ category: "not_found", reason: "operation_not_registered" });
    }
    expect(await f.records()).toEqual([]);
    expect(await principals()).toEqual(stored);
  });
});

describe("account operations: authority", () => {
  it("refuses agents (human_only) even with the admin role stored, and humans without accounts:manage", async () => {
    const { f, mint, run, admin, person } = await world();
    const bot = await mint("api", await f.agent("bot"));
    await admin("bot");
    for (const id of ACCOUNT_OPERATIONS) expect(reasonOf(await run(id, bot, inputs[id])), id).toMatchObject({ category: "forbidden", reason: "human_only" });
    const plain = await (await person("pat", { roles: [["operator", "project-a"]] })).context();
    for (const id of ACCOUNT_OPERATIONS) expect(reasonOf(await run(id, plain, inputs[id])), id).toMatchObject({ category: "forbidden", reason: "permission_denied" });
  });

  it("requires a fresh login for both mutations but not for the reads; the operator is exempt", async () => {
    const { f, mint, run, person } = await world();
    const ada = await (await person("ada", { admin: true })).context();
    f.clock.now += FRESH_LOGIN_WINDOW_MS + 1;
    expect(await run("account.create", ada, { kind: "agent" })).toEqual(before("login_stale", 403, "fresh_login_required", "reauthenticate"));
    expect(await run("account.disable", ada, { accountId: "ada" })).toEqual(before("login_stale", 403, "fresh_login_required", "reauthenticate"));
    expect(await run("account.get", ada, { accountId: "ada" })).toMatchObject({ ok: true });
    expect(await run("account.create", await mint("unix"), { kind: "agent" })).toMatchObject({ ok: true });
  });
});

describe("account.list and account.get", () => {
  it("lists humans and agents in ID order, 20 per page, with a cursor; never workers, the installation or the reserved operator", async () => {
    const { f, mint, run, sql, person } = await world();
    await person("ada", { admin: true });
    for (let index = 0; index < 24; index++) await sql("INSERT INTO remote_principals(id,kind,status) VALUES(?,?,?)", `acct-${String(index).padStart(2, "0")}`, index % 2 ? "agent" : "human", index % 5 ? "active" : "revoked");
    await f.admitted(() => { f.store.savePrincipal({ id: "worker-1", kind: "worker", status: "active" }, "fixture"); });
    const unix = await mint("unix");
    const first = await run("account.list", unix, {});
    if (!first.ok) throw new Error(JSON.stringify(first.error));
    const page = first.value as { items: Array<{ accountId: string; kind: string; status: string }>; nextCursor: string | null };
    expect(page.items).toHaveLength(ACCOUNT_LIST_LIMIT);
    expect(page.items.map(item => item.accountId)).toEqual(Array.from({ length: 20 }, (_, index) => `acct-${String(index).padStart(2, "0")}`));
    expect(page.items[0]).toEqual({ accountId: "acct-00", kind: "human", status: "disabled", enrollment: "absent", tokens: [], tokensTruncated: false });
    expect(page.items[1]).toEqual({ accountId: "acct-01", kind: "agent", status: "active", enrollment: null, tokens: [], tokensTruncated: false });
    expect(page.nextCursor).toBe("acct-19");
    const second = await run("account.list", unix, { cursor: page.nextCursor });
    expect(second).toMatchObject({ ok: true, value: { nextCursor: null } });
    const ids = (second as { value: { items: Array<{ accountId: string }> } }).value.items.map(item => item.accountId);
    expect(ids).toEqual(["acct-20", "acct-21", "acct-22", "acct-23", "ada"]);
    // The same request gives the same page (deterministic), and a small limit pages exactly.
    expect(await run("account.list", unix, {})).toEqual(first);
    expect(await run("account.list", unix, { limit: 3, cursor: "acct-22" })).toMatchObject({ ok: true, value: { nextCursor: null } });
    expect(await run("account.list", unix, { limit: 2, cursor: "acct-20" })).toMatchObject({ ok: true, value: { nextCursor: "acct-22" } });
    expect(JSON.stringify([first, second])).not.toMatch(/worker-1|"installation"|"operator"/);
  });

  it("releases bounded token metadata, active first then newest, and never a secret, verifier, prefix or last use; reading writes nothing", async () => {
    const { mint, run, all, agentWithTokens } = await world();
    const ids = await agentWithTokens("bot", ACCOUNT_TOKENS_LIMIT + 2);
    const snapshot = () => all("SELECT id,status,revoked_at,last_used_at FROM principal_credentials WHERE principal_id='bot' ORDER BY id");
    const stored = await snapshot();
    const unix = await mint("unix");
    const listed = await run("account.list", unix, {});
    const got = await run("account.get", unix, { accountId: "bot" });
    if (!listed.ok || !got.ok) throw new Error("expected success");
    const account = (got.value as { account: { tokens: Array<{ tokenId: string; status: string; label: string }>; tokensTruncated: boolean; roles: unknown } }).account;
    expect(account.tokens).toHaveLength(ACCOUNT_TOKENS_LIMIT);
    expect(account.tokensTruncated).toBe(true);
    const active = ids.filter((_, index) => index % 2 === 0).reverse(), revoked = ids.filter((_, index) => index % 2 === 1).reverse();
    expect(account.tokens.map(each => each.tokenId)).toEqual([...active, ...revoked].slice(0, ACCOUNT_TOKENS_LIMIT));
    expect(Object.keys(account.tokens[0]).sort()).toEqual(["createdAt", "expiresAt", "label", "revokedAt", "status", "tokenId"]);
    expect((listed.value as { items: unknown[] }).items).toEqual([expect.objectContaining({ accountId: "bot", tokens: account.tokens, tokensTruncated: true })]);
    expect(JSON.stringify([listed, got])).not.toMatch(/wts_|verifier|prefix|lastUsed|last_used|secret/i);
    expect(await snapshot()).toEqual(stored);
  });

  it("get releases every stored role, also of a disabled account, and an unknown or non-account ID is not_found", async () => {
    const { f, mint, run, sql, person } = await world();
    await person("ada", { admin: true, roles: [["reader", "project-b"], ["operator", "project-a"], ["maintainer", "project-a"]] });
    await f.admitted(() => { f.store.savePrincipal({ id: "worker-1", kind: "worker", status: "active" }, "fixture"); });
    const unix = await mint("unix");
    const expected = { installation: ["admin"], projects: [{ projectId: "project-a", roles: ["operator", "maintainer"] }, { projectId: "project-b", roles: ["reader"] }] };
    expect(await run("account.get", unix, { accountId: "ada" })).toMatchObject({ ok: true, value: { account: { accountId: "ada", kind: "human", status: "active", roles: expected } } });
    // The revision of the admin role, the compare-and-set value of admin_role.*: a real one, since the role was granted.
    expect(await run("account.get", unix, { accountId: "ada" })).toMatchObject({ ok: true, value: { account: { adminRevision: expect.stringMatching(/^[0-9a-f]{32}$/) } } });
    await sql("UPDATE remote_principals SET status='revoked' WHERE id='ada'");
    expect(await run("account.get", unix, { accountId: "ada" })).toMatchObject({ ok: true, value: { account: { status: "disabled", roles: expected } } });
    for (const accountId of ["nobody", "worker-1", "installation", "operator"]) {
      expect(await run("account.get", unix, { accountId }), accountId).toEqual(refusal("not_found", 404, "account_not_found", "none", null));
    }
  });

  it("releases the largest valid account within the HTTP response bound", async () => {
    const { f, mint, run, sql, person } = await world();
    await person("max-roles", { admin: true });
    await f.admitted(() => {
      f.database.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<1000)
        INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) SELECT printf('p%0159d',n),'bulk','active',1,?,? FROM ids`).run(iso(NOW), iso(NOW));
      f.database.prepare(`INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at)
        SELECT 'max-roles',role,'project',id,? FROM knowledge_projects CROSS JOIN
          (SELECT 'reader' AS role UNION ALL SELECT 'operator' UNION ALL SELECT 'maintainer' UNION ALL SELECT 'secrets' UNION ALL SELECT 'executor')
        WHERE length(id)=160`).run(iso(NOW));
    });
    const result = await run("account.get", await mint("unix"), { accountId: "max-roles" });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const account = (result.value as { account: { roles: { installation: string[]; projects: unknown[] } } }).account;
    expect(account.roles.installation).toEqual(["admin"]);
    expect(account.roles.projects).toHaveLength(1000);
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThan(OPERATIONS_HTTP_LIMITS.responseBytes);
    // One more grant row than the bound is refused, never truncated.
    await sql("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('overflow','x','active',1,?,?)", iso(NOW), iso(NOW));
    await sql("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('max-roles','reader','project','overflow',?)", iso(NOW));
    expect(reasonOf(await run("account.get", await mint("unix"), { accountId: "max-roles" }))).toMatchObject({ category: "internal", reason: "grants_read_failed" });
  });
});

describe("account.create", () => {
  it("creates an active account with a generated ID and no token, role, enrollment or admin; the audit actor is the server's", async () => {
    const { mint, offline, run, all, principals, audits, person } = await world();
    const ada = await (await person("ada", { admin: true })).context();
    const created = await run("account.create", ada, { kind: "human" });
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    const account = (created.value as { account: { accountId: string } }).account;
    expect(account.accountId).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.value).toEqual({ account: { accountId: account.accountId, kind: "human", status: "active", enrollment: "absent", tokens: [], tokensTruncated: false } });
    const viaSocket = await run("account.create", await mint("unix"), { kind: "agent" });
    const viaLock = await run("account.create", await offline(), { kind: "agent" });
    if (!viaSocket.ok || !viaLock.ok) throw new Error("expected success");
    const agentId = (viaSocket.value as { account: { accountId: string } }).account.accountId;
    expect(viaSocket.value).toEqual({ account: { accountId: agentId, kind: "agent", status: "active", enrollment: null, tokens: [], tokensTruncated: false } });
    const ids = [account.accountId, agentId, (viaLock.value as { account: { accountId: string } }).account.accountId];
    expect(new Set(ids).size).toBe(3);
    expect(await all("SELECT count(*) AS n FROM account_grants WHERE account_id IN (?,?,?)", ...ids)).toEqual([{ n: 0 }]);
    expect(await all("SELECT count(*) AS n FROM principal_credentials WHERE principal_id IN (?,?,?)", ...ids)).toEqual([{ n: 0 }]);
    expect(await all("SELECT count(*) AS n FROM authentication_provider_subjects WHERE principal_id IN (?,?,?)", ...ids)).toEqual([{ n: 0 }]);
    expect((await principals()).filter(row => ids.includes(String(row.id))).map(row => row.status)).toEqual(["active", "active", "active"]);
    expect((await audits()).map(row => [row.event_type, row.actor, row.details])).toEqual([
      ["account.created", "ada", { accountId: ids[0], kind: "human", authenticationMethod: "provider_session" }],
      ["account.created", "operator", { accountId: ids[1], kind: "agent", authenticationMethod: "local_socket" }],
      ["account.created", "operator", { accountId: ids[2], kind: "agent", authenticationMethod: "local_lock" }],
    ]);
    // A created human holds no role: no implicit admin.
    expect(await run("account.get", ada, { accountId: ids[0] })).toMatchObject({ ok: true, value: { account: { roles: { installation: [], projects: [] } } } });
  });

  it("replays a keyed create from its record, and refuses a replay once the caller lost the grant or the session", async () => {
    const { f, run, principals, person, sql } = await world();
    const adaPerson = await person("ada", { admin: true });
    const ada = await adaPerson.context();
    const first = await run("account.create", ada, { kind: "agent" }, "create-1");
    const replay = await run("account.create", ada, { kind: "agent" }, "create-1");
    expect(first).toMatchObject({ ok: true, replayed: false });
    expect(replay).toEqual({ ...first, replayed: true });
    expect((await principals()).filter(row => row.kind === "agent")).toHaveLength(1);
    expect(await f.records()).toEqual(["create-1 account:ada completed"]);
    // A different input under the same key is a conflict, not a second account.
    expect(reasonOf(await run("account.create", ada, { kind: "human" }, "create-1"))).toMatchObject({ category: "conflict" });
    // Grant loss: no stale replay.
    await sql("DELETE FROM account_grants WHERE account_id='ada'");
    expect(reasonOf(await run("account.create", ada, { kind: "agent" }, "create-1"))).toMatchObject({ category: "forbidden", reason: "permission_denied" });
    await f.admitted(() => { f.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('ada','admin','installation',NULL,?)").run(iso(NOW)); });
    expect(await run("account.create", ada, { kind: "agent" }, "create-1")).toEqual({ ...first, replayed: true });
    // Session revocation: no stale replay either.
    f.provider.store.sessions.delete(adaPerson.session.sessionId);
    expect(reasonOf(await run("account.create", ada, { kind: "agent" }, "create-1"))).toMatchObject({ category: "unauthenticated" });
    expect((await principals()).filter(row => row.kind === "agent")).toHaveLength(1);
  });

  it("an ID that already names a principal is refused before the commit point; a store failure after it is an unknown outcome kept by the key", async () => {
    const { f, c, mint, principals, audits } = await world();
    const unix = await mint("unix");
    const real = f.store.accountAdministration();
    const colliding = createAccountOperations({ store: real, id: () => "operator" }).create;
    expect(await c.runner.run(colliding, unix, { kind: "agent" }, { idempotencyKey: "collide" })).toEqual(before("internal", 500, "account_id_failed"));
    await f.admitted(() => { f.store.savePrincipal({ id: "worker-1", kind: "worker", status: "active" }, "fixture"); });
    const taken = createAccountOperations({ store: real, id: () => "worker-1" }).create;
    expect(await c.runner.run(taken, unix, { kind: "agent" }, { idempotencyKey: "taken" })).toEqual(before("internal", 500, "account_id_collision"));
    expect(await f.records()).toEqual([]);
    const failing: AccountAdministrationStore = { ...real, create: () => { throw new Error("disk full /secret"); } };
    const broken = createAccountOperations({ store: failing, id: () => "new-agent" }).create;
    const failed = await c.runner.run(broken, unix, { kind: "agent" }, { idempotencyKey: "fail" });
    expect(failed).toEqual(refusal("outcome_unknown", 409, "effect_interrupted", "inspect_first", "unknown"));
    expect(JSON.stringify(failed)).not.toContain("secret");
    expect(await f.records()).toEqual(["fail operator unknown"]);
    // The retry under the same key never runs the effect again.
    const working = createAccountOperations({ store: real, id: () => "new-agent" }).create;
    expect(reasonOf(await c.runner.run(working, unix, { kind: "agent" }, { idempotencyKey: "fail" }))).toMatchObject({ category: "outcome_unknown", reason: "previous_attempt_outcome_unknown" });
    expect((await principals()).map(row => row.id)).not.toContain("new-agent");
    // A new key creates it once.
    expect(await c.runner.run(working, unix, { kind: "agent" }, { idempotencyKey: "fresh" })).toMatchObject({ ok: true });
    expect((await audits()).map(row => row.details.accountId)).toEqual(["new-agent"]);
  });
});

describe("account.disable", () => {
  it("disables an agent: revokes every active token, keeps grants, history and usage times, and is safe to repeat", async () => {
    const { f, mint, run, all, audits, agentWithTokens } = await world();
    await agentWithTokens("bot", 3);
    await f.grant("bot", "executor", "project-a");
    const usage = await all("SELECT id,last_used_at FROM principal_credentials WHERE principal_id='bot' ORDER BY id");
    const unix = await mint("unix");
    expect(await run("account.disable", unix, { accountId: "bot" })).toEqual({ ok: true, replayed: false, value: {
      account: { accountId: "bot", kind: "agent", status: "disabled" }, changed: true, revokedTokens: 2, reclaimedSessions: 0, sessionsRemaining: false } });
    expect(await all("SELECT status,revoked_at IS NOT NULL AS revoked FROM principal_credentials WHERE principal_id='bot'")).toEqual(Array(3).fill({ status: "revoked", revoked: 1 }));
    expect(await all("SELECT id,last_used_at FROM principal_credentials WHERE principal_id='bot' ORDER BY id")).toEqual(usage);
    expect(await all("SELECT role FROM account_grants WHERE account_id='bot'")).toEqual([{ role: "executor" }]);
    expect(await run("account.disable", unix, { accountId: "bot" })).toEqual({ ok: true, replayed: false, value: {
      account: { accountId: "bot", kind: "agent", status: "disabled" }, changed: false, revokedTokens: 0, reclaimedSessions: 0, sessionsRemaining: false } });
    expect((await audits()).map(row => [row.event_type, row.actor, row.details])).toEqual([
      ["account.disabled", "operator", { accountId: "bot", kind: "agent", changed: true, revokedTokens: 2, reclaimedSessions: 0, authenticationMethod: "local_socket" }],
    ]);
    expect(await run("account.get", unix, { accountId: "bot" })).toMatchObject({ ok: true, value: { account: { status: "disabled", roles: { projects: [{ projectId: "project-a", roles: ["executor"] }] } } } });
  });

  it("revokes the disabled agent's authority: its token is refused and a background context loses it", async () => {
    const { f, mint, run, person } = await world();
    const presented = await f.agent("bot", [["operator", "project-a"]]);
    const background = await mint("api", presented);
    expect(await f.admitted(() => background.revalidate())).toMatchObject({ actor: { kind: "agent", accountId: "bot" } });
    const ada = await (await person("ada", { admin: true })).context();
    expect(await run("account.disable", ada, { accountId: "bot" })).toMatchObject({ ok: true, value: { revokedTokens: 1 } });
    await expect(f.admitted(() => background.revalidate())).rejects.toMatchObject({ category: "unauthenticated" });
    await expect(mint("api", presented)).rejects.toThrow(/mint refused/);
  });

  it("removes every provider session of every subject ever mapped to a human, revoked mappings included, and no other account's", async () => {
    const { mint, run, sql, all, person } = await world();
    await person("ada", { admin: true });
    await sql("INSERT INTO remote_principals(id,kind,status) VALUES('hana','human','active'),('ivo','human','active')");
    const user = (id: string) => sql(`INSERT INTO "authentication_ba_user"("id","name","email","emailVerified","createdAt","updatedAt") VALUES(?,?,?,1,?,?)`, id, id, `${id}@fixture.invalid`, iso(NOW), iso(NOW));
    const session = (id: string, userId: string) => sql(`INSERT INTO "authentication_ba_session"("id","expiresAt","token","createdAt","updatedAt","userId") VALUES(?,?,?,?,?,?)`,
      id, iso(NOW + 3_600_000), `token-${id}`, iso(NOW), iso(NOW), userId);
    for (const id of ["sub-old", "sub-new", "sub-ivo"]) await user(id);
    await sql("INSERT INTO authentication_provider_subjects(provider_id,subject,principal_id,status,linked_at,revoked_at) VALUES('better-auth','sub-old','hana','revoked',?,?)", iso(NOW - 2000), iso(NOW - 1000));
    await sql("INSERT INTO authentication_provider_subjects(provider_id,subject,principal_id,status,linked_at,revoked_at) VALUES('better-auth','sub-new','hana','active',?,NULL)", iso(NOW));
    await sql("INSERT INTO authentication_provider_subjects(provider_id,subject,principal_id,status,linked_at,revoked_at) VALUES('better-auth','sub-ivo','ivo','active',?,NULL)", iso(NOW));
    await session("s-1", "sub-old"); await session("s-2", "sub-new"); await session("s-3", "sub-new"); await session("s-4", "sub-ivo");
    const unix = await mint("unix");
    expect(await run("account.list", unix, { cursor: "ada" })).toMatchObject({ ok: true, value: { items: [
      expect.objectContaining({ accountId: "hana", enrollment: "active" }), expect.objectContaining({ accountId: "ivo", enrollment: "active" })] } });
    expect(await run("account.disable", unix, { accountId: "hana" })).toMatchObject({ ok: true, value: { changed: true, revokedTokens: 0, reclaimedSessions: 3, sessionsRemaining: false } });
    expect(await all(`SELECT "id" FROM "authentication_ba_session" ORDER BY "id"`)).toEqual([{ id: "s-4" }]);
    // The mappings and their history are kept: the enrollment of a disabled human is still reported.
    expect(await all("SELECT subject,status FROM authentication_provider_subjects WHERE principal_id='hana' ORDER BY subject")).toEqual([{ subject: "sub-new", status: "active" }, { subject: "sub-old", status: "revoked" }]);
    expect(await run("account.disable", unix, { accountId: "hana" })).toMatchObject({ ok: true, value: { changed: false, reclaimedSessions: 0 } });
  });

  it("bounds the session cleanup of one call, reports what remains and finishes it on a repeat", async () => {
    const { f, sql, all } = await world();
    await sql("INSERT INTO remote_principals(id,kind,status) VALUES('hana','human','active')");
    await sql(`INSERT INTO "authentication_ba_user"("id","name","email","emailVerified","createdAt","updatedAt") VALUES('sub','sub','sub@fixture.invalid',1,?,?)`, iso(NOW), iso(NOW));
    await sql("INSERT INTO authentication_provider_subjects(provider_id,subject,principal_id,status,linked_at,revoked_at) VALUES('better-auth','sub','hana','active',?,NULL)", iso(NOW));
    for (let index = 0; index < 5; index++) {
      await sql(`INSERT INTO "authentication_ba_session"("id","expiresAt","token","createdAt","updatedAt","userId") VALUES(?,?,?,?,?,'sub')`, `s-${index}`, iso(NOW + 1000), `t-${index}`, iso(NOW), iso(NOW));
    }
    const author = { principalId: "operator", authenticationMethod: "local_socket" };
    const disable = () => f.admitted(() => f.store.accountAdministration().disable("hana", { protectLastAdmin: true, at: iso(NOW), sessionLimit: 2, author }));
    expect(await disable()).toEqual({ kind: "human", changed: true, revokedTokens: 0, reclaimedSessions: 2, sessionsRemaining: true });
    expect(await disable()).toEqual({ kind: "human", changed: false, revokedTokens: 0, reclaimedSessions: 2, sessionsRemaining: true });
    expect(await disable()).toEqual({ kind: "human", changed: false, revokedTokens: 0, reclaimedSessions: 1, sessionsRemaining: false });
    expect(await disable()).toEqual({ kind: "human", changed: false, revokedTokens: 0, reclaimedSessions: 0, sessionsRemaining: false });
    expect(await all(`SELECT count(*) AS n FROM "authentication_ba_session"`)).toEqual([{ n: 0 }]);
    // Three calls changed something, so three audit rows; the no-op repeat wrote none.
    expect(await all("SELECT count(*) AS n FROM controller_audit_events WHERE event_type='account.disabled'")).toEqual([{ n: 3 }]);
  });

  it("refuses the last active installation admin for every human, self included, and lets the live operator disable it", async () => {
    const { f, mint, offline, run, activeAdmins, person } = await world();
    const ada = await (await person("ada", { admin: true })).context();
    const last = before("conflict", 409, "last_admin");
    expect(await run("account.disable", ada, { accountId: "ada" })).toEqual(last);
    expect(await run("account.disable", ada, { accountId: "ada" }, "self")).toEqual(last);
    expect(await f.records()).toEqual([]);
    // A disabled admin and an agent holding the admin row do not count as another active admin.
    await f.admitted(() => { f.database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('old-admin','human','revoked'),('bot-admin','agent','active')").run(); });
    for (const id of ["old-admin", "bot-admin"]) {
      await f.admitted(() => { f.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'admin','installation',NULL,?)").run(id, iso(NOW)); });
    }
    expect(await run("account.disable", ada, { accountId: "ada" })).toEqual(last);
    expect(await activeAdmins()).toEqual(["ada"]);
    // The trusted live operator, through its socket or its lock, may.
    expect(await run("account.disable", await mint("unix"), { accountId: "ada" })).toMatchObject({ ok: true, value: { changed: true } });
    expect(await activeAdmins()).toEqual([]);
    await f.admitted(() => { f.database.prepare("UPDATE remote_principals SET status='active' WHERE id='ada'").run(); });
    expect(await run("account.disable", await offline(), { accountId: "ada" })).toMatchObject({ ok: true, value: { changed: true } });
  });

  it("does not treat a human holding the project role named operator as the trusted operator", async () => {
    const { run, activeAdmins, person } = await world();
    await person("ada", { admin: true });
    const olga = await (await person("olga", { admin: true, roles: [["operator", "project-a"]] })).context();
    expect(await run("account.disable", olga, { accountId: "ada" })).toMatchObject({ ok: true });
    expect(await run("account.disable", olga, { accountId: "olga" })).toEqual(before("conflict", 409, "last_admin"));
    expect(await activeAdmins()).toEqual(["olga"]);
  });

  it("self-disable with another admin commits; its release is refused afterwards and the caller has no authority left", async () => {
    const { f, c, op, run, activeAdmins, person } = await world();
    await person("ada", { admin: true });
    const bea = await (await person("bea", { admin: true })).context();
    const released = await f.release(c.runner, op("account.disable"), bea, { accountId: "bea" }, { idempotencyKey: "self" });
    // The effect committed; the release decides again on bea's authority, which the effect removed.
    expect(released.result).toEqual({ status: "committed" });
    expect(released.writes).toEqual([{ kind: "refuse", admitted: expect.any(Number), value: expect.objectContaining({ category: "forbidden", effect: "committed" }) }]);
    expect(await activeAdmins()).toEqual(["ada"]);
    expect(await f.records()).toEqual(["self account:bea completed"]);
    // No replay of the retained result to a caller who lost the authority.
    expect(reasonOf(await run("account.disable", bea, { accountId: "bea" }, "self"))).toMatchObject({ category: "forbidden" });
    expect(reasonOf(await run("account.list", bea, {}))).toMatchObject({ category: "forbidden" });
  });

  it("leaves exactly one active admin when two admins race to disable each other", async () => {
    const { run, activeAdmins, person } = await world();
    const ada = await (await person("ada", { admin: true })).context();
    const bea = await (await person("bea", { admin: true })).context();
    const results = await Promise.all([run("account.disable", ada, { accountId: "bea" }), run("account.disable", bea, { accountId: "ada" })]);
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results.filter(result => !result.ok).map(result => reasonOf(result))).toEqual([expect.objectContaining({ category: "forbidden", effect: "not_started" })]);
    expect(await activeAdmins()).toHaveLength(1);
    // An admin disabling itself and the other in parallel also keeps one.
    const { run: run2, activeAdmins: admins2, person: person2 } = await world();
    const cid = await (await person2("cid", { admin: true })).context();
    await person2("dot", { admin: true });
    const both = await Promise.all([run2("account.disable", cid, { accountId: "dot" }), run2("account.disable", cid, { accountId: "cid" })]);
    expect(both.filter(result => result.ok)).toHaveLength(1);
    expect(await admins2()).toHaveLength(1);
  });

  it("refuses an unknown or non-account ID as not_found before the commit point", async () => {
    const { f, mint, run } = await world();
    await f.admitted(() => { f.store.savePrincipal({ id: "worker-1", kind: "worker", status: "active" }, "fixture"); });
    const unix = await mint("unix");
    for (const accountId of ["nobody", "worker-1", "installation", "operator"]) {
      expect(await run("account.disable", unix, { accountId }, `k-${accountId}`), accountId).toEqual(before("not_found", 404, "account_not_found"));
    }
    expect(await f.records()).toEqual([]);
  });

  it("a keyed disable replays its committed outcome; a store failure after the commit point is an unknown outcome kept by the key", async () => {
    const { f, c, mint, run, agentWithTokens, principals } = await world();
    await agentWithTokens("bot", 1);
    const unix = await mint("unix");
    const first = await run("account.disable", unix, { accountId: "bot" }, "d-1");
    expect(await run("account.disable", unix, { accountId: "bot" }, "d-1")).toEqual({ ...first, replayed: true });
    await agentWithTokens("bot-2", 1);
    const real = f.store.accountAdministration();
    const failing = createAccountOperations({ store: { ...real, disable: () => { throw new Error("busy"); } }, id: randomUUID }).disable;
    expect(await c.runner.run(failing, unix, { accountId: "bot-2" }, { idempotencyKey: "d-2" })).toEqual(refusal("outcome_unknown", 409, "effect_interrupted", "inspect_first", "unknown"));
    expect((await principals()).find(row => row.id === "bot-2")).toMatchObject({ status: "active" });
    expect(reasonOf(await run("account.disable", unix, { accountId: "bot-2" }, "d-2"))).toMatchObject({ category: "outcome_unknown" });
    expect(await run("account.disable", unix, { accountId: "bot-2" }, "d-3")).toMatchObject({ ok: true, value: { changed: true } });
  });
});

describe("account operations: the final audit insert fails inside the account transaction", () => {
  type World = Awaited<ReturnType<typeof world>>;
  /**
   * The fault: a TEMP trigger on the owned connection aborts the audit insert
   * of one event, the last statement of the store's account transaction. It is
   * connection-local test data (no production hook) and is dropped before the
   * positive controls; a reopened owner never sees it.
   */
  const arm = (w: World, event: "account.created" | "account.disabled") => w.f.admitted(() => {
    w.f.database.exec(`CREATE TEMP TRIGGER account_audit_fault BEFORE INSERT ON main.controller_audit_events WHEN NEW.event_type='${event}'
      BEGIN SELECT RAISE(ABORT,'fixture audit fault /secret/path'); END;`);
  });
  const disarm = (w: World) => w.f.admitted(() => { w.f.database.exec("DROP TRIGGER temp.account_audit_fault;"); });
  /** Every row an account write could touch, as stored. */
  const snapshot = (w: World) => w.f.admitted(() => {
    const rows = (statement: string) => w.f.database.prepare(statement).all() as Row[];
    return {
      principals: rows("SELECT id,kind,status FROM remote_principals ORDER BY id"),
      credentials: rows("SELECT * FROM principal_credentials ORDER BY id"),
      grants: rows("SELECT * FROM account_grants ORDER BY rowid"),
      mappings: rows("SELECT * FROM authentication_provider_subjects ORDER BY provider_id,subject"),
      sessions: rows(`SELECT * FROM "authentication_ba_session" ORDER BY "id"`),
      evidence: rows("SELECT * FROM authentication_session_evidence ORDER BY session_id"),
      issuance: rows("SELECT * FROM authentication_session_issuance ORDER BY session_id"),
      audits: rows("SELECT * FROM controller_audit_events WHERE event_type LIKE 'account.%' ORDER BY id"),
    };
  });
  /** What a reopened owner must find unchanged (its startup may sweep native session rows past their real-time expiry). */
  const durable = ({ principals, credentials, grants, mappings, audits }: Awaited<ReturnType<typeof snapshot>>) => ({ principals, credentials, grants, mappings, audits });
  /** The fence proved every transaction's end: its witness is confirmed at the live checkpoint. */
  const fenceConfirmed = async (w: World) => {
    const witness = (JSON.parse(readFileSync(join(securityFenceRoot(w.f.store.canonicalDatabasePath), "witness.json"), "utf8")) as { payload: Row }).payload;
    const [checkpoint] = await w.all("SELECT epoch FROM security_checkpoint WHERE singleton=1");
    expect(witness).toMatchObject({ state: "confirmed", epoch: checkpoint.epoch });
  };
  const interrupted = refusal("outcome_unknown", 409, "effect_interrupted", "inspect_first", "unknown");
  const previousUnknown = refusal("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown");

  it("account.create of a human and of an agent: the account insert rolls back with its audit, the key keeps the attempt unknown, a new key creates once", async () => {
    const w = await world();
    const { f, mint, run } = w;
    const ada = await (await w.person("ada", { admin: true })).context();
    const unix = await mint("unix");
    const before = await snapshot(w);
    await arm(w, "account.created");
    const attempts = [["fault-human", ada, "human"], ["fault-agent", unix, "agent"]] as const;
    for (const [key, context, kind] of attempts) {
      const result = await run("account.create", context, { kind }, key);
      expect(result, key).toEqual(interrupted);
      expect(JSON.stringify(result), key).not.toMatch(/fixture|secret/);
    }
    // Past the commit point, yet nothing of either attempt is durable: no account, credential, grant, mapping or audit row.
    expect(await snapshot(w)).toEqual(before);
    expect(await f.records()).toEqual(["fault-agent operator unknown", "fault-human account:ada unknown"]);
    await disarm(w);
    // The same key never runs the effect again, also with the fault removed.
    for (const [key, context, kind] of attempts) expect(await run("account.create", context, { kind }, key), key).toEqual(previousUnknown);
    expect(await snapshot(w)).toEqual(before);
    await fenceConfirmed(w);
    // Positive control: a different key creates each account once, with its one audit row.
    const created: string[] = [];
    for (const [key, context, kind] of [["fresh-human", ada, "human"], ["fresh-agent", unix, "agent"]] as const) {
      const result = await run("account.create", context, { kind }, key);
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      created.push((result.value as { account: { accountId: string } }).account.accountId);
    }
    const after = await snapshot(w);
    expect(after.principals).toEqual([...before.principals, { id: created[0], kind: "human", status: "active" }, { id: created[1], kind: "agent", status: "active" }]
      .sort((a, b) => String(a.id) < String(b.id) ? -1 : 1));
    expect({ ...after, principals: before.principals, audits: before.audits }).toEqual(before);
    expect(after.audits.map(row => [row.event_type, row.actor, JSON.parse(String(row.details_json))])).toEqual([
      ["account.created", "ada", { accountId: created[0], kind: "human", authenticationMethod: "provider_session" }],
      ["account.created", "operator", { accountId: created[1], kind: "agent", authenticationMethod: "local_socket" }],
    ]);
    const records = ["fault-agent operator unknown", "fault-human account:ada unknown", "fresh-agent operator completed", "fresh-human account:ada completed"];
    expect(await f.records()).toEqual(records);
    await fenceConfirmed(w);
    // The next owner admits the file (fence inspection and retention repair) and finds the same state.
    await f.reopen();
    expect(durable(await snapshot(w))).toEqual(durable(after));
    expect(await f.records()).toEqual(records);
    await fenceConfirmed(w);
  });

  it("account.disable of a human and of an agent: status, active tokens, provider sessions and their evidence roll back with the audit; grants and mappings are untouched", async () => {
    const w = await world();
    const { f, mint, run, sql, agentWithTokens } = w;
    const ada = await (await w.person("ada", { admin: true })).context();
    const unix = await mint("unix");
    // An agent with two active tokens and one revoked, and a project role.
    await agentWithTokens("bot", 3);
    await f.grant("bot", "executor", "project-a");
    // A human with a project role, a revoked and an active mapping, three sessions with evidence and issuance; another human's session beside them.
    await sql("INSERT INTO remote_principals(id,kind,status) VALUES('hana','human','active'),('ivo','human','active')");
    await f.grant("hana", "reader", "project-b");
    const deadline = iso(NOW + 3_600_000);
    for (const [subject, principal, revokedAt] of [["sub-old", "hana", iso(NOW - 1000)], ["sub-new", "hana", null], ["sub-ivo", "ivo", null]] as const) {
      await sql(`INSERT INTO "authentication_ba_user"("id","name","email","emailVerified","createdAt","updatedAt") VALUES(?,?,?,1,?,?)`, subject, subject, `${subject}@fixture.invalid`, iso(NOW), iso(NOW));
      await sql("INSERT INTO authentication_provider_subjects(provider_id,subject,principal_id,status,linked_at,revoked_at) VALUES('better-auth',?,?,?,?,?)",
        subject, principal, revokedAt ? "revoked" : "active", iso(NOW - 2000), revokedAt);
    }
    for (const [session, subject] of [["s-1", "sub-old"], ["s-2", "sub-new"], ["s-3", "sub-new"], ["s-4", "sub-ivo"]] as const) {
      await sql(`INSERT INTO "authentication_ba_session"("id","expiresAt","token","createdAt","updatedAt","userId") VALUES(?,?,?,?,?,?)`, session, deadline, `token-${session}`, iso(NOW), iso(NOW), subject);
      await sql("INSERT INTO authentication_session_evidence VALUES(?,'better-auth',?,'password',?,?,1,1,NULL,NULL,?)", session, subject, iso(NOW), deadline, `attempt-${session}`);
      await sql("INSERT INTO authentication_session_issuance(session_id,state,original_deadline) VALUES(?,'may_publish',?)", session, deadline);
    }
    const before = await snapshot(w);
    expect([before.sessions, before.evidence, before.issuance].map(rows => rows.length)).toEqual([4, 4, 4]);
    expect(before.credentials.filter(row => row.principal_id === "bot" && row.status === "active")).toHaveLength(2);
    await arm(w, "account.disabled");
    const attempts = [["fault-hana", ada, "hana"], ["fault-bot", unix, "bot"]] as const;
    for (const [key, context, accountId] of attempts) {
      const result = await run("account.disable", context, { accountId }, key);
      expect(result, key).toEqual(interrupted);
      expect(JSON.stringify(result), key).not.toMatch(/fixture|secret/);
    }
    // Every write of the transaction rolled back: both accounts active, tokens active, sessions, evidence and issuance present, no audit.
    expect(await snapshot(w)).toEqual(before);
    expect(await f.records()).toEqual(["fault-bot operator unknown", "fault-hana account:ada unknown"]);
    await disarm(w);
    for (const [key, context, accountId] of attempts) expect(await run("account.disable", context, { accountId }, key), key).toEqual(previousUnknown);
    expect(await snapshot(w)).toEqual(before);
    await fenceConfirmed(w);
    // Positive control: a different key disables each account once, with its one audit row.
    expect(await run("account.disable", ada, { accountId: "hana" }, "fresh-hana")).toEqual({ ok: true, replayed: false, value: {
      account: { accountId: "hana", kind: "human", status: "disabled" }, changed: true, revokedTokens: 0, reclaimedSessions: 3, sessionsRemaining: false } });
    expect(await run("account.disable", unix, { accountId: "bot" }, "fresh-bot")).toEqual({ ok: true, replayed: false, value: {
      account: { accountId: "bot", kind: "agent", status: "disabled" }, changed: true, revokedTokens: 2, reclaimedSessions: 0, sessionsRemaining: false } });
    const after = await snapshot(w);
    expect(after.principals).toEqual(before.principals.map(row => row.id === "hana" || row.id === "bot" ? { ...row, status: "revoked" } : row));
    expect(after.credentials).toEqual(before.credentials.map(row => row.principal_id === "bot" && row.status === "active" ? { ...row, status: "revoked", revoked_at: iso(NOW) } : row));
    expect(after.grants).toEqual(before.grants);
    expect(after.mappings).toEqual(before.mappings);
    const kept = (rows: Row[], column: string) => rows.filter(row => row[column] === "s-4");
    // Only the other human's session is left; the native cascades removed the disabled human's evidence and issuance.
    expect({ sessions: after.sessions, evidence: after.evidence, issuance: after.issuance })
      .toEqual({ sessions: kept(before.sessions, "id"), evidence: kept(before.evidence, "session_id"), issuance: kept(before.issuance, "session_id") });
    expect(after.audits.map(row => [row.event_type, row.actor, JSON.parse(String(row.details_json))])).toEqual([
      ["account.disabled", "ada", { accountId: "hana", kind: "human", changed: true, revokedTokens: 0, reclaimedSessions: 3, authenticationMethod: "provider_session" }],
      ["account.disabled", "operator", { accountId: "bot", kind: "agent", changed: true, revokedTokens: 2, reclaimedSessions: 0, authenticationMethod: "local_socket" }],
    ]);
    const records = ["fault-bot operator unknown", "fault-hana account:ada unknown", "fresh-bot operator completed", "fresh-hana account:ada completed"];
    expect(await f.records()).toEqual(records);
    await fenceConfirmed(w);
    await f.reopen();
    expect(durable(await snapshot(w))).toEqual(durable(after));
    expect(await f.records()).toEqual(records);
    await fenceConfirmed(w);
  });
});

describe("account operations: stored answers are validated", () => {
  const stub = (base: AccountAdministrationStore, patch: Partial<AccountAdministrationStore>) => createAccountOperations({ store: { ...base, ...patch }, id: randomUUID });

  it("refuses a stored owner row, an unknown kind or status and malformed tokens or grants as internal, never releasing them", async () => {
    const { f, c, mint } = await world();
    const unix = await mint("unix");
    const real = f.store.accountAdministration();
    const human = { id: "legacy", kind: "human", status: "active", enrollment: "absent", tokens: [] };
    const cases: Array<[string, Partial<AccountAdministrationStore>, "list" | "get" | "disable", string]> = [
      ["owner row in a page", { page: () => [{ ...human, kind: "owner" }] }, "list", "invalid_stored_account"],
      ["owner row read", { account: () => ({ ...human, kind: "owner" }) }, "get", "invalid_stored_account"],
      ["owner disable facts", { disableFacts: () => ({ kind: "owner", status: "active", admin: 1, otherActiveAdmin: 0 }) }, "disable", "invalid_stored_account"],
      ["unknown kind", { page: () => [{ ...human, kind: "root" }] }, "list", "invalid_stored_account"],
      ["unknown status", { page: () => [{ ...human, status: "disabled" }] }, "list", "invalid_stored_account"],
      ["unordered page", { page: () => [{ ...human, id: "b" }, { ...human, id: "a" }] }, "list", "invalid_stored_account"],
      ["human with tokens", { account: () => ({ ...human, tokens: [{ id: randomUUID(), label: "x", status: "active", createdAt: iso(NOW), expiresAt: null, revokedAt: null }] }) }, "get", "invalid_stored_account"],
      ["revoked token without time", { account: () => ({ ...human, kind: "agent", tokens: [{ id: randomUUID(), label: "x", status: "revoked", createdAt: iso(NOW), expiresAt: null, revokedAt: null }] }) }, "get", "invalid_stored_account"],
      ["too many tokens", { account: () => ({ ...human, kind: "agent", tokens: Array(ACCOUNT_TOKENS_LIMIT + 2).fill(null) }) }, "get", "invalid_stored_account"],
      ["grant outside the domain", { account: () => human, grants: () => [{ role: "admin", scopeKind: "project", projectId: "p" }] }, "get", "invalid_stored_grant"],
      ["duplicate grant", { account: () => human, grants: () => [{ role: "reader", scopeKind: "project", projectId: "p" }, { role: "reader", scopeKind: "project", projectId: "p" }] }, "get", "invalid_stored_grant"],
      ["thrown read", { page: () => { throw new Error("/secret/path"); } }, "list", "account_read_failed"],
      ["thenable read", { account: () => Promise.resolve(human) as never }, "get", "account_read_failed"],
      ["malformed admin revision", { account: () => human, grants: () => [], adminRevision: () => "A".repeat(32) }, "get", "invalid_stored_grant"],
      ["thrown admin revision", { account: () => human, grants: () => [], adminRevision: () => { throw new Error("/secret/path"); } }, "get", "grants_read_failed"],
      ["thenable admin revision", { account: () => human, grants: () => [], adminRevision: () => Promise.resolve("0") as never }, "get", "grants_read_failed"],
      ["bad disable outcome", { disableFacts: () => ({ kind: "agent", status: "active", admin: 0, otherActiveAdmin: 0 }), disable: () => ({ kind: "human", changed: true, revokedTokens: 0, reclaimedSessions: 0, sessionsRemaining: false }) }, "disable", "invalid_disable_outcome"],
    ];
    for (const [name, patch, kind, reason] of cases) {
      const ops = stub(real, patch);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const operation: Operation<any, any, any> = kind === "list" ? ops.list : kind === "get" ? ops.get : ops.disable;
      const raw = kind === "list" ? {} : { accountId: "legacy" };
      const result = await c.runner.run(operation, unix, raw);
      expect(reasonOf(result), name).toMatchObject({ category: kind === "disable" && reason === "invalid_disable_outcome" ? "outcome_unknown" : "internal", reason });
      expect(JSON.stringify(result), name).not.toMatch(/secret|legacy/);
    }
  });

  it("never counts a write that answers a thenable (or a create that answers anything) as done: an unknown outcome kept by the key", async () => {
    const { f, c, mint, principals, audits, agentWithTokens } = await world();
    const unix = await mint("unix");
    const real = f.store.accountAdministration();
    await agentWithTokens("bot", 1);
    const stored = await principals(), audited = await audits();
    const unknown = refusal("outcome_unknown", 409, "account_write_not_synchronous", "inspect_first", "unknown");
    const settled: string[] = [];
    // A late settlement (a resolution, or a rejection that would otherwise be unhandled) reaches nothing.
    const late = (name: string, value: unknown, reject = false) => () => {
      const pending = reject ? Promise.reject(new Error(`/secret ${name}`)) : Promise.resolve(value);
      void pending.then(() => settled.push(name), () => settled.push(name));
      return pending as never;
    };
    const cases: Array<[string, Partial<AccountAdministrationStore>, "create" | "disable"]> = [
      ["create resolving", { create: late("create resolving", undefined) }, "create"],
      ["create rejecting", { create: late("create rejecting", undefined, true) }, "create"],
      ["create answering a value", { create: () => ({ changes: 1 }) as never }, "create"],
      ["disable resolving to a valid outcome", { disable: late("disable resolving", { kind: "agent", changed: true, revokedTokens: 1, reclaimedSessions: 0, sessionsRemaining: false }) }, "disable"],
      ["disable rejecting", { disable: late("disable rejecting", undefined, true) }, "disable"],
    ];
    for (const [index, [name, patch, kind]] of cases.entries()) {
      const ops = createAccountOperations({ store: { ...real, ...patch }, id: () => `new-${index}` });
      const result = kind === "create"
        ? await c.runner.run(ops.create, unix, { kind: "agent" }, { idempotencyKey: `async-${index}` })
        : await c.runner.run(ops.disable, unix, { accountId: "bot" }, { idempotencyKey: `async-${index}` });
      expect(result, name).toEqual(unknown);
      expect(JSON.stringify(result), name).not.toContain("secret");
      // The retry under the same key never runs the effect again and never reports a success.
      const retry = kind === "create"
        ? await c.runner.run(ops.create, unix, { kind: "agent" }, { idempotencyKey: `async-${index}` })
        : await c.runner.run(ops.disable, unix, { accountId: "bot" }, { idempotencyKey: `async-${index}` });
      expect(reasonOf(retry), name).toMatchObject({ category: "outcome_unknown", reason: "previous_attempt_outcome_unknown" });
    }
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(settled.sort()).toEqual(["create rejecting", "create resolving", "disable rejecting", "disable resolving"]);
    // Nothing was written by the stubs: no account, no disable, no audit; every attempt is kept as unknown.
    expect(await principals()).toEqual(stored);
    expect(await audits()).toEqual(audited);
    expect(await f.records()).toEqual(cases.map((_, index) => `async-${index} operator unknown`));
  });

  it("validates retained results when they are released again", async () => {
    const { f } = await world();
    const ops = createAccountOperations({ store: f.store.accountAdministration(), id: randomUUID });
    const valid = { account: { accountId: "bot", kind: "agent", status: "disabled" }, changed: true, revokedTokens: 0, reclaimedSessions: 0, sessionsRemaining: false };
    expect(ops.disable.project(valid as never, { now: NOW } as never)).toEqual(valid);
    for (const broken of [{ ...valid, extra: 1 }, { ...valid, account: { ...valid.account, kind: "owner" } }, { ...valid, account: { ...valid.account, status: "active" } },
      { ...valid, account: { ...valid.account, secret: "x" } }, { ...valid, reclaimedSessions: ACCOUNT_DISABLE_SESSION_LIMIT + 1 }, { ...valid, changed: "yes" }]) {
      expect(() => ops.disable.project(broken as never, { now: NOW } as never), JSON.stringify(broken)).toThrowError(expect.objectContaining({ category: "internal" }));
    }
    const detail = { accountId: "bot", kind: "agent", status: "active", enrollment: null, tokens: [], tokensTruncated: false,
      roles: { installation: [], projects: [] }, adminRevision: "0" };
    expect(ops.get.project({ account: detail } as never, { now: NOW } as never)).toEqual({ account: detail });
    for (const broken of [{ ...detail, adminRevision: "1" }, { ...detail, adminRevision: undefined }, { ...detail, adminRevision: "A".repeat(32) }]) {
      expect(() => ops.get.project({ account: broken } as never, { now: NOW } as never), JSON.stringify(broken)).toThrowError(expect.objectContaining({ category: "internal" }));
    }
    const { adminRevision: _omitted, ...withoutRevision } = detail;
    void _omitted;
    expect(() => ops.get.project({ account: withoutRevision } as never, { now: NOW } as never)).toThrowError(expect.objectContaining({ category: "internal" }));
    const created = { accountId: "a", kind: "agent", status: "active", enrollment: null, tokens: [], tokensTruncated: false };
    expect(ops.create.project(created as never, { now: NOW } as never)).toEqual({ account: created });
    for (const broken of [{ ...created, status: "disabled" }, { ...created, enrollment: "active" }, { ...created, kind: "human" }, { ...created, roles: [] }]) {
      expect(() => ops.create.project(broken as never, { now: NOW } as never), JSON.stringify(broken)).toThrowError(expect.objectContaining({ category: "internal" }));
    }
  });

  it("refuses ports that are not the account store", () => {
    expect(() => createAccountOperations({ store: {} as AccountAdministrationStore, id: randomUUID })).toThrow(TypeError);
    expect(() => createAccountOperations({ store: null as unknown as AccountAdministrationStore, id: randomUUID })).toThrow(TypeError);
  });
});

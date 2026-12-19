import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { AUTHENTICATION_COORDINATION_STEP, AuthenticationQueries } from "./authentication-queries";
import { SqliteStateStore } from "./index";
import {
  ANONYMOUS_INSTALLATION_CREDENTIAL_ID, COORDINATION_SESSION_CAPACITY, COORDINATION_SESSION_LIMITS, PROVIDER_SESSION_ID_LIMIT,
} from "./coordination-session-migration";
import {
  COORDINATION_FIRST_USE_MS, COORDINATION_IDLE_MS, COORDINATION_LIFETIME_MS, COORDINATION_LIMITS, COORDINATION_RECEIPT_MS,
  COORDINATION_SESSION_VERSION, COORDINATION_SWEEP_LIMIT, CoordinationSessionQueries, type CoordinationPolicy, type CoordinationRow,
} from "./coordination-session-queries";

/**
 * D1c-1 storage: the coordination session rows of step 59 over fresh
 * databases at the supported schema, on a connection with the no-op fence
 * observer so covered writes pass through every trigger. One manual clock
 * (integer milliseconds) per test; synthetic IDs, verifiers and accounts only.
 */
const T0 = 1_900_000_000_000;
const hex = () => randomBytes(32).toString("hex");
/** The installation token verifier's credential ID: a canonical UUID. */
const TOKEN_ID = "00000000-0000-4000-8000-000000000001";
/** An agent token verifier's credential ID: 36 characters of lower-case hex and '-'. */
const agentToken = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const rawInsert = (database: Database.Database) => database.prepare(`INSERT INTO coordination_sessions(id,generation,verifier,installation_id,mode,policy_generation,
  listener,actor_kind,account_id,path,credential_id,credential_generation,created_at,first_used_at,last_activity_at,expires_at,closed_at,retain_until)
  VALUES(?,1,?,?,'token',?,'mcp','installation',NULL,'installation_token','${TOKEN_ID}',0,?,NULL,NULL,?,NULL,NULL)`);
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
const temporaryPath = () => {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-coordination-"));
  directories.push(directory);
  return join(directory, "state.sqlite3");
};
const fresh = (filename = ":memory:") => {
  const database = unmanagedFixtureDatabase(filename);
  initializeSchema(database, undefined, candidate => { inspectSchema(candidate, SUPPORTED_SCHEMA_VERSION); });
  database.pragma("foreign_keys = ON");
  return database;
};
const conflict = (code: string) => expect.objectContaining({ name: "CoordinationSessionConflict", code });
const rows = (database: Database.Database) =>
  (database.prepare("SELECT id FROM coordination_sessions ORDER BY id").all() as Array<{ id: string }>).map(row => row.id);

/** A fresh installation-token MCP row created at `at`, with overrides. */
const base = (policy: CoordinationPolicy, at = T0, over: Partial<CoordinationRow> = {}): CoordinationRow => ({
  id: randomUUID(), generation: 1, verifier: hex(), installationId: policy.installationId, mode: "token", policyGeneration: policy.policyGeneration,
  listener: "mcp", actorKind: "installation", accountId: null, path: "installation_token", credentialId: TOKEN_ID, credentialGeneration: 0,
  createdAt: at, firstUsedAt: null, lastActivityAt: null, expiresAt: at + COORDINATION_FIRST_USE_MS, closedAt: null, retainUntil: null, ...over,
});
const operatorRow = (policy: CoordinationPolicy, at = T0, over: Partial<CoordinationRow> = {}) => base(policy, at,
  { listener: "unix", actorKind: "operator", path: "operator_unix", credentialId: null, credentialGeneration: null, ...over });
const agentRow = (policy: CoordinationPolicy, account: string, credential: number, at = T0, over: Partial<CoordinationRow> = {}) => base(policy, at,
  { mode: "better-auth", actorKind: "agent", accountId: account, path: "agent_token", credentialId: agentToken(credential), credentialGeneration: 1, ...over });
const anonymousRow = (policy: CoordinationPolicy, at = T0, over: Partial<CoordinationRow> = {}) => base(policy, at,
  { mode: "open", path: "anonymous_installation", credentialId: ANONYMOUS_INSTALLATION_CREDENTIAL_ID, ...over });
const humanRow = (policy: CoordinationPolicy, account: string, at = T0, over: Partial<CoordinationRow> = {}) => base(policy, at,
  { mode: "better-auth", listener: "api", actorKind: "human", accountId: account, path: "provider_session", credentialId: `session-${account}`, credentialGeneration: 1, ...over });

function world(filename?: string) {
  const database = fresh(filename);
  const sessions = new CoordinationSessionQueries(database);
  const policy = sessions.policy();
  const open = (row: CoordinationRow, at = row.createdAt) => { sessions.create(row, at); return sessions.read(row.id)!; };
  return { database, sessions, policy, open };
}

describe("coordination session storage: schema and policy", () => {
  it("is step 59 of the supported schema, with the row's fields as snake_case columns and no foreign key either way", () => {
    const { database } = world();
    try {
      expect(COORDINATION_SESSION_VERSION).toBe(AUTHENTICATION_COORDINATION_STEP);
      expect(COORDINATION_SESSION_VERSION).toBeLessThanOrEqual(SUPPORTED_SCHEMA_VERSION);
      expect(COORDINATION_SWEEP_LIMIT).toBe(COORDINATION_LIMITS.physical);
      expect(COORDINATION_LIMITS.physical).toBe(COORDINATION_SESSION_CAPACITY);
      expect({ firstUse: COORDINATION_FIRST_USE_MS, lifetime: COORDINATION_LIFETIME_MS, closeRetention: COORDINATION_RECEIPT_MS }).toEqual(COORDINATION_SESSION_LIMITS);
      expect(PROVIDER_SESSION_ID_LIMIT).toBe(512);
      const columns = (database.pragma("table_info(coordination_sessions)") as Array<{ name: string }>).map(column => column.name).sort();
      const fields: Array<keyof CoordinationRow> = Object.keys(base({ installationId: hex(), policyGeneration: 0 })) as Array<keyof CoordinationRow>;
      expect(columns).toEqual(fields.map(field => field.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)).sort());
      expect(database.pragma("foreign_key_list(coordination_sessions)")).toEqual([]);
      const tables = (database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(table => table.name);
      for (const table of tables) {
        const references = (database.pragma(`foreign_key_list("${table}")`) as Array<{ table: string }>).map(key => key.table);
        expect(references, table).not.toContain("coordination_sessions");
      }
    } finally { database.close(); }
  });

  it("binds rows to the checkpoint installation and the stored policy generation, and fails closed on a corrupted policy", () => {
    const { database, sessions, policy } = world();
    try {
      const { installation } = database.prepare("SELECT installation FROM security_checkpoint").get() as { installation: string };
      expect(policy).toEqual({ installationId: installation, policyGeneration: new AuthenticationQueries(database).getAuthenticationPolicy().generation });
      database.prepare("UPDATE controller_settings SET value_json='{}' WHERE key='authentication'").run();
      expect(() => sessions.policy()).toThrow();
      expect(() => sessions.create(base(policy), T0)).toThrow();
      expect(() => sessions.activate("token")).toThrow();
      expect(rows(database)).toEqual([]);
    } finally { database.close(); }
  });

  it("reads fresh copies, answers null for an unknown or non-canonical ID, and refuses a malformed stored row", () => {
    const { database, sessions, policy, open } = world();
    try {
      const created = open(base(policy));
      const first = sessions.read(created.id)!, second = sessions.read(created.id)!;
      expect(first).toEqual(created);
      expect(first).not.toBe(second);
      first.expiresAt = 0;
      expect(sessions.read(created.id)).toEqual(created);
      expect(sessions.read(randomUUID())).toBeNull();
      expect(sessions.read(created.id.toUpperCase())).toBeNull();
      expect(sessions.read("not-a-uuid")).toBeNull();
      expect(() => sessions.read(42 as unknown as string)).toThrow(TypeError);
      // A stored row the store would never write: a used row without its activity, past the table's CHECK.
      database.pragma("ignore_check_constraints = ON");
      database.prepare("UPDATE coordination_sessions SET first_used_at=? WHERE id=?").run(T0, created.id);
      database.pragma("ignore_check_constraints = OFF");
      expect(() => sessions.read(created.id)).toThrow("Malformed stored coordination session.");
    } finally { database.close(); }
  });
});

describe("coordination session storage: creation", () => {
  it("refuses a row that is not fresh at now, malformed, or incoherent, before any write", () => {
    const { database, sessions, policy } = world();
    try {
      const bad: Array<Partial<CoordinationRow>> = [
        { id: "ABCDEF00-0000-4000-8000-000000000000" }, { id: "x" }, { generation: 0 }, { generation: 1.5 }, { verifier: "ab" },
        { verifier: hex().toUpperCase() }, { installationId: "00" }, { mode: "legacy" }, { policyGeneration: -1 }, { listener: "worker" },
        { actorKind: "human" }, { path: "owner_session" }, { accountId: "account-1" }, { credentialId: null }, { credentialGeneration: null },
        { credentialId: "" }, { createdAt: T0 - 1, expiresAt: T0 - 1 + COORDINATION_FIRST_USE_MS }, { expiresAt: T0 + COORDINATION_IDLE_MS },
        { firstUsedAt: T0, lastActivityAt: T0, expiresAt: T0 + COORDINATION_IDLE_MS }, { closedAt: T0, retainUntil: T0 + COORDINATION_RECEIPT_MS },
        { path: "anonymous_installation" }, { listener: "unix", path: "operator_unix", actorKind: "operator", credentialId: TOKEN_ID },
        { mode: "token", actorKind: "human", accountId: "h", path: "provider_session" }, { createdAt: Number.MAX_SAFE_INTEGER },
        // Installation tokens: token mode only, API or MCP, a canonical UUID credential.
        { mode: "open" }, { mode: "better-auth" }, { listener: "unix" }, { credentialId: "token-1" }, { credentialId: TOKEN_ID.replace(/^0/, "A") }, { credentialId: TOKEN_ID.replace(/-/g, "") },
      ];
      for (const over of bad) expect(() => sessions.create(base(policy, T0, over), T0), JSON.stringify(over)).toThrow(TypeError);
      const incoherent: CoordinationRow[] = [
        // The unix listener if and only if the operator; the operator in every mode, without account or credential.
        operatorRow(policy, T0, { listener: "api" }), operatorRow(policy, T0, { listener: "mcp" }), operatorRow(policy, T0, { accountId: "operator" }),
        operatorRow(policy, T0, { credentialGeneration: 0 }),
        // Anonymous: open mode only, the fixed credential ID.
        anonymousRow(policy, T0, { mode: "token" }), anonymousRow(policy, T0, { credentialId: TOKEN_ID }), anonymousRow(policy, T0, { listener: "unix" }),
        // Agents: better-auth only, API or MCP, an account, 36 hex or '-' characters.
        agentRow(policy, "agent-1", 1, T0, { mode: "token" }), agentRow(policy, "agent-1", 1, T0, { listener: "unix" }),
        agentRow(policy, "agent-1", 1, T0, { accountId: null }), agentRow(policy, "agent-1", 1, T0, { credentialId: "agent-token-1" }),
        agentRow(policy, "agent-1", 1, T0, { credentialId: `${agentToken(1)}0` }), agentRow(policy, "agent-1", 1, T0, { credentialId: agentToken(1).toUpperCase().replace(/0/g, "A") }),
        agentRow(policy, "-agent", 1), agentRow(policy, "a".repeat(161), 1), agentRow(policy, "agent 1", 1),
        // Humans: better-auth only, API only, a provider session ID of 1 to 512 UTF-16 code units without NUL.
        humanRow(policy, "human-1", T0, { mode: "open" }), humanRow(policy, "human-1", T0, { listener: "mcp" }), humanRow(policy, "human-1", T0, { listener: "unix" }),
        humanRow(policy, "human-1", T0, { credentialId: "" }), humanRow(policy, "human-1", T0, { credentialId: "x".repeat(PROVIDER_SESSION_ID_LIMIT + 1) }),
        humanRow(policy, "human-1", T0, { credentialId: "a\0b" }), humanRow(policy, "human-1", T0, { credentialId: "a\uD800b" }),
        humanRow(policy, "human-1", T0, { credentialGeneration: null }),
      ];
      for (const row of incoherent) expect(() => sessions.create(row, T0), JSON.stringify(row)).toThrow(TypeError);
      expect(() => sessions.create(null as unknown as CoordinationRow, T0)).toThrow(TypeError);
      expect(() => sessions.create(base(policy), T0 + 1)).toThrow(TypeError);
      expect(() => sessions.create(base(policy), -1)).toThrow(TypeError);
      expect(rows(database)).toEqual([]);
    } finally { database.close(); }
  });

  it("refuses another installation, another policy generation and a duplicate ID inside its transaction", () => {
    const { database, sessions, policy, open } = world();
    try {
      expect(() => sessions.create(base(policy, T0, { installationId: hex() }), T0)).toThrow(conflict("policy_mismatch"));
      expect(() => sessions.create(base(policy, T0, { policyGeneration: policy.policyGeneration + 1 }), T0)).toThrow(conflict("policy_mismatch"));
      const created = open(base(policy));
      expect(() => sessions.create({ ...base(policy), id: created.id }, T0)).toThrow(conflict("duplicate"));
      expect(rows(database)).toEqual([created.id]);
      // Every accepted path, mode and listener stores and reads back as given.
      for (const row of [
        base(policy, T0, { listener: "api" }), operatorRow(policy), operatorRow(policy, T0, { mode: "open" }), operatorRow(policy, T0, { mode: "better-auth" }),
        humanRow(policy, "human-1"), agentRow(policy, "agent-1", 1), agentRow(policy, "agent.1:x_Y-2", 2, T0, { listener: "api" }),
        anonymousRow(policy), anonymousRow(policy, T0, { listener: "api" }),
      ]) expect(open(row)).toEqual(row);
    } finally { database.close(); }
  });

  it("refuses every write inside an open transaction and leaves storage unchanged", () => {
    const { database, sessions, policy, open } = world();
    try {
      const created = open(base(policy));
      const inside = (write: () => unknown) => database.transaction(write)();
      expect(() => inside(() => sessions.create(base(policy), T0))).toThrow("outside a transaction");
      expect(() => inside(() => sessions.use(created, T0))).toThrow("outside a transaction");
      expect(() => inside(() => sessions.renew(created, T0))).toThrow("outside a transaction");
      expect(() => inside(() => sessions.close(created, T0))).toThrow("outside a transaction");
      expect(() => inside(() => sessions.activate("better-auth"))).toThrow("outside a transaction");
      expect(() => inside(() => sessions.sweep(T0 + COORDINATION_LIFETIME_MS))).toThrow("outside a transaction");
      expect(rows(database)).toEqual([created.id]);
      expect(sessions.read(created.id)).toEqual(created);
    } finally { database.close(); }
  });
});

describe("coordination session storage: deadlines", () => {
  it("expires an unused session exactly at its first-use deadline; renewal alone neither uses it nor moves it", () => {
    const { database, sessions, policy, open } = world();
    try {
      const created = open(base(policy));
      const renewed = sessions.renew(created, T0 + 60_000);
      expect(renewed).toEqual(created);
      expect(renewed).not.toBe(created);
      expect(sessions.renew(renewed, T0 + COORDINATION_FIRST_USE_MS - 1)).toEqual(created);
      expect(() => sessions.use(created, T0 + COORDINATION_FIRST_USE_MS)).toThrow(conflict("not_live"));
      expect(() => sessions.renew(created, T0 + COORDINATION_FIRST_USE_MS)).toThrow(conflict("not_live"));
      expect(() => sessions.close(created, T0 + COORDINATION_FIRST_USE_MS)).toThrow(conflict("not_live"));
      expect(sessions.read(created.id)).toEqual(created);
    } finally { database.close(); }
  });

  it("records the first use, then extends on use and renewal to the idle deadline, never past the lifetime", () => {
    const { database, sessions, policy, open } = world();
    try {
      const created = open(base(policy));
      const first = T0 + COORDINATION_FIRST_USE_MS - 1;
      const used = sessions.use(created, first);
      expect(used).toEqual({ ...created, firstUsedAt: first, lastActivityAt: first, expiresAt: first + COORDINATION_IDLE_MS });
      const again = sessions.use(used, first + 1000);
      expect(again).toEqual({ ...used, lastActivityAt: first + 1000, expiresAt: first + 1000 + COORDINATION_IDLE_MS });
      const renewed = sessions.renew(again, first + 5000);
      expect(renewed).toEqual({ ...again, expiresAt: first + 5000 + COORDINATION_IDLE_MS });
      // Idle expiry is exact: the last instant is live, the deadline is not.
      expect(() => sessions.use(renewed, renewed.expiresAt)).toThrow(conflict("not_live"));
      let current = sessions.use(renewed, renewed.expiresAt - 1);
      const absolute = T0 + COORDINATION_LIFETIME_MS;
      while (current.expiresAt < absolute) current = sessions.renew(current, current.expiresAt - 1);
      expect(current.expiresAt).toBe(absolute);
      expect(current.lastActivityAt).toBe(renewed.expiresAt - 1);
      current = sessions.use(current, absolute - 1);
      expect(current).toMatchObject({ lastActivityAt: absolute - 1, expiresAt: absolute, firstUsedAt: first });
      expect(() => sessions.renew(current, absolute)).toThrow(conflict("not_live"));
      expect(() => sessions.use(current, absolute + 1)).toThrow(conflict("not_live"));
    } finally { database.close(); }
  });

  it("refuses a stale or altered row and a clock reversal without writing", () => {
    const { database, sessions, policy, open } = world();
    try {
      const created = open(base(policy));
      const used = sessions.use(created, T0 + 10);
      for (const write of [sessions.use, sessions.renew, sessions.close]) {
        expect(() => write.call(sessions, created, T0 + 20)).toThrow(conflict("stale_row"));
        expect(() => write.call(sessions, { ...used, verifier: hex() }, T0 + 20)).toThrow(conflict("stale_row"));
        expect(() => write.call(sessions, { ...used, generation: 2 }, T0 + 20)).toThrow(conflict("stale_row"));
        expect(() => write.call(sessions, { ...used, id: randomUUID() }, T0 + 20)).toThrow(conflict("stale_row"));
        expect(() => write.call(sessions, used, T0 + 9)).toThrow(conflict("clock_reversal"));
      }
      expect(sessions.read(created.id)).toEqual(used);
    } finally { database.close(); }
  });
});

describe("coordination session storage: close and receipts", () => {
  it("closes once, keeps the terminal receipt for its retention, and never revives a closed session", () => {
    const { database, sessions, policy, open } = world();
    try {
      const used = sessions.use(open(base(policy)), T0 + 10);
      const closed = sessions.close(used, T0 + 20);
      expect(closed).toEqual({ ...used, closedAt: T0 + 20, retainUntil: T0 + 20 + COORDINATION_RECEIPT_MS });
      expect(sessions.close(closed, T0 + 30)).toEqual(closed);
      expect(sessions.close(closed, closed.retainUntil! - 1)).toEqual(closed);
      expect(() => sessions.close(closed, closed.retainUntil!)).toThrow(conflict("receipt_expired"));
      expect(() => sessions.close(closed, T0 + 19)).toThrow(conflict("clock_reversal"));
      expect(() => sessions.close(used, T0 + 30)).toThrow(conflict("stale_row"));
      expect(() => sessions.use(closed, T0 + 30)).toThrow(conflict("not_live"));
      expect(() => sessions.renew(closed, T0 + 30)).toThrow(conflict("not_live"));
      expect(sessions.counts(T0 + 30)).toEqual({ mcp: 0, other: 0 });
      expect(sessions.sweep(closed.retainUntil! - 1)).toBe(0);
      expect(sessions.read(closed.id)).toEqual(closed);
      expect(sessions.sweep(closed.retainUntil!)).toBe(1);
      expect(sessions.read(closed.id)).toBeNull();
      expect(() => sessions.close(closed, closed.retainUntil!)).toThrow(conflict("stale_row"));
    } finally { database.close(); }
  });

  it("closes an unused session, and refuses closing an expired one", () => {
    const { database, sessions, policy, open } = world();
    try {
      const unused = open(base(policy));
      expect(sessions.close(unused, T0 + 1)).toMatchObject({ firstUsedAt: null, closedAt: T0 + 1, expiresAt: unused.expiresAt });
      const expired = open(base(policy));
      expect(() => sessions.close(expired, expired.expiresAt)).toThrow(conflict("not_live"));
      expect(sessions.read(expired.id)).toEqual(expired);
    } finally { database.close(); }
  });
});

describe("coordination session storage: capacity", () => {
  it("bounds live MCP sessions per credential, per stable owner and globally, separately from API and unix sessions", () => {
    const { database, sessions, policy, open } = world();
    try {
      for (let index = 0; index < COORDINATION_LIMITS.mcpCredential; index += 1) open(base(policy));
      const extra = base(policy);
      expect(sessions.capacity(extra, T0)).toBe(false);
      expect(() => sessions.create(extra, T0)).toThrow(conflict("capacity"));
      // The same installation owner with another credential path is still the same owner.
      expect(sessions.capacity(anonymousRow(policy), T0)).toBe(false);
      // An account owns its own budget across its credentials.
      for (let index = 0; index < COORDINATION_LIMITS.mcpOwner / 2; index += 1) open(agentRow(policy, "agent-a", 1));
      for (let index = 0; index < COORDINATION_LIMITS.mcpOwner / 2; index += 1) open(agentRow(policy, "agent-a", 2));
      expect(sessions.capacity(agentRow(policy, "agent-a", 3), T0)).toBe(false);
      expect(sessions.counts(T0)).toEqual({ mcp: COORDINATION_LIMITS.mcpGlobal, other: 0 });
      expect(() => sessions.create(agentRow(policy, "agent-b", 4), T0)).toThrow(conflict("capacity"));
      // The other budget is independent.
      const operator = open(operatorRow(policy));
      expect(sessions.counts(T0)).toEqual({ mcp: COORDINATION_LIMITS.mcpGlobal, other: 1 });
      // Closing one frees exactly one global slot.
      const someone = rows(database).find(id => sessions.read(id)!.accountId === "agent-a")!;
      sessions.close(sessions.read(someone)!, T0 + 1);
      expect(sessions.capacity(agentRow(policy, "agent-b", 4, T0 + 1), T0 + 1)).toBe(true);
      open(agentRow(policy, "agent-b", 4, T0 + 1));
      expect(sessions.capacity(agentRow(policy, "agent-c", 5, T0 + 1), T0 + 1)).toBe(false);
      expect(sessions.read(operator.id)).toEqual(operator);
    } finally { database.close(); }
  });

  it("bounds live API and unix sessions per account, operator and installation and globally", () => {
    const { database, sessions, policy, open } = world();
    try {
      for (let index = 0; index < COORDINATION_LIMITS.otherOwner; index += 1) open(operatorRow(policy));
      expect(() => sessions.create(operatorRow(policy), T0)).toThrow(conflict("capacity"));
      for (let index = 0; index < COORDINATION_LIMITS.otherOwner; index += 1) open(base(policy, T0, { listener: "api" }));
      expect(() => sessions.create(base(policy, T0, { listener: "api" }), T0)).toThrow(conflict("capacity"));
      for (let index = 0; index < COORDINATION_LIMITS.otherOwner; index += 1) open(humanRow(policy, "human-1"));
      expect(() => sessions.create(humanRow(policy, "human-1"), T0)).toThrow(conflict("capacity"));
      for (let index = 0; index < COORDINATION_LIMITS.otherOwner; index += 1) open(humanRow(policy, "human-2"));
      expect(sessions.counts(T0)).toEqual({ mcp: 0, other: COORDINATION_LIMITS.otherGlobal });
      expect(() => sessions.create(humanRow(policy, "human-3"), T0)).toThrow(conflict("capacity"));
      expect(sessions.capacity(base(policy), T0)).toBe(true);
      open(base(policy));
      // Expiry frees capacity at the deadline, before any sweep.
      expect(sessions.capacity(humanRow(policy, "human-3", T0 + COORDINATION_FIRST_USE_MS), T0 + COORDINATION_FIRST_USE_MS)).toBe(true);
      expect(sessions.counts(T0 + COORDINATION_FIRST_USE_MS)).toEqual({ mcp: 0, other: 0 });
    } finally { database.close(); }
  });

  it("counts every unswept row, receipts included, against the physical bound; churn reclaims only sweepable rows", () => {
    const { database, sessions, policy, open } = world();
    try {
      for (let index = 0; index < COORDINATION_LIMITS.physical; index += 1) sessions.close(open(humanRow(policy, `human-${index % 4}`)), T0);
      expect(sessions.counts(T0)).toEqual({ mcp: 0, other: 0 });
      expect(sessions.capacity(humanRow(policy, "human-x"), T0)).toBe(false);
      expect(() => sessions.create(humanRow(policy, "human-x"), T0)).toThrow(conflict("capacity"));
      const later = T0 + COORDINATION_RECEIPT_MS - 1;
      expect(sessions.capacity(humanRow(policy, "human-x", later), later)).toBe(false);
      // At the receipts' end every row is sweepable: creation removes them and stores the new row.
      const end = T0 + COORDINATION_RECEIPT_MS;
      const successor = open(humanRow(policy, "human-x", end));
      expect(rows(database)).toEqual([successor.id]);
      // Churn: repeated open and close never exceeds the bound and keeps unexpired receipts.
      let at = end;
      for (let round = 0; round < 3 * COORDINATION_LIMITS.physical; round += 1) {
        at += 1000;
        sessions.close(open(humanRow(policy, "human-y", at)), at);
        const stored = database.prepare("SELECT count(*) AS n FROM coordination_sessions").get() as { n: number };
        expect(stored.n).toBeLessThanOrEqual(COORDINATION_LIMITS.physical);
      }
      const receipts = database.prepare("SELECT count(*) AS n FROM coordination_sessions WHERE closed_at IS NOT NULL AND retain_until > ?").get(at) as { n: number };
      expect(receipts.n).toBe(COORDINATION_RECEIPT_MS / 1000);
      // The successor was never used and expired long ago; every churned session is closed.
      expect(sessions.counts(at)).toEqual({ mcp: 0, other: 0 });
    } finally { database.close(); }
  });

  it("sweeps a bounded number of expired rows and elapsed receipts and keeps live rows and unexpired receipts", () => {
    const { database, sessions, policy, open } = world();
    try {
      const at = T0 + COORDINATION_LIFETIME_MS;
      const liveRow = open(base(policy, at));
      const receipt = sessions.close(open(base(policy, at)), at + 1);
      // More expired rows than one sweep deletes, written past the store (its creation would sweep them).
      const insert = rawInsert(database), extra = 88;
      for (let index = 0; index < COORDINATION_SWEEP_LIMIT + extra; index += 1) {
        insert.run(randomUUID(), hex(), policy.installationId, policy.policyGeneration, T0, T0 + COORDINATION_FIRST_USE_MS);
      }
      expect(sessions.sweep(at + 1)).toBe(COORDINATION_SWEEP_LIMIT);
      expect(sessions.sweep(at + 1)).toBe(extra);
      expect(sessions.sweep(at + 1)).toBe(0);
      expect(rows(database)).toEqual([liveRow.id, receipt.id].sort());
      expect(sessions.sweep(liveRow.expiresAt)).toBe(1);
      expect(rows(database)).toEqual([receipt.id]);
      expect(sessions.close(receipt, receipt.retainUntil! - 1)).toEqual(receipt);
      expect(sessions.sweep(receipt.retainUntil!)).toBe(1);
      expect(rows(database)).toEqual([]);
    } finally { database.close(); }
  });

  it("reconstructs live counts and deadlines after a restart, without new deadlines", () => {
    const path = temporaryPath();
    const first = world(path);
    const live = first.open(base(first.policy));
    const used = first.sessions.use(first.open(operatorRow(first.policy)), T0 + 5);
    const closed = first.sessions.close(first.open(humanRow(first.policy, "human-1")), T0 + 6);
    expect(first.sessions.counts(T0 + 6)).toEqual({ mcp: 1, other: 1 });
    first.database.close();
    const database = unmanagedFixtureDatabase(path);
    try {
      const sessions = new CoordinationSessionQueries(database);
      expect(sessions.counts(T0 + 6)).toEqual({ mcp: 1, other: 1 });
      expect(sessions.read(live.id)).toEqual(live);
      expect(sessions.read(used.id)).toEqual(used);
      expect(sessions.read(closed.id)).toEqual(closed);
      expect(sessions.close(closed, T0 + 7)).toEqual(closed);
      expect(sessions.counts(live.expiresAt)).toEqual({ mcp: 0, other: 1 });
      expect(() => sessions.use(live, live.expiresAt)).toThrow(conflict("not_live"));
    } finally { database.close(); }
  });
});

describe("coordination session storage: invalidation", () => {
  it("keeps rows of the same activated mode and policy, deletes another mode's for good (A→B→A), and everything for legacy", () => {
    const { database, sessions, policy, open } = world();
    try {
      const token = open(base(policy)), operator = open(operatorRow(policy));
      const better = open(humanRow(policy, "human-1"));
      sessions.activate("token");
      expect(rows(database)).toEqual([token.id, operator.id].sort());
      expect(sessions.read(better.id)).toBeNull();
      sessions.activate("token");
      expect(sessions.read(token.id)).toEqual(token);
      sessions.activate("better-auth");
      expect(rows(database)).toEqual([]);
      sessions.activate("token");
      expect(sessions.read(token.id)).toBeNull();
      expect(sessions.read(operator.id)).toBeNull();
      open(operatorRow(policy, T0 + 1));
      sessions.activate("legacy");
      expect(rows(database)).toEqual([]);
      expect(() => sessions.activate("pending")).toThrow(TypeError);
    } finally { database.close(); }
  });

  it("deletes rows of another installation or policy generation at activation", () => {
    const { database, sessions, policy, open } = world();
    try {
      const kept = open(base(policy));
      const insert = rawInsert(database);
      insert.run(randomUUID(), hex(), hex(), policy.policyGeneration, T0, T0 + COORDINATION_FIRST_USE_MS);
      insert.run(randomUUID(), hex(), policy.installationId, policy.policyGeneration + 7, T0, T0 + COORDINATION_FIRST_USE_MS);
      sessions.activate("token");
      expect(rows(database)).toEqual([kept.id]);
    } finally { database.close(); }
  });

  it("ignores a pending mode selection and deletes every session in the policy save that changes the generation", () => {
    const { database, sessions, policy, open } = world();
    try {
      const authentication = new AuthenticationQueries(database);
      const stored = authentication.getAuthenticationPolicy();
      const token = open(base(policy)), operator = open(operatorRow(policy));
      authentication.saveAuthenticationPolicy({ ...stored, mode: "better-auth" }, "authentication.mode_selected", "operator");
      expect(sessions.read(token.id)).toEqual(token);
      expect(sessions.read(operator.id)).toEqual(operator);
      expect(sessions.policy()).toEqual(policy);
      authentication.saveAuthenticationPolicy({ ...stored, generation: stored.generation + 1 }, "authentication.token_rotated", "operator");
      expect(rows(database)).toEqual([]);
      const next = sessions.policy();
      expect(next).toEqual({ ...policy, policyGeneration: policy.policyGeneration + 1 });
      expect(() => sessions.create(base(policy, T0 + 1), T0 + 1)).toThrow(conflict("policy_mismatch"));
      const current = open(base(next, T0 + 1));
      expect(() => sessions.use(token, T0 + 2)).toThrow(conflict("stale_row"));
      // A generation change written past the policy save (as the quarantine's) leaves rows that every write refuses.
      const { value_json } = database.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").get() as { value_json: string };
      database.prepare("UPDATE controller_settings SET value_json=? WHERE key='authentication'")
        .run(JSON.stringify({ ...JSON.parse(value_json) as object, generation: next.policyGeneration + 1 }));
      for (const write of [sessions.use, sessions.renew, sessions.close]) expect(() => write.call(sessions, current, T0 + 2)).toThrow(conflict("policy_mismatch"));
      expect(() => sessions.create(base(next, T0 + 2), T0 + 2)).toThrow(conflict("policy_mismatch"));
      expect(sessions.read(current.id)).toEqual(current);
      sessions.activate("token");
      expect(rows(database)).toEqual([]);
    } finally { database.close(); }
  });

  it("writes and deletes sessions without changing any claim, job, audit or other row (the fence checkpoint aside)", () => {
    const { database, sessions, policy, open } = world();
    try {
      const tables = (database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('coordination_sessions','security_checkpoint') ORDER BY name").all() as Array<{ name: string }>)
        .map(table => table.name);
      const snapshot = () => Object.fromEntries(tables.map(table => [table, database.prepare(`SELECT * FROM "${table}"`).all()]));
      const before = snapshot();
      const used = sessions.use(open(base(policy)), T0 + 1);
      sessions.renew(used, T0 + 2);
      sessions.close(sessions.read(used.id)!, T0 + 3);
      open(operatorRow(policy, T0 + 4));
      sessions.sweep(T0 + COORDINATION_LIFETIME_MS);
      sessions.activate("legacy");
      expect(snapshot()).toEqual(before);
    } finally { database.close(); }
  });
});

describe("coordination session storage: the store port", () => {
  it("exposes exactly the port's methods on the owned core connection", () => {
    const store = new SqliteStateStore(temporaryPath());
    try {
      const port = store.coordinationSessions();
      expect(Object.keys(port).sort()).toEqual(["activate", "capacity", "close", "counts", "create", "policy", "read", "renew", "sweep", "use"]);
      const policy = port.policy();
      const row = base(policy);
      expect(port.capacity(row, T0)).toBe(true);
      port.create(row, T0);
      expect(port.read(row.id)).toEqual(row);
      expect(port.counts(T0)).toEqual({ mcp: 1, other: 0 });
      expect(port.close(row, T0 + 1)).toMatchObject({ closedAt: T0 + 1 });
      expect(port.sweep(T0 + 1 + COORDINATION_RECEIPT_MS)).toBe(1);
    } finally { store.close(); }
  });
});

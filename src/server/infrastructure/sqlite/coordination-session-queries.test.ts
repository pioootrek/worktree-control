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
  COORDINATION_FIRST_USE_MS, COORDINATION_IDLE_MS, COORDINATION_INVENTORY_LIMIT, COORDINATION_LIFETIME_MS, COORDINATION_LIMITS, COORDINATION_RECEIPT_MS,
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
const migrated = (filename: string) => {
  const database = unmanagedFixtureDatabase(filename);
  initializeSchema(database, undefined, candidate => { inspectSchema(candidate, SUPPORTED_SCHEMA_VERSION); });
  return database;
};
/** The serialized image of a fresh database, built once: the in-memory cases start from a copy instead of migrating again. */
let image: Buffer | undefined;
const freshImage = () => {
  if (!image) {
    const built = migrated(":memory:");
    try { image = built.serialize(); } finally { built.close(); }
  }
  return image;
};
const fresh = (filename?: string) => {
  const database = filename === undefined ? unmanagedFixtureDatabase(freshImage()) : migrated(filename);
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
      // An expired row the refused activation must not sweep: its transaction rolls back whole.
      const expired = randomUUID();
      rawInsert(database).run(expired, hex(), policy.installationId, policy.policyGeneration, T0, T0 + COORDINATION_FIRST_USE_MS);
      database.prepare("UPDATE controller_settings SET value_json='{}' WHERE key='authentication'").run();
      expect(() => sessions.policy()).toThrow();
      expect(() => sessions.create(base(policy, T0 + COORDINATION_LIFETIME_MS), T0 + COORDINATION_LIFETIME_MS)).toThrow();
      expect(() => sessions.activate("token", T0 + COORDINATION_LIFETIME_MS)).toThrow();
      expect(rows(database)).toEqual([expired]);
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
      expect(() => inside(() => sessions.expire(created, created.expiresAt))).toThrow("outside a transaction");
      expect(() => inside(() => sessions.activate("better-auth", T0 + COORDINATION_LIFETIME_MS))).toThrow("outside a transaction");
      expect(() => inside(() => sessions.sweep(T0 + COORDINATION_LIFETIME_MS))).toThrow("outside a transaction");
      expect(() => inside(() => sessions.invalidate([created]))).toThrow("outside a transaction");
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
      // Enough distinct owners that none reaches its retained bound before the physical one is full.
      const owners = COORDINATION_LIMITS.physical / COORDINATION_LIMITS.otherOwnerRetained;
      expect(Number.isInteger(owners)).toBe(true);
      for (let index = 0; index < COORDINATION_LIMITS.physical; index += 1) sessions.close(open(humanRow(policy, `human-${index % owners}`)), T0);
      expect(sessions.counts(T0)).toEqual({ mcp: 0, other: 0 });
      expect(sessions.capacity(humanRow(policy, "human-x"), T0)).toBe(false);
      expect(() => sessions.create(humanRow(policy, "human-x"), T0)).toThrow(conflict("capacity"));
      // No reserve: a new MCP owner and the unix operator are refused at the physical bound too.
      expect(sessions.capacity(agentRow(policy, "agent-x", 1), T0)).toBe(false);
      expect(() => sessions.create(operatorRow(policy), T0)).toThrow(conflict("capacity"));
      const later = T0 + COORDINATION_RECEIPT_MS - 1;
      expect(sessions.capacity(humanRow(policy, "human-x", later), later)).toBe(false);
      // At the receipts' end every row is sweepable: creation removes them and stores the new row.
      const end = T0 + COORDINATION_RECEIPT_MS;
      const successor = open(humanRow(policy, "human-x", end));
      expect(rows(database)).toEqual([successor.id]);
      // Churn below the owner's retained bound: repeated open and close never exceeds the physical bound and keeps unexpired receipts.
      const step = 4000;
      expect(COORDINATION_RECEIPT_MS / step).toBeLessThan(COORDINATION_LIMITS.otherOwnerRetained);
      let at = end;
      for (let round = 0; round < 3 * COORDINATION_LIMITS.physical; round += 1) {
        at += step;
        sessions.close(open(humanRow(policy, "human-y", at)), at);
        const stored = database.prepare("SELECT count(*) AS n FROM coordination_sessions").get() as { n: number };
        expect(stored.n).toBeLessThanOrEqual(COORDINATION_LIMITS.physical);
      }
      const receipts = database.prepare("SELECT count(*) AS n FROM coordination_sessions WHERE closed_at IS NOT NULL AND retain_until > ?").get(at) as { n: number };
      expect(receipts.n).toBe(COORDINATION_RECEIPT_MS / step);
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
  it("keeps rows of the same activated mode and policy, deletes another mode's for good (A→B→A), and refuses the retired legacy mode", () => {
    const { database, sessions, policy, open } = world();
    try {
      const token = open(base(policy)), operator = open(operatorRow(policy));
      const better = open(humanRow(policy, "human-1"));
      sessions.activate("token", T0);
      expect(rows(database)).toEqual([token.id, operator.id].sort());
      expect(sessions.read(better.id)).toBeNull();
      sessions.activate("token", T0);
      expect(sessions.read(token.id)).toEqual(token);
      sessions.activate("better-auth", T0);
      expect(rows(database)).toEqual([]);
      sessions.activate("token", T0);
      expect(sessions.read(token.id)).toBeNull();
      expect(sessions.read(operator.id)).toBeNull();
      open(operatorRow(policy, T0 + 1));
      const before = rows(database);
      // The retired mode is no activated mode: it is refused like any unknown one and deletes nothing.
      for (const mode of ["legacy", "pending"]) expect(() => sessions.activate(mode, T0 + 1)).toThrow(TypeError);
      expect(rows(database)).toEqual(before);
    } finally { database.close(); }
  });

  it("deletes rows of another installation or policy generation at activation", () => {
    const { database, sessions, policy, open } = world();
    try {
      const kept = open(base(policy));
      const insert = rawInsert(database);
      insert.run(randomUUID(), hex(), hex(), policy.policyGeneration, T0, T0 + COORDINATION_FIRST_USE_MS);
      insert.run(randomUUID(), hex(), policy.installationId, policy.policyGeneration + 7, T0, T0 + COORDINATION_FIRST_USE_MS);
      sessions.activate("token", T0);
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
      sessions.activate("token", T0 + 2);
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
      const expiring = open(operatorRow(policy, T0 + 4));
      sessions.expire(expiring, expiring.expiresAt);
      open(operatorRow(policy, T0 + 5));
      sessions.sweep(T0 + COORDINATION_LIFETIME_MS);
      open(operatorRow(policy, T0 + COORDINATION_LIFETIME_MS));
      sessions.activate("token", T0 + 2 * COORDINATION_LIFETIME_MS);
      const revoked = open(agentRow(policy, "agent-1", 1, T0 + 2 * COORDINATION_LIFETIME_MS));
      expect(sessions.inventory(revoked.createdAt)).toEqual([revoked]);
      sessions.invalidate([revoked]);
      sessions.activate("better-auth", T0 + 2 * COORDINATION_LIFETIME_MS);
      expect(snapshot()).toEqual(before);
    } finally { database.close(); }
  });
});

describe("coordination session storage: expiry deletion", () => {
  it("deletes an expired open row at its deadline and never before, so a clock set back after the refusal revives nothing", () => {
    const { database, sessions, policy, open } = world();
    try {
      const unused = open(base(policy));
      const deadline = unused.expiresAt;
      expect(() => sessions.expire(unused, deadline - 1)).toThrow(conflict("not_expired"));
      expect(sessions.read(unused.id)).toEqual(unused);
      // The verified refusal at the deadline, then its deletion.
      expect(() => sessions.use(unused, deadline)).toThrow(conflict("not_live"));
      sessions.expire(unused, deadline);
      expect(sessions.read(unused.id)).toBeNull();
      // Without the deletion the row would be live again one instant earlier; now every write refuses it.
      const writes: ReadonlyArray<(row: CoordinationRow, now: number) => unknown> = [sessions.use, sessions.renew, sessions.close, sessions.expire];
      for (const write of writes) expect(() => write.call(sessions, unused, deadline - 1)).toThrow(conflict("stale_row"));
      // A used row expires at its idle deadline the same way.
      const used = sessions.use(open(base(policy)), T0 + 5);
      expect(() => sessions.expire(used, used.expiresAt - 1)).toThrow(conflict("not_expired"));
      sessions.expire(used, used.expiresAt);
      expect(() => sessions.renew(used, used.expiresAt - 1)).toThrow(conflict("stale_row"));
      expect(rows(database)).toEqual([]);
    } finally { database.close(); }
  });

  it("deletes an elapsed close receipt and never a retained one", () => {
    const { database, sessions, policy, open } = world();
    try {
      const live = open(base(policy));
      const receipt = sessions.close(live, T0 + 1);
      expect(() => sessions.expire(receipt, receipt.retainUntil! - 1)).toThrow(conflict("not_expired"));
      // The pre-close row is not the stored row, even after the receipt elapses.
      expect(() => sessions.expire(live, receipt.retainUntil!)).toThrow(conflict("stale_row"));
      expect(sessions.read(receipt.id)).toEqual(receipt);
      expect(() => sessions.close(receipt, receipt.retainUntil!)).toThrow(conflict("receipt_expired"));
      sessions.expire(receipt, receipt.retainUntil!);
      expect(sessions.read(receipt.id)).toBeNull();
      expect(() => sessions.close(receipt, receipt.retainUntil! - 1)).toThrow(conflict("stale_row"));
      expect(rows(database)).toEqual([]);
    } finally { database.close(); }
  });

  it("deletes only the exact row: a changed, newer, other or missing row, a clock reversal and malformed input write nothing", () => {
    const { database, sessions, policy, open } = world();
    try {
      const first = open(base(policy)), neighbour = open(base(policy));
      const used = sessions.use(first, T0 + 10);
      const renewed = sessions.renew(used, T0 + 20);
      const past = renewed.expiresAt;
      for (const presented of [first, used, { ...renewed, verifier: hex() }, { ...renewed, generation: 2 }, { ...renewed, id: randomUUID() },
        { ...renewed, credentialGeneration: 1 }, { ...renewed, expiresAt: renewed.expiresAt - 1 }]) {
        expect(() => sessions.expire(presented, past), JSON.stringify(presented)).toThrow(conflict("stale_row"));
      }
      expect(() => sessions.expire(renewed, T0 + 9)).toThrow(conflict("clock_reversal"));
      const bad: unknown[][] = [[null, past], [{ ...renewed, id: "x" }, past], [{ ...renewed, closedAt: T0 }, past], [renewed, -1], [renewed, 1.5],
        [renewed, Number.NaN], [renewed, Number.MAX_SAFE_INTEGER], [renewed, String(past)]];
      for (const [row, now] of bad) expect(() => sessions.expire(row as CoordinationRow, now as number), String(now)).toThrow(TypeError);
      expect(sessions.read(renewed.id)).toEqual(renewed);
      // The neighbour expired long before and stays until it is itself presented.
      expect(sessions.read(neighbour.id)).toEqual(neighbour);
      sessions.expire(renewed, past);
      expect(rows(database)).toEqual([neighbour.id]);
      sessions.expire(neighbour, past);
      expect(rows(database)).toEqual([]);
    } finally { database.close(); }
  });

  it("refuses another installation or policy generation, which activation removes instead", () => {
    const { database, sessions, policy, open } = world();
    try {
      const insert = rawInsert(database);
      const foreign = randomUUID();
      insert.run(foreign, hex(), hex(), policy.policyGeneration, T0, T0 + COORDINATION_FIRST_USE_MS);
      const foreignRow = sessions.read(foreign)!;
      expect(() => sessions.expire(foreignRow, foreignRow.expiresAt)).toThrow(conflict("policy_mismatch"));
      const expiring = open(base(policy));
      const receipt = sessions.close(open(base(policy)), T0 + 1);
      // A generation change written past the policy save (as the quarantine's): the rows stay and every expiry refuses them.
      const { value_json } = database.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").get() as { value_json: string };
      database.prepare("UPDATE controller_settings SET value_json=? WHERE key='authentication'")
        .run(JSON.stringify({ ...JSON.parse(value_json) as object, generation: policy.policyGeneration + 1 }));
      expect(() => sessions.expire(expiring, expiring.expiresAt)).toThrow(conflict("policy_mismatch"));
      expect(() => sessions.expire(receipt, receipt.retainUntil!)).toThrow(conflict("policy_mismatch"));
      expect(rows(database)).toEqual([foreign, expiring.id, receipt.id].sort());
      sessions.activate("token", T0 + 2);
      expect(rows(database)).toEqual([]);
    } finally { database.close(); }
  });

  it("finds nothing to expire after a policy rotation deleted an owner's live session and receipt, and the owner's budget is whole again", () => {
    const { database, sessions, policy, open } = world();
    try {
      const authentication = new AuthenticationQueries(database);
      const stored = authentication.getAuthenticationPolicy();
      let at = T0;
      const receipts: CoordinationRow[] = [];
      for (let index = 0; index < COORDINATION_LIMITS.otherOwnerRetained - 1; index += 1) { receipts.push(sessions.close(open(humanRow(policy, "human-1", at)), at)); at += 1; }
      const live = open(humanRow(policy, "human-1", at));
      expect(sessions.capacity(humanRow(policy, "human-1", at), at)).toBe(false);
      authentication.saveAuthenticationPolicy({ ...stored, generation: stored.generation + 1 }, "authentication.token_rotated", "operator");
      expect(rows(database)).toEqual([]);
      expect(() => sessions.expire(live, live.expiresAt)).toThrow(conflict("stale_row"));
      expect(() => sessions.expire(receipts[0]!, receipts[0]!.retainUntil!)).toThrow(conflict("stale_row"));
      const next = sessions.policy();
      for (let index = 0; index < COORDINATION_LIMITS.otherOwnerRetained; index += 1) sessions.close(open(humanRow(next, "human-1", at)), at);
      expect(sessions.capacity(humanRow(next, "human-1", at), at)).toBe(false);
    } finally { database.close(); }
  });

  it("keeps the deletion after a restart with the clock set back", () => {
    const path = temporaryPath();
    const first = world(path);
    const row = first.open(base(first.policy));
    const kept = first.open(operatorRow(first.policy));
    expect(() => first.sessions.renew(row, row.expiresAt)).toThrow(conflict("not_live"));
    first.sessions.expire(row, row.expiresAt);
    first.database.close();
    const database = unmanagedFixtureDatabase(path);
    try {
      const sessions = new CoordinationSessionQueries(database);
      expect(sessions.read(row.id)).toBeNull();
      expect(() => sessions.use(row, T0 + 1)).toThrow(conflict("stale_row"));
      expect(sessions.counts(T0 + 1)).toEqual({ mcp: 0, other: 1 });
      expect(sessions.read(kept.id)).toEqual(kept);
    } finally { database.close(); }
  });
});

describe("coordination session storage: retained bound per owner", () => {
  it("bounds one API owner's live sessions and receipts together; others, the unix operator and the owner's MCP pool still open", () => {
    const { database, sessions, policy, open } = world();
    try {
      const ceiling = COORDINATION_LIMITS.otherOwnerRetained, liveCount = 8;
      expect(liveCount).toBeLessThan(COORDINATION_LIMITS.otherOwner);
      const live = Array.from({ length: liveCount }, () => open(agentRow(policy, "agent-1", 1, T0, { listener: "api" })));
      const receipts: CoordinationRow[] = [];
      for (let k = 1; k <= ceiling - liveCount; k += 1) receipts.push(sessions.close(open(agentRow(policy, "agent-1", 1, T0 + k, { listener: "api" })), T0 + k));
      let at = T0 + ceiling;
      // At the ceiling with live sessions well under the live bound: refused, and nothing is swept.
      expect(sessions.counts(at)).toEqual({ mcp: 0, other: liveCount });
      // A sweepable row of another owner, which the refused creation must not sweep.
      const sweepable = randomUUID();
      rawInsert(database).run(sweepable, hex(), policy.installationId, policy.policyGeneration, at - COORDINATION_FIRST_USE_MS, at);
      expect(sessions.capacity(agentRow(policy, "agent-1", 2, at, { listener: "api" }), at)).toBe(false);
      expect(() => sessions.create(agentRow(policy, "agent-1", 2, at, { listener: "api" }), at)).toThrow(conflict("capacity"));
      expect(rows(database)).toContain(sweepable);
      // Another account, the installation, the unix operator and the same account's MCP pool still open.
      open(agentRow(policy, "agent-2", 3, at, { listener: "api" }));
      open(base(policy, at, { listener: "api" }));
      open(operatorRow(policy, at));
      open(agentRow(policy, "agent-1", 1, at));
      // Close is never refused at the ceiling; its receipt stays within the owner's budget.
      const closed = sessions.close(live[0]!, at);
      expect(closed.retainUntil).toBe(at + COORDINATION_RECEIPT_MS);
      expect(sessions.capacity(agentRow(policy, "agent-1", 2, at, { listener: "api" }), at)).toBe(false);
      // The other live sessions expire at their first-use deadline and free their slots; every receipt is still retained.
      at = T0 + COORDINATION_FIRST_USE_MS;
      expect(sessions.capacity(agentRow(policy, "agent-1", 2, at - 1, { listener: "api" }), at - 1)).toBe(false);
      for (let index = 1; index < liveCount; index += 1) open(agentRow(policy, "agent-1", 2, at, { listener: "api" }));
      expect(() => sessions.create(agentRow(policy, "agent-1", 2, at, { listener: "api" }), at)).toThrow(conflict("capacity"));
      for (const receipt of [...receipts, closed]) expect(sessions.read(receipt.id)).toEqual(receipt);
      // An elapsed receipt frees its slot.
      at = receipts[0]!.retainUntil!;
      expect(sessions.capacity(agentRow(policy, "agent-1", 2, at, { listener: "api" }), at)).toBe(true);
      expect(sessions.read(receipts[1]!.id)).toEqual(receipts[1]);
    } finally { database.close(); }
  });

  it("bounds one MCP owner's live sessions and receipts across its credentials; others, the unix operator and its API pool still open", () => {
    const { database, sessions, policy, open } = world();
    try {
      const ceiling = COORDINATION_LIMITS.mcpOwnerRetained;
      for (let k = 0; k < ceiling; k += 1) sessions.close(open(agentRow(policy, "agent-m", 1 + (k % 2), T0 + k)), T0 + k);
      const at = T0 + ceiling;
      expect(sessions.counts(at)).toEqual({ mcp: 0, other: 0 });
      for (const credential of [1, 2, 3]) {
        expect(sessions.capacity(agentRow(policy, "agent-m", credential, at), at)).toBe(false);
        expect(() => sessions.create(agentRow(policy, "agent-m", credential, at), at)).toThrow(conflict("capacity"));
      }
      open(agentRow(policy, "agent-n", 4, at));
      open(base(policy, at));
      open(anonymousRow(policy, at));
      open(operatorRow(policy, at));
      open(agentRow(policy, "agent-m", 1, at, { listener: "api" }));
      expect(rows(database)).toHaveLength(ceiling + 5);
      // The first receipt elapses: exactly one slot.
      const later = T0 + COORDINATION_RECEIPT_MS;
      open(agentRow(policy, "agent-m", 3, later));
      expect(sessions.capacity(agentRow(policy, "agent-m", 3, later), later)).toBe(false);
    } finally { database.close(); }
  });

  it("counts an owner's receipts in its own pool only, and an operator's apart from the installation's", () => {
    const { database, sessions, policy, open } = world();
    try {
      for (let k = 0; k < COORDINATION_LIMITS.otherOwnerRetained; k += 1) sessions.close(open(operatorRow(policy, T0 + k)), T0 + k);
      const at = T0 + COORDINATION_LIMITS.otherOwnerRetained;
      expect(() => sessions.create(operatorRow(policy, at), at)).toThrow(conflict("capacity"));
      // The installation is another owner on the same listeners, and owns a separate MCP pool.
      for (let k = 0; k < COORDINATION_LIMITS.otherOwnerRetained; k += 1) sessions.close(open(base(policy, at, { listener: "api" })), at);
      expect(() => sessions.create(base(policy, at, { listener: "api" }), at)).toThrow(conflict("capacity"));
      expect(sessions.capacity(base(policy, at), at)).toBe(true);
    } finally { database.close(); }
  });
});

describe("coordination session storage: activation sweep", () => {
  it("deletes every expired row and elapsed receipt of the activated binding at now, past one sweep's limit, and keeps the rest", () => {
    const { database, sessions, policy, open } = world();
    try {
      const at = T0 + COORDINATION_LIFETIME_MS;
      const live = sessions.use(open(base(policy, at + 1)), at + 2);
      const retained = sessions.close(open(base(policy, at)), at + 1);
      const elapsed = sessions.close(open(operatorRow(policy, at)), at);
      const insert = rawInsert(database);
      for (let index = 0; index < COORDINATION_SWEEP_LIMIT + 88; index += 1) {
        insert.run(randomUUID(), hex(), policy.installationId, policy.policyGeneration, T0, T0 + COORDINATION_FIRST_USE_MS);
      }
      const now = elapsed.retainUntil!;
      expect(now).toBeLessThan(live.expiresAt);
      expect(now).toBeLessThan(retained.retainUntil!);
      sessions.activate("token", now);
      expect(rows(database)).toEqual([live.id, retained.id].sort());
      expect(sessions.read(live.id)).toEqual(live);
      expect(sessions.read(retained.id)).toEqual(retained);
      // A clock set back revives nothing; a later activation deletes what has since expired.
      sessions.activate("token", T0);
      expect(rows(database)).toEqual([live.id, retained.id].sort());
      sessions.activate("token", retained.retainUntil!);
      expect(rows(database)).toEqual([live.id]);
      sessions.activate("token", live.expiresAt);
      expect(rows(database)).toEqual([]);
    } finally { database.close(); }
  });

  it("refuses a now that is no time before any deletion", () => {
    const { database, sessions, policy, open } = world();
    try {
      const row = open(base(policy));
      const other = open(humanRow(policy, "human-1"));
      for (const now of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER, undefined, String(row.expiresAt)]) {
        expect(() => sessions.activate("token", now as number), String(now)).toThrow(TypeError);
      }
      expect(rows(database)).toEqual([row.id, other.id].sort());
    } finally { database.close(); }
  });
});

describe("coordination session storage: the store port", () => {
  it("exposes exactly the port's methods on the owned core connection", () => {
    const store = new SqliteStateStore(temporaryPath());
    try {
      const port = store.coordinationSessions();
      expect(Object.keys(port).sort()).toEqual([
        "activate", "capacity", "close", "counts", "create", "expire", "invalidate", "inventory", "policy", "read", "renew", "sweep", "use",
      ]);
      const policy = port.policy();
      const row = base(policy);
      expect(port.capacity(row, T0)).toBe(true);
      port.create(row, T0);
      expect(port.read(row.id)).toEqual(row);
      expect(port.counts(T0)).toEqual({ mcp: 1, other: 0 });
      expect(port.close(row, T0 + 1)).toMatchObject({ closedAt: T0 + 1 });
      expect(port.sweep(T0 + 1 + COORDINATION_RECEIPT_MS)).toBe(1);
      const expiring = base(policy, T0 + 2);
      port.create(expiring, T0 + 2);
      expect(() => port.expire(expiring, expiring.expiresAt - 1)).toThrow(conflict("not_expired"));
      port.expire(expiring, expiring.expiresAt);
      expect(port.read(expiring.id)).toBeNull();
      const kept = base(policy, expiring.expiresAt);
      port.create(kept, kept.createdAt);
      port.activate("token", kept.createdAt);
      expect(port.read(kept.id)).toEqual(kept);
      const revoked = base(policy, kept.createdAt);
      port.create(revoked, revoked.createdAt);
      expect(port.inventory(kept.createdAt)).toEqual([kept, revoked].sort((left, right) => left.id < right.id ? -1 : 1));
      port.invalidate([]);
      port.invalidate([revoked]);
      expect(port.inventory(kept.createdAt)).toEqual([kept]);
      port.activate("token", kept.expiresAt);
      expect(port.read(kept.id)).toBeNull();
    } finally { store.close(); }
  });
});

describe("coordination session storage: credential revocation", () => {
  it("lists the live rows of the current binding across both pools, oldest first, as fresh copies", () => {
    const { database, sessions, policy, open } = world();
    try {
      expect(sessions.inventory(T0)).toEqual([]);
      const later = open(agentRow(policy, "agent-1", 1, T0 + 2));
      const operator = open(operatorRow(policy, T0 + 1));
      const human = open(humanRow(policy, "human-1", T0 + 1));
      const first = sessions.use(open(base(policy)), T0 + 3);
      const receipt = sessions.close(open(base(policy, T0 + 1)), T0 + 3);
      // Live rows of another installation and another policy generation, written past the store: never listed.
      const insert = rawInsert(database);
      insert.run(randomUUID(), hex(), hex(), policy.policyGeneration, T0, T0 + COORDINATION_FIRST_USE_MS);
      insert.run(randomUUID(), hex(), policy.installationId, policy.policyGeneration + 1, T0, T0 + COORDINATION_FIRST_USE_MS);
      // An open row that expired at T0, written past the store (any later creation would sweep it).
      const expiredId = randomUUID();
      insert.run(expiredId, hex(), policy.installationId, policy.policyGeneration, T0 - COORDINATION_FIRST_USE_MS, T0);
      const expired = sessions.read(expiredId)!;
      const now = T0 + 3;
      const listed = sessions.inventory(now);
      const sameTime = [operator, human].sort((left, right) => left.id < right.id ? -1 : 1);
      expect(listed).toEqual([first, ...sameTime, later]);
      expect(listed.map(row => row.id)).not.toContain(receipt.id);
      // Fresh copies: a caller's change reaches neither storage nor a later inventory.
      expect(listed[0]).not.toBe(sessions.inventory(now)[0]);
      (listed as CoordinationRow[])[0]!.expiresAt = 0;
      expect(sessions.inventory(now)[0]).toEqual(first);
      // Expiry is exact: listed at the last live instant, not at the deadline.
      expect(sessions.inventory(expired.expiresAt - 1)).toContainEqual(expired);
      expect(sessions.inventory(expired.expiresAt)).not.toContainEqual(expired);
      expect(sessions.inventory(later.expiresAt).map(row => row.id)).toEqual([first.id]);
      for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER, undefined, String(now)]) {
        expect(() => sessions.inventory(bad as number), String(bad)).toThrow(TypeError);
      }
      // A malformed stored row fails the whole inventory closed.
      database.pragma("ignore_check_constraints = ON");
      database.prepare("UPDATE coordination_sessions SET first_used_at=? WHERE id=?").run(T0 + 2, later.id);
      database.pragma("ignore_check_constraints = OFF");
      expect(() => sessions.inventory(now)).toThrow("Malformed stored coordination session.");
      database.prepare("UPDATE controller_settings SET value_json='{}' WHERE key='authentication'").run();
      expect(() => sessions.inventory(now)).toThrow();
    } finally { database.close(); }
  });

  it("deletes exactly the presented open rows, live or expired, and rolls the whole batch back on a stale, foreign or closed row", () => {
    const { database, sessions, policy, open } = world();
    try {
      const unused = open(base(policy));
      const agent = open(agentRow(policy, "agent-1", 1));
      const used = sessions.use(agent, T0 + 1);
      const operator = open(operatorRow(policy));
      const human = open(humanRow(policy, "human-1"));
      const receipt = sessions.close(human, T0 + 2);
      // Created last: a creation at T0 or later would sweep it.
      const expired = open(base(policy, T0 - COORDINATION_FIRST_USE_MS));
      const foreign = randomUUID();
      rawInsert(database).run(foreign, hex(), hex(), policy.policyGeneration, T0, T0 + COORDINATION_FIRST_USE_MS);
      const foreignRow = sessions.read(foreign)!;
      const everything = [unused.id, used.id, operator.id, expired.id, receipt.id, foreign].sort();
      // The valid row comes first: its deletion inside the transaction must roll back with the refusal.
      const refusals: Array<[CoordinationRow, string]> = [
        [agent, "stale_row"], [{ ...used, verifier: hex() }, "stale_row"], [{ ...used, credentialGeneration: 2 }, "stale_row"],
        [{ ...used, expiresAt: used.expiresAt - 1 }, "stale_row"], [{ ...used, id: randomUUID() }, "stale_row"], [human, "stale_row"],
        [foreignRow, "policy_mismatch"], [receipt, "closed"],
      ];
      for (const [presented, code] of refusals) {
        expect(() => sessions.invalidate([unused, presented]), JSON.stringify(presented)).toThrow(conflict(code));
        expect(rows(database)).toEqual(everything);
      }
      // Malformed input, a repeated ID and a batch over the bound are refused before any transaction.
      const malformed: unknown[] = [null, undefined, unused, { length: 1, 0: unused }, [null], [{ ...unused, id: "x" }], [{ ...unused, closedAt: T0 }],
        [operator, operator], [operator, { ...operator }], Array.from({ length: COORDINATION_INVENTORY_LIMIT + 1 }, () => base(policy))];
      for (const input of malformed) {
        expect(() => sessions.invalidate(input as CoordinationRow[]), String(input)).toThrow(TypeError);
        expect(rows(database)).toEqual(everything);
      }
      // The bound itself is accepted, and every distinct unknown row is stale.
      expect(() => sessions.invalidate(Array.from({ length: COORDINATION_INVENTORY_LIMIT }, () => base(policy)))).toThrow(conflict("stale_row"));
      // No age requirement: a just-created row, a used row and an expired open row go together.
      sessions.invalidate([used, expired, unused]);
      expect(rows(database)).toEqual([operator.id, receipt.id, foreign].sort());
      expect(() => sessions.invalidate([used])).toThrow(conflict("stale_row"));
      expect(sessions.read(receipt.id)).toEqual(receipt);
      // A generation change written past the policy save: the rows stay and invalidation refuses them.
      const { value_json } = database.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").get() as { value_json: string };
      database.prepare("UPDATE controller_settings SET value_json=? WHERE key='authentication'")
        .run(JSON.stringify({ ...JSON.parse(value_json) as object, generation: policy.policyGeneration + 1 }));
      expect(() => sessions.invalidate([operator])).toThrow(conflict("policy_mismatch"));
      // Empty input writes nothing and opens no transaction, so even a corrupted policy is not read.
      database.prepare("UPDATE controller_settings SET value_json='{}' WHERE key='authentication'").run();
      expect(() => sessions.invalidate([])).not.toThrow();
      expect(() => sessions.invalidate([operator])).toThrow();
      expect(rows(database)).toEqual([operator.id, receipt.id, foreign].sort());
    } finally { database.close(); }
  });

  it("frees a revoked credential's slots for its account's replacement; another owner, the receipts and a restart keep theirs", async () => {
    const path = temporaryPath();
    let store = new SqliteStateStore(path, undefined, { admission: "strict" });
    try {
      let port = store.coordinationSessions();
      const admitted = <T>(work: () => T) => store.admission.run(work);
      const refusal = (write: () => unknown) => admitted(() => { try { write(); return null; } catch (error) { return error; } });
      const policy = await admitted(() => port.policy());
      const create = (row: CoordinationRow) => admitted(() => { port.create(row, row.createdAt); return row; });
      // The account's receipts (credential 1) and its full live MCP budget: 24 rows of credential 1 and 8 of credential 2.
      const receipts: CoordinationRow[] = [];
      for (let index = 0; index < 16; index += 1) {
        const row = await create(agentRow(policy, "agent-a", 1));
        receipts.push(await admitted(() => port.close(row, T0)));
      }
      const revokedLive: CoordinationRow[] = [], keptLive: CoordinationRow[] = [];
      for (let index = 0; index < 24; index += 1) revokedLive.push(await create(agentRow(policy, "agent-a", 1, T0 + 1)));
      for (let index = 0; index < 8; index += 1) keptLive.push(await create(agentRow(policy, "agent-a", 2, T0 + 1)));
      expect(revokedLive.length + keptLive.length).toBe(COORDINATION_LIMITS.mcpOwner);
      // A second owner as the control: live sessions and a receipt.
      const control = [] as CoordinationRow[];
      for (let index = 0; index < 8; index += 1) control.push(await create(agentRow(policy, "agent-b", 9, T0 + 1)));
      const controlReceipt = await admitted(() => port.close(control.pop()!, T0 + 1));
      const at = T0 + 2;
      expect(await refusal(() => port.create(agentRow(policy, "agent-a", 3, at), at))).toEqual(conflict("capacity"));
      // Strict admission: neither the inventory nor the invalidation runs outside an admitted phase.
      expect(() => port.inventory(at)).toThrow();
      expect(() => port.invalidate(revokedLive)).toThrow();
      // Bootstrap's decision: credential 1 is revoked. The inventory lists open rows only, never receipts.
      const before = await admitted(() => port.inventory(at));
      expect(before).toHaveLength(revokedLive.length + keptLive.length + control.length);
      const invalid = before.filter(row => row.accountId === "agent-a" && row.credentialId === agentToken(1));
      expect(invalid).toEqual([...revokedLive].sort((left, right) => left.id < right.id ? -1 : 1));
      await admitted(() => port.invalidate(invalid));
      const after = await admitted(() => port.inventory(at));
      expect(after).toEqual(before.filter(row => !invalid.includes(row)));
      for (const row of [...receipts, controlReceipt, ...control, ...keptLive]) expect(await admitted(() => port.read(row.id))).toEqual(row);
      // The replacement credential regains exactly the freed live slots; the receipts still count toward the retained bound.
      const replacement: CoordinationRow[] = [];
      for (let index = 0; index < revokedLive.length; index += 1) replacement.push(await create(agentRow(policy, "agent-a", 3, at)));
      expect(await refusal(() => port.create(agentRow(policy, "agent-a", 3, at), at))).toEqual(conflict("capacity"));
      expect(await admitted(() => port.capacity(agentRow(policy, "agent-b", 9, at), at))).toBe(true);
      const listed = await admitted(() => port.inventory(at));
      // A restart: a new owner of the same database lists the same rows, and nothing invalidated returns.
      store.close();
      store = new SqliteStateStore(path, undefined, { admission: "strict" });
      port = store.coordinationSessions();
      expect(await admitted(() => port.inventory(at))).toEqual(listed);
      for (const row of revokedLive) {
        expect(await admitted(() => port.read(row.id))).toBeNull();
        expect(await refusal(() => port.use(row, at))).toEqual(conflict("stale_row"));
      }
      expect(await refusal(() => port.invalidate(revokedLive.slice(0, 1)))).toEqual(conflict("stale_row"));
      for (const row of [...receipts, controlReceipt]) expect(await admitted(() => port.read(row.id))).toEqual(row);
      expect(await refusal(() => port.invalidate([receipts[0]!]))).toEqual(conflict("closed"));
      expect(await refusal(() => port.create(agentRow(policy, "agent-a", 4, at), at))).toEqual(conflict("capacity"));
      expect(await admitted(() => port.counts(at))).toEqual({ mcp: COORDINATION_LIMITS.mcpOwner + control.length, other: 0 });
    } finally { store.close(); }
  });
});

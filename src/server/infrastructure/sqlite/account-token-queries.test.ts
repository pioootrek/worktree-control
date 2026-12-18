import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPERATOR_PRINCIPAL_ID } from "@/server/modules/identity";
import { resolveAppPaths } from "@/server/paths";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { AccountAdministrationQueries, type AccountTokenIssue } from "./account-administration-queries";
import { ExclusiveConnectionError } from "./exclusive-connection";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { SqliteStateStore } from "./sqlite-state-store";

/**
 * D3-1c storage: the agent token read, issue and revocation of the account
 * administration port, over fresh databases at the supported schema with the
 * no-op fence observer (covered writes pass through every trigger), two
 * connections on one synthetic file for the lock, and one real store under
 * strict admission for the port and the epoch fence. Synthetic IDs and
 * secrets only.
 */
const AT = "2026-12-18T00:00:00.000Z";
const LATER = "2026-12-18T01:00:00.000Z";
const AUTHOR = Object.freeze({ principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
const fresh = (filename?: string) => {
  const database = unmanagedFixtureDatabase(filename);
  initializeSchema(database, undefined, candidate => { inspectSchema(candidate, SUPPORTED_SCHEMA_VERSION); });
  database.pragma("foreign_keys = ON");
  return database;
};
const principal = (database: Database.Database, id: string, kind: string, status = "active") =>
  database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,?,?)").run(id, kind, status);
/** A raw credential row, as a legacy issuer or an inconsistent history left it. */
const rawCredential = (database: Database.Database, id: string, principalId: string, kind: string, status = "active", expiresAt: string | null = null) =>
  database.prepare(`INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at)
    VALUES(?,?,?,'legacy',?,?,?,?,?,?)`).run(id, principalId, kind, `wts_${id}`, createHash("sha256").update(id).digest("hex"), status, expiresAt, AT, status === "revoked" ? AT : null);

/** A synthetic token as the operation would mint it: only `verifierHash` reaches the store. */
function minted() {
  const tokenId = randomUUID(), secret = randomBytes(32).toString("hex"), token = `wts_${tokenId}_${secret}`;
  return { tokenId, secret, token, verifierHash: createHash("sha256").update(token, "utf8").digest("hex") };
}
const credentials = (database: Database.Database) => database.prepare(
  "SELECT id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at FROM principal_credentials ORDER BY rowid").all();
const tokenAudits = (database: Database.Database) => (database.prepare(
  "SELECT event_type,actor,details_json,created_at FROM controller_audit_events WHERE event_type LIKE 'account.token_%' ORDER BY id").all() as
  Array<{ event_type: string; actor: string; details_json: string; created_at: string }>).map(row => ({ ...row, details_json: JSON.parse(row.details_json) as unknown }));
const allAudits = (database: Database.Database) => database.prepare("SELECT event_type,actor,details_json,created_at FROM controller_audit_events ORDER BY id").all();
const epoch = (database: Database.Database) => database.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get();
const snapshot = (database: Database.Database) => ({ credentials: credentials(database), audits: allAudits(database), principals: database.prepare("SELECT * FROM remote_principals ORDER BY id").all() });
const active = (database: Database.Database, accountId: string) =>
  database.prepare("SELECT id FROM principal_credentials WHERE principal_id=? AND kind='agent_token' AND status='active' ORDER BY id").pluck().all(accountId);
const conflict = (code: string) => expect.objectContaining({ name: "AccountAdministrationConflict", code });

function world(filename?: string) {
  const database = fresh(filename);
  const accounts = new AccountAdministrationQueries(database);
  const issue = (accountId: string, overrides: Partial<AccountTokenIssue> = {}) => {
    const token = minted();
    accounts.issueToken({ accountId, tokenId: token.tokenId, label: "ci runner", verifierHash: token.verifierHash, expiresAt: null, at: AT, author: AUTHOR, ...overrides });
    return { ...token, ...overrides };
  };
  const revoke = (accountId: string, tokenId: string, at = LATER) => accounts.revokeToken({ accountId, tokenId, at, author: AUTHOR });
  return { database, accounts, issue, revoke };
}

describe("agent token storage: issue", () => {
  it("inserts exactly one verifier-only credential bound to its ID, audits without secrets, and the account reads release it", () => {
    const { database, accounts, issue } = world();
    try {
      principal(database, "agent-1", "agent");
      const issued = issue("agent-1", { label: "nightly", expiresAt: "2027-01-01T00:00:00.000Z" });
      expect(credentials(database)).toEqual([{
        id: issued.tokenId, principal_id: "agent-1", kind: "agent_token", label: "nightly", token_prefix: `wts_${issued.tokenId}`,
        verifier_hash: issued.verifierHash, status: "active", expires_at: "2027-01-01T00:00:00.000Z", created_at: AT, revoked_at: null, last_used_at: null,
      }]);
      expect(tokenAudits(database)).toEqual([{
        event_type: "account.token_issued", actor: OPERATOR_PRINCIPAL_ID, created_at: AT,
        details_json: { accountId: "agent-1", tokenId: issued.tokenId, expiresAt: "2027-01-01T00:00:00.000Z", revokedTokens: 0, authenticationMethod: "local_lock" },
      }]);
      // The audit names neither the label, the prefix, the verifier nor the token.
      const audit = JSON.stringify(allAudits(database));
      for (const forbidden of ["nightly", `wts_${issued.tokenId}`, issued.verifierHash, issued.secret, issued.token]) expect(audit).not.toContain(forbidden);
      // The plaintext token and its secret are nowhere in the database file.
      const image = database.serialize();
      expect(image.includes(issued.secret)).toBe(false);
      expect(image.includes(issued.token)).toBe(false);

      expect(accounts.agentToken("agent-1", issued.tokenId)).toEqual({ status: "active" });
      const released = { id: issued.tokenId, label: "nightly", status: "active", createdAt: AT, expiresAt: "2027-01-01T00:00:00.000Z", revokedAt: null };
      expect(accounts.account("agent-1", 5)).toEqual({ id: "agent-1", kind: "agent", status: "active", enrollment: "absent", tokens: [released] });
      expect(accounts.page(null, 10, 5)).toEqual([{ id: "agent-1", kind: "agent", status: "active", enrollment: "absent", tokens: [released] }]);
    } finally { database.close(); }
  });

  it("revokes every active agent token of the account, historical multiples and expired ones included, and touches nothing else", () => {
    const { database, accounts, issue } = world();
    try {
      principal(database, "agent-1", "agent"); principal(database, "agent-2", "agent"); principal(database, "worker-1", "worker");
      const [legacyA, legacyB, expired, oldRevoked, neighbour, workerToken] = Array.from({ length: 6 }, () => randomUUID());
      rawCredential(database, legacyA!, "agent-1", "agent_token");
      rawCredential(database, legacyB!, "agent-1", "agent_token");
      rawCredential(database, expired!, "agent-1", "agent_token", "active", "2026-01-01T00:00:00.000Z");
      rawCredential(database, oldRevoked!, "agent-1", "agent_token", "revoked");
      rawCredential(database, neighbour!, "agent-2", "agent_token");
      rawCredential(database, workerToken!, "worker-1", "worker_token");
      const before = new Map((credentials(database) as Array<{ id: string }>).map(row => [row.id, row]));

      const first = issue("agent-1", { at: LATER });
      expect(active(database, "agent-1")).toEqual([first.tokenId]);
      const after = new Map((credentials(database) as Array<{ id: string }>).map(row => [row.id, row]));
      for (const id of [legacyA!, legacyB!, expired!]) expect(after.get(id)).toEqual({ ...before.get(id), status: "revoked", revoked_at: LATER });
      // The revoked row keeps its revocation time; another account and a worker credential are untouched.
      for (const id of [oldRevoked!, neighbour!, workerToken!]) expect(after.get(id)).toEqual(before.get(id));
      expect((tokenAudits(database)[0]!.details_json as { revokedTokens: number }).revokedTokens).toBe(3);

      // Rotation: the next issue replaces the one active token; exactly one stays active, the last.
      const second = issue("agent-1", { at: "2026-12-18T02:00:00.000Z" });
      expect(active(database, "agent-1")).toEqual([second.tokenId]);
      expect(accounts.agentToken("agent-1", first.tokenId)).toEqual({ status: "revoked" });
      expect(database.prepare("SELECT revoked_at FROM principal_credentials WHERE id=?").pluck().get(first.tokenId)).toBe("2026-12-18T02:00:00.000Z");
      expect(accounts.account("agent-1", 10)!.tokens.map(token => [token.id, token.status])[0]).toEqual([second.tokenId, "active"]);
      expect(tokenAudits(database).map(row => [row.event_type, (row.details_json as { revokedTokens: number }).revokedTokens]))
        .toEqual([["account.token_issued", 3], ["account.token_issued", 1]]);
      expect(active(database, "agent-2")).toEqual([neighbour]);
    } finally { database.close(); }
  });

  it("binds a token ID once: an ID or verifier already stored is refused, never replaced or reactivated", () => {
    const { database, accounts, issue } = world();
    try {
      principal(database, "agent-1", "agent"); principal(database, "agent-2", "agent");
      const first = issue("agent-1");
      const second = issue("agent-1");
      const before = snapshot(database);
      // A replay of the superseded issue (same ID and verifier) never reactivates it.
      expect(() => issue("agent-1", { tokenId: first.tokenId, verifierHash: first.verifierHash })).toThrowError(conflict("token_exists"));
      // The ID of another account's token, or a fresh ID with a stored verifier, is refused too.
      expect(() => issue("agent-2", { tokenId: second.tokenId })).toThrowError(conflict("token_exists"));
      expect(() => issue("agent-2", { verifierHash: second.verifierHash })).toThrowError(conflict("token_exists"));
      expect(snapshot(database)).toEqual(before);
      expect(active(database, "agent-1")).toEqual([second.tokenId]);
      expect(accounts.agentToken("agent-1", first.tokenId)).toEqual({ status: "revoked" });
      expect(database.inTransaction).toBe(false);
    } finally { database.close(); }
  });

  it("answers whether any credential holds an ID or verifier, the check the issue repeats, taking only a generated ID and a verifier", () => {
    const { database, accounts, issue } = world();
    try {
      principal(database, "agent-1", "agent"); principal(database, "agent-2", "agent"); principal(database, "worker-1", "worker");
      const mine = issue("agent-1"), theirs = issue("agent-2"), workerToken = randomUUID(), fresh = minted();
      rawCredential(database, workerToken, "worker-1", "worker_token");
      const workerVerifier = createHash("sha256").update(workerToken).digest("hex");
      const before = snapshot(database);
      // The account's own ID, another account's, a worker credential's, or a fresh ID with any stored verifier.
      for (const [tokenId, verifierHash] of [
        [mine.tokenId, fresh.verifierHash], [theirs.tokenId, fresh.verifierHash], [workerToken, fresh.verifierHash],
        [fresh.tokenId, mine.verifierHash], [fresh.tokenId, theirs.verifierHash], [fresh.tokenId, workerVerifier],
      ] as const) {
        expect(accounts.tokenBound(tokenId, verifierHash), `${tokenId} ${verifierHash}`).toBe(true);
        expect(() => issue("agent-1", { tokenId, verifierHash }), `${tokenId} ${verifierHash}`).toThrowError(conflict("token_exists"));
      }
      expect(accounts.tokenBound(fresh.tokenId, fresh.verifierHash)).toBe(false);
      // Never a plaintext token, an uppercase or non-generated ID, or anything but text.
      for (const [tokenId, verifierHash] of [
        [fresh.tokenId.toUpperCase(), fresh.verifierHash], ["0".repeat(36), fresh.verifierHash], [fresh.tokenId, fresh.token],
        [fresh.tokenId, fresh.verifierHash.toUpperCase()], [7, fresh.verifierHash], [fresh.tokenId, null],
      ] as const) expect(() => accounts.tokenBound(tokenId as string, verifierHash as string), `${tokenId} ${verifierHash}`).toThrow(TypeError);
      expect(snapshot(database)).toEqual(before);
      expect(database.inTransaction).toBe(false);
    } finally { database.close(); }
  });

  it("refuses malformed input with a TypeError before the transaction", () => {
    const { database, issue } = world();
    try {
      principal(database, "agent-1", "agent");
      issue("agent-1");
      const before = { ...snapshot(database), epoch: epoch(database) };
      const malformed: Array<Partial<AccountTokenIssue>> = [
        { accountId: "" }, { accountId: 7 as unknown as string },
        { tokenId: randomUUID().toUpperCase() }, { tokenId: "6ba7b810-9dad-11d1-80b4-00c04fd430c8" }, { tokenId: "0".repeat(36) },
        { tokenId: `${randomUUID()} ` }, { tokenId: undefined as unknown as string },
        { label: "" }, { label: " padded" }, { label: "x".repeat(121) }, { label: null as unknown as string },
        { verifierHash: "A".repeat(64) }, { verifierHash: "a".repeat(63) }, { verifierHash: "plaintext-token" },
        { at: "2026-12-18T00:00:00Z" }, { at: "2026-02-30T00:00:00.000Z" }, { at: "2026-12-18 00:00:00.000Z" }, { at: Date.now() as unknown as string },
        { expiresAt: AT }, { expiresAt: "2026-12-17T23:59:59.999Z" }, { expiresAt: "2027-01-01" }, { expiresAt: "2027-01-01T00:00:00.000+00:00" },
        { expiresAt: undefined as unknown as null },
        { author: { principalId: "", authenticationMethod: "local_lock" } }, { author: { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "" } },
        { author: undefined as unknown as AccountTokenIssue["author"] },
      ];
      for (const overrides of malformed) expect(() => issue("agent-1", overrides), JSON.stringify(overrides)).toThrow(TypeError);
      expect({ ...snapshot(database), epoch: epoch(database) }).toEqual(before);
      // The widest valid label and a one-millisecond expiry pass.
      expect(() => issue("agent-1", { label: "x".repeat(120), expiresAt: "2026-12-18T00:00:00.001Z" })).not.toThrow();
    } finally { database.close(); }
  });

  it("re-checks inside the transaction that the account is an active agent", () => {
    const { database, issue } = world();
    try {
      principal(database, "human-1", "human"); principal(database, "worker-1", "worker"); principal(database, "off", "agent", "revoked");
      const before = snapshot(database);
      expect(() => issue("nobody")).toThrowError(conflict("account_not_found"));
      expect(() => issue("human-1")).toThrowError(conflict("not_an_agent"));
      expect(() => issue("worker-1")).toThrowError(conflict("not_an_account"));
      expect(() => issue(OPERATOR_PRINCIPAL_ID)).toThrowError(conflict("not_an_account"));
      expect(() => issue("off")).toThrowError(conflict("account_inactive"));
      expect(snapshot(database)).toEqual(before);
    } finally { database.close(); }
  });
});

describe("agent token storage: read and revoke", () => {
  /** A historical owner and its session, as schema 57 forbids writing them: the guards are dropped on this disposable database only. */
  const historicalOwner = (database: Database.Database) => {
    database.exec("DROP TRIGGER owner_continuity_principal_insert; DROP TRIGGER owner_continuity_credential_insert");
    principal(database, "owner-1", "owner");
    const session = randomUUID(), stray = randomUUID();
    rawCredential(database, session, "owner-1", "owner_session", "revoked");
    rawCredential(database, stray, "owner-1", "agent_token");
    return { session, stray };
  };

  it("answers only an agent_token of that agent account", () => {
    const { database, accounts, issue } = world();
    try {
      principal(database, "agent-1", "agent"); principal(database, "agent-2", "agent"); principal(database, "worker-1", "worker");
      const token = issue("agent-1"), workerToken = randomUUID(), strayOnWorker = randomUUID();
      rawCredential(database, workerToken, "worker-1", "worker_token");
      rawCredential(database, strayOnWorker, "worker-1", "agent_token");
      const owner = historicalOwner(database);
      expect(accounts.agentToken("agent-1", token.tokenId)).toEqual({ status: "active" });
      for (const [accountId, tokenId] of [
        ["agent-2", token.tokenId], ["nobody", token.tokenId], ["agent-1", randomUUID()], ["agent-1", "malformed"],
        ["worker-1", workerToken], ["worker-1", strayOnWorker], ["owner-1", owner.session], ["owner-1", owner.stray],
      ] as const) expect(accounts.agentToken(accountId, tokenId), `${accountId} ${tokenId}`).toBeNull();
      expect(() => accounts.agentToken(1 as unknown as string, token.tokenId)).toThrow(TypeError);
      expect(() => accounts.agentToken("agent-1", null as unknown as string)).toThrow(TypeError);
    } finally { database.close(); }
  });

  it("revokes a known token once, even of a disabled account, and is an explicit no-op afterwards", () => {
    const { database, accounts, issue, revoke } = world();
    try {
      principal(database, "agent-1", "agent");
      const token = issue("agent-1");
      expect(revoke("agent-1", token.tokenId)).toEqual({ changed: true });
      expect(credentials(database)).toEqual([expect.objectContaining({ id: token.tokenId, status: "revoked", revoked_at: LATER, verifier_hash: token.verifierHash })]);
      expect(tokenAudits(database).at(-1)).toEqual({
        event_type: "account.token_revoked", actor: OPERATOR_PRINCIPAL_ID, created_at: LATER,
        details_json: { accountId: "agent-1", tokenId: token.tokenId, authenticationMethod: "local_lock" },
      });
      const before = { ...snapshot(database), epoch: epoch(database) };
      expect(revoke("agent-1", token.tokenId, "2026-12-19T00:00:00.000Z")).toEqual({ changed: false });
      expect({ ...snapshot(database), epoch: epoch(database) }).toEqual(before);

      // A disabled account's remaining active token (an inconsistent raw row) is still revocable.
      const stray = randomUUID();
      rawCredential(database, stray, "agent-1", "agent_token");
      database.prepare("UPDATE remote_principals SET status='revoked' WHERE id='agent-1'").run();
      expect(accounts.agentToken("agent-1", stray)).toEqual({ status: "active" });
      expect(revoke("agent-1", stray)).toEqual({ changed: true });
      expect(accounts.agentToken("agent-1", stray)).toEqual({ status: "revoked" });
      expect(tokenAudits(database).map(row => row.event_type)).toEqual(["account.token_issued", "account.token_revoked", "account.token_revoked"]);
    } finally { database.close(); }
  });

  it("refuses another account's token, worker and owner credentials, unknown and malformed IDs, and writes nothing", () => {
    const { database, accounts, issue, revoke } = world();
    try {
      principal(database, "agent-1", "agent"); principal(database, "agent-2", "agent"); principal(database, "worker-1", "worker"); principal(database, "human-1", "human");
      const token = issue("agent-1"), workerToken = randomUUID();
      rawCredential(database, workerToken, "worker-1", "worker_token");
      const owner = historicalOwner(database);
      const before = { ...snapshot(database), epoch: epoch(database) };
      for (const [accountId, tokenId] of [
        ["agent-2", token.tokenId], ["human-1", token.tokenId], ["nobody", token.tokenId], ["agent-1", randomUUID()],
        ["worker-1", workerToken], ["agent-1", workerToken], ["owner-1", owner.session], ["owner-1", owner.stray], [OPERATOR_PRINCIPAL_ID, token.tokenId],
      ] as const) expect(() => revoke(accountId, tokenId), `${accountId} ${tokenId}`).toThrowError(conflict("token_not_found"));
      for (const [accountId, tokenId, at] of [
        ["agent-1", "malformed", LATER], ["", token.tokenId, LATER], ["agent-1", token.tokenId, "yesterday"], ["agent-1", 5 as unknown as string, LATER],
      ] as const) expect(() => revoke(accountId, tokenId, at)).toThrow(TypeError);
      expect(() => accounts.revokeToken({ accountId: "agent-1", tokenId: token.tokenId, at: LATER, author: { principalId: "", authenticationMethod: "x" } })).toThrow(TypeError);
      expect({ ...snapshot(database), epoch: epoch(database) }).toEqual(before);
      expect(accounts.agentToken("agent-1", token.tokenId)).toEqual({ status: "active" });
    } finally { database.close(); }
  });

  it("disable revokes the issued token, a later issue is refused, and revoking the token again is a no-op", () => {
    const { database, accounts, issue, revoke } = world();
    try {
      principal(database, "agent-1", "agent");
      const token = issue("agent-1");
      expect(accounts.disable("agent-1", { protectLastAdmin: true, at: LATER, sessionLimit: 10, author: AUTHOR }))
        .toEqual({ kind: "agent", changed: true, revokedTokens: 1, reclaimedSessions: 0, sessionsRemaining: false });
      expect(accounts.agentToken("agent-1", token.tokenId)).toEqual({ status: "revoked" });
      expect(accounts.account("agent-1", 5)).toMatchObject({ status: "revoked", tokens: [{ id: token.tokenId, status: "revoked", revokedAt: LATER }] });
      expect(() => issue("agent-1")).toThrowError(conflict("account_inactive"));
      expect(revoke("agent-1", token.tokenId)).toEqual({ changed: false });
      expect(active(database, "agent-1")).toEqual([]);
    } finally { database.close(); }
  });
});

describe("agent token storage: atomicity and races", () => {
  it("rolls the revocations, the insert and the audit back together when the audit, the fence or the insert refuses", () => {
    const { database, accounts, issue, revoke } = world();
    try {
      principal(database, "agent-1", "agent");
      const current = issue("agent-1");
      const before = { ...snapshot(database), epoch: epoch(database) };
      const refusedEverywhere = (message: string) => {
        expect(() => issue("agent-1")).toThrow(message);
        expect(() => revoke("agent-1", current.tokenId)).toThrow(message);
        expect({ ...snapshot(database), epoch: epoch(database) }).toEqual(before);
        expect(accounts.agentToken("agent-1", current.tokenId)).toEqual({ status: "active" });
        expect(database.inTransaction).toBe(false);
      };

      database.exec("CREATE TRIGGER refuse_token_audit BEFORE INSERT ON controller_audit_events WHEN NEW.event_type LIKE 'account.token_%' BEGIN SELECT RAISE(ABORT,'audit refused'); END");
      refusedEverywhere("audit refused");
      database.exec("DROP TRIGGER refuse_token_audit");

      // The same arity as the trigger call, so this replaces the observer rather than adding an overload.
      database.function("worktree_security_epoch", (observed: unknown) => { void observed; throw new Error("fence refused"); });
      refusedEverywhere("fence refused");
      database.function("worktree_security_epoch", (observed: unknown) => { void observed; return randomBytes(32).toString("hex"); });

      // The insert itself fails after the old token was revoked in the same transaction: the revocation is undone.
      database.exec("CREATE TRIGGER refuse_token_insert BEFORE INSERT ON principal_credentials BEGIN SELECT RAISE(ABORT,'insert refused'); END");
      expect(() => issue("agent-1")).toThrow("insert refused");
      expect({ ...snapshot(database), epoch: epoch(database) }).toEqual(before);
      database.exec("DROP TRIGGER refuse_token_insert");

      // The connection is reusable: the next rotation commits.
      const next = issue("agent-1");
      expect(active(database, "agent-1")).toEqual([next.tokenId]);
    } finally { database.close(); }
  });

  it("decides on the committed state, not on what the operation read before: rotation, disable and revoke interleaved", () => {
    const { database, accounts, issue, revoke } = world();
    try {
      principal(database, "agent-1", "agent");
      const first = issue("agent-1");
      // The revoke operation read the token as active; a rotation commits before its write: the revoke is a no-op.
      expect(accounts.agentToken("agent-1", first.tokenId)).toEqual({ status: "active" });
      const second = issue("agent-1");
      const audits = tokenAudits(database).length;
      expect(revoke("agent-1", first.tokenId)).toEqual({ changed: false });
      expect(tokenAudits(database)).toHaveLength(audits);
      expect(active(database, "agent-1")).toEqual([second.tokenId]);

      // The issue operation read an active agent; a disable commits before its write: the issue is refused.
      expect(accounts.principal("agent-1")).toEqual({ kind: "agent", status: "active" });
      accounts.disable("agent-1", { protectLastAdmin: true, at: LATER, sessionLimit: 10, author: AUTHOR });
      const before = snapshot(database);
      expect(() => issue("agent-1")).toThrowError(conflict("account_inactive"));
      expect(snapshot(database)).toEqual(before);
      expect(active(database, "agent-1")).toEqual([]);
    } finally { database.close(); }
  });

  it("holds the write lock from the transaction's start: a second connection can neither issue nor revoke until the rotation commits", () => {
    const root = mkdtempSync(join(tmpdir(), "account-token-queries-"));
    const path = join(root, "race.sqlite");
    const one = world(path);
    const other = unmanagedFixtureDatabase(path, { timeout: 0 });
    try {
      other.pragma("foreign_keys = ON");
      const second = new AccountAdministrationQueries(other);
      principal(one.database, "agent-1", "agent");
      const existing = one.issue("agent-1");
      const contender = minted();
      const attempts: unknown[] = [];
      let raced = false;
      // Inside the first connection's rotation (its first fenced write), the other connection tries both writes.
      one.database.function("worktree_security_epoch", (observed: unknown) => {
        void observed;
        if (!raced) {
          raced = true;
          for (const attempt of [
            () => second.issueToken({ accountId: "agent-1", tokenId: contender.tokenId, label: "contender", verifierHash: contender.verifierHash, expiresAt: null, at: AT, author: AUTHOR }),
            () => second.revokeToken({ accountId: "agent-1", tokenId: existing.tokenId, at: AT, author: AUTHOR }),
          ]) { try { attempt(); attempts.push("committed"); } catch (error) { attempts.push((error as { code?: unknown }).code); } }
        }
        return randomBytes(32).toString("hex");
      });
      const rotated = one.issue("agent-1");
      expect(raced).toBe(true);
      expect(attempts).toEqual(["SQLITE_BUSY", "SQLITE_BUSY"]);
      expect(active(other, "agent-1")).toEqual([rotated.tokenId]);
      expect(second.agentToken("agent-1", contender.tokenId)).toBeNull();
      expect(tokenAudits(other).map(row => (row.details_json as { tokenId: string }).tokenId)).toEqual([existing.tokenId, rotated.tokenId]);

      // After the commit the other connection's rotation sees the new token and replaces it.
      second.issueToken({ accountId: "agent-1", tokenId: contender.tokenId, label: "contender", verifierHash: contender.verifierHash, expiresAt: null, at: LATER, author: AUTHOR });
      expect(active(one.database, "agent-1")).toEqual([contender.tokenId]);
      expect(one.accounts.agentToken("agent-1", rotated.tokenId)).toEqual({ status: "revoked" });
    } finally {
      other.close(); one.database.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** Product variables that would otherwise choose directories or credentials from the caller's environment. */
const PRODUCT_VARIABLES = ["DATA_DIR", "STATE_DIR", "TOKEN", "OWNER_TOKEN", "KNOWLEDGE_TOKEN"]
  .flatMap(name => [`WORKTREE_CONTROL_${name}`, `WORKTREE_SWITCHER_${name}`]);
describe("agent token storage: the store port under strict admission", () => {
  const roots: string[] = [];
  const stores: SqliteStateStore[] = [];
  beforeEach(() => { for (const name of PRODUCT_VARIABLES) vi.stubEnv(name, undefined); });
  afterEach(() => {
    for (const store of stores.splice(0)) { try { store.close(); } catch { /* already closed */ } }
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("issues, rotates and revokes through store.accountAdministration(), moving the epoch fence only for actual writes", async () => {
    const root = mkdtempSync(join(tmpdir(), "account-token-store-")); roots.push(root);
    const path = resolveAppPaths(join(root, "data"), join(root, "data", "state"), { environment: {}, homeDirectory: root }).databasePath;
    const store = new SqliteStateStore(path, undefined, { admission: "strict" }); stores.push(store);
    const database = ownedFixtureDatabase(store), port = store.accountAdministration(), machine = store.machineCredentialReader();
    const first = minted(), second = minted();
    const issue = (token: ReturnType<typeof minted>, at: string) =>
      port.issueToken({ accountId: "agent-1", tokenId: token.tokenId, label: "store", verifierHash: token.verifierHash, expiresAt: null, at, author: AUTHOR });

    // Outside an admitted phase the port refuses before reading or writing.
    expect(() => port.agentToken("agent-1", first.tokenId)).toThrow(ExclusiveConnectionError);
    expect(() => port.tokenBound(first.tokenId, first.verifierHash)).toThrow(ExclusiveConnectionError);
    expect(() => issue(first, AT)).toThrow(ExclusiveConnectionError);

    await store.admission.run(() => {
      port.create("agent-1", "agent", AT, AUTHOR);
      expect(port.tokenBound(first.tokenId, first.verifierHash)).toBe(false);
      let mark = epoch(database);
      issue(first, AT);
      expect(epoch(database)).not.toBe(mark);
      expect(port.tokenBound(first.tokenId, second.verifierHash)).toBe(true);
      expect(machine.credential(first.tokenId)).toMatchObject({ principalId: "agent-1", kind: "agent_token", verifierHash: first.verifierHash, status: "active", revokedAt: null });

      mark = epoch(database);
      issue(second, LATER);
      expect(epoch(database)).not.toBe(mark);
      expect(machine.credential(first.tokenId)).toMatchObject({ status: "revoked", revokedAt: LATER });
      expect(port.account("agent-1", 5)!.tokens.map(token => [token.id, token.status])).toEqual([[second.tokenId, "active"], [first.tokenId, "revoked"]]);

      // Refusals and the no-op leave the fence where it was.
      mark = epoch(database);
      expect(() => issue(first, LATER)).toThrowError(conflict("token_exists"));
      expect(port.revokeToken({ accountId: "agent-1", tokenId: first.tokenId, at: LATER, author: AUTHOR })).toEqual({ changed: false });
      expect(epoch(database)).toBe(mark);

      expect(port.revokeToken({ accountId: "agent-1", tokenId: second.tokenId, at: LATER, author: AUTHOR })).toEqual({ changed: true });
      expect(epoch(database)).not.toBe(mark);
      expect(port.agentToken("agent-1", second.tokenId)).toEqual({ status: "revoked" });
      expect(tokenAudits(database).map(row => row.event_type)).toEqual(["account.token_issued", "account.token_issued", "account.token_revoked"]);
    });
  });
});

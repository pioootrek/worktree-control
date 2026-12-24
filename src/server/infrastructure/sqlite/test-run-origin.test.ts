import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { emptyTelemetry } from "@/server/modules/verification";
import type { ClaimHolderBinding, TestIntentOrigin, TestRunOrigin } from "@/server/state-store";
import { legacySourceEvidence } from "@/server/test-source-attribution";
import type { TestRun } from "@/shared/contracts";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { schemaTriggersAt, securityTriggersAt } from "./security-coverage";
import { testRunOriginFenceTriggers, testRunOriginTriggers } from "./test-run-origin-migration";
import { TestRunQueries } from "./test-run-queries";

/**
 * The immutable origin of a test run (schema 62): what the store accepts, its
 * triggers against a direct writer, its retention with the run's details and
 * summary, and what decoding refuses.
 */
const databases: Database.Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

const WORKTREE = "/synthetic/app/worktree";
const REGISTRATION = "registration-1", OTHER = "registration-2", PROJECT = "project-1";
const TOKEN = { kind: "credential", credentialId: "installation-credential", generation: 3, path: "installation_token" } as const;
const AGENT = { kind: "credential", credentialId: "agent-credential", generation: 1, path: "agent_token" } as const;
const UNIX = { kind: "local_operator", installationId: "b".repeat(64), actor: "operator", via: "unix", mode: "open", policyGeneration: 0 } as const;
const INVALID = "Invalid test run origin.";

let image: Buffer | undefined;
function fixture() {
  if (!image) {
    const built = unmanagedFixtureDatabase(":memory:");
    try {
      initializeSchema(built, true, inspectSchema);
      const add = built.prepare(`INSERT INTO projects(id,name,repository_path,port,launch_preset,executable,args_json,
        healthcheck_path,startup_timeout_ms,created_at,updated_at) VALUES(?,?,?,?,'node','node','[]','/',45000,'now','now')`);
      add.run(REGISTRATION, "App", "/synthetic/app", 4100);
      add.run(OTHER, "Other", "/synthetic/other", 4101);
      image = built.serialize();
    } finally { built.close(); }
  }
  const db = unmanagedFixtureDatabase(image);
  databases.push(db);
  db.pragma("foreign_keys=ON");
  const store = new TestRunQueries(db);
  const count = (table: string) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
  return { db, store, count };
}

// Near the real clock: summaries older than 30 days are pruned on every terminal save.
let clock = Date.now() - 3_600_000;
function run(overrides: Partial<TestRun> = {}): TestRun {
  return {
    id: randomUUID(), projectId: REGISTRATION, worktreePath: WORKTREE, worktreeHead: "abc", worktreeBranch: "main", worktreeDirty: false,
    presetId: "node:test", presetName: "test", adapter: "node", actor: "installation", phase: "queued", queuePosition: null,
    executable: "pnpm", args: ["test"], cwd: WORKTREE, queuedAt: new Date(clock += 1_000).toISOString(), startedAt: null, finishedAt: null,
    exitCode: null, signal: null, error: null, logs: [], environmentMode: "clean", environmentProfile: "unit", inheritedServerProfile: null,
    environmentVariableNames: [], source: legacySourceEvidence(), telemetry: emptyTelemetry("observed"), ...overrides,
  };
}
const finished = (value: TestRun): TestRun => ({ ...value, phase: "passed", exitCode: 0,
  telemetry: { ...emptyTelemetry("observed"), cleanup: "confirmed", finalizedAt: value.queuedAt } });

type Credential = Extract<ClaimHolderBinding, { kind: "credential" }>;
function origin(key: string | null, binding: Credential = TOKEN, overrides: Partial<TestRunOrigin> = {}): TestRunOrigin {
  const principal = binding.path === "agent_token" || binding.path === "provider_session"
    ? { kind: "account", accountId: "account-1" } as const : { kind: "installation" } as const;
  const intent: TestIntentOrigin | null = key === null ? null : {
    principal, credentialId: binding.credentialId, credentialGeneration: binding.generation, projectId: PROJECT,
    worktree: WORKTREE, preset: "node:test", key, digest: "d".repeat(64), digestVersion: 1,
  };
  return { registrationId: REGISTRATION, projectId: PROJECT, mappingVersion: 1, reservationId: null, principal,
    session: { id: "c0000000-0000-4000-8000-000000000001", generation: 1, binding }, args: [], intent, ...overrides };
}
const operator = (mode: "open" | "token" | "better-auth", principal: TestRunOrigin["principal"]): TestRunOrigin =>
  origin(null, TOKEN, { principal, session: { id: "c0000000-0000-4000-8000-000000000002", generation: 1, binding: { ...UNIX, mode } } });
const refusal = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as Error).message; } return "accepted"; };

describe("a stored test run origin", () => {
  it("is written with the run and its summary, reads back unchanged and stays outside the legacy key namespace", () => {
    const { db, store } = fixture(), saved = run(), value = origin("key-1", AGENT, { args: ["--grep", "zażółć \" \\ \u0001"], reservationId: randomUUID() });
    store.saveTestRun(saved, "key-1", undefined, value);
    expect(store.getTestRunOrigin(saved.id)).toEqual(value);
    expect(store.findTestRunIntents(AGENT.credentialId, AGENT.generation, "key-1")).toEqual([{ ...value, runId: saved.id }]);
    expect(store.testRunRegistrationId(saved.id)).toBe(REGISTRATION);
    expect(store.findTestRunByIdempotency(saved.actor, "key-1")).toBeNull();
    expect(db.prepare("SELECT idempotency_key FROM test_runs WHERE id=?").pluck().get(saved.id)).toBeNull();
    expect(db.prepare("SELECT count(*) FROM test_run_summaries WHERE run_id=?").pluck().get(saved.id)).toBe(1);
    // Later checkpoints of the run neither need nor change the origin.
    store.saveTestRun({ ...saved, phase: "running" });
    expect(store.getTestRunOrigin(saved.id)).toEqual(value);
    expect(() => store.saveTestRun(saved, "key-1", undefined, value)).toThrow(/immutable/);
  });

  it.each([
    ["an unkeyed installation enqueue", origin(null), undefined],
    ["an anonymous installation", origin("k", { ...TOKEN, credentialId: "anonymous-installation", generation: 0, path: "anonymous_installation" }), "k"],
    ["a provider session", origin("k", { ...TOKEN, path: "provider_session" }), "k"],
    ["a registration without a project", { ...origin("k"), projectId: null, intent: { ...origin("k").intent!, projectId: null } }, "k"],
    ["the operator with accounts", operator("better-auth", { kind: "operator" }), undefined],
    ["the unix installation actor", operator("token", { kind: "installation" }), "ignored-by-intents"],
  ])("accepts %s", (_label, value, key) => {
    const { store } = fixture(), saved = run();
    store.saveTestRun(saved, key, undefined, value);
    expect(store.getTestRunOrigin(saved.id)).toEqual(value);
  });

  const keyed = origin("k"), intent = keyed.intent!;
  const invalid: ReadonlyArray<readonly [string, unknown, Partial<TestRun>?, (string | undefined)?]> = [
    ["an unknown field", { ...keyed, token: "secret" }],
    ["an unknown session field", { ...keyed, session: { ...keyed.session, presentation: "secret" } }],
    ["no session", { ...keyed, session: undefined }],
    ["a session ID that is no UUID", { ...keyed, session: { ...keyed.session, id: "session" } }],
    ["session generation 0", { ...keyed, session: { ...keyed.session, generation: 0 } }],
    ["an undeclared project", { ...keyed, projectId: undefined }],
    ["more than 32 arguments", { ...keyed, args: Array.from({ length: 33 }, () => "a") }],
    ["an account principal on the installation token", { ...origin(null), principal: { kind: "account", accountId: "account-1" } }, {}, undefined],
    ["the installation principal on an agent token", { ...origin(null, AGENT), principal: { kind: "installation" } }, {}, undefined],
    ["the operator principal on a credential", { ...origin(null), principal: { kind: "operator" } }, {}, undefined],
    ["the operator principal outside account mode", operator("open", { kind: "operator" }), {}, undefined],
    ["the installation principal on the unix socket in account mode", operator("better-auth", { kind: "installation" }), {}, undefined],
    ["an operator with an intent", { ...operator("open", { kind: "installation" }), intent }],
    ["an intent of another credential", { ...keyed, intent: { ...intent, credentialId: "other" } }],
    ["an intent of another generation", { ...keyed, intent: { ...intent, credentialGeneration: 4 } }],
    ["an intent of another project", { ...keyed, intent: { ...intent, projectId: null } }],
    ["an intent of another principal", { ...keyed, intent: { ...intent, principal: { kind: "operator" } } }],
    ["a malformed digest", { ...keyed, intent: { ...intent, digest: "d".repeat(63) } }],
    ["no digest version", { ...keyed, intent: { ...intent, digestVersion: undefined } }],
    ["an intent for another worktree than the run's", { ...keyed, intent: { ...intent, worktree: "/synthetic/app" } }],
    ["an intent for another preset than the run's", { ...keyed, intent: { ...intent, preset: "node:build" } }],
    ["an intent for another key than the enqueue's", keyed, {}, "other"],
    // The proof is never rebuilt from the key alone.
    ["a keyed credential enqueue without its intent", origin(null), {}, "k"],
    ["an intent on an unkeyed enqueue", keyed, {}, undefined],
    ["another registration than the run's", { ...keyed, registrationId: OTHER }],
    ["a run that is not queued", keyed, { phase: "running" }],
  ];
  const refused = invalid.map((row) => ({ label: row[0], value: row[1], overrides: row[2], key: row.length === 4 ? row[3] : "k" }));
  it.each(refused)("refuses $label and stores nothing of the run", ({ value, overrides, key }) => {
    const { store, count } = fixture(), saved = run(overrides);
    expect(() => store.saveTestRun(saved, key, undefined, value as TestRunOrigin)).toThrow(INVALID);
    expect(store.getTestRun(saved.id)).toBeNull();
    expect([count("test_run_origins"), count("test_run_summaries")]).toEqual([0, 0]);
  });

  it("has no origin for a run saved without one, and refuses a legacy requester beside an origin", () => {
    const { store, count } = fixture(), legacy = run();
    store.saveTestRun(legacy, "legacy");
    expect(store.getTestRunOrigin(legacy.id)).toBeNull();
    expect(store.findTestRunByIdempotency(legacy.actor, "legacy")?.id).toBe(legacy.id);
    const requester = { principalId: "p", credentialId: "c", projectId: REGISTRATION, sessionOwner: "installation", reservationId: null, leaseTokenHash: null };
    expect(() => store.saveTestRun(run(), undefined, requester, origin(null))).toThrow("Conflicting test requester.");
    expect(count("test_runs")).toBe(1);
  });

  it("keeps an intent key unique within one credential generation only", () => {
    const { store, count } = fixture(), first = run(), repeated = run(), rotated = run(), other = run();
    store.saveTestRun(first, "same", undefined, origin("same"));
    expect(() => store.saveTestRun(repeated, "same", undefined, origin("same"))).toThrow("invalid test run origin");
    expect(store.getTestRun(repeated.id)).toBeNull();
    store.saveTestRun(rotated, "same", undefined, origin("same", { ...TOKEN, generation: 4 }));
    store.saveTestRun(other, "same", undefined, origin("same", AGENT));
    // Unkeyed runs of one credential never collide.
    store.saveTestRun(run(), undefined, undefined, origin(null));
    store.saveTestRun(run(), undefined, undefined, origin(null));
    expect(count("test_run_origins")).toBe(5);
    expect(store.findTestRunIntents(TOKEN.credentialId, 3, "same").map(found => found.runId)).toEqual([first.id]);
    expect(store.findTestRunIntents(TOKEN.credentialId, 4, "same").map(found => found.runId)).toEqual([rotated.id]);
    expect(store.findTestRunIntents(TOKEN.credentialId, 5, "same")).toEqual([]);
    expect(store.findTestRunIntents(AGENT.credentialId, 1, "Same")).toEqual([]);
  });
});

describe("the origin guards against a direct writer", () => {
  const INSERT = "INSERT INTO test_run_origins(run_id,credential_id,credential_generation,intent_key,origin_json) VALUES(?,?,?,?,?)";
  const json = JSON.stringify(origin(null));

  it("inserts only for a queued run of the same registration, once", () => {
    const { db, store } = fixture(), queued = run(), running = run({ phase: "running" }), foreign = run({ projectId: OTHER });
    for (const value of [queued, running, foreign]) store.saveTestRun(value);
    const insert = (id: string, verb = "INSERT") => refusal(() => db.prepare(INSERT.replace("INSERT", verb)).run(id, null, null, null, json));
    expect(insert(randomUUID())).toBe("invalid test run origin");
    expect(insert(running.id)).toBe("invalid test run origin");
    expect(insert(foreign.id)).toBe("invalid test run origin");
    expect(insert(queued.id)).toBe("accepted");
    expect(insert(queued.id)).toBe("invalid test run origin");
    expect(insert(queued.id, "INSERT OR REPLACE")).toBe("invalid test run origin");
  });

  it("keeps the key columns equal to the stored proof and the text bounded JSON", () => {
    const { db, store } = fixture(), value = run(), keyedJson = JSON.stringify(origin("k"));
    store.saveTestRun(value);
    const insert = (...columns: unknown[]) => refusal(() => db.prepare(INSERT).run(value.id, ...columns));
    for (const columns of [[null, null, null, keyedJson], ["other", 3, "k", keyedJson], [TOKEN.credentialId, 4, "k", keyedJson],
      [TOKEN.credentialId, 3, "other", keyedJson], [TOKEN.credentialId, 3, "k", json],
      [null, null, null, JSON.stringify({ ...origin(null), args: ["a".repeat(65_536)] })]]) {
      expect(insert(...columns)).toMatch(/CHECK constraint failed/);
    }
    expect(insert(null, null, null, "{")).not.toBe("accepted");
    expect(insert(TOKEN.credentialId, 3, "k", keyedJson)).toBe("accepted");
  });

  it("refuses every update, a delete while the run or its summary remains and a new run under a retained ID", () => {
    const { db, store, count } = fixture(), value = run();
    store.saveTestRun(value, "k", undefined, origin("k"));
    expect(refusal(() => db.prepare("UPDATE test_run_origins SET origin_json=origin_json").run())).toBe("immutable test run origin");
    expect(refusal(() => db.prepare("UPDATE test_run_origins SET run_id=?").run(randomUUID()))).toBe("immutable test run origin");
    const remove = () => refusal(() => db.prepare("DELETE FROM test_run_origins WHERE run_id=?").run(value.id));
    expect(remove()).toBe("retained test run origin");
    db.prepare("DELETE FROM test_runs WHERE id=?").run(value.id);
    // Only the summary is left: the origin stays, and its ID cannot name another run.
    expect(count("test_run_origins")).toBe(1);
    expect(remove()).toBe("retained test run origin");
    expect(refusal(() => store.saveTestRun(value))).toBe("retained test run identity");
    db.prepare("DELETE FROM test_run_summaries WHERE run_id=?").run(value.id);
    expect(count("test_run_origins")).toBe(0);
    expect(refusal(() => store.saveTestRun(value, "k", undefined, origin("k")))).toBe("accepted");
  });

  it.each([true, false])("trims the origin after the run and its summary are both gone, in either order (foreign keys %s)", enabled => {
    const { db, store, count } = fixture();
    db.pragma(`foreign_keys=${enabled ? "ON" : "OFF"}`);
    const statements = ["DELETE FROM test_runs WHERE id=?", "DELETE FROM test_run_summaries WHERE run_id=?"];
    for (const order of [statements, [...statements].reverse()]) {
      const value = run(), neighbour = run();
      store.saveTestRun(value, value.id, undefined, origin(value.id));
      store.saveTestRun(neighbour, neighbour.id, undefined, origin(neighbour.id));
      const before = count("test_run_origins");
      db.prepare(order[0]).run(value.id);
      expect(store.getTestRunOrigin(value.id)).not.toBeNull();
      db.prepare(order[1]).run(value.id);
      expect(store.getTestRunOrigin(value.id)).toBeNull();
      expect(count("test_run_origins")).toBe(before - 1);
      expect(store.getTestRunOrigin(neighbour.id)).not.toBeNull();
    }
  });

  it("fences each written and trimmed origin and lists its triggers from schema 62 only", () => {
    const { db, store } = fixture(), value = run();
    const epoch = () => db.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get();
    store.saveTestRun(value);
    const insertedFrom = epoch();
    db.prepare(INSERT).run(value.id, null, null, null, json);
    expect(epoch()).not.toBe(insertedFrom);
    db.prepare("DELETE FROM test_runs WHERE id=?").run(value.id);
    // `test_run_summaries` is not fenced itself, so this change comes from the trimmed origin.
    const trimmedFrom = epoch();
    db.prepare("DELETE FROM test_run_summaries WHERE run_id=?").run(value.id);
    expect(epoch()).not.toBe(trimmedFrom);

    const installed = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").pluck().all());
    const names = (list: ReadonlyArray<{ name: string }>) => list.map(trigger => trigger.name);
    expect(names(testRunOriginFenceTriggers)).toEqual(["insert", "update", "delete"].map(event => `security_test_run_origins_${event}`));
    for (const name of names([...testRunOriginFenceTriggers, ...testRunOriginTriggers])) {
      expect(installed.has(name), name).toBe(true);
      expect(names(schemaTriggersAt(62)), name).toContain(name);
      expect(names(schemaTriggersAt(61)), name).not.toContain(name);
    }
    for (const name of names(testRunOriginFenceTriggers)) expect(names(securityTriggersAt(62))).toContain(name);
  });
});

describe("retention and decoding", () => {
  it("survives the pruning of run details while the summary remains", () => {
    const { store, count } = fixture(), first = run();
    store.saveTestRun(first, "first", undefined, origin("first"));
    store.saveTestRun(finished(first));
    for (let index = 0; index < 50; index += 1) store.saveTestRun(finished(run()));
    expect(store.getTestRun(first.id)).toBeNull();
    expect(count("test_runs")).toBe(50);
    expect(store.testRunRegistrationId(first.id)).toBe(REGISTRATION);
    expect(store.getTestRunOrigin(first.id)).toEqual(origin("first"));
    // The intent is found; without run details it proves no outcome or cleanup.
    expect(store.findTestRunIntents(TOKEN.credentialId, 3, "first")).toMatchObject([{ runId: first.id }]);
    expect(() => store.saveTestRun(run(), "first", undefined, origin("first"))).toThrow("invalid test run origin");
  });

  /** A direct change of one stored origin, past the guards, as only tampering makes it. */
  function tampered(change: (db: Database.Database, runId: string) => void) {
    const f = fixture(), value = run();
    f.store.saveTestRun(value, "k", undefined, origin("k"));
    f.db.exec("DROP TRIGGER test_run_origin_update");
    f.db.pragma("ignore_check_constraints=ON");
    change(f.db, value.id);
    return { ...f, value };
  }
  const rewrite = (json: string) => (db: Database.Database) => { db.prepare("UPDATE test_run_origins SET origin_json=?").run(json); };
  const stored = origin("k");
  it.each([
    ["reordered fields", rewrite(JSON.stringify(Object.fromEntries(Object.entries(stored).reverse())))],
    ["added whitespace", rewrite(JSON.stringify(stored, null, 1))],
    ["an added field", rewrite(JSON.stringify({ ...stored, note: "x" }))],
    ["another principal", rewrite(JSON.stringify({ ...stored, principal: { kind: "operator" } }))],
    ["an intent of another principal", rewrite(JSON.stringify({ ...stored, intent: { ...stored.intent, principal: { kind: "account", accountId: "account-9" } } }))],
    ["another registration", rewrite(JSON.stringify({ ...stored, registrationId: OTHER }))],
    ["another worktree in the intent", rewrite(JSON.stringify({ ...stored, intent: { ...stored.intent, worktree: "/elsewhere" } }))],
    ["a removed intent", rewrite(JSON.stringify({ ...stored, intent: null }))],
    ["another worktree on the run", (db: Database.Database, id: string) => { db.prepare("UPDATE test_runs SET worktree_path='/elsewhere' WHERE id=?").run(id); }],
    ["another preset on the run", (db: Database.Database, id: string) => { db.prepare("UPDATE test_runs SET preset_id='node:build' WHERE id=?").run(id); }],
    ["a summary of another registration", (db: Database.Database, id: string) => { db.prepare("UPDATE test_run_summaries SET project_id=? WHERE run_id=?").run(OTHER, id); }],
  ])("refuses an intent with %s", (_label, change) => {
    const { store } = tampered(change);
    expect(() => store.findTestRunIntents(TOKEN.credentialId, 3, "k")).toThrow(INVALID);
  });

  it("refuses key columns forged for another credential, although the origin itself still decodes", () => {
    const { store, value } = tampered(db => { db.prepare("UPDATE test_run_origins SET credential_id='victim',credential_generation=9,intent_key='z'").run(); });
    expect(() => store.findTestRunIntents("victim", 9, "z")).toThrow(INVALID);
    expect(store.findTestRunIntents(TOKEN.credentialId, 3, "k")).toEqual([]);
    expect(store.getTestRunOrigin(value.id)).toEqual(stored);
  });

  it("refuses a run and a summary that name different registrations", () => {
    const { store, value } = tampered((db, id) => { db.prepare("UPDATE test_run_summaries SET project_id=? WHERE run_id=?").run(OTHER, id); });
    expect(() => store.testRunRegistrationId(value.id)).toThrow("Inconsistent test run registration.");
  });
});

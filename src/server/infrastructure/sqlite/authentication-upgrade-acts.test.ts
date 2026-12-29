// test-tier: heavy (file fixtures and full upgrade cycles)
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { createControllerBackup } from "../../controller-backup";
import { acknowledgeRecoveredBackupHandoff, preflightSecurityRecoveryHandoff } from "../../modules/backups";
import { AuthenticationService } from "../../modules/authentication";
import { SqliteStateStore } from "./sqlite-state-store";
import { SecurityFence, securityFenceRoot } from "./security-fence";
import { maintainSqliteSecurityFence } from "./security-maintenance";
import { applySqliteUpgrade, inspectSqliteUpgrade, type UpgradeBackup } from "./upgrade-maintenance";
import { upgradePlanHash, upgradePlanPath, type UpgradePlan } from "./upgrade-plan";
import { MAPPING_ACT_DOMAIN } from "./mapping-upgrade-acts";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { validateDatabase } from "./database-validation";
import { AUTHENTICATION_CONVERSION_TARGET, parseStoredPolicy, readStoredPolicy, readStrictStoredPolicy } from "./authentication-policy-record";
import { CONVERT_LEGACY_AUTHENTICATION, describeAuthentication, GENERATE_TOKEN_AFTER_CONVERSION, LEGACY_GENERATION_LIMIT, normaliseAuthenticationDecisions } from "./authentication-upgrade-acts";
import { createFencedAt49, createFencedDatabase, openStoreAt } from "./fixtures/released-schema";

/**
 * The authentication domain of the explicit upgrade (from target 63): the
 * confirmed conversion of the retired `legacy` mode to `token` without a token,
 * and every other mode kept exactly. Synthetic fixtures only.
 */
const CYCLE = 60_000;
const DECISION = { convertLegacyTo: "token" };
const HANDOFF = { preflight: (database: string) => { preflightSecurityRecoveryHandoff(database); }, acknowledge: acknowledgeRecoveredBackupHandoff };
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const newPaths = (): AppPaths => { const root = mkdtempSync(join(tmpdir(), "authentication-upgrade-")); roots.push(root); return resolveAppPaths(join(root, "data"), join(root, "state")); };
const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), "state.sqlite3");
const witnessFile = (paths: AppPaths) => join(securityFenceRoot(canonical(paths)), "witness.json");
const witness = (paths: AppPaths) => (JSON.parse(readFileSync(witnessFile(paths), "utf8")) as { payload: { state: string; policy: unknown } }).payload;
const raw = <T,>(paths: AppPaths, read: (database: Database.Database) => T): T => {
  const database = new Database(paths.databasePath, { readonly: true, fileMustExist: true });
  try { return read(database); } finally { database.close(); }
};
const stored = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").pluck().get() as string);
const audit = (paths: AppPaths, event: string) => raw(paths, database => database.prepare("SELECT actor,details_json FROM controller_audit_events WHERE event_type=?").all(event) as Array<{ actor: string; details_json: string }>);
/** Stores the exact text as the policy outside the owner, then confirms the fence over the result, as a released build would have left it. */
function storePolicy(paths: AppPaths, text: string): void {
  const database = unmanagedFixtureDatabase(paths.databasePath);
  try {
    database.prepare("UPDATE controller_settings SET value_json=? WHERE key='authentication'").run(text);
    SecurityFence.attach(canonical(paths), database, true);
  } finally { database.close(); }
}
const syntheticToken = () => {
  const id = randomUUID(), token = `wsi_${id}_${"5".repeat(64)}`;
  return { token, record: { id, prefix: `wsi_${id}`, verifierHash: sha(token), createdAt: "2026-11-09T12:00:00.000Z" } };
};
/** A fenced released schema-49 installation with the given stored policy text. */
function at49(policy: unknown): AppPaths {
  const paths = newPaths();
  createFencedAt49(paths.databasePath);
  storePolicy(paths, typeof policy === "string" ? policy : JSON.stringify(policy));
  return paths;
}
const backups = (paths: AppPaths, calls = { count: 0 }): UpgradeBackup => async source => {
  calls.count++;
  const destination = join(paths.dataDirectory, "..", `backup-${randomUUID()}`);
  return { root: destination, manifest: await createControllerBackup(source, destination, { applicationVersion: "test", attachmentDirectory: paths.knowledgeAttachmentDirectory }) };
};
/** What a refusal leaves alone: the database, its witness and the plan file. */
const untouched = (paths: AppPaths) => ({ database: sha(readFileSync(paths.databasePath)), policy: stored(paths), witness: readFileSync(witnessFile(paths), "utf8"),
  plan: existsSync(upgradePlanPath(canonical(paths))) ? readFileSync(upgradePlanPath(canonical(paths)), "utf8") : null });
interface Refusal { code: string; message: string; nextStep: string; committed: boolean; state?: string; details?: { findings: Array<{ table: string; id: string; problem: string }> } }
async function refusal(operation: () => unknown): Promise<Refusal> {
  try { await operation(); } catch (error) { return error as Refusal; }
  throw new Error("expected a refusal");
}
async function upgrade(paths: AppPaths, decisions?: unknown) {
  const inspection = inspectSqliteUpgrade(paths, undefined, decisions);
  expect(inspection).toMatchObject({ state: "upgrade_needed", target: 64 });
  return { inspection, result: await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths)) };
}
function resume(paths: AppPaths, mode: "token" | "open" | "better-auth" = "token") {
  const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
  return maintainSqliteSecurityFence(paths, { action: "resume", expect: status.preflight, mode }, HANDOFF);
}
const offline = (store: SqliteStateStore) => new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline");
const converted = (generation: number) => ({ mode: "token", token: null, generation, requiresTokenGeneration: true });

it("starts converting at schema 63, within the supported schema", () => {
  expect(AUTHENTICATION_CONVERSION_TARGET).toBe(63);
  expect(SUPPORTED_SCHEMA_VERSION).toBeGreaterThanOrEqual(AUTHENTICATION_CONVERSION_TARGET);
});

describe("the confirmed conversion of a legacy installation", () => {
  it.each([["a dormant token", true], ["no token", false]] as const)("with %s stores token mode without a token, and only the offline command issues one", async (_name, dormant) => {
    const old = syntheticToken(), paths = at49({ mode: "legacy", token: dormant ? old.record : null, generation: 4 });
    const { inspection, result } = await upgrade(paths, DECISION);
    expect(inspection.decisions).toMatchObject({ authentication: DECISION });
    expect(inspection.review).toMatchObject({ authentication: { policy: "convert", generation: 4, clearsToken: dormant } });
    expect(inspection.plan!.acts.filter(act => act.kind === CONVERT_LEGACY_AUTHENTICATION))
      .toEqual([{ kind: CONVERT_LEGACY_AUTHENTICATION, payload: { from: "legacy", to: "token", generation: 4, clearsToken: dormant } }]);
    expect(inspection.acts).toContain(GENERATE_TOKEN_AFTER_CONVERSION);
    // No line of any domain promises the mode or the token this plan changes.
    expect(inspection.acts!.join("\n")).not.toMatch(/Kept unchanged:[^.]*(authentication mode|installation token)/);
    expect(result).toMatchObject({ state: "current", schemaVersion: 64 });
    expect(JSON.parse(stored(paths))).toEqual(converted(5));
    expect(witness(paths)).toMatchObject({ state: "confirmed", policy: { mode: "token", generation: 5 } });
    expect(audit(paths, "authentication.legacy_converted")).toEqual([{ actor: "local-cli", details_json: JSON.stringify({ mode: "token", tokenPrefix: null, generation: 5 }) }]);
    // Neither the plan, its output nor the audit names the cleared token.
    const written = JSON.stringify([inspection, result, raw(paths, database => database.prepare("SELECT details_json FROM controller_audit_events").all())]);
    for (const secret of [old.token, old.record.id, old.record.prefix, old.record.verifierHash]) expect(written).not.toContain(secret);

    // The database is current and admitted; a second inspect needs nothing and a repeated apply writes nothing.
    expect(inspectSqliteUpgrade(paths)).toMatchObject({ state: "current" });
    const calls = { count: 0 }, before = untouched(paths);
    expect(await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls))).toMatchObject({ alreadyApplied: true });
    expect(calls.count).toBe(0); expect(untouched(paths)).toEqual(before);
    const store = new SqliteStateStore(paths.databasePath);
    try {
      expect(store.getAuthenticationPolicy()).toEqual(converted(5));
      expect(() => new AuthenticationService(store).generateToken("fixture")).toThrow("auth token generate");
      expect(store.getAuthenticationPolicy()).toEqual(converted(5));
      const issued = offline(store).generateToken("local-cli");
      expect(issued.token).not.toBe(old.token);
      expect(store.getAuthenticationPolicy()).toEqual({ mode: "token", token: expect.objectContaining({ verifierHash: sha(issued.token) }), generation: 6 });
    } finally { store.close(); }
    new SqliteStateStore(paths.databasePath).close();
  }, CYCLE);

  it("converts the highest generation that leaves room for the new token, and refuses the next one before any plan", async () => {
    expect(LEGACY_GENERATION_LIMIT).toBe(Number.MAX_SAFE_INTEGER - 2);
    const over = at49({ mode: "legacy", token: null, generation: LEGACY_GENERATION_LIMIT + 1 }), before = untouched(over);
    for (const decisions of [DECISION, undefined]) {
      expect(await refusal(() => inspectSqliteUpgrade(over, undefined, decisions))).toMatchObject({ code: "upgrade_authentication_malformed", committed: false });
      expect(untouched(over)).toEqual(before);
    }
    const paths = at49({ mode: "legacy", token: null, generation: LEGACY_GENERATION_LIMIT });
    await upgrade(paths, DECISION);
    const store = new SqliteStateStore(paths.databasePath);
    try {
      offline(store).generateToken("local-cli");
      expect(store.getAuthenticationPolicy()).toMatchObject({ mode: "token", generation: Number.MAX_SAFE_INTEGER });
    } finally { store.close(); }
    new SqliteStateStore(paths.databasePath).close();
  }, CYCLE);

  it("converts the policy step 25 writes on an installation older than it, after the fence's establishment", async () => {
    const paths = newPaths();
    mkdirSync(paths.dataDirectory, { recursive: true, mode: 0o700 });
    const database = unmanagedFixtureDatabase(paths.databasePath);
    try { database.exec(readFileSync(new URL("./fixtures/schema-v12.sql", import.meta.url), "utf8")); } finally { database.close(); }
    chmodSync(paths.databasePath, 0o600);
    // Before the fence exists there is nothing to decide yet: the state is reported with or without the decision.
    expect(inspectSqliteUpgrade(paths, undefined, DECISION)).toMatchObject({ state: "pre_fence", nextStep: "auth fence establish" });
    const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
    expect(maintainSqliteSecurityFence(paths, { action: "establish", expect: status.preflight }, HANDOFF)).toMatchObject({ trusted: true, schemaVersion: 64 });
    // Schema 64 with the marker pending: the historical policy is kept, and ordinary access asks for the upgrade.
    expect(JSON.parse(stored(paths))).toEqual({ mode: "legacy", token: null, generation: 0 });
    expect(await refusal(() => new SqliteStateStore(paths.databasePath))).toMatchObject({ code: "upgrade_required", nextStep: "upgrade inspect" });
    expect(await refusal(() => inspectSqliteUpgrade(paths))).toMatchObject({ code: "upgrade_legacy_confirmation_required" });
    await upgrade(paths, DECISION);
    expect(JSON.parse(stored(paths))).toEqual(converted(1));
    new SqliteStateStore(paths.databasePath).close();
  }, CYCLE);

  it("binds the decision and the policy in the plan: a forged plan and a policy changed after inspect are refused before a backup", async () => {
    const paths = at49({ mode: "legacy", token: null, generation: 1 }), planFile = upgradePlanPath(canonical(paths));
    const inspection = inspectSqliteUpgrade(paths, undefined, DECISION), text = readFileSync(planFile, "utf8"), calls = { count: 0 };
    const acts = (payload: Record<string, unknown>) => inspection.plan!.acts.map(act => act.kind === CONVERT_LEGACY_AUTHENTICATION ? { ...act, payload: { ...(act.payload as Record<string, unknown>), ...payload } } : act);
    const review = inspection.plan!.review as Record<string, object>;
    const forged: UpgradePlan[] = [
      { ...inspection.plan!, decisions: { ...inspection.plan!.decisions, authentication: {} } },
      { ...inspection.plan!, acts: inspection.plan!.acts.filter(act => act.kind !== CONVERT_LEGACY_AUTHENTICATION) },
      { ...inspection.plan!, acts: acts({ generation: 7 }), review: { ...review, authentication: { ...review.authentication, generation: 7 } } },
      { ...inspection.plan!, acts: acts({ clearsToken: true }) },
    ];
    for (const plan of forged) {
      const planHash = upgradePlanHash(plan);
      writeFileSync(planFile, JSON.stringify({ payload: plan, sha256: planHash }), { mode: 0o600 });
      const before = untouched(paths);
      expect(await refusal(() => applySqliteUpgrade(paths, { expect: planHash }, backups(paths, calls)))).toMatchObject({ code: "upgrade_plan_unproposed", committed: false });
      expect(untouched(paths)).toEqual(before);
    }
    writeFileSync(planFile, text, { mode: 0o600 });
    storePolicy(paths, JSON.stringify({ mode: "legacy", token: null, generation: 2 }));
    expect(await refusal(() => applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls)))).toMatchObject({ code: "upgrade_base_changed", committed: false });
    expect(calls.count).toBe(0);
    expect(JSON.parse(stored(paths))).toEqual({ mode: "legacy", token: null, generation: 2 });
  }, CYCLE);
});

describe("the operator's decision", () => {
  it("is required for legacy mode: the refusal names it and the next steps, and writes no plan", async () => {
    const old = syntheticToken(), paths = at49({ mode: "legacy", token: old.record, generation: 0 }), before = untouched(paths);
    for (const decisions of [undefined, {}]) {
      const refused = await refusal(() => inspectSqliteUpgrade(paths, undefined, decisions));
      expect(refused).toMatchObject({ code: "upgrade_legacy_confirmation_required", nextStep: "upgrade inspect", committed: false,
        details: { findings: [expect.objectContaining({ table: "decisions", id: "convertLegacyTo" })] } });
      for (const text of ['"convertLegacyTo": "token"', "upgrade inspect --decisions", "auth token generate"]) expect(refused.message).toContain(text);
      for (const secret of [old.record.id, old.record.verifierHash]) expect(JSON.stringify([refused.message, refused.details])).not.toContain(secret);
      expect(untouched(paths)).toEqual(before);
    }
    // A plan of an earlier confirmed inspection stays as it was.
    inspectSqliteUpgrade(paths, undefined, DECISION);
    const planned = untouched(paths);
    expect(planned.plan).not.toBeNull();
    expect(await refusal(() => inspectSqliteUpgrade(paths))).toMatchObject({ code: "upgrade_legacy_confirmation_required" });
    expect(untouched(paths)).toEqual(planned);
  }, CYCLE);

  it.each([["open", "open"], ["better-auth", "better-auth"], ["legacy", "legacy"], ["null", null], ["a boolean", true], ["an object", { mode: "token" }], ["another case", "TOKEN"]] as const)(
    "is only token: %s is refused by its shape, before any lock or database", async (_name, value) => {
      const refused = await refusal(() => inspectSqliteUpgrade(newPaths(), undefined, { convertLegacyTo: value }));
      expect(refused).toMatchObject({ code: "upgrade_decisions_invalid", committed: false });
      expect(refused.details!.findings).toEqual([expect.objectContaining({ table: "decisions", id: "convertLegacyTo" })]);
    });

  it("is normalised to itself or to nothing", () => {
    expect(normaliseAuthenticationDecisions({})).toEqual({});
    expect(normaliseAuthenticationDecisions(DECISION)).toEqual(DECISION);
    expect(() => normaliseAuthenticationDecisions({ convertLegacyTo: undefined })).toThrow("upgrade_decisions_invalid");
    expect(() => normaliseAuthenticationDecisions({ other: "token" })).toThrow("upgrade_decisions_invalid");
    // Its key belongs to this domain alone.
    expect(MAPPING_ACT_DOMAIN.decisionKeys).not.toContain("convertLegacyTo");
  });

  it.each(["open", "token", "better-auth"])("is refused for a stored %s mode, which needs no conversion", async mode => {
    const paths = at49({ mode, token: null, generation: 2 }), before = untouched(paths);
    const refused = await refusal(() => inspectSqliteUpgrade(paths, undefined, DECISION));
    expect(refused).toMatchObject({ code: "upgrade_decisions_invalid", committed: false, details: { findings: [expect.objectContaining({ id: "convertLegacyTo" })] } });
    expect(untouched(paths)).toEqual(before);
  });
});

describe("every other stored policy", () => {
  const { token, record } = syntheticToken();
  it.each([
    ["open without a token", { mode: "open", token: null, generation: 0 }],
    ["open with a dormant token", { mode: "open", token: record, generation: 3 }],
    ["token without a token", { mode: "token", token: null, generation: 0 }],
    ["token with its active token, at the last generation", { mode: "token", token: record, generation: Number.MAX_SAFE_INTEGER }],
    ["better-auth with a dormant token", { mode: "better-auth", token: record, generation: 9 }],
  ])("%s is kept byte for byte, without an act", async (_name, policy) => {
    const paths = at49(policy), text = stored(paths);
    const { inspection } = await upgrade(paths);
    expect(inspection.plan!.acts.map(act => act.kind)).not.toContain(CONVERT_LEGACY_AUTHENTICATION);
    expect(inspection.review).toMatchObject({ authentication: { policy: "keep", mode: policy.mode, tokenStored: policy.token !== null } });
    expect(inspection.acts).toContain(`Kept unchanged: the authentication mode ${policy.mode} and ${policy.token ? "the installation token" : "the absence of an installation token"}.`);
    for (const secret of [token, record.id, record.verifierHash]) expect(JSON.stringify(inspection)).not.toContain(secret);
    expect(stored(paths)).toBe(text);
    expect(audit(paths, "authentication.legacy_converted")).toEqual([]);
    expect(witness(paths)).toMatchObject({ state: "confirmed", policy: { mode: policy.mode, generation: policy.generation } });
    new SqliteStateStore(paths.databasePath).close();
  }, CYCLE);

  it("a converted policy that still requires a token is kept by a later upgrade, which needs no second conversion", () => {
    const paths = at49(converted(1)), before = stored(paths);
    expect(inspectSqliteUpgrade(paths)).toMatchObject({ state: "upgrade_needed", review: { authentication: { policy: "keep", mode: "token", tokenStored: false } } });
    expect(stored(paths)).toBe(before);
    expect(raw(paths, readStrictStoredPolicy)).toEqual(converted(1));
  });

  it("describes the kept and the cleared token without naming it", () => {
    expect(describeAuthentication([], { policy: "convert", generation: 0, clearsToken: true })[1]).toBe("The installation token stored but unused in legacy mode is cleared. It never becomes valid.");
    expect(describeAuthentication([], { policy: "convert", generation: 0, clearsToken: false })[1]).toBe("No installation token is stored, and this plan issues none.");
  });
});

describe("a malformed stored policy", () => {
  const { record } = syntheticToken(), json = (value: unknown) => JSON.stringify(value);
  /** Each passes the historical validation every released version applied, so only the upgrade's strict reading refuses it. */
  it.each([
    ["a duplicate field", '{"mode":"token","mode":"legacy","token":null,"generation":0}'],
    ["an unknown field", json({ mode: "legacy", token: null, generation: 0, note: "x" })],
    ["a token ID that is no UUID", json({ mode: "legacy", token: { ...record, id: "fixture" }, generation: 0 })],
    ["a token prefix of another ID", json({ mode: "token", token: { ...record, prefix: "wsi_other" }, generation: 0 })],
    ["a verifier that is no digest", json({ mode: "legacy", token: { ...record, verifierHash: "secret-looking-value" }, generation: 0 })],
    ["an unknown token field", json({ mode: "open", token: { ...record, note: "x" }, generation: 0 })],
    ["a generation beyond the safe integers", '{"mode":"open","token":null,"generation":9007199254740993}'],
  ])("with %s is refused with one fixed finding, before a plan", async (_name, text) => {
    const database = new Database(":memory:");
    try {
      database.exec("CREATE TABLE controller_settings(key TEXT PRIMARY KEY, value_json TEXT NOT NULL)");
      database.prepare("INSERT INTO controller_settings VALUES('authentication',?)").run(text);
      expect(() => readStoredPolicy(database)).not.toThrow();
      expect(() => readStrictStoredPolicy(database)).toThrow();
    } finally { database.close(); }
    // The witness stores a safe generation, so that one cannot be fenced at all.
    if (text.includes("9007199254740993")) return;
    const paths = at49(text), before = untouched(paths);
    for (const decisions of [undefined, DECISION]) {
      const refused = await refusal(() => inspectSqliteUpgrade(paths, undefined, decisions));
      expect(refused).toMatchObject({ code: "upgrade_authentication_malformed", committed: false });
      expect(refused.details!.findings).toEqual([{ table: "controller_settings", id: "authentication", problem: "the stored authentication policy is malformed" }]);
      expect(untouched(paths)).toEqual(before);
    }
  });

  it("carries the required token generation only as true, in token mode and without a token, at every reader", () => {
    expect(parseStoredPolicy(json(converted(1)))).toEqual(converted(1));
    for (const policy of [{ ...converted(1), requiresTokenGeneration: false }, { ...converted(1), requiresTokenGeneration: null }, { ...converted(1), token: record },
      ...["legacy", "open", "better-auth"].map(mode => ({ ...converted(1), mode }))]) {
      expect(() => parseStoredPolicy(json(policy)), json(policy)).toThrow("polityka");
    }
  });
});

describe("legacy mode outside the conversion", () => {
  it("stays valid history below target 63: a lower target keeps it, ordinary access refuses to read it, and its completed database is not upgraded", async () => {
    const policy = { mode: "legacy", token: null, generation: 2 }, paths = at49(policy);
    expect(() => raw(paths, database => validateDatabase(database, 49))).not.toThrow();
    // The decision belongs to no domain of a lower target.
    expect(await refusal(() => inspectSqliteUpgrade(paths, 62, DECISION))).toMatchObject({ code: "upgrade_decisions_invalid" });
    const inspection = inspectSqliteUpgrade(paths, 62);
    expect(inspection.review).not.toHaveProperty("authentication");
    await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths), 62);
    expect(JSON.parse(stored(paths))).toEqual(policy);
    const store = openStoreAt(paths.databasePath, 62);
    try { expect(() => store.getAuthenticationPolicy()).toThrow("retired legacy mode"); } finally { store.close(); }
    // A database completed at that intermediate schema is disposable: the supported target refuses it, with or without the decision.
    const before = untouched(paths);
    for (const decisions of [undefined, DECISION]) {
      expect(await refusal(() => inspectSqliteUpgrade(paths, undefined, decisions)))
        .toMatchObject({ code: "upgrade_intermediate_schema", nextStep: "none", state: "upgrade_needed", committed: false });
      expect(untouched(paths)).toEqual(before);
    }
    expect(JSON.parse(stored(paths))).toEqual(policy);
  }, CYCLE);

  it("in a completed schema 64 is refused by the ordinary opening, inspect and apply, and never rewritten", async () => {
    const paths = newPaths();
    createFencedDatabase(paths.databasePath, 64);
    storePolicy(paths, JSON.stringify({ mode: "legacy", token: null, generation: 0 }));
    const before = untouched(paths), calls = { count: 0 };
    for (const operation of [() => new SqliteStateStore(paths.databasePath), () => inspectSqliteUpgrade(paths), () => inspectSqliteUpgrade(paths, undefined, DECISION),
      () => applySqliteUpgrade(paths, { expect: "a".repeat(64) }, backups(paths, calls))]) {
      expect(await refusal(operation)).toMatchObject({ code: "upgrade_authentication_unsupported", nextStep: "none", state: "current", committed: false });
      expect(untouched(paths)).toEqual(before);
    }
    expect(calls.count).toBe(0);
  }, CYCLE);
});

describe("a quarantine and an interrupted conversion", () => {
  it.each(["token", "open", "better-auth"] as const)("a quarantine of a converted installation into %s drops the requirement with the old authority and advances the generation", async mode => {
    const paths = at49({ mode: "legacy", token: null, generation: 0 });
    await upgrade(paths, DECISION);
    rmSync(witnessFile(paths));
    expect(resume(paths, mode)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 64 });
    expect(JSON.parse(stored(paths))).toEqual({ mode, token: null, generation: 2 });
    // The pending marker needs another upgrade, which keeps this policy.
    expect((await upgrade(paths)).inspection.review).toMatchObject({ authentication: { policy: "keep", mode, tokenStored: false } });
    expect(JSON.parse(stored(paths))).toEqual({ mode, token: null, generation: 2 });
  }, CYCLE);

  it("a quarantine of a legacy installation takes the operator's mode, so no conversion remains", async () => {
    const paths = at49({ mode: "legacy", token: syntheticToken().record, generation: 5 });
    rmSync(witnessFile(paths));
    resume(paths);
    expect(JSON.parse(stored(paths))).toEqual({ mode: "token", token: null, generation: 6 });
    expect(await refusal(() => inspectSqliteUpgrade(paths, undefined, DECISION))).toMatchObject({ code: "upgrade_decisions_invalid" });
    await upgrade(paths);
    new SqliteStateStore(paths.databasePath).close();
  }, CYCLE);

  it("a failure of the transaction rolls the conversion back with everything else, and the pending witness still matches", async () => {
    const paths = at49({ mode: "legacy", token: null, generation: 0 });
    const inspection = inspectSqliteUpgrade(paths, undefined, DECISION), source = statSync(paths.databasePath);
    const prepare = Database.prototype.prepare;
    let struck = false;
    vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
      // On the installation's own file, not on the copy the upgrade rehearses on; after the act wrote its policy.
      if (sql.startsWith("INSERT INTO controller_audit_events") && sql.includes("'authentication.upgrade_applied'") && !this.memory && statSync(this.name, { throwIfNoEntry: false })?.ino === source.ino) {
        expect(readStoredPolicy(this)).toEqual(converted(1));
        struck = true; throw new Error("fixture audit fault");
      }
      return prepare.call(this, sql);
    } as typeof prepare);
    expect(await refusal(() => applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths)))).toMatchObject({ code: "upgrade_outcome_uncertain", nextStep: "auth fence resume", committed: false });
    expect(struck).toBe(true); vi.restoreAllMocks();
    expect(JSON.parse(stored(paths))).toEqual({ mode: "legacy", token: null, generation: 0 });
    expect(witness(paths)).toMatchObject({ state: "pending", policy: { mode: "legacy", generation: 0 } });
    expect(resume(paths)).toMatchObject({ trusted: true, quarantined: true });
    expect(JSON.parse(stored(paths))).toEqual({ mode: "token", token: null, generation: 1 });
  }, CYCLE);
});

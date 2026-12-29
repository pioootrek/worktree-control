// test-tier: heavy (file fixtures and offline maintenance)
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireControllerLock } from "../../controller-lock";
import { acknowledgeRecoveredBackupHandoff, preflightSecurityRecoveryHandoff } from "../../modules/backups";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { createFencedDatabase, openStoreAt, RELEASED_SCHEMA_VERSION } from "./fixtures/released-schema";
import { inspectSqliteProjectIds, type ProjectIdInspection } from "./index";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { SecurityFence, securityFenceRoot } from "./security-fence";
import { maintainSqliteSecurityFence } from "./security-maintenance";
import { inspectSqliteUpgrade } from "./upgrade-maintenance";
import { upgradePlanPath, upgradePlanRoot } from "./upgrade-plan";

/*
 * `project-ids inspect` through its SQLite entry point, on synthetic
 * installations with explicit private data and state directories: which bytes
 * it reports as an ID, its pages, and what it refuses. That the invalid IDs
 * stop the upgrade is covered in upgrade-maintenance.test.ts.
 */
const CYCLE = 30_000;
const AT = "2026-12-01T00:00:00.000Z";
const GRAMMAR = "^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$";
const HANDOFF = { preflight: (database: string) => { preflightSecurityRecoveryHandoff(database); }, acknowledge: acknowledgeRecoveredBackupHandoff };
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

type Status = "active" | "archived";
/** Text or the exact bytes of a stored text value. */
type Entry = readonly [id: string | Buffer, status: Status];
const newPaths = (): AppPaths => { const root = mkdtempSync(join(tmpdir(), "project-ids-")); roots.push(root); return resolveAppPaths(join(root, "data"), join(root, "state")); };
const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), "state.sqlite3");
const witnessFile = (paths: AppPaths) => join(securityFenceRoot(canonical(paths)), "witness.json");
/** Writes outside any owner, for rows no writer of the product can produce, then confirms the witness over the result. */
function tamper(paths: AppPaths, operation: (database: Database.Database) => void): AppPaths {
  const database = unmanagedFixtureDatabase(paths.databasePath);
  try { database.transaction(() => operation(database))(); SecurityFence.attach(canonical(paths), database, true); } finally { database.close(); }
  return paths;
}
function insert(database: Database.Database, entries: readonly Entry[]): void {
  const statement = database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(CAST(? AS TEXT),'Fixture',?,1,?,?)");
  for (const [id, status] of entries) statement.run(id, status, AT, AT);
}
function installation(entries: readonly Entry[] = [], schema = RELEASED_SCHEMA_VERSION): AppPaths {
  const paths = newPaths();
  createFencedDatabase(paths.databasePath, schema);
  return entries.length ? tamper(paths, database => insert(database, entries)) : paths;
}
/** The database, its WAL (missing and empty are the same state), the witness and any plan. */
const files = (paths: AppPaths) => [paths.databasePath, `${paths.databasePath}-wal`, witnessFile(paths), upgradePlanPath(canonical(paths))]
  .map(file => existsSync(file) && statSync(file).size > 0 ? createHash("sha256").update(readFileSync(file)).digest("hex") : "empty");
const bytes = (id: string | Buffer) => typeof id === "string" ? Buffer.from(id) : id;
const inByteOrder = (entries: readonly Entry[]) => [...entries].sort(([a], [b]) => Buffer.compare(bytes(a), bytes(b)));
function refusal(operation: () => unknown) {
  try { operation(); } catch (error) {
    const { name, code, nextStep, committed, state } = error as { name: string; code: string; nextStep: string; committed: boolean; state?: string };
    return { name, code, nextStep, committed, state };
  }
  throw new Error("expected a refusal");
}
const refused = (code: string, nextStep: string, state?: string) => ({ name: "UpgradeError", code, nextStep, committed: false, state });
const INVALID_INPUT = expect.objectContaining({ name: "UpgradeError", code: "upgrade_invalid_input", nextStep: "project-ids inspect", committed: false });
const BASE_CHANGED = expect.objectContaining({ name: "UpgradeError", code: "upgrade_base_changed", nextStep: "project-ids inspect", committed: false });

describe("the reported IDs", () => {
  it("reports exactly the pinned fields, and an empty first page when every ID conforms", () => {
    const paths = installation(), before = files(paths);
    const empty = inspectSqliteProjectIds(paths, {});
    expect(empty).toEqual({ state: "upgrade_needed", schemaVersion: 49, target: SUPPORTED_SCHEMA_VERSION, preflight: expect.stringMatching(/^[0-9a-f]{64}$/),
      totalProjects: 0, listingLimitExceeded: false, offset: 0, nextOffset: null, projectIds: { grammar: GRAMMAR, count: 0, limit: 100, truncated: false, projects: [] } });
    expect(Object.keys(empty).sort()).toEqual(["listingLimitExceeded", "nextOffset", "offset", "preflight", "projectIds", "schemaVersion", "state", "target", "totalProjects"]);
    expect(files(paths)).toEqual(before);
    tamper(paths, database => insert(database, [["plain", "active"], ["a".repeat(160), "archived"]]));
    expect(inspectSqliteProjectIds(paths, {})).toMatchObject({ totalProjects: 2, nextOffset: null, projectIds: { count: 0, projects: [] } });
  }, CYCLE);

  it("gives each ID exactly as stored, and null for bytes that are not UTF-8, which never look like a stored U+FFFD", () => {
    const exact: Entry[] = [
      ["valid\u0000suffix", "active"], ["\u0000", "archived"], ["", "active"], ["has space", "archived"], ["\u001b[31mred\n", "active"], ["zażółć", "archived"],
      // A decoder that drops a byte order mark would report this as the conforming `bom`.
      ["\uFEFFbom", "active"], ["a\uFFFDb", "archived"], ["tail\uFFFD", "active"], ["y".repeat(199) + "/", "archived"],
    ];
    const malformed: Entry[] = [
      [Buffer.from([0x61, 0xff, 0x62]), "active"], [Buffer.from([0x74, 0x61, 0x69, 0x6c, 0xc5]), "archived"], [Buffer.from([0xc0, 0x80]), "active"],
      [Buffer.from([0xed, 0xa0, 0x80]), "archived"], [Buffer.from([0xf4, 0x90, 0x80, 0x80]), "active"],
    ];
    const paths = installation([["valid", "active"], ...exact, ...malformed]);
    const page = inspectSqliteProjectIds(paths, {});
    expect(page.totalProjects).toBe(1 + exact.length + malformed.length);
    expect(page.projectIds).toMatchObject({ count: exact.length + malformed.length, truncated: false });
    expect(page.projectIds.projects).toEqual(inByteOrder([...exact, ...malformed]).map(([id, status]) => ({ id: typeof id === "string" ? id : null, status })));
  }, CYCLE);

  it("reports values that are not text as null, equal ones in the order of their rows", () => {
    const paths = tamper(installation([["valid", "active"]]), database => {
      const statement = database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,'Fixture',?,1,?,?)");
      // SQLite allows several NULLs in this key, so only their rowid orders them.
      for (const status of ["archived", "active", "active", "archived"]) statement.run(null, status, AT, AT);
      statement.run(Buffer.from("valid"), "active", AT, AT);
    });
    const { projects, count } = inspectSqliteProjectIds(paths, {}).projectIds;
    expect(count).toBe(5);
    expect(projects.every(project => project.id === null && !project.idCut)).toBe(true);
    // NULL sorts before every text and a BLOB after it.
    expect(projects.map(project => project.status)).toEqual(["archived", "active", "active", "archived", "active"]);
  }, CYCLE);

  it("cuts a long ID at 200 code points and marks it, for any size, and never cuts inside a character", () => {
    const long = [`${"a".repeat(200)}/`, `b${"🙂".repeat(300)}`, "\uFFFD".repeat(300), `c\u0000${"ż".repeat(300)}`, `d/${"x".repeat(4 * 1024 * 1024)}`];
    const paths = installation([...long.map((id): Entry => [id, "active"]), [`e${"f".repeat(160)}`, "active"],
      [Buffer.concat([Buffer.from("g"), Buffer.from([0xff]), Buffer.alloc(4 * 1024 * 1024, 0x67)]), "archived"],
      [Buffer.concat([Buffer.alloc(4096, 0x68), Buffer.from([0xff])]), "archived"]]);
    const page = inspectSqliteProjectIds(paths, {}), { projects } = page.projectIds;
    expect(projects).toHaveLength(8);
    for (const id of long) expect(projects).toContainEqual({ id: [...id].slice(0, 200).join(""), status: "active", idCut: true });
    // Outside the grammar by one character, and short enough to show whole.
    expect(projects).toContainEqual({ id: `e${"f".repeat(160)}`, status: "active" });
    expect(projects.filter(project => project.id === null).map(project => project.status)).toEqual(["archived"]);
    // Only the start of a long ID is read: a malformed byte far behind it still leaves an entry marked as cut, never a whole ID.
    expect(projects).toContainEqual({ id: "h".repeat(200), status: "archived", idCut: true });
    // Megabytes stored, a few kilobytes reported.
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(16 * 1024);
  }, CYCLE);
});

describe("the pages", () => {
  it("cover every invalid ID once, among more projects than the listing shows, under one preflight", () => {
    // Every fourth ID is invalid and sorts between conforming neighbours; both kinds hold archived projects.
    const entry = (index: number): Entry => [`p${String(index).padStart(4, "0")}${index % 4 ? "" : " bad"}`, index % 3 ? "active" : "archived"];
    const entries = Array.from({ length: 1050 }, (_, index) => entry(index)), invalid = entries.filter((_, index) => index % 4 === 0);
    const paths = installation(entries.slice(0, 1000).reverse());
    expect(inspectSqliteProjectIds(paths, {})).toMatchObject({ totalProjects: 1000, listingLimitExceeded: false, projectIds: { count: 250 } });
    tamper(paths, database => insert(database, entries.slice(1000)));
    const before = files(paths);

    const pages: ProjectIdInspection[] = [inspectSqliteProjectIds(paths, {})], preflight = pages[0]!.preflight;
    while (pages.at(-1)!.nextOffset !== null && pages.length < 10) pages.push(inspectSqliteProjectIds(paths, { offset: pages.at(-1)!.nextOffset!, expect: preflight }));
    expect(pages.map(page => [page.offset, page.nextOffset, page.projectIds.projects.length])).toEqual([[0, 100, 100], [100, 200, 100], [200, null, 63]]);
    for (const page of pages) {
      // The counts are complete on every page, and no page holds all of them.
      expect(page).toMatchObject({ preflight, totalProjects: 1050, listingLimitExceeded: true, projectIds: { count: 263, limit: 100, truncated: true } });
    }
    expect(pages.flatMap(page => page.projectIds.projects)).toEqual(invalid.map(([id, status]) => ({ id, status })));

    // The offset counts invalid entries only, and the page after the last one does not exist.
    expect(inspectSqliteProjectIds(paths, { offset: 262, expect: preflight })).toMatchObject({ offset: 262, nextOffset: null, projectIds: { count: 263, truncated: true, projects: [{ id: "p1048 bad" }] } });
    expect(refusal(() => inspectSqliteProjectIds(paths, { offset: 263, expect: preflight }))).toEqual(INVALID_INPUT);
    expect(files(paths)).toEqual(before);
  }, CYCLE);

  it("end at exactly 100 invalid IDs, and refuse a malformed or half continuation", () => {
    const paths = installation(Array.from({ length: 100 }, (_, index): Entry => [`bad ${String(index).padStart(3, "0")}`, "active"]));
    const page = inspectSqliteProjectIds(paths, {}), expected = page.preflight;
    expect(page).toMatchObject({ nextOffset: null, projectIds: { count: 100, truncated: false } });
    expect(page.projectIds.projects).toHaveLength(100);
    const before = files(paths);
    for (const request of [{ offset: 1 }, { expect: expected }, ...[100, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1].map(offset => ({ offset, expect: expected })),
      ...["", "a".repeat(63), expected.toUpperCase().replace(/[0-9]/g, "A"), `${expected}\n`].map(expect => ({ offset: 1, expect }))]) {
      expect(refusal(() => inspectSqliteProjectIds(paths, request)), JSON.stringify(request)).toEqual(INVALID_INPUT);
    }
    expect(files(paths)).toEqual(before);
  }, CYCLE);

  it("refuse a continuation once anything in the database changed, even a conforming project, and start again", () => {
    const paths = installation(Array.from({ length: 101 }, (_, index): Entry => [`bad ${String(index).padStart(3, "0")}`, "active"]));
    const first = inspectSqliteProjectIds(paths, {});
    expect(first.nextOffset).toBe(100);
    tamper(paths, database => insert(database, [["conforming", "active"]]));
    const before = files(paths);
    expect(refusal(() => inspectSqliteProjectIds(paths, { offset: 100, expect: first.preflight }))).toEqual(BASE_CHANGED);
    expect(files(paths)).toEqual(before);
    const again = inspectSqliteProjectIds(paths, {});
    expect(again).toMatchObject({ totalProjects: 102, projectIds: { count: 101 } });
    expect(again.preflight).not.toBe(first.preflight);
    expect(inspectSqliteProjectIds(paths, { offset: 100, expect: again.preflight }).projectIds.projects).toEqual([{ id: "bad 100", status: "active" }]);
  }, CYCLE);
});

describe("the ownership and the states", () => {
  it("refuses a page whose database file changed while it was read", () => {
    const paths = installation([["has space", "active"]]), prepare = Database.prototype.prepare;
    let changed = false;
    vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, source: string) {
      if (!changed && source.includes("FROM knowledge_projects ORDER BY id")) {
        changed = true;
        // The change counter in the header, written past every lock: another image under the same open connection.
        const image = readFileSync(paths.databasePath); image.writeUInt32BE((image.readUInt32BE(24) + 7) >>> 0, 24); writeFileSync(paths.databasePath, image);
      }
      return prepare.call(this, source);
    } as typeof prepare);
    expect(refusal(() => inspectSqliteProjectIds(paths, {}))).toEqual(BASE_CHANGED);
    expect(changed).toBe(true);
  }, CYCLE);

  it("refuses while a controller or another owner holds a lock, and releases both after a page and after a refusal", () => {
    const paths = installation([["has space", "active"]]), running = refused("upgrade_owner_running", "stop the controller");
    const controller = acquireControllerLock(paths.controllerLockPath);
    try { expect(refusal(() => inspectSqliteProjectIds(paths, {}))).toEqual(running); } finally { controller.release(); }
    const store = openStoreAt(paths.databasePath, RELEASED_SCHEMA_VERSION);
    try { expect(refusal(() => inspectSqliteProjectIds(paths, {}))).toEqual(running); } finally { store.close(); }
    const free = () => { acquireControllerLock(paths.controllerLockPath).release(); openStoreAt(paths.databasePath, RELEASED_SCHEMA_VERSION).close(); };
    free();
    expect(inspectSqliteProjectIds(paths, {}).projectIds.count).toBe(1);
    free();
    expect(refusal(() => inspectSqliteProjectIds(paths, { offset: 1, expect: "0".repeat(64) }))).toEqual(BASE_CHANGED);
    free();
  }, CYCLE);

  it("never reads, writes or needs the plan directory", () => {
    const paths = installation([["has space", "active"]]), root = upgradePlanRoot(canonical(paths));
    inspectSqliteProjectIds(paths, {});
    expect(existsSync(root)).toBe(false);
    // An entry on which `upgrade inspect` refuses to write a plan, and an unreadable plan.
    mkdirSync(root, { mode: 0o700 });
    writeFileSync(join(root, "other.json"), "{}", { mode: 0o600 }); writeFileSync(upgradePlanPath(canonical(paths)), "not a plan", { mode: 0o600 });
    const before = files(paths);
    expect(inspectSqliteProjectIds(paths, {}).projectIds.count).toBe(1);
    expect(files(paths)).toEqual(before);
    expect(readFileSync(join(root, "other.json"), "utf8")).toBe("{}");
  }, CYCLE);

  it("reads a current database, and a trusted one at an explicit lower target, with the summary `upgrade inspect` gives", () => {
    const entries: Entry[] = [["valid", "active"], ["has space", "archived"]];
    const current = installation(entries, SUPPORTED_SCHEMA_VERSION);
    const page = inspectSqliteProjectIds(current, {}), status = inspectSqliteUpgrade(current);
    expect(page).toMatchObject({ state: "current", schemaVersion: SUPPORTED_SCHEMA_VERSION, target: SUPPORTED_SCHEMA_VERSION, totalProjects: 2, projectIds: { count: 1, projects: [{ id: "has space", status: "archived" }] } });
    expect(page).toMatchObject({ preflight: status.preflight, projectIds: status.projectIds! });
    expect(inspectSqliteProjectIds(installation(entries), {}, 50)).toMatchObject({ state: "upgrade_needed", schemaVersion: 49, target: 50, projectIds: { count: 1 } });
  }, CYCLE);

  it("refuses a pre-fence, a fenced and a completed intermediate database, and an unsupported target, with nothing changed", () => {
    const entries: Entry[] = [["has space", "active"]];
    const preFence = newPaths(); mkdirSync(preFence.dataDirectory, { mode: 0o700 });
    const database = unmanagedFixtureDatabase(preFence.databasePath);
    try { database.exec(readFileSync(new URL("./fixtures/schema-v40.sql", import.meta.url), "utf8")); insert(database, entries); } finally { database.close(); }
    chmodSync(preFence.databasePath, 0o600);
    const fenced = installation(entries); rmSync(witnessFile(fenced));
    const cases: Array<[AppPaths, ReturnType<typeof refused>]> = [
      [preFence, refused("upgrade_wrong_state", "auth fence establish", "pre_fence")],
      [fenced, refused("upgrade_wrong_state", "auth fence resume", "fenced")],
      [installation(entries, 55), refused("upgrade_intermediate_schema", "none", "upgrade_needed")],
    ];
    for (const [paths, expected] of cases) {
      const before = files(paths);
      expect(refusal(() => inspectSqliteProjectIds(paths, {}))).toEqual(expected);
      expect(files(paths)).toEqual(before);
    }
    const trusted = installation(entries);
    for (const target of [RELEASED_SCHEMA_VERSION, SUPPORTED_SCHEMA_VERSION + 1]) expect(refusal(() => inspectSqliteProjectIds(trusted, {}, target))).toMatchObject({ code: "upgrade_unsupported" });
    // The fence maintenance the refusals name still sees the same databases.
    expect(maintainSqliteSecurityFence(preFence, { action: "inspect" }, HANDOFF)).toMatchObject({ trusted: false, establishmentAllowed: true });
  }, CYCLE);
});

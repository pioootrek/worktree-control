import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import {
  parseProjectIdMapping, parseProjectIdRepairPlan, PROJECT_ID_REPAIR_PLAN_LIMITS, ProjectIdRepairPlanError, projectIdRepairPlanAbsent, projectIdRepairPlanHash,
  projectIdRepairPlanPath, projectIdRepairPlanRoot, projectIdRepairReviewMatches, readProjectIdMappingFile, readProjectIdRepairPlan, removeProjectIdRepairPlan,
  writeProjectIdRepairPlan, type ProjectIdRepairPlan,
} from "./project-id-repair-plan";

vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

/* Synthetic files in private temporary directories; no database is opened. */
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const directory = () => { const root = realpathSync(mkdtempSync(join(tmpdir(), "project-id-repair-"))); roots.push(root); return root; };
const database = () => join(directory(), "state.sqlite3");
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** The typed refusal; its text never carries anything from the input (every fixture ID and path here contains one of these marks). */
function refusal(operation: () => unknown): { category: string; entry?: number } {
  try { operation(); } catch (error) {
    if (!(error instanceof ProjectIdRepairPlanError)) throw error;
    expect(error.message).toMatch(new RegExp(`^${error.category}: `));
    expect(error.message).not.toMatch(/secret|state\.sqlite3|project-id-repair-|EIO/);
    expect(error.cause).toBeUndefined();
    return { category: error.category, ...(error.entry === undefined ? {} : { entry: error.entry }) };
  }
  throw new Error("expected a refusal");
}
const mapping = (...pairs: Array<readonly [from: unknown, to: unknown]>) => ({ format: 1, projects: pairs.map(([from, to]) => ({ from, to })) });
const plan = (change: Partial<Record<keyof ProjectIdRepairPlan, unknown>> = {}) => ({
  kind: "worktree-control/project-id-repair-plan", format: 1, binding: "a".repeat(64), installation: "b".repeat(64), base: "c".repeat(64), schema: 49,
  mappings: [{ from: "old secret", to: "new" }], review: { rows: 2 }, ...change,
}) as ProjectIdRepairPlan;
/** A review of `depth` nested containers. */
const nested = (depth: number) => { let value: Record<string, unknown> = {}; for (let level = 1; level < depth; level++) value = { a: value }; return value; };

describe("the project ID mapping", () => {
  it("returns frozen pairs in the byte order of the old ID, not in JavaScript's string order", () => {
    const olds = ["😀", "\ue000", "é", "z z", " ", "a/b"];
    const parsed = parseProjectIdMapping(mapping(...olds.map((from, index) => [from, `new-${index}`] as const)));
    expect(parsed.map(pair => pair.from)).toEqual([" ", "a/b", "z z", "é", "\ue000", "😀"]);
    expect(parsed.map(pair => pair.from)).not.toEqual([...olds].sort());
    expect(parsed.find(pair => pair.from === "é")).toEqual({ from: "é", to: "new-2" });
    expect(Object.isFrozen(parsed)).toBe(true); expect(parsed.every(pair => Object.isFrozen(pair))).toBe(true);
  });

  it("keeps every old ID exact: whitespace, U+FEFF, U+0000, normalisation forms and 160 UTF-16 units", () => {
    const olds = [" ", "\t", " a", "a\n", "a ", "\ufeffa", "valid\0a", "valid\0b", "\0", "é", "e\u0301", "é".repeat(160), "😀".repeat(80), "-a", "_a"];
    const parsed = parseProjectIdMapping(mapping(...olds.map((from, index) => [from, `n${index}`] as const)));
    expect(new Map(parsed.map(pair => [pair.from, pair.to]))).toEqual(new Map(olds.map((from, index) => [from, `n${index}`])));
  });

  it("refuses an old ID that is empty, too long, inside the grammar or not well-formed, naming only its position", () => {
    for (const from of ["", "é".repeat(161), "😀".repeat(80) + "!", "secret", "a".repeat(160), "\ud800", "secret \udc00", "\udc00\ud800"]) {
      expect(refusal(() => parseProjectIdMapping(mapping(["first secret", "x"], [from, "y"]))), JSON.stringify(from)).toEqual({ category: "mapping_from_invalid", entry: 1 });
    }
    // Longer than the grammar allows, so outside it, but also beyond what a released writer stored.
    expect(refusal(() => parseProjectIdMapping(mapping(["a".repeat(161), "x"])))).toEqual({ category: "mapping_from_invalid", entry: 0 });
  });

  it("refuses a new ID outside the grammar", () => {
    for (const to of ["", " ", "secret id", "-a", ".a", "é", "a\n", "a\0", "\ufeffa", "a".repeat(161)]) {
      expect(refusal(() => parseProjectIdMapping(mapping(["old secret", to]))), JSON.stringify(to)).toEqual({ category: "mapping_to_invalid", entry: 0 });
    }
    expect(parseProjectIdMapping(mapping(["old ", "9"], ["old/", "a".repeat(160)]))).toHaveLength(2);
  });

  it("refuses duplicates and an empty mapping", () => {
    expect(refusal(() => parseProjectIdMapping(mapping(["a secret", "x"], ["b secret", "y"], ["a secret", "z"])))).toEqual({ category: "mapping_from_duplicate", entry: 2 });
    expect(refusal(() => parseProjectIdMapping(mapping(["a secret", "x"], ["b secret", "x"])))).toEqual({ category: "mapping_to_duplicate", entry: 1 });
    // IDs that differ only in case stay two IDs.
    expect(parseProjectIdMapping(mapping(["a ", "x"], ["A ", "X"]))).toHaveLength(2);
    expect(refusal(() => parseProjectIdMapping(mapping()))).toEqual({ category: "mapping_empty" });
  });

  it("refuses every other shape", () => {
    const pair = { from: "old secret", to: "new" };
    for (const value of [undefined, null, 1, "secret", [], [pair], {}, { projects: [pair] }, { format: 1 }, { format: 2, projects: [pair] }, { format: "1", projects: [pair] },
      { format: 1, projects: [pair], extra: 1 }, { format: 1, projects: { 0: pair, length: 1 } }, { format: 1, projects: null }, new Map(), Object.assign(Object.create({ format: 1 }), { projects: [pair] })]) {
      expect(refusal(() => parseProjectIdMapping(value))).toEqual({ category: "mapping_malformed" });
    }
    for (const entry of [null, "secret", ["old secret", "new"], {}, { from: "old secret" }, { to: "new" }, { ...pair, extra: 1 }, { from: 1, to: "new" }, { from: "old secret", to: null }, { ...pair, [Symbol("secret")]: 1 }]) {
      expect(refusal(() => parseProjectIdMapping({ format: 1, projects: [{ from: "first secret", to: "first" }, entry] }))).toEqual({ category: "mapping_malformed", entry: 1 });
    }
    expect(refusal(() => parseProjectIdMapping({ format: 1, projects: new Array(1) }))).toEqual({ category: "mapping_malformed", entry: 0 });
  });

  it("has no limit of 1000 projects; its own bound refuses instead of truncating", () => {
    const many = (count: number) => mapping(...Array.from({ length: count }, (_, index) => [`old ${index}`, `new-${index}`] as const));
    expect(PROJECT_ID_REPAIR_PLAN_LIMITS).toEqual({ bytes: 8 * 1024 * 1024, mappings: 50_000, reviewDepth: 14, fromUnits: 160 });
    expect(parseProjectIdMapping(many(PROJECT_ID_REPAIR_PLAN_LIMITS.mappings))).toHaveLength(50_000);
    expect(refusal(() => parseProjectIdMapping(many(PROJECT_ID_REPAIR_PLAN_LIMITS.mappings + 1)))).toEqual({ category: "mapping_bounds" });
  });
});

describe("the project ID mapping file", () => {
  const file = (content: string | Buffer) => { const path = join(directory(), "mapping-secret.json"); writeFileSync(path, content); return path; };
  const good = JSON.stringify(mapping(["old secret", "new"]));

  it("reads a file that is not private, or is a hard link", () => {
    const path = file(good); chmodSync(path, 0o644);
    expect(readProjectIdMappingFile(path)).toEqual([{ from: "old secret", to: "new" }]);
    linkSync(path, `${path}.alias`);
    expect(readProjectIdMappingFile(`${path}.alias`)).toHaveLength(1);
  });

  it("decodes escapes to the exact ID and refuses an escaped lone surrogate", () => {
    expect(readProjectIdMappingFile(file("{\"format\":1,\"projects\":[{\"from\":\"\\ufeffvalid\\u0000x \",\"to\":\"n\"}]}"))).toEqual([{ from: "\ufeffvalid\0x ", to: "n" }]);
    expect(refusal(() => readProjectIdMappingFile(file("{\"format\":1,\"projects\":[{\"from\":\"secret \\ud800\",\"to\":\"n\"}]}")))).toEqual({ category: "mapping_from_invalid", entry: 0 });
  });

  it("refuses links, directories, a missing file, invalid UTF-8, duplicate keys and text that is not JSON", () => {
    const path = file(good), link = `${path}.link`; symlinkSync(path, link);
    const invalid = Buffer.from(good); invalid[invalid.indexOf("secret")] = 0xff;
    const unreadable = [link, directory(), `${path}.missing`, file(invalid), file(""), file("{"), file(`${good}x`), file(good.replace("{", "{\"format\":1,")),
      file(good.replace("\"to\"", "\"\\u0066rom\":\"other secret\",\"to\"")), file("[".repeat(40) + "]".repeat(40))];
    for (const candidate of unreadable) expect(refusal(() => readProjectIdMappingFile(candidate)), candidate).toEqual({ category: "mapping_unreadable" });
  });

  it("reads exactly the byte limit and nothing beyond it", () => {
    const path = file(good + " ".repeat(PROJECT_ID_REPAIR_PLAN_LIMITS.bytes - Buffer.byteLength(good)));
    expect(statSync(path).size).toBe(PROJECT_ID_REPAIR_PLAN_LIMITS.bytes);
    expect(readProjectIdMappingFile(path)).toHaveLength(1);
    fs.appendFileSync(path, " ");
    expect(refusal(() => readProjectIdMappingFile(path))).toEqual({ category: "mapping_unreadable" });
  });
});

describe("the project ID repair plan", () => {
  it("is stored in its own private directory with exactly these bytes, and its hash covers the canonical payload", () => {
    const path = database(), value = plan({ mappings: [{ from: " \0", to: "a" }, { from: "é", to: "b" }], review: { z: [1, null, true], a: { b: "x" } } });
    const canonical = `{"base":"${"c".repeat(64)}","binding":"${"a".repeat(64)}","format":1,"installation":"${"b".repeat(64)}","kind":"worktree-control/project-id-repair-plan",`
      + `"mappings":[{"from":" \\u0000","to":"a"},{"from":"é","to":"b"}],"review":{"a":{"b":"x"},"z":[1,null,true]},"schema":49}`;
    const hash = writeProjectIdRepairPlan(path, value);
    expect(hash).toBe(sha(canonical)); expect(projectIdRepairPlanHash(value)).toBe(hash);
    expect(projectIdRepairPlanRoot(path)).toBe(`${path}.project-ids`); expect(projectIdRepairPlanPath(path)).toBe(join(`${path}.project-ids`, "plan.json"));
    expect(readFileSync(projectIdRepairPlanPath(path), "utf8")).toBe(`{"payload":${canonical},"sha256":"${hash}"}`);
    expect(lstatSync(projectIdRepairPlanRoot(path)).mode & 0o777).toBe(0o700); expect(lstatSync(projectIdRepairPlanPath(path)).mode & 0o777).toBe(0o600);
    expect(readProjectIdRepairPlan(path)).toEqual({ plan: value, hash });
    expect(readdirSync(join(path, ".."))).toEqual(["state.sqlite3.project-ids"]);
  });

  it("keeps the hash for another key order and changes it with every field", () => {
    const hash = projectIdRepairPlanHash(plan());
    expect(projectIdRepairPlanHash(Object.fromEntries(Object.entries(plan()).reverse()) as unknown as ProjectIdRepairPlan)).toBe(hash);
    const changes = [{ binding: "d".repeat(64) }, { installation: "d".repeat(64) }, { base: "d".repeat(64) }, { schema: SUPPORTED_SCHEMA_VERSION },
      { mappings: [{ from: "old secret ", to: "new" }] }, { mappings: [{ from: "old secret", to: "New" }] }, { review: { rows: 3 } }, { review: {} }];
    const hashes = changes.map(change => projectIdRepairPlanHash(plan(change)));
    expect(new Set([hash, ...hashes]).size).toBe(changes.length + 1);
  });

  it("refuses another kind, format, schema or shape, and mappings that are invalid or not in byte order", () => {
    const invalid: unknown[] = [null, [], "secret", { ...plan(), extra: 1 }, { ...plan(), [Symbol("secret")]: 1 },
      ...Object.keys(plan()).map(field => Object.fromEntries(Object.entries(plan()).filter(([key]) => key !== field))),
      plan({ kind: "worktree-control/upgrade-plan" }), plan({ format: 2 }), plan({ format: "1" }),
      ...["binding", "installation", "base"].flatMap(field => ["", "A".repeat(64), "a".repeat(63), `${"a".repeat(64)}\n`, 1].map(value => ({ ...plan(), [field]: value }))),
      ...[48, 50, SUPPORTED_SCHEMA_VERSION - 1, SUPPORTED_SCHEMA_VERSION + 1, 49.5, "49", null].map(schema => plan({ schema })),
      ...[null, [], {}, [{ from: "secret", to: "new" }], [{ from: "old secret", to: "not valid" }], [{ from: "old secret", to: "new", extra: 1 }],
        [{ from: "b ", to: "b" }, { from: "a ", to: "a" }], [{ from: "😀", to: "b" }, { from: "\ue000", to: "a" }], [{ from: "a ", to: "a" }, { from: "a ", to: "b" }]].map(mappings => plan({ mappings }))];
    for (const value of invalid) expect(refusal(() => parseProjectIdRepairPlan(value))).toEqual({ category: "plan_invalid" });
    for (const schema of [49, SUPPORTED_SCHEMA_VERSION]) expect(parseProjectIdRepairPlan(plan({ schema })).schema).toBe(schema);
  });

  it("accepts only a canonical plain review, bounded before it is serialised, and detaches it from the caller", () => {
    const hole = [1]; hole[2] = 3;
    for (const review of [null, [], "secret", 1, new Map(), new Date(0), { a: 1.5 }, { a: -0 }, { a: Number.NaN }, { a: undefined }, { a: 1n }, { a: () => 1 }, { a: new Date(0) },
      { a: Object.create(null) as unknown }, { a: hole }, { a: Object.assign([1], { secret: 1 }) }, { [Symbol("secret")]: 1 }, Object.defineProperty({}, "secret", { value: 1 })]) {
      expect(refusal(() => parseProjectIdRepairPlan(plan({ review })))).toEqual({ category: "plan_invalid" });
    }
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    // Empty strings cost their quotes, so sharing them cannot escape the bound either.
    let shared: unknown = ""; for (let level = 0; level < 12; level++) shared = new Array(10).fill(shared);
    for (const review of [cycle, { shared }, { a: new Array(PROJECT_ID_REPAIR_PLAN_LIMITS.bytes + 1) }, nested(15)]) {
      expect(refusal(() => parseProjectIdRepairPlan(plan({ review })))).toEqual({ category: "plan_bounds" });
    }
    const review = { counts: [1] }, parsed = parseProjectIdRepairPlan(plan({ review })), hash = projectIdRepairPlanHash(parsed);
    review.counts.push(2);
    expect(parsed.review).toEqual({ counts: [1] }); expect(projectIdRepairPlanHash(parsed)).toBe(hash);
  });

  it("compares a recomputed review by its canonical bytes", () => {
    const stored = parseProjectIdRepairPlan(plan({ review: { "10": 1, "2": { b: 1, a: [1, 2] } } }));
    expect(projectIdRepairReviewMatches(stored, { "2": { a: [1, 2], b: 1 }, "10": 1 })).toBe(true);
    for (const other of [{}, { "10": 1, "2": { b: 1, a: [2, 1] } }, { "10": "1", "2": { b: 1, a: [1, 2] } }, { "10": 1, "2": { b: 1, a: [1, 2] }, more: null }]) expect(projectIdRepairReviewMatches(stored, other)).toBe(false);
    expect(refusal(() => projectIdRepairReviewMatches(stored, { a: 0.5 }))).toEqual({ category: "plan_invalid" });
    expect(refusal(() => projectIdRepairReviewMatches(stored, null))).toEqual({ category: "plan_invalid" });
  });

  it("round-trips more than 1000 mappings, the deepest review and keys JSON.parse reorders", () => {
    const path = database();
    const mappings = parseProjectIdMapping(mapping(...Array.from({ length: 1500 }, (_, index) => [`é ${index}\0`.repeat(8).slice(0, 160), `new-${index}`] as const)));
    const value = plan({ mappings, schema: SUPPORTED_SCHEMA_VERSION, review: { "10": 1, "2": 2, deep: nested(13), lone: "\ud800" } });
    const hash = writeProjectIdRepairPlan(path, value);
    expect(readProjectIdRepairPlan(path)).toEqual({ plan: value, hash });
    // The reader's nesting bound holds the deepest review the writer accepts.
    const deepest = writeProjectIdRepairPlan(path, plan({ review: nested(14) }));
    expect(readProjectIdRepairPlan(path).hash).toBe(deepest);
  });

  it("writes and reads exactly the byte limit and refuses one byte more, keeping the earlier plan", () => {
    const path = database(), file = projectIdRepairPlanPath(path);
    writeProjectIdRepairPlan(path, plan({ review: { pad: "" } }));
    const room = PROJECT_ID_REPAIR_PLAN_LIMITS.bytes - statSync(file).size;
    const hash = writeProjectIdRepairPlan(path, plan({ review: { pad: "x".repeat(room) } }));
    expect(statSync(file).size).toBe(PROJECT_ID_REPAIR_PLAN_LIMITS.bytes);
    expect(readProjectIdRepairPlan(path).hash).toBe(hash);
    expect(refusal(() => writeProjectIdRepairPlan(path, plan({ review: { pad: "x".repeat(room + 1) } })))).toEqual({ category: "plan_bounds" });
    expect(readProjectIdRepairPlan(path).hash).toBe(hash);
    fs.appendFileSync(file, " ");
    expect(refusal(() => readProjectIdRepairPlan(path))).toEqual({ category: "plan_invalid" });
  });

  it("refuses every other spelling, a wrong hash, invalid UTF-8 and a file that is not private or not regular", () => {
    const path = database(), file = projectIdRepairPlanPath(path);
    expect(refusal(() => readProjectIdRepairPlan(path))).toEqual({ category: "plan_missing" });
    const hash = writeProjectIdRepairPlan(path, plan()), good = readFileSync(file, "utf8"), payload = (JSON.parse(good) as { payload: unknown }).payload;
    const invalid = Buffer.from(good); invalid[invalid.indexOf("secret")] = 0xff;
    const contents: Array<[string, string | Buffer]> = [["empty", ""], ["not JSON", "{"], ["trailing space", `${good} `], ["a byte order mark", `\ufeff${good}`], ["indented", JSON.stringify(JSON.parse(good), null, 1)],
      ["envelope order", JSON.stringify({ sha256: hash, payload })], ["number form", good.replace("\"rows\":2", "\"rows\":2.0")], ["escaped character", good.replace("old secret", "\\u006fld secret")],
      ["duplicate key", good.replace("{\"payload\":", `{"sha256":"${hash}","payload":`)], ["wrong hash", good.replace(hash, "0".repeat(64))], ["altered mapping", good.replace("old secret", "Old secret")],
      ["unknown field", good.replace(/}$/, ",\"extra\":1}")], ["invalid UTF-8", invalid]];
    for (const [name, content] of contents) {
      expect(Buffer.from(content).equals(Buffer.from(good)), name).toBe(false);
      writeFileSync(file, content);
      expect(refusal(() => readProjectIdRepairPlan(path)), name).toEqual({ category: "plan_invalid" });
    }
    writeFileSync(file, good); expect(readProjectIdRepairPlan(path).hash).toBe(hash);
    chmodSync(file, 0o644); expect(refusal(() => readProjectIdRepairPlan(path))).toEqual({ category: "plan_invalid" });
    chmodSync(file, 0o600); linkSync(file, join(path, "..", "alias")); expect(refusal(() => readProjectIdRepairPlan(path))).toEqual({ category: "plan_invalid" });
    rmSync(file); symlinkSync(join(path, "..", "alias"), file); expect(refusal(() => readProjectIdRepairPlan(path))).toEqual({ category: "plan_invalid" });
    rmSync(file); mkdirSync(file); expect(refusal(() => readProjectIdRepairPlan(path))).toEqual({ category: "plan_invalid" });
  });

  it("reaps leftover temporaries, and refuses links, unknown entries and unsafe directories without touching them", () => {
    const path = database(), root = projectIdRepairPlanRoot(path), first = writeProjectIdRepairPlan(path, plan());
    const leftover = join(root, `.journal-${randomUUID()}`); writeFileSync(leftover, "{\"partial\":", { mode: 0o600 });
    expect(writeProjectIdRepairPlan(path, plan())).toBe(first); expect(existsSync(leftover)).toBe(false);

    const outside = join(path, "..", "preserve"); writeFileSync(outside, "preserve", { mode: 0o600 });
    const storage = { category: "plan_storage" };
    symlinkSync(outside, leftover); expect(refusal(() => writeProjectIdRepairPlan(path, plan()))).toEqual(storage); expect(lstatSync(leftover).isSymbolicLink()).toBe(true); rmSync(leftover);
    const other = join(root, "other.json"); writeFileSync(other, "{}", { mode: 0o600 });
    expect(refusal(() => writeProjectIdRepairPlan(path, plan({ review: {} })))).toEqual(storage); expect(readFileSync(other, "utf8")).toBe("{}"); rmSync(other);
    expect(readProjectIdRepairPlan(path).hash).toBe(first);
    rmSync(projectIdRepairPlanPath(path)); symlinkSync(outside, projectIdRepairPlanPath(path)); expect(refusal(() => writeProjectIdRepairPlan(path, plan()))).toEqual(storage);
    expect(readFileSync(outside, "utf8")).toBe("preserve"); rmSync(projectIdRepairPlanPath(path));
    chmodSync(root, 0o755); expect(refusal(() => writeProjectIdRepairPlan(path, plan()))).toEqual(storage); chmodSync(root, 0o700); rmSync(root, { recursive: true });

    const real = join(path, "..", "elsewhere"); mkdirSync(real, { mode: 0o700 }); symlinkSync(real, root);
    expect(refusal(() => writeProjectIdRepairPlan(path, plan()))).toEqual(storage); expect(readdirSync(real)).toEqual([]);
    expect(refusal(() => writeProjectIdRepairPlan("state.sqlite3", plan()))).toEqual(storage);
  });

  it("reports a failed write as a typed refusal and leaves the earlier plan", () => {
    const path = database(), first = writeProjectIdRepairPlan(path, plan());
    vi.spyOn(fs, "renameSync").mockImplementation(() => { throw Object.assign(new Error("EIO: secret"), { code: "EIO" }); });
    expect(refusal(() => writeProjectIdRepairPlan(path, plan({ review: {} })))).toEqual({ category: "plan_storage" });
    vi.restoreAllMocks();
    expect(readProjectIdRepairPlan(path).hash).toBe(first); expect(readdirSync(projectIdRepairPlanRoot(path))).toEqual(["plan.json"]);
  });
});

describe("removing the executed project ID repair plan", () => {
  it("removes only the plan that was executed, and reports absence without writing", () => {
    const path = database(), file = projectIdRepairPlanPath(path);
    expect(projectIdRepairPlanAbsent(path)).toBe(true); expect(existsSync(projectIdRepairPlanRoot(path))).toBe(false);
    const executed = writeProjectIdRepairPlan(path, plan()), newer = writeProjectIdRepairPlan(path, plan({ base: "d".repeat(64) })), stored = readFileSync(file);
    expect(removeProjectIdRepairPlan(path, executed)).toBe(false);
    expect(readFileSync(file).equals(stored)).toBe(true); expect(projectIdRepairPlanAbsent(path)).toBe(false);
    expect(removeProjectIdRepairPlan(path, newer)).toBe(true);
    expect(projectIdRepairPlanAbsent(path)).toBe(true); expect(removeProjectIdRepairPlan(path, newer)).toBe(true);
  });

  it("keeps an entry it cannot verify: altered text, another mode, a link, a dangling link or a directory", () => {
    const path = database(), file = projectIdRepairPlanPath(path), hash = writeProjectIdRepairPlan(path, plan()), good = readFileSync(file);
    const outside = join(path, "..", "preserve"); writeFileSync(outside, good, { mode: 0o600 });
    const kept: Array<[string, () => void]> = [["altered", () => writeFileSync(file, `${good.toString()} `, { mode: 0o600 })], ["not private", () => { writeFileSync(file, good); chmodSync(file, 0o644); }],
      ["a link", () => symlinkSync(outside, file)], ["a dangling link", () => symlinkSync(`${outside}.missing`, file)], ["a directory", () => mkdirSync(file)]];
    for (const [name, arrange] of kept) {
      rmSync(file, { recursive: true, force: true }); arrange();
      const before = lstatSync(file);
      expect(removeProjectIdRepairPlan(path, hash), name).toBe(false);
      expect(projectIdRepairPlanAbsent(path), name).toBe(false); expect(lstatSync(file).ino, name).toBe(before.ino);
    }
    expect(readFileSync(outside).equals(good)).toBe(true);
  });

  it("keeps a plan substituted between the check and the removal, even one with the same hash", () => {
    const path = database(), file = projectIdRepairPlanPath(path), hash = writeProjectIdRepairPlan(path, plan()), good = readFileSync(file);
    const replacement = join(path, "..", "replacement"); writeFileSync(replacement, good, { mode: 0o600 });
    const lstat = fs.lstatSync, inode = lstat(replacement).ino;
    let checks = 0;
    vi.spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (options?.bigint && String(target) === file && ++checks === 2) fs.renameSync(replacement, file);
      return lstat(target, options as never);
    }) as never);
    expect(removeProjectIdRepairPlan(path, hash)).toBe(false);
    vi.restoreAllMocks();
    expect(checks).toBe(2); expect(lstatSync(file).ino).toBe(inode); expect(readFileSync(file).equals(good)).toBe(true);
  });

  it("does not claim a removal it could not make durable; the replay then reports what it finds", () => {
    const path = database(), hash = writeProjectIdRepairPlan(path, plan());
    vi.spyOn(fs, "fsyncSync").mockImplementation(() => { throw Object.assign(new Error("EIO"), { code: "EIO" }); });
    expect(removeProjectIdRepairPlan(path, hash)).toBe(false);
    vi.restoreAllMocks();
    expect(projectIdRepairPlanAbsent(path)).toBe(true);
  });
});

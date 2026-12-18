import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { accountId } from "@/shared/contracts/operations";
import { ACCOUNT_KINDS, representableAccountId, unsupportedAccountIds } from "./account-upgrade-acts";
import { UPGRADE_DETAILS_LIMITS, UPGRADE_FINDINGS_LIMIT } from "./upgrade-contract";

/**
 * The upgrade to 57 refuses every account whose ID the account operations
 * cannot use (`upgrade_account_id_unsupported`). Its SQL rule must agree with
 * the operations' own pattern in both directions: a row the SQL passes must
 * be usable by `account.list`/`account.get`, and a row it reports must be one
 * they refuse. These cases pin that agreement on the edges of the grammar, and
 * how each refused ID is reported: once escaped, cut when long, by its rowid
 * when it is not text or not valid UTF-8, and always with its rowid.
 */
const databases: Database.Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });
/**
 * The principals table without type affinity, so integer and blob IDs stay what a tampered image holds. Each
 * row is a value bound as a parameter or, as `{ sql }`, an SQL expression (text with invalid UTF-8 or a NUL,
 * values too long to bind comfortably). Rowids follow the order of `rows` from 1.
 */
function principals(rows: ReadonlyArray<readonly [unknown, string]>, options: { nullable?: boolean } = {}): Database.Database {
  const database = new Database(":memory:"); databases.push(database);
  database.exec(`CREATE TABLE remote_principals(id PRIMARY KEY${options.nullable ? "" : " NOT NULL"}, kind TEXT NOT NULL, status TEXT NOT NULL)`);
  const insert = database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,?,'active')");
  for (const [id, kind] of rows) {
    if (typeof id === "object" && id !== null && "sql" in id) database.prepare(`INSERT INTO remote_principals(id,kind,status) VALUES(${(id as { sql: string }).sql},?,'active')`).run(kind);
    else insert.run(id, kind);
  }
  return database;
}
const usable = (value: unknown) => { try { accountId(value); return true; } catch { return false; } };
const TAIL = "; it is never renamed, dropped or changed";

const VALID: readonly string[] = [
  "a", "Z", "0", "9", "owner-1", "human-1", "a.b_c:d-e", "9-", "0.", "a:", "A_", "6b1d7e1c-3f6a-4b8e-9c55-1c1f0f0b8a11", "a".repeat(160), "0".repeat(160),
];
const INVALID: readonly unknown[] = [
  "", "a".repeat(161), ".a", "_a", ":a", "-a", " a", "a ", "a b", "a\nb", "a\n", "\na", "a\u0000", "a\u0000b", "a\tb", "a/b", "a\\b", "a*", "a?", "a[", "a]", "a^", "a!",
  "a@b", "a+b", "a=b", "é", "aé", "a\u0301", "ａ", "o\uFFFD", "\uFFFD", "\u{1F600}", "a\u200b", "\u202ea",
  42, 4.5, Buffer.from("abc"), Buffer.from("o\uFFFD"),
];

describe("the upgrade's account ID rule agrees with the account operations", () => {
  it("helper and operations agree on every case", () => {
    for (const value of [...VALID, ...INVALID]) expect(representableAccountId(value), String(value)).toBe(usable(value));
    for (const value of VALID) expect(usable(value), value).toBe(true);
    for (const value of INVALID) expect(usable(value), String(value)).toBe(false);
  });

  it.each(ACCOUNT_KINDS)("reports exactly the %s IDs the operations refuse, and none they accept", kind => {
    const database = principals([...VALID, ...INVALID].map(id => [id, kind] as const));
    const found = unsupportedAccountIds(database);
    expect(found.count).toBe(INVALID.length);
    expect(found.details().findings).toHaveLength(INVALID.length);
    const reported = new Set<string>();
    for (const finding of found.details().findings) {
      expect(finding.table).toBe("remote_principals");
      const rowid = /^the .+ at rowid (\d+) has an ID .+; it is never renamed, dropped or changed$/.exec(finding.problem)?.[1];
      expect(rowid, finding.problem).toBeDefined();
      reported.add(rowid!);
    }
    // Exactly the rows holding the refused values: rowids VALID.length + 1 onwards.
    expect([...reported].map(Number).sort((a, b) => a - b)).toEqual(INVALID.map((_, index) => VALID.length + 1 + index));
  });

  it("names the owner, human and agent kinds, and ignores principals the account operations do not list", () => {
    const database = principals([["o\uFFFD", "owner"], ["h uman", "human"], [".agent", "agent"], ["work er", "worker"], ["inst allation", "installation"], ["operator", "operator"]]);
    const { findings, count } = unsupportedAccountIds(database).details();
    expect(count).toBe(3);
    expect(findings).toEqual([
      { table: "remote_principals", id: ".agent", problem: `the agent account at rowid 3 has an ID the account operations cannot use${TAIL}` },
      { table: "remote_principals", id: "h uman", problem: `the human account at rowid 2 has an ID the account operations cannot use${TAIL}` },
      { table: "remote_principals", id: "o\uFFFD", problem: `the owner account, a human account after the upgrade, at rowid 1 has an ID the account operations cannot use${TAIL}` },
    ]);
  });

  it("finds nothing among usable IDs (the positive control)", () => {
    const database = principals(VALID.map(id => [id, "human"] as const));
    expect(unsupportedAccountIds(database).count).toBe(0);
  });

  it("lists a bounded number of findings and counts all of them", () => {
    const total = UPGRADE_FINDINGS_LIMIT + 37;
    const database = principals(Array.from({ length: total }, (_, index) => [`bad id ${String(index).padStart(4, "0")}`, "agent"] as const));
    const details = unsupportedAccountIds(database).details();
    expect(details.count).toBe(total);
    expect(details.findings).toHaveLength(UPGRADE_FINDINGS_LIMIT);
    expect(details.findings[0]).toEqual({ table: "remote_principals", id: "bad id 0000", problem: `the agent account at rowid 1 has an ID the account operations cannot use${TAIL}` });
    expect(details.truncated).toBe(true);
  });

  it("counts exactly the limit without a further finding", () => {
    const database = principals(Array.from({ length: UPGRADE_FINDINGS_LIMIT }, (_, index) => [`bad id ${index}`, "human"] as const));
    expect(unsupportedAccountIds(database).details()).toMatchObject({ count: UPGRADE_FINDINGS_LIMIT, truncated: false });
  });
});

describe("how a refused account ID is reported", () => {
  const cannot = (rowid = 1) => `the human account at rowid ${rowid} has an ID the account operations cannot use${TAIL}`;
  const longer = (bytes: number) => `the human account at rowid 1 has an ID of ${bytes} bytes, longer than the account operations accept${TAIL}`;
  const invalid = (bytes: number) => `the human account at rowid 1 has an ID of ${bytes} bytes that is not valid UTF-8 text, shown by its rowid${TAIL}`;
  const stored = (type: string) => `the human account at rowid 1 has an ID stored as ${type}, not as text, shown by its rowid${TAIL}`;
  const CASES: Array<[string, unknown, string, string]> = [
    // Control characters, DEL, a C1 control and the bidirectional and line separators: escaped once as \u{hex}.
    ["control characters", "a\u0001b\u007fc\u0085", "a\\u{1}b\\u{7f}c\\u{85}", cannot()],
    ["a newline and a tab", "a\nb\tc", "a\\u{a}b\\u{9}c", cannot()],
    ["a bidirectional override", "\u202ea", "\\u{202e}a", cannot()],
    ["a line separator", "a\u2028b", "a\\u{2028}b", cannot()],
    // A literal backslash is shown as two, once: not four.
    ["a literal backslash", "back\\slash", "back\\\\slash", cannot()],
    // A literal "\u{0}" (six characters) and a real NUL stay apart.
    ["a literal escape sequence", "a\\u{0}", "a\\\\u{0}", cannot()],
    ["an embedded NUL bound from JavaScript", "valid\u0000suffix", "valid\\u{0}suffix", cannot()],
    ["an embedded NUL written in SQL", { sql: "CAST(X'76616C696400737566666978' AS TEXT)" }, "valid\\u{0}suffix", cannot()],
    ["a trailing NUL", { sql: "CAST(X'6100' AS TEXT)" }, "a\\u{0}", cannot()],
    ["the empty ID", "", "", cannot()],
    ["valid UTF-8 holding U+FFFD", "o\uFFFD", "o\uFFFD", cannot()],
    // Longer than the grammar: the byte length is stated; past 200 code points the ID is cut with "…".
    ["161 bytes", "a".repeat(161), "a".repeat(161), longer(161)],
    ["300 bytes, read whole and shown cut", "b".repeat(300), `${"b".repeat(200)}…`, longer(300)],
    // A prefix that alone would pass the grammar does not make a long ID usable.
    ["a megabyte, read only by its prefix", { sql: "replace(hex(zeroblob(500000)),'0','x')" }, `${"x".repeat(200)}…`, longer(1_000_000)],
    ["a long ID cut inside a two-byte character", { sql: `'a' || replace(hex(zeroblob(1000)),'00','é')` }, `a${"é".repeat(199)}…`, longer(2001)],
    ["a long ID of four-byte characters", "\u{1F600}".repeat(300), `${"\u{1F600}".repeat(200)}…`, longer(1200)],
    ["a long ID with a NUL past its prefix", { sql: `replace(hex(zeroblob(1000)),'0','y') || CAST(X'00' AS TEXT)` }, `${"y".repeat(200)}…`, longer(2001)],
    // Not valid UTF-8: never decoded for display, shown by its rowid.
    ["a lone continuation byte", { sql: "CAST(X'6180' AS TEXT)" }, "rowid 1", invalid(2)],
    ["an overlong NUL", { sql: "CAST(X'C080' AS TEXT)" }, "rowid 1", invalid(2)],
    ["an encoded surrogate", { sql: "CAST(X'EDA080' AS TEXT)" }, "rowid 1", invalid(3)],
    ["a truncated sequence", { sql: "CAST(X'61E282' AS TEXT)" }, "rowid 1", invalid(3)],
    ["a long ID that starts invalid", { sql: `CAST(X'FF' AS TEXT) || replace(hex(zeroblob(1000)),'0','a')` }, "rowid 1", invalid(2001)],
    // Not text.
    ["a blob", Buffer.from("abc"), "rowid 1", stored("blob")],
    ["a blob holding a usable ID", Buffer.from("human-1"), "rowid 1", stored("blob")],
    ["a megabyte blob", { sql: "zeroblob(1000000)" }, "rowid 1", stored("blob")],
    // A JavaScript number is bound as a real, even 42: the integer is written as an SQL integer literal (and as a bigint below).
    ["an integer", { sql: "42" }, "rowid 1", stored("integer")],
    ["an integer bound as a bigint", 42n, "rowid 1", stored("integer")],
    ["a whole number bound from JavaScript", 42, "rowid 1", stored("real")],
    ["a real", 4.5, "rowid 1", stored("real")],
  ];

  it.each(CASES)("%s", (_name, value, id, problem) => {
    const database = principals([[value, "human"]]);
    expect(unsupportedAccountIds(database).details()).toEqual({ findings: [{ table: "remote_principals", id, problem }], count: 1, truncated: false });
  });

  it("stores each numeric case in the storage class its finding names", () => {
    // The same values as the cases above, made distinct: the ID is the key, and 42 as an integer equals 42 as a real.
    const database = principals([[{ sql: "42" }, "human"], [43n, "human"], [44, "human"], [4.5, "human"]]);
    expect(database.prepare("SELECT typeof(id) FROM remote_principals ORDER BY rowid").pluck().all()).toEqual(["integer", "integer", "real", "real"]);
  });

  it("names a NULL ID by its rowid, and keeps two of them apart", () => {
    const database = principals([[null, "agent"], ["human-1", "human"], [null, "owner"]], { nullable: true });
    expect(unsupportedAccountIds(database).details()).toEqual({
      findings: [
        { table: "remote_principals", id: "rowid 1", problem: `the agent account at rowid 1 has an ID stored as null, not as text, shown by its rowid${TAIL}` },
        { table: "remote_principals", id: "rowid 3", problem: `the owner account, a human account after the upgrade, at rowid 3 has an ID stored as null, not as text, shown by its rowid${TAIL}` },
      ],
      count: 2, truncated: false,
    });
  });

  it("orders by the stored value, then rowid, and counts every storage class", () => {
    const database = principals([[Buffer.from("z"), "human"], ["b b", "human"], [7, "agent"], ["a a", "human"], [{ sql: "CAST(X'80' AS TEXT)" }, "human"]]);
    const details = unsupportedAccountIds(database).details();
    // SQLite's order: numbers, then text by bytes, then blobs.
    expect(details.findings.map(finding => finding.id)).toEqual(["rowid 3", "a a", "b b", "rowid 5", "rowid 1"]);
    expect(details.count).toBe(5);
  });

  it("keeps the details of a hundred long IDs within their bounds, and counts the rest", () => {
    const total = UPGRADE_FINDINGS_LIMIT + 20;
    const database = principals(Array.from({ length: total }, (_, index) => [{ sql: `'${String(index).padStart(4, "0")}' || replace(hex(zeroblob(5000)),'0','\\')` }, "agent"] as const));
    const details = unsupportedAccountIds(database).details();
    expect(details.count).toBe(total);
    expect(details.truncated).toBe(true);
    expect(details.findings.length).toBeGreaterThan(0);
    expect(details.findings.length).toBeLessThanOrEqual(UPGRADE_FINDINGS_LIMIT);
    expect(Buffer.byteLength(JSON.stringify(details), "utf8")).toBeLessThanOrEqual(UPGRADE_DETAILS_LIMITS.bytes);
    // Each backslash shown as two, once: the 200 code points shown hold the four digits and 196 backslashes.
    expect(details.findings[0]).toEqual({
      table: "remote_principals", id: `0000${"\\\\".repeat(196)}…`, problem: `the agent account at rowid 1 has an ID of 10004 bytes, longer than the account operations accept${TAIL}`,
    });
  });
});

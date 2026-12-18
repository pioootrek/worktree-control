import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { accountId } from "@/shared/contracts/operations";
import { ACCOUNT_KINDS, representableAccountId, unsupportedAccountIds } from "./account-upgrade-acts";
import { UPGRADE_FINDINGS_LIMIT } from "./upgrade-contract";

/**
 * The upgrade to 57 refuses every account whose ID the account operations
 * cannot use (`upgrade_account_id_unsupported`). Its SQL rule must agree with
 * the operations' own pattern in both directions: a row the SQL passes must
 * be usable by `account.list`/`account.get`, and a row it reports must be one
 * they refuse. These cases pin that agreement on the edges of the grammar.
 */
const databases: Database.Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });
/** The principals table without type affinity, so integer and blob IDs stay what a tampered image holds. */
function principals(rows: ReadonlyArray<readonly [unknown, string]>): Database.Database {
  const database = new Database(":memory:"); databases.push(database);
  database.exec("CREATE TABLE remote_principals(id PRIMARY KEY NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL)");
  const insert = database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,?,'active')");
  for (const [id, kind] of rows) insert.run(id, kind);
  return database;
}
const usable = (value: unknown) => { try { accountId(value); return true; } catch { return false; } };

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
    for (const finding of found.details().findings) {
      expect(finding.table).toBe("remote_principals");
      expect(finding.problem).toMatch(/has an ID the account operations cannot use; it is never renamed, dropped or changed$/);
    }
  });

  it("names the owner, human and agent kinds, and ignores principals the account operations do not list", () => {
    const database = principals([["o\uFFFD", "owner"], ["h uman", "human"], [".agent", "agent"], ["work er", "worker"], ["inst allation", "installation"], ["operator", "operator"]]);
    const { findings, count } = unsupportedAccountIds(database).details();
    expect(count).toBe(3);
    expect(findings).toEqual([
      { table: "remote_principals", id: ".agent", problem: "the agent account has an ID the account operations cannot use; it is never renamed, dropped or changed" },
      { table: "remote_principals", id: "h uman", problem: "the human account has an ID the account operations cannot use; it is never renamed, dropped or changed" },
      { table: "remote_principals", id: "o\uFFFD", problem: "the owner account, a human account after the upgrade, has an ID the account operations cannot use; it is never renamed, dropped or changed" },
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
    expect(details.findings[0]?.id).toBe("bad id 0000");
  });
});

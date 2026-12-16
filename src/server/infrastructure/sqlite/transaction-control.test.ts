import { describe, expect, it } from "vitest";
import { batchHasTransactionControl, statementControl } from "./transaction-control";

/** The fence owner's lexical reading of transaction control: what one statement does and whether a batch may end or start a transaction. */
describe("transaction control classification", () => {
  it.each([
    ["BEGIN", "begin"], ["begin immediate", "begin"], ["BEGIN EXCLUSIVE TRANSACTION", "begin"], ["SAVEPOINT a", "begin"],
    ["COMMIT", "commit"], ["commit transaction", "commit"], ["END", "commit"], ["end transaction", "commit"], ["RELEASE a", "commit"], ["RELEASE SAVEPOINT a", "commit"],
    ["ROLLBACK", "rollback"], ["rollback transaction", "rollback"],
    ["ROLLBACK TO a", null], ["ROLLBACK TO SAVEPOINT a", null], ["ROLLBACK TRANSACTION TO SAVEPOINT a", null],
    ["  -- leading comment\n  COMMIT", "commit"], ["/* block */ BEGIN", "begin"], ["/* nested -- */\nRollback", "rollback"],
    ["INSERT INTO t VALUES('COMMIT')", null], ["SELECT 'BEGIN'", null], ["UPDATE \"commit\" SET a=1", null], ["DELETE FROM [rollback]", null],
    ["SELECT `begin` FROM t", null], ["PRAGMA foreign_keys", null], ["-- COMMIT\nSELECT 1", null], ["/* BEGIN */ SELECT 1", null], ["", null],
    ["WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x", null], ["INSERT INTO t VALUES(1) RETURNING id", null],
  ] as const)("reads %j as %s", (source, expected) => {
    expect(statementControl(source)).toBe(expected);
  });

  it.each([
    ["INSERT INTO t VALUES(1); COMMIT", true], ["COMMIT; BEGIN", true], ["SELECT 1;\nend", true], ["SELECT 1; savepoint s", true], ["SELECT 1; RELEASE s", true],
    ["SELECT 1; ROLLBACK TO s", true], ["INSERT INTO t VALUES(1); -- trailing\n/* x */ rollback", true],
    ["INSERT INTO t VALUES('a;COMMIT'); SELECT \"b;BEGIN\"", false], ["INSERT INTO t VALUES(1); INSERT INTO t VALUES(2)", false],
    ["SELECT 1; -- COMMIT", false], ["SELECT 1; /* ; BEGIN */ SELECT 2", false], ["SELECT 'it''s; COMMIT'", false],
    // A trigger body is one statement, whatever its inner statements and BEGIN ... END.
    ["CREATE TEMP TRIGGER x AFTER INSERT ON t BEGIN INSERT INTO u VALUES(1); DELETE FROM u; END; SELECT 1", false],
    // A CASE ... END; inside a body ends the trigger early, and the remaining END reads as control: refused, never missed.
    ["CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT CASE WHEN 1 THEN 2 END; END", true],
    ["CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1; END; COMMIT", true],
    // Unterminated text ends the source: nothing after it is a statement.
    ["SELECT 'unterminated; COMMIT", false], ["SELECT 1 /* unterminated; COMMIT", false],
  ] as const)("finds transaction control in the batch %j: %s", (source, expected) => {
    expect(batchHasTransactionControl(source)).toBe(expected);
  });

  it("reads only the first statement of prepared text", () => {
    expect(statementControl("SELECT 1; COMMIT")).toBeNull();
    expect(statementControl("COMMIT; SELECT 1")).toBe("commit");
  });
});

import { describe, expect, it } from "vitest";
import { formatVaultDotenv, parseVaultDotenv, VAULT_VALUE_BYTES, vaultVariableProblem, type VaultDotenvReason } from "./vault-dotenv";

const values = (text: string) => {
  const parsed = parseVaultDotenv(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.problems));
  return parsed.values;
};

describe("Vault dotenv", () => {
  it("reads assignments, comments, exports and quotes", () => {
    expect(values("\uFEFF# comment\r\nFAKE_B=two\r\n\nexport FAKE_A = \n".replace(" = ", "="))).toEqual({ FAKE_A: "", FAKE_B: "two" });
    expect(values(`A1='$literal "x" \\n # no comment'\nA2="it's fine"\nA3= spaced \nA4=' kept '`))
      .toEqual({ A1: "$literal \"x\" \\n # no comment", A2: "it's fine", A3: "spaced", A4: " kept " });
  });

  it.each<[string, string, VaultDotenvReason]>([
    ["no assignment", "FAKE", "not_an_assignment"], ["a space before =", "FAKE =x", "not_an_assignment"], ["a digit first", "1FAKE=x", "not_an_assignment"],
    ["an inline comment", "FAKE=x # comment", "needs_quotes"], ["an unquoted space", "FAKE=one two", "needs_quotes"], ["an unquoted escape", "FAKE=one\\ntwo", "needs_quotes"], ["interpolation", "FAKE=$OTHER", "needs_quotes"],
    ["interpolation between double quotes", "FAKE=\"${OTHER}\"", "needs_quotes"], ["an escape between double quotes", "FAKE=\"a\\nb\"", "needs_quotes"],
    ["an unclosed quote", "FAKE='x", "unclosed_quote"], ["text after a quote", "FAKE='x' y", "unclosed_quote"], ["a lone quote", "FAKE='", "unclosed_quote"],
    ["a reserved name", "PATH=/x", "reserved_name"], ["a loader name", "DYLD_X=/x", "reserved_name"], ["a controller name", "WORKTREE_CONTROL_TOKEN=x", "reserved_name"],
    ["a record key", "__proto__=x", "reserved_name"], ["a production label", "APP_ENV=Production", "shared_environment"], ["a staging label", "STAGE=staging", "shared_environment"],
    ["a short production label", "DEPLOYMENT_ENV=prod", "shared_environment"], ["a stage label", "STAGE=stage", "shared_environment"],
    ["a control character", "FAKE='a\u0000b'", "invalid_value"], ["a long value", `FAKE=${"x".repeat(VAULT_VALUE_BYTES + 1)}`, "value_too_long"],
  ])("names the line of %s", (_name, line, reason) => {
    expect(parseVaultDotenv(`OK=1\n\n${line}\n`)).toEqual({ ok: false, problems: [{ line: 3, reason }] });
  });

  it.each(["PORT", "NODE_ENV", "NODE_OPTIONS", "PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "HOME", "TMPDIR", "BASH_ENV", "ENV", "SHELLOPTS", "IFS", "WORKTREE_SWITCHER_TOKEN"])(
    "reserves %s", name => { expect(vaultVariableProblem(name, "x")).toBe("reserved_name"); });

  it("lists several problems at once, and problems of the whole text on line 0", () => {
    expect(parseVaultDotenv("A=1\nA=2\nbad\nPORT=3")).toEqual({ ok: false, problems: [
      { line: 2, reason: "duplicate_name" }, { line: 3, reason: "not_an_assignment" }, { line: 4, reason: "reserved_name" }] });
    expect(parseVaultDotenv("# nothing")).toEqual({ ok: false, problems: [{ line: 0, reason: "no_variables" }] });
    expect(parseVaultDotenv("ą".repeat(17_000))).toEqual({ ok: false, problems: [{ line: 0, reason: "text_too_long" }] });
    expect(parseVaultDotenv(Array.from({ length: 101 }, (_, i) => `A${i}=1`).join("\n"))).toEqual({ ok: false, problems: [{ line: 101, reason: "too_many_variables" }] });
  });

  it("writes text it reads back, and names what no quoting can carry", () => {
    const stored = { PLAIN: "abc:/?&=+", EMPTY: "", DOLLAR: "a$b`c\\d \"e\"", APOSTROPHE: "it's # fine", SPACES: " x\t" };
    const { text, omitted } = formatVaultDotenv(stored);
    expect(omitted).toEqual([]);
    expect(values(text)).toEqual(stored);
    expect(formatVaultDotenv({ OK: "1", BOTH: "it's \"both\"" })).toEqual({ text: "OK=1\n", omitted: ["BOTH"] });
    expect(formatVaultDotenv({})).toEqual({ text: "", omitted: [] });
  });

  it("checks a literal value by the same rules, without the quoting ones", () => {
    expect(vaultVariableProblem("FAKE", "it's \"both\" $x")).toBeNull();
    expect(vaultVariableProblem("FAKE", "a\nb")).toBe("invalid_value");
    expect(vaultVariableProblem("FAKE", "\ud800")).toBe("invalid_value");
    expect(vaultVariableProblem("FAKE", "é".repeat(4097)), "the limit counts bytes").toBe("value_too_long");
    expect(vaultVariableProblem("FAKE-X", "a")).toBe("invalid_name");
    expect(vaultVariableProblem("ENVIRONMENT", " prod ")).toBe("shared_environment");
    expect(vaultVariableProblem("ENVIRONMENT", "development")).toBeNull();
  });
});

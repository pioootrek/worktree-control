import { describe, expect, it } from "vitest";
import { boundedLogs } from "./scoped-diagnostics";

describe("boundedLogs", () => {
  it("bounds lines/encoded bytes and redacts only known controller formats, preserving application text", () => {
    const result = boundedLogs(Array.from({ length: 400 }, () => "failure ".repeat(600)), 100);
    expect(result.truncated).toBe(true); expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(16 * 1024);
    expect(boundedLogs(["unknown-application-secret"], 1).lines).toEqual(["unknown-application-secret"]);
    expect(boundedLogs(['{"cookie":"private-cookie","verifierHash":"private-verifier"}'], 1).lines.join()).not.toMatch(/private-cookie|private-verifier/);
  });

  it("cuts the oldest lines first, by count and by bytes", () => {
    const lines = Array.from({ length: 10 }, (_, index) => `line ${index}`);
    expect(boundedLogs(lines, 3)).toMatchObject({ lines: ["line 7", "line 8", "line 9"], truncated: true });
    expect(boundedLogs(lines, 10)).toMatchObject({ lines, truncated: false });
    // Two encoded lines take 2 + 2 * ("line n" + quotes + comma) bytes.
    expect(boundedLogs(lines, 10, false, 20)).toMatchObject({ lines: ["line 8", "line 9"], truncated: true });
    expect(boundedLogs(lines, 10, false, 19)).toMatchObject({ lines: ["line 9"], truncated: true });
  });

  it("keeps a line within its bound after a replacement longer than the secret", () => {
    const [line] = boundedLogs([`${"cookie=x\n".repeat(600)}`], 1).lines;
    expect(line.length).toBeLessThanOrEqual(4000);
    expect(line).not.toContain("cookie=x");
  });
});

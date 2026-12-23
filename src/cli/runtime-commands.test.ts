import { describe, expect, it } from "vitest";
import { parseRuntimeCommand } from "./runtime-commands";

const id = "11111111-2222-4333-8444-555555555555";
describe("online lifecycle command grammar", () => {
  it("uses the exact path and the shared defaults, keeping the key and path options outside the input", () => {
    const parsed = parseRuntimeCommand("claim", ["acquire", "reg", "--worktree", "/a/../b ", "--reason", "  build  ",
      "--expected-mapping-version", "17", "--idempotency-key", "job.2", "--state-dir", "/state"]);
    expect(parsed.operation).toBe("claim.acquire");
    expect(parsed.input).toEqual({ registrationId: "reg", worktreePath: "/a/../b ", reason: "build", ttlSeconds: 1800, expectedMappingVersion: 17 });
    expect(parsed.key).toBe("job.2");
    expect(parsed.stateDir).toBe("/state");
    const result = { registrationId: "reg", claimId: id, worktreePath: "/a/../b ", expiresAt: "2026-12-22T13:00:00.000Z" };
    expect(parsed.success(result)).toBe(true);
    expect(parsed.success({ ...result, registrationId: "other" })).toBe(false);
    expect(parsed.success({ ...result, owner: "hidden" })).toBe(false);
    expect(parseRuntimeCommand("claim", ["renew", "reg", "--claim-id", id, "--ttl-seconds", "30"]).input)
      .toEqual({ registrationId: "reg", claimId: id, ttlSeconds: 30 });
    for (const verb of ["release", "force-release"]) {
      expect(parseRuntimeCommand("claim", [verb, "reg", "--claim-id", id]).operation).toBe("claim." + verb.replace("-", "_"));
    }
  });

  it("maps each runtime verb without a claim and passes opaque cursors verbatim", () => {
    for (const verb of ["start", "switch", "stop", "restart", "force-stop"]) {
      const path = verb === "start" || verb === "switch";
      const parsed = parseRuntimeCommand("runtime", [verb, "reg", ...(path ? ["--worktree", "/a"] : []), "--expected-mapping-version", "2"]);
      expect(parsed.operation).toBe("runtime." + verb.replace("-", "_"));
      expect(parsed.input).toEqual({ registrationId: "reg", expectedMappingVersion: 2, ...(path ? { worktreePath: "/a" } : {}) });
    }
    const metrics = parseRuntimeCommand("runtime", ["metrics", "--limit", "1", "--cursor", "--data-dir"]);
    expect(metrics.input).toEqual({ limit: 1, cursor: "--data-dir" });
    expect(metrics.success({ items: [], nextCursor: null })).toBe(true);
    expect(metrics.success({ projects: [] })).toBe(false);
  });

  it("refuses legacy flags, wrong verbs, noncanonical numbers and repeated flags without echoing input", () => {
    for (const [family, args] of [
      ["claim", ["acquire", "reg", "--worktree", "/tree", "--start", "true"]],
      ["claim", ["acquire", "reg", "--worktree", "/tree", "--ttl-seconds", "1801"]],
      ["claim", ["renew", "reg", "--claim-id", id, "--ttl-seconds", "3e1"]],
      ["claim", ["release", "reg", "--claim-id", id, "--reason", "private"]],
      ["claim", ["force_release", "reg", "--claim-id", id]],
      ["runtime", ["start", "reg"]], ["runtime", ["stop", "reg", "--force", "yes"]],
      ["runtime", ["stop", "reg", "--claim-id", id]], ["runtime", ["switch", "reg", "--worktree", "relative"]],
      ["runtime", ["start", "reg", "--worktree", "/a", "--worktree", "/b"]],
      ["runtime", ["metrics", "--idempotency-key", "private"]], ["runtime", ["constructor"]],
    ] as const) {
      expect(() => parseRuntimeCommand(family, args)).toThrow(/^invalid_request: invalid_(claim|runtime)_input /);
    }
  });
});

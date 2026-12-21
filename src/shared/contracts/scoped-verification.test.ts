import { describe, expect, it } from "vitest";
import { runStatusWaitSchema } from "./scoped-verification";

const runId = "00000000-0000-4000-8000-0000000000aa";
const projectId = "00000000-0000-4000-8000-0000000000bb";

// The one definition behind both `wait_for_status_change` registrations and the scoped service (D3-3c).
describe("runStatusWaitSchema", () => {
  it("accepts a run target with and without a timeout", () => {
    expect(runStatusWaitSchema.parse({ runId, cursor: "unobserved" })).toEqual({ runId, cursor: "unobserved" });
    expect(runStatusWaitSchema.parse({ runId, cursor: "c", timeoutMs: 20_000 })).toEqual({ runId, cursor: "c", timeoutMs: 20_000 });
    expect(runStatusWaitSchema.safeParse({ runId, cursor: "x".repeat(128), timeoutMs: 1 }).success).toBe(true);
  });

  it("refuses the retired project target, alone or beside a run", () => {
    for (const input of [
      { projectId, cursor: "unobserved" },
      { projectId, runId, cursor: "unobserved" },
      { projectId, runId, cursor: "unobserved", timeoutMs: 10 },
    ]) expect(runStatusWaitSchema.safeParse(input).success).toBe(false);
  });

  it("keeps the cursor, timeout and strictness bounds", () => {
    for (const input of [
      { cursor: "c" },
      { runId: "not-a-uuid", cursor: "c" },
      { runId, cursor: "" },
      { runId, cursor: "x".repeat(129) },
      { runId, cursor: "c", timeoutMs: 0 },
      { runId, cursor: "c", timeoutMs: 20_001 },
      { runId, cursor: "c", timeoutMs: 1.5 },
      { runId, cursor: "c", extra: true },
    ]) expect(runStatusWaitSchema.safeParse(input).success).toBe(false);
  });
});

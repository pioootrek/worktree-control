import { describe, expect, it } from "vitest";

import { adminStopText } from "./test-run-model";

describe("adminStopText", () => {
  it("names each answered outcome, and a confirmed stop without effect as a run that had already ended", () => {
    expect(adminStopText({ outcome: "confirmed", action: "cancel" })).toBe("tests.adminStop.outcome.confirmed");
    expect(adminStopText({ outcome: "confirmed", action: "join" })).toBe("tests.adminStop.outcome.confirmed");
    expect(adminStopText({ outcome: "confirmed", action: "none" })).toBe("tests.adminStop.outcome.ended");
    expect(adminStopText({ outcome: "pending", action: "cancel" })).toBe("tests.adminStop.outcome.pending");
    expect(adminStopText({ outcome: "unresolved", action: "none" })).toBe("tests.adminStop.outcome.unresolved");
    expect(adminStopText({ outcome: "unresolved", action: "undetermined" })).toBe("tests.adminStop.outcome.unresolved");
  });
});

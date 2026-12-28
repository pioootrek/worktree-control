import { expect, it } from "vitest";

import { OperationError } from "@/features/operations/operation-client";
import { contactOf } from "./contact";

it("tells a stopped controller, a proxy without one, a busy one and an unclear answer apart", () => {
  expect(contactOf(new OperationError(0, "transport_failed"))).toBe("lost");
  expect(contactOf(new OperationError(503, "release_not_eligible", "unavailable", "retry"))).toBe("serving");
  expect(contactOf(new OperationError(503, "backup_busy", "busy", "retry"))).toBe("serving");
  for (const status of [502, 503, 504]) expect(contactOf(new OperationError(status, "malformed_error", "unavailable", "retry"))).toBe("gateway");
  for (const error of [
    new OperationError(403, "permission_denied", "forbidden", "none"), new OperationError(404, "backup_not_found", "not_found", "none"),
    new OperationError(0, "malformed_response"), new OperationError(500, "malformed_error", "unavailable", "retry"),
    new OperationError(429, "malformed_error", "rate_limited", "retry"), new OperationError(403, "malformed_error", "forbidden", "none"), new Error("other"),
  ]) expect(contactOf(error)).toBe("unclear");
});

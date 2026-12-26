import { expect, it } from "vitest";

import { ProjectReadError } from "@/features/projects/project-reads-client";
import { contactOf } from "./contact";

it("tells a stopped controller, a proxy without one, a busy one and an unclear answer apart", () => {
  expect(contactOf(new ProjectReadError(0, "transport_failed"))).toBe("lost");
  expect(contactOf(new ProjectReadError(503, "release_not_eligible", "unavailable", "retry"))).toBe("serving");
  expect(contactOf(new ProjectReadError(503, "backup_busy", "busy", "retry"))).toBe("serving");
  for (const status of [502, 503, 504]) expect(contactOf(new ProjectReadError(status, "malformed_error", "unavailable", "retry"))).toBe("gateway");
  for (const error of [
    new ProjectReadError(403, "permission_denied", "forbidden", "none"), new ProjectReadError(404, "backup_not_found", "not_found", "none"),
    new ProjectReadError(0, "malformed_response"), new ProjectReadError(500, "malformed_error", "unavailable", "retry"),
    new ProjectReadError(429, "malformed_error", "rate_limited", "retry"), new ProjectReadError(403, "malformed_error", "forbidden", "none"), new Error("other"),
  ]) expect(contactOf(error)).toBe("unclear");
});

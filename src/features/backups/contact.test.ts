import { expect, it } from "vitest";

import { ProjectReadError } from "@/features/projects/project-reads-client";
import { contactOf } from "./contact";

it("takes only a lost connection for a controller that has stopped", () => {
  expect(contactOf(new ProjectReadError(0, "transport_failed"))).toBe("lost");
  expect(contactOf(new ProjectReadError(503, "release_not_eligible", "unavailable", "retry"))).toBe("serving");
  expect(contactOf(new ProjectReadError(503, "backup_busy", "busy", "retry"))).toBe("serving");
  for (const error of [
    new ProjectReadError(403, "permission_denied", "forbidden", "none"), new ProjectReadError(404, "backup_not_found", "not_found", "none"),
    new ProjectReadError(0, "malformed_response"), new ProjectReadError(502, "malformed_error", "unavailable", "retry"), new Error("other"),
  ]) expect(contactOf(error)).toBe("unclear");
});

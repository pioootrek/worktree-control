import { ProjectReadError } from "@/features/projects/project-reads-client";

/**
 * What a failed read tells of the controller. `lost`: no answer came at all, as from one that has stopped. `serving`: it
 * answered that it cannot say right now, as it does while it drains. `unclear`: something answered, and neither follows
 * from it: a denied access, an answer of a proxy or one that is out of the contract.
 */
export type Contact = "lost" | "serving" | "unclear";

export function contactOf(error: unknown): Contact {
  if (!(error instanceof ProjectReadError)) return "unclear";
  if (error.status === 0 && error.reason === "transport_failed") return "lost";
  const passing = error.category === "busy" || error.category === "unavailable" || error.category === "rate_limited";
  return passing && error.reason !== "malformed_error" ? "serving" : "unclear";
}

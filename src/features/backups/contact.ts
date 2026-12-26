import { ProjectReadError } from "@/features/projects/project-reads-client";

/**
 * What a failed read tells of the controller. `lost`: no answer came at all, as from one that has stopped. `gateway`: a
 * proxy in front of it answered that it does not reach it, as the documented HTTPS setup does once it has stopped.
 * `serving`: it answered that it cannot say right now, as it does while it drains. `unclear`: something answered, and
 * nothing of this follows from it: a denied access or an answer that is out of the contract.
 */
export type Contact = "lost" | "gateway" | "serving" | "unclear";

/** The statuses of a proxy that gets no answer from what is behind it. The controller's own ones carry its error. */
const GATEWAY: readonly number[] = [502, 503, 504];

export function contactOf(error: unknown): Contact {
  if (!(error instanceof ProjectReadError)) return "unclear";
  if (error.status === 0 && error.reason === "transport_failed") return "lost";
  if (error.reason === "malformed_error") return GATEWAY.includes(error.status) ? "gateway" : "unclear";
  const passing = error.category === "busy" || error.category === "unavailable" || error.category === "rate_limited";
  return passing ? "serving" : "unclear";
}

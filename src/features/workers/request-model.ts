import type { RemoteInput } from "@/shared/contracts/remote-operations";
import type { RemoteRequestItem } from "@/shared/contracts/remote-results";

/** The tests sent to the workers of a project: what the page asks for, and what one of them says of itself. */
export type RequestSearch = RemoteInput<"remote_verification.list">;

/**
 * `waiting`: no worker took it; `assigned`, `preparing`, `running`: one has it; `cancelling`: it was asked to stop and
 * has not confirmed that; `uncertain`: nobody can say what became of it; `notRun`: it ended before the test itself.
 */
export type RequestState = "waiting" | "assigned" | "preparing" | "running" | "cancelling" | "uncertain" | "succeeded" | "failed" | "notRun" | "cancelled";

export function requestState({ phase, attempt, cancellationRequested, executionUncertain }: RemoteRequestItem): RequestState {
  // What the worker confirmed decides, also over a cancellation that came too late.
  if (attempt?.phase === "succeeded" || attempt?.phase === "cancelled") return attempt.phase;
  if (attempt?.phase === "failed") return attempt.failureKind === "setup" ? "notRun" : "failed";
  // A closed request whose attempt has no end is one the worker lost, and not a finished one.
  if (executionUncertain || attempt?.phase === "uncertain" || (attempt !== null && phase !== "assigned" && phase !== "pending")) return "uncertain";
  if (phase === "cancelled") return "cancelled";
  if (phase === "completed") return "uncertain";
  if (cancellationRequested || attempt?.phase === "cancel_requested") return "cancelling";
  if (attempt?.phase === "preparing" || attempt?.phase === "running") return attempt.phase;
  return phase === "pending" ? "waiting" : "assigned";
}

/** A cancellation can still change something, and nobody has asked for one. */
export const actionable = ({ phase, cancellationRequested }: Pick<RemoteRequestItem, "phase" | "cancellationRequested">): boolean =>
  (phase === "pending" || phase === "assigned") && !cancellationRequested;

/** `manages`: the session is known to manage the workers. Without that the controller refuses to cancel somebody else's. */
export const cancellable = (item: RemoteRequestItem, manages: boolean): boolean => actionable(item) && (item.own || manages);

/** The worker was asked to stop and may still be at work. */
export const awaitsConfirmation = (item: RemoteRequestItem): boolean => item.cancellationRequested && ["cancelling", "uncertain"].includes(requestState(item));

/** The code the worker gave for a test without a good end. */
export const reasonOf = (item: RemoteRequestItem): string | null =>
  (["failed", "notRun", "cancelled", "uncertain"].includes(requestState(item)) ? item.attempt?.errorCode ?? null : null);

/** When it ended, or else when it was sent. */
export const endedAt = ({ attempt, createdAt }: RemoteRequestItem): string => attempt?.finishedAt ?? createdAt;

import type { BrowserAuthenticationStatus } from "@/shared/contracts/authentication";

/**
 * What the answer of `GET /api/auth/status` lets this page do. `account` and `installation` open a surface; the others
 * open none and never fall back to one: `unavailable` is account mode without its provider, `retired` the browser
 * pairing of an earlier version, and `unrecognized` an answer in no known form.
 */
export type SignInMode = "installation" | "account" | "unavailable" | "retired" | "unrecognized";

/** Reads one answer without trusting a partial shape. */
export function signInModeOf(status: unknown): SignInMode {
  if (typeof status !== "object" || status === null) return "unrecognized";
  const { mode, loginAvailable } = status as Partial<Record<keyof BrowserAuthenticationStatus, unknown>>;
  if (typeof loginAvailable !== "boolean") return "unrecognized";
  if (mode === "better-auth") return loginAvailable ? "account" : "unavailable";
  if (loginAvailable) return "unrecognized";
  if (mode === "open" || mode === "token") return "installation";
  return mode === "legacy" ? "retired" : "unrecognized";
}

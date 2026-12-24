import type { Translate } from "@/i18n/messages";
import type { McpCloseReason } from "@/shared/contracts/mcp-diagnostics";
import type { McpDiagnosticsDto } from "@/shared/contracts/system-results";

export type McpSnapshotView = NonNullable<McpDiagnosticsDto["mcp"]>;
export type McpSessionView = McpSnapshotView["sessions"][number];

export interface McpDiagnosticsRead {
  body: McpDiagnosticsDto | null;
  receivedAt: number;
  loading: boolean;
  error: "unauthorized" | "forbidden" | "failed" | null;
}
export type SessionSort = { field: "claims" | "idle"; descending: boolean };
export function qualifyingIdleMs(session: McpSessionView, now: number): number | null {
  return session.lastQualifyingActivityAt === null ? null : Math.max(0, now - Date.parse(session.lastQualifyingActivityAt));
}
export function remainingLifetimeMs(session: McpSessionView, seconds: number, now: number): number {
  return Math.max(0, Date.parse(session.createdAt) + seconds * 1000 - now);
}
export function sortSessions(sessions: McpSessionView[], sort: SessionSort, now: number): McpSessionView[] {
  return [...sessions].sort((left, right) => {
    const a = sort.field === "claims" ? left.claims : qualifyingIdleMs(left, now);
    const b = sort.field === "claims" ? right.claims : qualifyingIdleMs(right, now);
    if (a === null || b === null) return a === b ? left.label - right.label : a === null ? 1 : -1;
    return (sort.descending ? b - a : a - b) || left.label - right.label;
  });
}

const CLOSE_REASONS: ReadonlySet<string> = new Set<McpCloseReason>([
  "client-delete", "absolute-lifetime", "authentication-policy", "controller-shutdown", "initialization-failed", "transport-close", "idle-expired",
  "abandoned-transport", "admission-refused",
]);
/** The text of a released close reason; a reason this page does not know is unknown. */
export const closeReasonText = (reason: string, t: Translate): string =>
  t(CLOSE_REASONS.has(reason) ? `mcpSessions.reason.${reason as McpCloseReason}` : "mcpSessions.unknown");

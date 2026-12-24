import type { VerdictTone } from "@/components/verdict";
import type { McpDiagnosticsRead } from "@/features/mcp/session-summary";
import type { CapacityView } from "@/features/runtime/capacity-dialog";
import type { Sentence } from "@/features/storage/resource-summary";

type Part = { tone: VerdictTone; sentence: Sentence };

const NEARLY_FULL = 0.9;
const SEVERITY: Record<VerdictTone, number> = { problem: 3, attention: 2, unknown: 1, good: 0 };

export interface CapacityReading { value: CapacityView | null; failure: string | null }

/** The places a new MCP session needs: the shared pool, or the legacy limit of a controller that reports no pool. */
export function mcpPlaces(body: McpDiagnosticsRead["body"]): { used: number; limit: number } | null {
  if (!body?.mcp || body.mcp.coordination === null) return null;
  const { coordination, admission } = body.mcp;
  return coordination ? { used: coordination.slots, limit: coordination.limit } : { used: admission.admittedSessions, limit: admission.limit };
}

function serversPart({ value, failure }: CapacityReading): Part {
  if (!value || failure !== null) return { tone: "unknown", sentence: { key: "systemView.serversUnread" } };
  const { enabled, used, limit } = value;
  if (!enabled) return { tone: "good", sentence: { key: "systemView.serversUnlimited", values: { used } } };
  return used >= limit
    ? { tone: "attention", sentence: { key: "systemView.serversFull", values: { used, limit } } }
    : { tone: "good", sentence: { key: "systemView.serversFree", values: { used, limit } } };
}

function mcpPart({ body, error }: McpDiagnosticsRead): Part {
  if (!body || error !== null) return { tone: "unknown", sentence: { key: "systemView.mcpUnread" } };
  if (body.status === "disabled" || body.server.phase === "disabled") return { tone: "good", sentence: { key: "systemView.mcpDisabled" } };
  if (body.server.phase === "stopped") return { tone: "problem", sentence: { key: "systemView.mcpStopped" } };
  if (body.server.phase === "unknown") return { tone: "unknown", sentence: { key: "systemView.mcpUnread" } };
  const places = mcpPlaces(body);
  if (!places) return { tone: "unknown", sentence: { key: "systemView.mcpPlacesUnread" } };
  if (places.used >= places.limit) return { tone: "problem", sentence: { key: "systemView.mcpFull", values: places } };
  if (places.used >= places.limit * NEARLY_FULL) return { tone: "attention", sentence: { key: "systemView.mcpNearlyFull", values: places } };
  return { tone: "good", sentence: { key: "systemView.mcpRunning" } };
}

/** The controller's state from what this session may read (null: it may not), the worst first. Nothing read is never good. */
export function systemState(capacity: CapacityReading | null, mcp: McpDiagnosticsRead | null): { tone: VerdictTone; sentences: Sentence[] } {
  const parts = [...(mcp ? [mcpPart(mcp)] : []), ...(capacity ? [serversPart(capacity)] : [])]
    .sort((left, right) => SEVERITY[right.tone] - SEVERITY[left.tone]);
  return parts.length ? { tone: parts[0].tone, sentences: parts.map(({ sentence }) => sentence) }
    : { tone: "unknown", sentences: [{ key: "systemView.nothingReadable" }] };
}

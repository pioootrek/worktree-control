import type { McpListenerDiagnostics } from "@/shared/contracts/mcp-diagnostics";
import type { LogWriter } from "./log-writer";

const PROCESS_SAMPLE_INTERVAL_MS = 5000;
/** A client with the old address retries for as long as it runs; one line in this time is enough to find it. */
export const REMOVED_ADDRESS_LOG_INTERVAL_MS = 10 * 60_000;

/** What the MCP listener itself can observe. Session counts belong to the shared session budget. */
export class McpDiagnostics {
  private connections = 0;
  private removedAddressRequests = 0;
  private removedAddressLoggedAt: number | null = null;
  private sampledAt = 0;
  private cpu = process.cpuUsage();
  private sampledProcess: McpListenerDiagnostics["controllerProcess"] | null = null;

  constructor(private readonly logs?: Pick<LogWriter, "controller">) {}

  connection(delta: 1 | -1): void { this.connections += delta; }

  /**
   * Many clients show their user only the status text of a refusal, so the
   * operator learns here that one still uses the removed address. The count
   * alone is kept and logged: nothing of the request.
   */
  removedAddressRequested(): void {
    this.removedAddressRequests += 1;
    const now = performance.now();
    if (this.removedAddressLoggedAt !== null && now - this.removedAddressLoggedAt < REMOVED_ADDRESS_LOG_INTERVAL_MS) return;
    this.removedAddressLoggedAt = now;
    try { this.logs?.controller("mcp.removed_address_requested", { requests: this.removedAddressRequests }); } catch { /* A lost log line never changes the answer. */ }
  }

  /** The process is sampled by a read, at most once per interval, so an unread listener costs nothing. */
  snapshot(): McpListenerDiagnostics {
    const now = Date.now();
    if (!this.sampledProcess || now - this.sampledAt >= PROCESS_SAMPLE_INTERVAL_MS) {
      const cpu = process.cpuUsage(), memory = process.memoryUsage();
      this.sampledProcess = { sampledAt: new Date(now).toISOString(), rssBytes: memory.rss, heapUsedBytes: memory.heapUsed,
        cpuPercent: this.sampledAt ? (cpu.user - this.cpu.user + cpu.system - this.cpu.system) / ((now - this.sampledAt) * 10) : null };
      this.cpu = cpu; this.sampledAt = now;
    }
    return { schemaVersion: 2, observedAt: new Date(now).toISOString(), connections: this.connections,
      removedAddressRequests: this.removedAddressRequests,
      controllerProcess: this.sampledProcess, processSampleAgeMs: now - this.sampledAt, processSampleIntervalMs: PROCESS_SAMPLE_INTERVAL_MS };
  }
}

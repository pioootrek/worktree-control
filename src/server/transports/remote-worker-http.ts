import type { RemoteWorkerTransport } from "@/server/modules/remote-verification";
import { remotePollResultSchema, type RemoteWorkerReport } from "@/shared/contracts/remote-verification";

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export class HttpRemoteWorkerTransport implements RemoteWorkerTransport {
  private readonly origin: string;
  constructor(origin: string, private readonly workerId: string, private readonly token: () => string, allowLoopbackHttpFixture = false) {
    const url = new URL(origin);
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("invalid_remote_origin");
    if (url.protocol !== "https:" && !(allowLoopbackHttpFixture && url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))) throw new Error("remote_https_required");
    this.origin = url.origin;
  }
  async poll() { return remotePollResultSchema.parse(await this.post("poll", { version: 1, workerId: this.workerId })); }
  async report(report: RemoteWorkerReport): Promise<void> {
    const result = await this.post("report", { version: 1, workerId: this.workerId, report }) as { version?: unknown; acceptedSequence?: unknown };
    if (result.version !== 1 || result.acceptedSequence !== report.sequence) throw new Error("report_not_acknowledged");
  }
  private async post(operation: string, input: unknown): Promise<unknown> {
    const response = await fetch(`${this.origin}/remote-verification/v1/${operation}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${this.token()}`, "Content-Type": "application/json" }, body: JSON.stringify(input),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error("remote_request_rejected"); }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("remote_response_missing");
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.length;
        if (size > MAX_BODY_BYTES) throw new Error("remote_response_too_large");
        chunks.push(next.value);
      }
    } finally { await reader.cancel(); reader.releaseLock(); }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
}

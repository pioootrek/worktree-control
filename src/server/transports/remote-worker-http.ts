import { z } from "zod";
import type { RemoteWorkerTransport } from "@/server/modules/remote-verification";
import { decodeRemoteResult } from "@/shared/contracts/remote-results";
import {
  REMOTE_VERIFICATION_PROTOCOL, type RemotePollResult, type RemoteWorkerReport,
} from "@/shared/contracts/remote-verification";

const RESPONSE_BYTES = 256 * 1024;
const TIMEOUT_MS = 15_000;
/** Opaque to the worker: the installation token or an agent account's token. */
export const WORKER_CREDENTIAL_PATTERN = /^[\x21-\x7e]{16,2048}$/;

const failure = z.strictObject({
  error: z.strictObject({
    category: z.string().regex(/^[a-z][a-z_]{0,31}$/), status: z.number().int(), reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    retry: z.enum(["retry", "reauthenticate", "inspect_first", "none"]), effect: z.string().max(32).nullable(),
  }),
});

/**
 * The broker answered and refused. Without the operations envelope (a proxy
 * in between) only the status is known. Never carries the credential or the
 * body of the answer.
 */
export class RemoteWorkerRefusedError extends Error {
  constructor(readonly status: number, readonly category: string | null, readonly reason: string,
    readonly retry: z.output<typeof failure>["error"]["retry"] | null, readonly retryAfterSeconds: number | null) {
    super(`remote_request_refused: ${category ?? status}/${reason}`);
    this.name = "RemoteWorkerRefusedError";
  }
}

/** The worker's own credential cannot be read or sent. Says nothing of the file or its content. */
class RemoteWorkerCredentialError extends Error {
  readonly credentialUnusable = true;
  constructor() { super("invalid_worker_credential"); this.name = "RemoteWorkerCredentialError"; }
}

/** The worker's side of protocol 2: `worker.poll` and `worker.report` on the broker's worker listener. */
export class HttpRemoteWorkerTransport implements RemoteWorkerTransport {
  private readonly origin: string;
  /** `credential` is asked for every request, so a rotated one takes effect at once; null sends none (open mode). */
  constructor(origin: string, private readonly workerId: string, private readonly credential: () => string | null, allowLoopbackHttpFixture = false) {
    const url = new URL(origin);
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("invalid_remote_origin");
    if (url.protocol !== "https:" && !(allowLoopbackHttpFixture && url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))) throw new Error("remote_https_required");
    this.origin = url.origin;
  }

  async poll(): Promise<RemotePollResult> {
    return decodeRemoteResult("worker.poll", await this.post("worker.poll", { version: REMOTE_VERIFICATION_PROTOCOL, workerId: this.workerId }));
  }

  async report(report: RemoteWorkerReport): Promise<void> {
    const envelope = { version: REMOTE_VERIFICATION_PROTOCOL, workerId: this.workerId, report };
    const { acceptedSequence } = decodeRemoteResult("worker.report", await this.post("worker.report", envelope));
    if (acceptedSequence < report.sequence) throw new Error("report_not_acknowledged");
  }

  private async post(operation: "worker.poll" | "worker.report", input: unknown): Promise<unknown> {
    let credential: string | null;
    try { credential = this.credential(); } catch { throw new RemoteWorkerCredentialError(); }
    // Checked here as well: the HTTP client would repeat a malformed header value in its error.
    if (credential !== null && !WORKER_CREDENTIAL_PATTERN.test(credential)) throw new RemoteWorkerCredentialError();
    const response = await fetch(`${this.origin}/api/operations/${operation}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "Content-Type": "application/json", ...(credential === null ? {} : { Authorization: `Bearer ${credential}` }) },
      body: JSON.stringify(input),
    });
    if (!response.ok) throw await refusal(response);
    return JSON.parse(await boundedText(response));
  }
}

async function refusal(response: Response): Promise<RemoteWorkerRefusedError> {
  const header = response.headers.get("retry-after");
  const retryAfter = header !== null && /^[0-9]{1,5}$/.test(header) ? Number(header) : null;
  try {
    const { error } = failure.parse(JSON.parse(await boundedText(response)));
    if (error.status === response.status) return new RemoteWorkerRefusedError(response.status, error.category, error.reason, error.retry, retryAfter);
  } catch {
    // Not the operations envelope.
  }
  return new RemoteWorkerRefusedError(response.status, null, "unrecognized_answer", null, retryAfter);
}

async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("remote_response_missing");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > RESPONSE_BYTES) throw new Error("remote_response_too_large");
      chunks.push(next.value);
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  return Buffer.concat(chunks).toString("utf8");
}

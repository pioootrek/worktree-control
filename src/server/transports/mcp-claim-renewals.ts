import { parseClaimInput } from "@/shared/contracts/claims";
import { parseClaimResult } from "@/shared/contracts/claim-results";
import { createClaimRenewal, RENEWAL_ACTIVITY_WINDOW_MS, type ClaimRenewal } from "../bootstrap/claim-renewal";
import type { OperationsHttpRuntime, OperationsMintResult } from "./operations-http";

type Runtime = Extract<OperationsHttpRuntime, { supported: true }>;
type Context = Extract<OperationsMintResult, { ok: true }>["context"];
type Lease = { sessionId: string | null; generation: number | null };

// ID and generation route activity and cleanup only. The runner authorizes
// renewal against the original minted context, including its entire binding.
const key = (lease: Lease) => JSON.stringify([lease.sessionId, lease.generation]);

export class McpClaimRenewals {
  private readonly scheduler: ClaimRenewal<Context>;
  private readonly running = new Set<AbortController>();
  private disposal?: Promise<void>;

  constructor(runtime: Runtime) {
    this.scheduler = createClaimRenewal<Context>({
      now: () => runtime.runtime.now(),
      renew: async ({ context, registrationId, claimId, renewTtlSeconds, lastQualifyingActivityAt, expiresAt }) => {
        const operation = runtime.registry.get("claim.renew");
        if (operation?.kind !== "mutation") return null;
        const input = { registrationId, claimId, ttlSeconds: renewTtlSeconds };
        let renewed: number | null = null;
        const controller = new AbortController();
        this.running.add(controller);
        try {
          // The deadline applies again inside admission before the effect. A
          // queued renewal cannot extend the window, even after a timer fired.
          await runtime.runner.mutationRelease(operation, context, input, {
            // The scheduler includes the last millisecond. Runner deadlines are exclusive.
            deadline: Math.min(expiresAt, lastQualifyingActivityAt + RENEWAL_ACTIVITY_WINDOW_MS + 1),
            signal: controller.signal,
            connected: () => !controller.signal.aborted,
            eligible: () => runtime.eligible() && runtime.runtime.now() >= lastQualifyingActivityAt,
            refuse() {},
            commit(value) { renewed = Date.parse(parseClaimResult("claim.renew", input, value).expiresAt); },
          });
          return renewed;
        } finally {
          this.running.delete(controller);
        }
      },
    });
  }

  activity(lease: Lease, at: number): void { this.scheduler.activity(key(lease), at); }
  close(lease: Lease): void { this.scheduler.endSession(key(lease)); }

  /** Only a bound receipt starts tracking. No request, bearer, raw handle or SDK session is retained. */
  receipt(lease: Lease, context: Context, operation: "claim.acquire" | "claim.release", raw: unknown, value: unknown, at: number): void {
    if (lease.sessionId === null || lease.generation === null) return;
    if (operation === "claim.release") {
      const result = parseClaimResult(operation, parseClaimInput(operation, raw), value);
      this.scheduler.untrack(result.registrationId, result.claimId);
    } else if (operation === "claim.acquire") {
      const input = parseClaimInput(operation, raw);
      const { registrationId, claimId, expiresAt } = parseClaimResult(operation, input, value);
      this.scheduler.track({ registrationId, claimId, context, sessionId: key(lease), lastQualifyingActivityAt: at,
        ttlSeconds: input.ttlSeconds, expiresAt: Date.parse(expiresAt) });
    }
  }

  stop(): void {
    if (this.disposal) return;
    this.disposal = this.scheduler.dispose();
    for (const controller of this.running) controller.abort();
  }

  async drain(): Promise<void> { await this.disposal; }
}

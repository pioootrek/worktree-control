import { expect, vi } from "vitest";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { EventHub } from "@/server/bootstrap/event-hub";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { nullLogWriter } from "@/server/log-writer";
import { presentedBearer } from "@/server/modules/operations/adapters/credential-verifier-fixture";
import { EVENTS_SUBSCRIBE, type EventFrame } from "@/shared/contracts/event-operations";
import type { StrictProof } from "./strict-fixture";

/**
 * One agent's `events.subscribe` on the strict store's own connection gate, past its `ready` frame: the production
 * hub, composition and runner without a listener. Each frame is kept with whether core admission was held when it
 * was written.
 */
export async function agentEventStream(f: StrictProof, token: string) {
  const hub = new EventHub();
  const runtime = buildOperationsRuntime({
    store: f.store, activeMode: "better-auth", now: Date.now, logs: nullLogWriter, listeners: { api: () => true },
    eligibility: { controllerEligible: () => true, providerSessionEligible: () => false }, provider: null, requestBudget: new AuthenticationRequestBudget(16, 4),
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    events: hub,
  });
  if (!runtime.supported) throw new Error("The stream proof needs a supported mode.");
  const minted = await runtime.mint("api", presentedBearer(token), null, {});
  if (!minted.ok) throw new Error(`Mint refused: ${JSON.stringify(minted.error)}`);
  const written: Array<{ frame: EventFrame; admitted: boolean }> = [];
  const ended = runtime.runner.streamRelease<EventFrame>(runtime.registry.get(EVENTS_SUBSCRIBE)!, minted.context, {}, {
    eligible: () => true, connected: () => true, deadline: Date.now() + 10_000,
    commit(frame) { written.push({ frame, admitted: f.store.admissionSnapshot().coreActive > 0 }); return true; },
  });
  await vi.waitFor(() => expect(written).toMatchObject([{ frame: { type: "ready" } }]));
  return { hub, ended, knowledge: () => written.filter(({ frame }) => frame.type === "knowledge-changed"),
    close: async () => { hub.close(); await ended; } };
}

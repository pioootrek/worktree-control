import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProofFaultInjection } from "../src/index";
import { cleanupRoots } from "./fixture";
import { cleanupStrictRoots, closeStrictProof, pauseProvisioning, strictProof } from "./strict-fixture";
import { revokeSeededToken, seedAgentWithToken, seedKnowledgeProject, seedProjectRole } from "./account-seeds";
import { agentEventStream } from "./event-stream-proof";

afterEach(() => { cleanupRoots(); cleanupStrictRoots(); });

describe("Knowledge delivery and queued revocation", () => {
  it.each(["grant", "credential"] as const)("delivers atomically before a queued %s revocation, then ends the stream without another event", async kind => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults);
    let hold: ReturnType<typeof pauseProvisioning> | undefined, stream: Awaited<ReturnType<typeof agentEventStream>> | undefined;
    try {
      const { agent, project } = await f.run(() => {
        const agent = seedAgentWithToken(f.store, "event-reader"), project = seedKnowledgeProject(f.store, "Private activity");
        seedProjectRole(f.store, agent.agentId, project.id, "reader");
        return { agent, project };
      });
      const { hub, ended, knowledge } = stream = await agentEventStream(f, agent.token);
      hold = pauseProvisioning(f, faults, "commit");
      await hold.paused;
      hub.publishKnowledge(project.id);
      await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBe(1));
      const revoked = f.run(() => {
        const deliveredBefore = knowledge().length;
        if (kind === "grant") seedProjectRole(f.store, agent.agentId, project.id, "reader", false);
        else revokeSeededToken(f.store, agent.credential.id);
        return deliveredBefore;
      });
      expect(f.store.admissionSnapshot().queuedCore).toBe(2);
      expect(knowledge()).toEqual([]);
      hold.resume();
      expect(await hold.pending).toBe("committed");
      expect(await revoked).toBe(1);
      const delivered = [{ frame: { type: "knowledge-changed", projectIds: [project.id] }, admitted: true }];
      expect(knowledge()).toEqual(delivered);
      hub.publishKnowledge(project.id);
      expect(await ended).toMatchObject({ status: "ended", error: { status: kind === "grant" ? 403 : 401 } });
      expect(knowledge()).toEqual(delivered);
      expect(hub.streams).toBe(0);
    } finally {
      hold?.resume(); await hold?.pending;
      await stream?.close(); await closeStrictProof(f);
    }
  });
});

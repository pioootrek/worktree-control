import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpControllerServer } from "@/server/mcp-http-server";
import type { ProofFaultInjection } from "../src/index";
import { request } from "./server-request";
import { cleanupStrictRoots, closeStrictProof, pauseProvisioning, strictProof } from "./strict-fixture";

afterEach(cleanupStrictRoots);

/** What /mcp/operations answers in the same state is proved in `http-boundary-conformance.test.ts` and `mcp-admission.test.ts`. */
describe("the removed /mcp address behind a held provider transaction", () => {
  it.each(["commit", "rollback"] as const)("answers at once, without admission, before provider %s", async outcome => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), http = createMcpControllerServer({ port: 0 });
    const hold = pauseProvisioning(f, faults, outcome);
    try {
      await hold.paused;
      const admission = vi.spyOn(f.store.admission, "run");
      const answer = await request(http.server, "/mcp", "wts_synthetic", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })).completed;
      expect(answer).toMatchObject({ status: 410, body: { id: null, error: { message: expect.stringContaining("/mcp/operations") } } });
      expect(answer.headers.has("retry-after")).toBe(false);
      expect(admission).not.toHaveBeenCalled();
      expect(f.store.admissionSnapshot().queuedCore).toBe(0);
    } finally { hold.resume(); await hold.pending; await http.close(); await closeStrictProof(f); }
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ControlService } from "@/server/control-service";
import type { DirectoryBrowser } from "@/server/directory-browser";
import { EventStream } from "@/server/events";
import { createControllerServer } from "@/server/http-server";
import { KnowledgeService } from "@/server/modules/knowledge";
import type { BackupOperations, RestoreOperations, UserSchedules } from "@/server/modules/backups";
import type { ProofFaultInjection } from "../src/index";
import { cleanupStrictRoots, closeStrictProof, pauseProvisioning, sleep, strictProof, type StrictProof } from "./strict-fixture";

import { request } from "./server-request";
import { revokeSeededToken, seedAgentKnowledgeGrant, seedAgentWithToken, seedKnowledgeProject } from "./account-seeds";
import { afterStatusWrites, projectStatusWrite, retiredContentWrite } from "./legacy-knowledge-probes";

afterEach(cleanupStrictRoots);

function web(f: StrictProof) {
  const knowledge = new KnowledgeService(f.store, f.identity);
  const execute = vi.fn((input: unknown, actor: Parameters<KnowledgeService["execute"]>[1]) => knowledge.execute(input, actor));
  const events = new EventStream(f.store.admission);
  const backupCreate = vi.fn(), scheduleCommand = vi.fn();
  const controller = createControllerServer({ service: { executeKnowledge: execute } as unknown as ControlService,
    identity: f.identity, admission: f.store.admission, directoryBrowser: {} as DirectoryBrowser, events,
    mcpStatus: () => ({ phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }),
    // Admits every caller: these proofs pin admission and body-read classification, not backup authority.
    backups: { authorize: () => undefined, create: backupCreate } as unknown as BackupOperations,
    restores: {} as RestoreOperations,
    userSchedules: { command: scheduleCommand } as unknown as UserSchedules,
    webRoot: f.root, host: "127.0.0.1", port: 0, accessToken: "fixture-pairing" });
  return { ...controller, execute, backupCreate, scheduleCommand };
}

describe("strict HTTP admission with a real paused provider", () => {
  it.each(["commit", "rollback"] as const)("waits through provider %s, executes once, and distinguishes invalid credentials and malformed bodies", async outcome => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), http = web(f);
    // The legacy bearer caller: a seeded agent token with an explicit Knowledge grant (no owner session exists).
    const { project, machine } = await f.run(() => {
      const project = seedKnowledgeProject(f.store, "HTTP fixture"), machine = seedAgentWithToken(f.store, "HTTP fixture");
      seedAgentKnowledgeGrant(f.store, machine.agentId, project.id, ["knowledge:read", "knowledge:write"]);
      return { project, machine };
    });
    // The surviving legacy write (D3-2b): archive at revision 1, retained for replay under the legacy key.
    const body = JSON.stringify(projectStatusWrite(project.id, "http-once"));
    const hold = pauseProvisioning(f, faults, outcome);
    try {
      await hold.paused;
      const call = request(http.server, "/api/knowledge", machine.token, body);
      await sleep(20);
      expect(call.ended).toBe(false); expect(http.execute).not.toHaveBeenCalled();
      hold.resume(); await hold.pending;
      expect((await call.completed).status).toBe(200);
      expect(http.execute).toHaveBeenCalledOnce();
      expect(await request(http.server, "/api/knowledge", machine.token, body).completed).toMatchObject({ status: 200, body: { replayed: true } });
      expect(await f.run(() => f.store.getKnowledgeProject(project.id))).toMatchObject(afterStatusWrites(1));
      expect((await request(http.server, "/api/knowledge", "invalid-fixture", body).completed).status).toBe(401);
      // A retired content name: invalid after bearer authentication, a credential failure without it, never written.
      const retired = JSON.stringify(retiredContentWrite(project.id));
      expect(await request(http.server, "/api/knowledge", machine.token, retired).completed).toMatchObject({ status: 400, body: { code: "invalid_request" } });
      expect(await request(http.server, "/api/knowledge", "invalid-fixture", retired).completed).toMatchObject({ status: 401 });
      expect((await f.run(() => f.store.listTasks(project.id, 50, 0))).items).toEqual([]);
      expect(await request(http.server, "/api/knowledge", machine.token, "{").completed).toMatchObject({ status: 400, body: { code: "invalid_request" } });
    } finally { hold.resume(); await hold.pending; await http.close(); await closeStrictProof(f); }
  });

  it("checks current credentials when a request enters after a queued revocation", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), http = web(f);
    const credential = await f.run(() => seedAgentWithToken(f.store, "HTTP fixture"));
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const revoke = f.run(() => revokeSeededToken(f.store, credential.credential.id));
      // `projects` left the legacy envelope in D3-2b: a revoked bearer is still refused as a credential before the name counts.
      const call = request(http.server, "/api/knowledge", credential.token, JSON.stringify({ operation: "projects", input: {} }));
      hold.resume(); await hold.pending; await revoke;
      expect(await call.completed).toMatchObject({ status: 401, body: { code: "invalid_credential" } });
      expect(http.execute).not.toHaveBeenCalled();
    } finally { hold.resume(); await hold.pending; await http.close(); await closeStrictProof(f); }
  });

  it("returns safe 503 when initial admission expires without executing the handler", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults, { admissionTimeoutMs: 80 }), http = web(f);
    const machine = await f.run(() => seedAgentWithToken(f.store, "HTTP fixture"));
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const result = await request(http.server, "/api/knowledge", machine.token, "{}").completed;
      expect(result).toMatchObject({ status: 503, body: { code: "database_busy", error: "database_busy" } });
      expect(result.headers.get("retry-after")).toBe("1"); expect(http.execute).not.toHaveBeenCalled();
      expect(JSON.stringify(result.body)).not.toContain(machine.token);
    } finally { hold.resume(); await hold.pending; await http.close(); await closeStrictProof(f); }
  });

  it.each(["/api/knowledge", "/api/dev-vault", "/api/backups", "/api/user-backups"])("preserves the 503 classification when %s body-read re-admission times out", async path => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults, { admissionTimeoutMs: 80 }), http = web(f);
    // The real handler enters, authenticates where applicable, and idles waiting for body bytes.
    const machine = await f.run(() => seedAgentWithToken(f.store, "HTTP fixture"));
    const call = request(http.server, path, machine.token);
    await vi.waitFor(() => expect(f.store.admissionSnapshot().coreActive).toBe(0));
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused; call.send("{}");
      const result = await call.completed;
      expect.soft(result.status).toBe(503);
      expect.soft(result.body.code).toBe("database_busy");
      expect.soft(result.headers.get("retry-after")).toBe("1");
      expect(http.execute).not.toHaveBeenCalled();
      expect(http.backupCreate).not.toHaveBeenCalled();
      expect(http.scheduleCommand).not.toHaveBeenCalled();
    } finally { hold.resume(); await hold.pending; await http.close(); await closeStrictProof(f); }
  });
});

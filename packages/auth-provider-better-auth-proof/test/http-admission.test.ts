import { afterEach, describe, expect, it, vi } from "vitest";
import type { ControlService } from "@/server/control-service";
import type { DirectoryBrowser } from "@/server/directory-browser";
import { EventStream } from "@/server/events";
import { createControllerServer } from "@/server/http-server";
import type { BackupOperations, RestoreOperations, UserSchedules } from "@/server/modules/backups";
import type { ProofFaultInjection } from "../src/index";
import { cleanupStrictRoots, closeStrictProof, pauseProvisioning, sleep, strictProof, type StrictProof } from "./strict-fixture";

import { request } from "./server-request";
import { revokeSeededToken, seedAgentKnowledgeGrant, seedAgentWithToken, seedKnowledgeProject } from "./account-seeds";
import { legacyStatusWrite, RETIRED_KNOWLEDGE_ROUTE, retiredContentWrite } from "./legacy-knowledge-probes";

afterEach(cleanupStrictRoots);

/**
 * The bearer route these proofs hold in admission is `/api/user-backups`, whose handler authenticates the actor
 * inside core admission and then reads the body. The legacy `/api/knowledge` envelope they held before was retired
 * in D3-3b; its own proof below shows it answers before admission and never reaches a handler.
 */
const STATUS = JSON.stringify({ action: "status", idempotencyKey: "http-once" });
function web(f: StrictProof) {
  const events = new EventStream(f.store.admission);
  const backupCreate = vi.fn(), scheduleCommand = vi.fn((_actor: unknown, _command: unknown) => ({ status: "fixture" }));
  const service = { dashboard: () => { throw new Error("an admission proof reached the dashboard"); } } as unknown as ControlService;
  const controller = createControllerServer({ service,
    identity: f.identity, admission: f.store.admission, directoryBrowser: {} as DirectoryBrowser, events,
    mcpStatus: () => ({ phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }),
    // Admits every caller: these proofs pin admission and body-read classification, not backup authority.
    backups: { authorize: () => undefined, create: backupCreate } as unknown as BackupOperations,
    restores: {} as RestoreOperations,
    userSchedules: { command: scheduleCommand } as unknown as UserSchedules,
    webRoot: f.root, host: "127.0.0.1", port: 0, accessToken: "fixture-pairing" });
  return { ...controller, backupCreate, scheduleCommand };
}

describe("strict HTTP admission with a real paused provider", () => {
  it.each(["commit", "rollback"] as const)("waits through provider %s, executes once, and refuses invalid credentials", async outcome => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), http = web(f);
    const machine = await f.run(() => seedAgentWithToken(f.store, "HTTP fixture"));
    const hold = pauseProvisioning(f, faults, outcome);
    try {
      await hold.paused;
      const call = request(http.server, "/api/user-backups", machine.token, STATUS);
      await sleep(20);
      expect(call.ended).toBe(false); expect(http.scheduleCommand).not.toHaveBeenCalled();
      hold.resume(); await hold.pending;
      expect(await call.completed).toMatchObject({ status: 200, body: { status: "fixture" } });
      expect(http.scheduleCommand).toHaveBeenCalledOnce();
      expect(http.scheduleCommand).toHaveBeenCalledWith(expect.objectContaining({ principalId: machine.agentId }), JSON.parse(STATUS));
      expect(await request(http.server, "/api/user-backups", "invalid-fixture", STATUS).completed).toMatchObject({ status: 403, body: { code: "forbidden" } });
      expect(http.scheduleCommand).toHaveBeenCalledOnce();
    } finally { hold.resume(); await hold.pending; await http.close(); await closeStrictProof(f); }
  });

  it("answers the retired /api/knowledge route before admission, for every credential and body, and writes nothing", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), http = web(f);
    // The legacy bearer caller that used to write through the envelope: a seeded agent token with an explicit grant.
    const { project, machine } = await f.run(() => {
      const project = seedKnowledgeProject(f.store, "HTTP fixture"), machine = seedAgentWithToken(f.store, "HTTP fixture");
      seedAgentKnowledgeGrant(f.store, machine.agentId, project.id, ["knowledge:read", "knowledge:write"]);
      return { project, machine };
    });
    const before = await f.run(() => f.store.getKnowledgeProject(project.id));
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      // Core admission is held: an answer now cannot have waited for it, authenticated or run a handler.
      await hold.paused;
      for (const token of [machine.token, "invalid-fixture"]) {
        for (const body of [JSON.stringify(legacyStatusWrite(project.id, "http-once", 1)), JSON.stringify(retiredContentWrite(project.id)), "{", "{}"]) {
          expect(await request(http.server, RETIRED_KNOWLEDGE_ROUTE, token, body).completed).toMatchObject({ status: 404, body: { code: "not_found" } });
        }
      }
    } finally { hold.resume(); await hold.pending; }
    try {
      expect(await f.run(() => f.store.getKnowledgeProject(project.id))).toEqual(before);
      expect((await f.run(() => f.store.listTasks(project.id, 50, 0))).items).toEqual([]);
    } finally { await http.close(); await closeStrictProof(f); }
  });

  it("checks current credentials when a request enters after a queued revocation", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), http = web(f);
    const credential = await f.run(() => seedAgentWithToken(f.store, "HTTP fixture"));
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const revoke = f.run(() => revokeSeededToken(f.store, credential.credential.id));
      // The request is queued behind the revocation: it authenticates against the current credential, which is gone.
      const call = request(http.server, "/api/user-backups", credential.token, STATUS);
      hold.resume(); await hold.pending; await revoke;
      expect(await call.completed).toMatchObject({ status: 403, body: { code: "forbidden" } });
      expect(http.scheduleCommand).not.toHaveBeenCalled();
    } finally { hold.resume(); await hold.pending; await http.close(); await closeStrictProof(f); }
  });

  it("returns safe 503 when initial admission expires without executing the handler", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults, { admissionTimeoutMs: 80 }), http = web(f);
    const machine = await f.run(() => seedAgentWithToken(f.store, "HTTP fixture"));
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const result = await request(http.server, "/api/user-backups", machine.token, STATUS).completed;
      expect(result).toMatchObject({ status: 503, body: { code: "database_busy", error: "database_busy" } });
      expect(result.headers.get("retry-after")).toBe("1"); expect(http.scheduleCommand).not.toHaveBeenCalled();
      expect(JSON.stringify(result.body)).not.toContain(machine.token);
    } finally { hold.resume(); await hold.pending; await http.close(); await closeStrictProof(f); }
  });

  it.each(["/api/dev-vault", "/api/backups", "/api/user-backups"])("preserves the 503 classification when %s body-read re-admission times out", async path => {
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
      expect(http.backupCreate).not.toHaveBeenCalled();
      expect(http.scheduleCommand).not.toHaveBeenCalled();
    } finally { hold.resume(); await hold.pending; await http.close(); await closeStrictProof(f); }
  });
});

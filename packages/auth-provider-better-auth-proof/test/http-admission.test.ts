import { afterEach, describe, expect, it, vi } from "vitest";
import { createControllerOperationEligibility } from "@/server/bootstrap/authentication-provider-lifetime";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { createControllerServer } from "@/server/http-server";
import { AuthenticationService } from "@/server/modules/authentication";
import type { BackupOperationPorts } from "@/server/modules/operations";
import type { ProofFaultInjection } from "../src/index";
import { cleanupStrictRoots, closeStrictProof, pauseProvisioning, sleep, strictProof, type StrictProof } from "./strict-fixture";

import { request } from "./server-request";
import { seedAgentKnowledgeGrant, seedAgentWithToken, seedKnowledgeProject } from "./account-seeds";
import { legacyStatusWrite, RETIRED_KNOWLEDGE_ROUTE, retiredContentWrite } from "./legacy-knowledge-probes";

afterEach(cleanupStrictRoots);

/**
 * The bearer route these proofs hold in admission is the operation `backup.create`, whose effect is synchronous
 * inside core admission. The legacy routes they held before were retired: `/api/knowledge` in D3-3b, whose own
 * proof below shows it answers before admission and never reaches a handler, `/api/user-backups` in D3-10 and
 * `/api/backups` in D3-11. The legacy router reads no body any more.
 */
const CREATE = "/api/operations/backup.create";
const JOB = { operationId: "11111111-1111-4111-8111-111111111111", backupId: "backup-22222222-2222-4222-8222-222222222222", state: "queued", createdAt: "2026-12-26T10:00:00.000Z", finishedAt: null, error: null } as const;
async function web(f: StrictProof) {
  const authentication = await f.run(() => new AuthenticationService(f.store));
  const token = await f.run(() => authentication.generateToken("fixture").token);
  const created = vi.fn((_owner: unknown, _admitted: number) => undefined);
  const unused = (): never => { throw new Error("Unexpected backup port."); };
  // Counts its effects: these proofs pin admission, not the backups.
  const ports: BackupOperationPorts = {
    create(_input, { owner }, commit) { commit(); created(owner, f.store.admissionSnapshot().coreActive); return { ...JOB }; },
    overview: unused, preview: unused, restore: unused, status: unused, monitor: unused, remoteStatus: unused, remoteReupload: unused, remoteRetry: unused, remoteRebind: unused,
  };
  const operations = buildOperationsRuntime({ store: f.store, activeMode: authentication.mode(), now: Date.now, logs: { controller: vi.fn() }, provider: null, requestBudget: new AuthenticationRequestBudget(16, 4),
    eligibility: createControllerOperationEligibility({ maintenance: () => false, stopping: () => false, configurationRestartRequired: () => false, runtime: () => undefined }),
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    listeners: { api: () => true }, backups: { ports, launchRestore: unused } });
  const controller = createControllerServer({ identity: f.identity, authentication, admission: f.store.admission, operations,
    webRoot: f.root, host: "127.0.0.1", port: 0, accessToken: "fixture-pairing" });
  return { ...controller, authentication, token, created };
}

describe("strict HTTP admission with a real paused provider", () => {
  it.each(["commit", "rollback"] as const)("waits through provider %s, executes once, and refuses invalid credentials", async outcome => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), http = await web(f);
    const hold = pauseProvisioning(f, faults, outcome);
    try {
      await hold.paused;
      const call = request(http.server, CREATE, http.token, "{}");
      await sleep(20);
      expect(call.ended).toBe(false); expect(http.created).not.toHaveBeenCalled();
      hold.resume(); await hold.pending;
      expect(await call.completed).toMatchObject({ status: 200, body: JOB });
      expect(http.created.mock.calls).toEqual([[{ kind: "installation" }, 1]]);
      expect(await request(http.server, CREATE, "invalid-fixture", "{}").completed).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
      expect(http.created).toHaveBeenCalledOnce();
    } finally { hold.resume(); await hold.pending; await http.close(); await closeStrictProof(f); }
  });

  it("answers the retired /api/knowledge and /api/backups routes before admission, for every credential and body, and writes nothing", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), http = await web(f);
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
      for (const token of [machine.token, http.token, "invalid-fixture"]) {
        for (const body of [JSON.stringify(legacyStatusWrite(project.id, "http-once", 1)), JSON.stringify(retiredContentWrite(project.id)), "{", "{}"]) {
          expect(await request(http.server, RETIRED_KNOWLEDGE_ROUTE, token, body).completed).toMatchObject({ status: 404, body: { code: "not_found" } });
        }
        for (const body of [JSON.stringify({ action: "create", idempotencyKey: "http-once" }), "{", "{}"]) {
          expect(await request(http.server, "/api/backups", token, body).completed).toMatchObject({ status: 404, body: { code: "not_found" } });
        }
      }
    } finally { hold.resume(); await hold.pending; }
    try {
      expect(http.created).not.toHaveBeenCalled();
      expect(await f.run(() => f.store.getKnowledgeProject(project.id))).toEqual(before);
      expect((await f.run(() => f.store.listTasks(project.id, 50, 0))).items).toEqual([]);
    } finally { await http.close(); await closeStrictProof(f); }
  });

  it("checks current credentials when a request enters after a queued revocation", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), http = await web(f);
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const revoke = f.run(() => { http.authentication.rotateToken("fixture"); });
      // The request is queued behind the revocation: it authenticates against the current credential, which is another one.
      const call = request(http.server, CREATE, http.token, "{}");
      hold.resume(); await hold.pending; await revoke;
      expect(await call.completed).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
      expect(http.created).not.toHaveBeenCalled();
    } finally { hold.resume(); await hold.pending; await http.close(); await closeStrictProof(f); }
  });

  it("returns safe 503 when initial admission expires without executing the handler", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults, { admissionTimeoutMs: 80 }), http = await web(f);
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const result = await request(http.server, CREATE, http.token, "{}").completed;
      expect(result).toMatchObject({ status: 503, body: { error: { category: "busy", reason: "admission_refused", retry: "retry" } } });
      expect(result.headers.get("retry-after")).toBe("1"); expect(http.created).not.toHaveBeenCalled();
      expect(JSON.stringify(result.body)).not.toContain(http.token);
    } finally { hold.resume(); await hold.pending; await http.close(); await closeStrictProof(f); }
  });

  it("holds no admission while the body is awaited, and keeps the 503 when the admission after it times out", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults, { admissionTimeoutMs: 80 }), http = await web(f);
    const call = request(http.server, CREATE, http.token);
    await sleep(20);
    expect(f.store.admissionSnapshot().coreActive).toBe(0);
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused; call.send("{}");
      const result = await call.completed;
      expect.soft(result.status).toBe(503);
      expect.soft(result.body).toMatchObject({ error: { category: "busy", reason: "admission_refused" } });
      expect.soft(result.headers.get("retry-after")).toBe("1");
      expect(http.created).not.toHaveBeenCalled();
    } finally { hold.resume(); await hold.pending; await http.close(); await closeStrictProof(f); }
  });
});

import { request } from "node:http";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { activateCoordinationSessions } from "@/server/bootstrap/coordination-activation";
import { ControlService } from "@/server/control-service";
import type { DirectoryBrowser } from "@/server/directory-browser";
import { EventStream } from "@/server/events";
import { SystemGitWorktreeReader } from "@/server/git-worktrees";
import { createControllerServer } from "@/server/http-server";
import { nullLogWriter } from "@/server/log-writer";
import { AuthenticationService } from "@/server/modules/authentication";
import { ProcessManager } from "@/server/process-manager";
import { seedKnowledgeProject } from "./account-seeds";
import { closeStrictProof, type StrictProof } from "./strict-fixture";

/** One mapped registration, the controller's single admission gate and a real installation token. */
export async function lifecycleProof(f: StrictProof, processes = new ProcessManager()) {
  const { store, root, run } = f;
  const registrationId = "lifecycle-registration";
  const registration = { registrationId }, target = { registrationId, worktreePath: root };
  const { authentication, token } = await run(() => {
    const setup = new AuthenticationService(store);
    const { token } = setup.generateToken("fixture");
    setup.setMode("token", "fixture");
    const parent = seedKnowledgeProject(store, "Lifecycle");
    store.projectCreationWriter().attach(parent.id, {
      id: registrationId, name: "Lifecycle", repositoryPath: root, selectedWorktreePath: root,
      port: 3903, launchPreset: "node", godotWeb: null, executable: "node", args: [],
    }, "fixture", new Date().toISOString());
    return { authentication: new AuthenticationService(store), token };
  });
  await activateCoordinationSessions(store, authentication.mode());
  const git = new SystemGitWorktreeReader();
  vi.spyOn(git, "listTrees").mockResolvedValue([{ path: root, head: "a".repeat(40), shortHead: "aaaaaaa",
    branch: "main", detached: false, locked: false, prunable: false }]);
  const service = new ControlService(store, git, processes, nullLogWriter,
    { resolve: () => ({ preset: "node", executable: "node", args: [], portMethod: "environment", tls: { mode: "off", keyPath: null, certPath: null, caPath: null } }) });
  const events = new EventStream(store.admission);
  const publish = vi.spyOn(events, "publish").mockImplementation(() => undefined);
  let maintenance = false;
  const options = {
    store, activeMode: authentication.mode(), now: Date.now, logs: nullLogWriter,
    listeners: { api: () => true },
    eligibility: { controllerEligible: () => !maintenance, providerSessionEligible: () => false },
    provider: null, requestBudget: new AuthenticationRequestBudget(16, 4),
    projectReads: { placement: processes, git },
    runtimeLifecycle: { service, git, processes, portInUse: async () => false,
      changed: (id: string) => events.publish({ kinds: ["runtime", "reservation"], projectIds: [id] }) },
  };
  const slot = () => run(() => store.claimSlots().readSlot(registrationId, Date.now())!);
  const socketPath = join(root, "lifecycle.sock");
  let http: ReturnType<typeof createControllerServer> | undefined;
  async function listen(operations: NonNullable<Parameters<typeof createControllerServer>[0]["operations"]>) {
    http = createControllerServer({ service, authentication, identity: f.identity, admission: store.admission, operations,
      directoryBrowser: {} as DirectoryBrowser, events, maintenance: () => maintenance,
      mcpStatus: () => ({ phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }),
      webRoot: root, host: "127.0.0.1", port: 0, accessToken: "fixture" });
    const { server } = http;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => { server.off("error", reject); resolve(); });
    });
  }
  function call(operation: string, input: object, session?: string) {
    return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const client = request({ socketPath, path: `/api/operations/${operation}`, method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close",
          ...(session ? { "coordination-session": session } : {}) } }, response => {
        const chunks: Buffer[] = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }); }
          catch (error) { reject(error); }
        });
      });
      client.on("error", reject);
      client.end(JSON.stringify(input));
    });
  }
  async function openSession() {
    const answer = await call("coordination.open", {});
    expect(answer.status).toBe(200);
    if (typeof answer.body.secret !== "string") throw new Error("Missing session secret");
    return answer.body.secret;
  }
  async function close(shutdown?: Promise<void>) {
    await http?.close();
    await (shutdown ?? service.shutdown());
    await closeStrictProof(f);
  }
  return { f, authentication, token, registrationId, registration, target, processes, service, options, publish, slot,
    listen, call, openSession, close, maintain: () => { maintenance = true; } };
}

/** Keep ownership, placement and capacity consistent when the OS effects pause inside a proof. */
export function simulatedRuntime(x: Awaited<ReturnType<typeof lifecycleProof>>, running = false) {
  const { processes, registrationId, target } = x;
  const idle = processes.snapshot(registrationId);
  const owned = { ...idle, phase: "running" as const, pid: 123, worktreePath: target.worktreePath, startedAt: new Date().toISOString() };
  let snapshot = running ? owned : idle;
  vi.spyOn(processes, "snapshot").mockImplementation(() => snapshot);
  vi.spyOn(processes, "statusSummary").mockImplementation(() => ({
    phase: snapshot.phase, worktreePath: snapshot.worktreePath, startedAt: snapshot.startedAt, failureCode: null, ownsProcess: snapshot.pid !== null,
  }));
  const stopped = () => { snapshot = idle; };
  vi.spyOn(processes, "stopAll").mockImplementation(async () => {
    if (snapshot.pid !== null) await processes.stop(registrationId);
  });
  const stop = vi.spyOn(processes, "stop").mockImplementation(async () => stopped());
  return { started: () => { snapshot = owned; }, stopped, stop };
}

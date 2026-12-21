import { describe, expect, it, vi } from "vitest";
import type { KnowledgeProject } from "@/shared/contracts/knowledge";
import { parseProjectMutation, type ProjectMutationId, type ProjectMutationRequest, type ProjectMutationResults } from "@/shared/contracts/project-mutations";
import type { SqliteStateStore } from "../sqlite-store";
import {
  projectMutationPorts, STORED_REGISTRATION_NAME_JSON_BYTES, STORED_REGISTRATION_NAME_MAX_LENGTH, unavailableProjectMutationPorts,
  type ProjectMutationOptions,
} from "./project-mutations";

type Ports = ReturnType<typeof projectMutationPorts>;
type ProjectMutationScope = Parameters<Ports["execute"]>[1];
type ResolvedResources = Parameters<Ports["changed"]>[2];

/**
 * D3-3a bootstrap ports of the six project mutations over a recording fake
 * store: preparation outside admission, preflights before the one commit,
 * fixed refusals, registration holds and their cleanup, stored-name bounds
 * and total change notification. Synthetic IDs and paths only.
 */
const AT = "2026-12-21T10:00:00.000Z";
const AUTHOR = Object.freeze({ principalId: "admin-1", authenticationMethod: "provider_session", kinds: Object.freeze(["human"]) });
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const REGISTRATION_ID = "22222222-2222-4222-8222-222222222222";
const HIDDEN = "/synthetic/hidden-path";

interface StoredRegistration { projectId: string | null; mappingVersion: number; name: unknown; port: unknown }

function fakeStore() {
  const events: string[] = [];
  const inventory: Array<{ port: number; repositoryPath: string }> = [];
  const projects = new Map<string, { id: string; status: "active" | "archived" }>([
    ["project-a", { id: "project-a", status: "active" }],
    ["project-b", { id: "project-b", status: "active" }],
    ["project-archived", { id: "project-archived", status: "archived" }],
  ]);
  const registrations = new Map<string, StoredRegistration>([
    ["registration-a", { projectId: "project-a", mappingVersion: 3, name: "Alpha web", port: 4100 }],
    ["registration-loose", { projectId: null, mappingVersion: 5, name: "Loose", port: 4200 }],
  ]);
  const knowledge = new Map<string, KnowledgeProject>([
    ["project-a", { id: "project-a", name: " Alpha ", status: "active", revision: 4, createdAt: AT, updatedAt: AT }],
    ["project-archived", { id: "project-archived", name: "Old", status: "archived", revision: 2, createdAt: AT, updatedAt: AT }],
  ]);
  const creation = {
    inventory: vi.fn(() => { events.push("inventory"); return inventory; }),
    preflightCreate: vi.fn((..._args: unknown[]): unknown => { events.push("preflightCreate"); return null; }),
    preflightAttach: vi.fn((..._args: unknown[]): unknown => { events.push("preflightAttach"); return null; }),
    create: vi.fn((..._args: unknown[]): number | null => { events.push("create"); return 7; }),
    attach: vi.fn((..._args: unknown[]): number => { events.push("attach"); return 8; }),
  };
  const transitions = {
    preflight: vi.fn((..._args: unknown[]): unknown => { events.push("preflight"); return null; }),
    move: vi.fn((..._args: unknown[]): number => { events.push("move"); return 9; }),
    detach: vi.fn((..._args: unknown[]): void => { events.push("detach"); }),
  };
  const principal = vi.fn((_id: string): unknown => ({ kind: "human", status: "active" }));
  const store = {
    admission: { run: vi.fn(async (operation: () => unknown) => { events.push("admitted"); return operation(); }) },
    projectCreationWriter: vi.fn(() => creation),
    registrationTransitionWriter: vi.fn(() => transitions),
    projectDirectoryReader: vi.fn(() => ({
      project: (id: string) => projects.get(id) ?? null,
      registration: (id: string) => {
        const row = registrations.get(id);
        return row ? { id, projectId: row.projectId, incarnation: 1, mappingVersion: row.mappingVersion } : null;
      },
    })),
    getProject: vi.fn((id: string) => {
      const row = registrations.get(id);
      return row ? { id, name: row.name, port: row.port, repositoryPath: HIDDEN, executable: "/usr/bin/node", args: [] } : null;
    }),
    getKnowledgeProject: vi.fn((id: string) => knowledge.get(id) ?? null),
    updateKnowledgeProject: vi.fn((project: KnowledgeProject, ..._rest: unknown[]) => { events.push("updateKnowledgeProject"); return { value: project, replayed: false }; }),
    knowledgeThreadWriter: vi.fn(() => ({ principal })),
  };
  return { store: store as unknown as SqliteStateStore, raw: store, events, inventory, projects, registrations, knowledge, creation, transitions, principal };
}
type Fake = ReturnType<typeof fakeStore>;

const command = (preset: string, port: number) => ({
  preset, executable: "/usr/bin/node", args: ["dev", "--port", String(port)], portMethod: "argument",
  tls: { mode: "off", keyPath: null, certPath: null, caPath: null },
});

function build(fake: Fake, overrides: Partial<ProjectMutationOptions> = {}) {
  const ids = [PROJECT_ID, REGISTRATION_ID];
  const holds: Array<{ release: ReturnType<typeof vi.fn> }> = [];
  const git = {
    canonicalRepositoryPath: vi.fn(async (path: string) => { fake.events.push("git"); return path; }),
    list: vi.fn(async (path: string) => [{ path: `${path}-worktree`, head: "0".repeat(40), shortHead: "0000000", branch: "main", detached: false, locked: false, prunable: false, dirty: false }]),
  };
  const commands = { resolve: vi.fn((_path: string, port: number, preset?: string) => command(preset ?? "node", port)) };
  const changed = vi.fn((..._args: unknown[]): unknown => undefined);
  const acquireRegistration = vi.fn(async (_id: string): Promise<{ release(): void } | null> => {
    const hold = { release: vi.fn() };
    holds.push(hold);
    return hold;
  });
  const options = {
    git, commands, isPortAvailable: vi.fn(async (_port: number) => true), id: vi.fn(() => ids.shift() ?? "unexpected-id"),
    acquireRegistration, changed, ...overrides,
  } as unknown as ProjectMutationOptions;
  return { ports: projectMutationPorts(fake.store, options), git, commands, changed, acquireRegistration, holds, options };
}

const request = <N extends ProjectMutationId>(operation: N, raw: unknown) =>
  ({ operation, input: parseProjectMutation(operation, raw) }) as unknown as ProjectMutationRequest;

function scope(fake: Fake, overrides: Record<string, unknown> = {}) {
  const commit = vi.fn(() => { fake.events.push("commit"); });
  return { scope: { now: AT, author: AUTHOR, commit, ...overrides } as unknown as ProjectMutationScope, commit };
}

const refusal = (category: string, reason: string) => expect.objectContaining({ name: "OperationError", category, reason });
const resolved = (kind: "project" | "registration", id: string, projectId: string | null, version: number) =>
  ({ ref: { kind, id }, projectId, version, relation: null });

describe("projectMutationPorts construction", () => {
  it("touches no store method and requires its callbacks", () => {
    const touched: PropertyKey[] = [];
    const store = new Proxy({}, { get: (_target, key) => { touched.push(key); return undefined; } }) as SqliteStateStore;
    const options = { git: {}, commands: {}, acquireRegistration: async () => null, changed: () => undefined } as unknown as ProjectMutationOptions;
    projectMutationPorts(store, options);
    expect(touched).toEqual([]);
    expect(() => projectMutationPorts(store, { ...options, changed: undefined } as unknown as ProjectMutationOptions)).toThrow(TypeError);
    expect(() => projectMutationPorts(store, { ...options, acquireRegistration: undefined } as unknown as ProjectMutationOptions)).toThrow(TypeError);
  });

  it("answers principals from the store's thread writer, taken once", () => {
    const fake = fakeStore();
    const { ports } = build(fake);
    expect(ports.principal("admin-1")).toEqual({ kind: "human", status: "active" });
    ports.principal("agent-1");
    expect(fake.raw.knowledgeThreadWriter).toHaveBeenCalledTimes(1);
    expect(fake.principal.mock.calls).toEqual([["admin-1"], ["agent-1"]]);
  });
});

describe("project.create", () => {
  it("creates a bare project without Git, admission or ports and commits once after the preflight", async () => {
    const fake = fakeStore();
    const { ports, git } = build(fake);
    const create = request("project.create", { name: "  Alpha  " });
    const lease = await ports.prepare(create, undefined);
    expect(git.canonicalRepositoryPath).not.toHaveBeenCalled();
    expect(fake.raw.admission.run).not.toHaveBeenCalled();
    const { scope: phase, commit } = scope(fake);
    const result = ports.execute(create, phase) as ProjectMutationResults["project.create"];
    expect(result).toEqual({ project: { projectId: PROJECT_ID, name: "Alpha", status: "active", revision: 1 }, registration: null });
    expect(fake.events).toEqual(["preflightCreate", "commit", "create"]);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(fake.creation.create).toHaveBeenCalledWith(
      { id: PROJECT_ID, name: "Alpha", status: "active", revision: 1, createdAt: AT, updatedAt: AT }, null, "admin-1");
    lease.release();
    lease.release();
  });

  it("prepares the registration outside admission on the inventory snapshot and writes both rows", async () => {
    const fake = fakeStore();
    fake.inventory.push({ port: 3000, repositoryPath: "/synthetic/other" });
    const { ports, git, commands } = build(fake);
    const create = request("project.create", { name: "Alpha", registration: { repositoryPath: "/synthetic/alpha", launchPreset: "node" } });
    const lease = await ports.prepare(create, undefined);
    // One admitted phase for the snapshot, then Git outside it.
    expect(fake.events).toEqual(["admitted", "inventory", "git"]);
    expect(commands.resolve).toHaveBeenCalledWith("/synthetic/alpha-worktree", 3001, "node", undefined, { godotWeb: null });
    fake.events.length = 0;
    const { scope: phase } = scope(fake);
    const result = ports.execute(create, phase) as ProjectMutationResults["project.create"];
    expect(fake.events).toEqual(["preflightCreate", "commit", "create"]);
    const row = {
      id: REGISTRATION_ID, name: "Alpha", repositoryPath: "/synthetic/alpha", selectedWorktreePath: "/synthetic/alpha-worktree", port: 3001,
      launchPreset: "node", godotWeb: null, executable: "/usr/bin/node", args: ["dev", "--port", "3001"],
    };
    expect(fake.creation.preflightCreate).toHaveBeenCalledWith(expect.objectContaining({ id: PROJECT_ID }), row);
    expect(fake.creation.create).toHaveBeenCalledWith(expect.objectContaining({ id: PROJECT_ID }), row, "admin-1");
    expect(result).toEqual({
      project: { projectId: PROJECT_ID, name: "Alpha", status: "active", revision: 1 },
      registration: { registrationId: REGISTRATION_ID, projectId: PROJECT_ID, name: "Alpha", port: 3001, mappingVersion: 7 },
    });
    expect(JSON.stringify(result)).not.toContain("/synthetic");
    expect(git.list).toHaveBeenCalledTimes(1);
    lease.release();
  });

  it.each([
    ["port_registered", "conflict", "port_assigned"],
    ["repository_registered", "conflict", "repository_registered"],
    ["project_limit", "conflict", "project_limit"],
    ["registration_limit", "conflict", "registration_limit"],
    ["mapping_clock_exhausted", "conflict", "mapping_clock_exhausted"],
    ["project_exists", "conflict", "project_exists"],
    ["something_new", "internal", "unexpected_refusal"],
  ])("maps the preflight refusal %s to %s/%s before the commit point", async (code, category, reason) => {
    const fake = fakeStore();
    fake.creation.preflightCreate.mockImplementation(() => code);
    const { ports } = build(fake);
    const create = request("project.create", { name: "Alpha", registration: { repositoryPath: "/synthetic/alpha", launchPreset: "node" } });
    await ports.prepare(create, undefined);
    const { scope: phase, commit } = scope(fake);
    expect(() => ports.execute(create, phase)).toThrow(refusal(category, reason));
    expect(commit).not.toHaveBeenCalled();
    expect(fake.creation.create).not.toHaveBeenCalled();
  });

  it.each([
    ["an explicit port already configured", (fake: Fake) => { fake.inventory.push({ port: 4500, repositoryPath: "/synthetic/other" }); }, {}, "conflict", "port_assigned"],
    ["a registered repository", (fake: Fake) => { fake.inventory.push({ port: 5000, repositoryPath: "/synthetic/alpha" }); }, {}, "conflict", "repository_registered"],
    ["an occupied explicit port", () => undefined, { isPortAvailable: async () => false }, "conflict", "port_unavailable"],
    ["a Git failure", () => undefined, { git: { canonicalRepositoryPath: async () => { throw new Error(`fatal: ${HIDDEN} is not a repository`); }, list: async () => [] } }, "invalid_request", "repository_unavailable"],
    ["an unresolvable command", () => undefined, { commands: { resolve: () => { throw new Error(`no package.json in ${HIDDEN}`); } } }, "invalid_request", "launch_unresolved"],
    ["Godot Web without a runtime", () => undefined, { input: { launchPreset: "godot-web" } }, "invalid_request", "godot_web_unavailable"],
  ] as const)("refuses %s with a fixed error and forgets the preparation", async (_name, arrange, overrides, category, reason) => {
    const fake = fakeStore();
    arrange(fake);
    const { input: inputOverride, ...options } = overrides as unknown as { input?: Record<string, unknown> } & Partial<ProjectMutationOptions>;
    const { ports } = build(fake, options);
    const create = request("project.create", {
      name: "Alpha", registration: { repositoryPath: "/synthetic/alpha", launchPreset: "node", port: 4500, ...inputOverride },
    });
    const failure = await ports.prepare(create, undefined).then(() => null, (error: unknown) => error);
    expect(failure).toEqual(refusal(category, reason));
    expect(String((failure as Error).message)).not.toContain("/synthetic");
    expect((failure as Error).cause).toBeUndefined();
    // Nothing survives a failed preparation: execute finds nothing.
    const { scope: phase, commit } = scope(fake);
    expect(() => ports.execute(create, phase)).toThrow(refusal("internal", "preparation_missing"));
    expect(commit).not.toHaveBeenCalled();
  });

  it("stops at an aborted signal before any work and maps cancellation during Git to request_cancelled", async () => {
    const fake = fakeStore();
    const controller = new AbortController();
    controller.abort();
    const { ports, git } = build(fake);
    const create = request("project.create", { name: "Alpha", registration: { repositoryPath: "/synthetic/alpha", launchPreset: "node" } });
    await expect(ports.prepare(create, controller.signal)).rejects.toEqual(refusal("unavailable", "request_cancelled"));
    expect(fake.raw.admission.run).not.toHaveBeenCalled();

    const later = new AbortController();
    let resolveGit!: (path: string) => void;
    git.canonicalRepositoryPath.mockImplementation(() => new Promise<string>(resolve => { resolveGit = resolve; }));
    const pending = ports.prepare(create, later.signal);
    await vi.waitFor(() => expect(git.canonicalRepositoryPath).toHaveBeenCalled());
    later.abort();
    resolveGit("/synthetic/alpha");
    await expect(pending).rejects.toEqual(refusal("unavailable", "request_cancelled"));
    const { scope: phase } = scope(fake);
    expect(() => ports.execute(create, phase)).toThrow(refusal("internal", "preparation_missing"));
  });

  it("refuses a second preparation of the same input, an execute after release and a second execute", async () => {
    const fake = fakeStore();
    const { ports } = build(fake);
    const create = request("project.create", { name: "Alpha" });
    const lease = await ports.prepare(create, undefined);
    await expect(ports.prepare(create, undefined)).rejects.toEqual(refusal("internal", "preparation_reused"));
    ports.execute(create, scope(fake).scope);
    expect(() => ports.execute(create, scope(fake).scope)).toThrow(refusal("internal", "preparation_reused"));
    lease.release();
    expect(() => ports.execute(create, scope(fake).scope)).toThrow(refusal("internal", "preparation_missing"));
  });

  it("refuses generated IDs outside the grammar or equal to each other", async () => {
    const fake = fakeStore();
    const create = request("project.create", { name: "Alpha", registration: { repositoryPath: "/synthetic/alpha", launchPreset: "node" } });
    const same = build(fake, { id: () => "same-id" });
    await expect(same.ports.prepare(create, undefined)).rejects.toEqual(refusal("internal", "invalid_generated_id"));
    const bad = build(fake, { id: () => "../escape" });
    await expect(bad.ports.prepare(request("project.create", { name: "Beta" }), undefined)).rejects.toEqual(refusal("internal", "invalid_generated_id"));
  });
});

describe("registration.attach", () => {
  const attachInput = (projectId: string) => ({ projectId, name: "Alpha api", repositoryPath: "/synthetic/alpha-api", launchPreset: "node" });

  it("checks the parent in the snapshot phase, prepares outside it and attaches after the preflight", async () => {
    const fake = fakeStore();
    const { ports, changed } = build(fake, { id: () => REGISTRATION_ID });
    const attach = request("registration.attach", attachInput("project-a"));
    const lease = await ports.prepare(attach, undefined);
    expect(fake.events).toEqual(["admitted", "inventory", "git"]);
    fake.events.length = 0;
    const result = ports.execute(attach, scope(fake).scope) as ProjectMutationResults["registration.attach"];
    expect(fake.events).toEqual(["preflightAttach", "commit", "attach"]);
    expect(fake.creation.attach).toHaveBeenCalledWith("project-a", expect.objectContaining({ id: REGISTRATION_ID, name: "Alpha api", port: 3000 }), "admin-1", AT);
    expect(result).toEqual({ registration: { registrationId: REGISTRATION_ID, projectId: "project-a", name: "Alpha api", port: 3000, mappingVersion: 8 } });
    ports.changed(attach, result, { project: resolved("project", "project-a", "project-a", 4) } as unknown as ResolvedResources);
    expect(changed.mock.calls).toEqual([["project-a", REGISTRATION_ID, "registration.attach"]]);
    lease.release();
  });

  it.each([
    ["project-archived", "conflict", "project_archived"],
    ["project-missing", "not_found", "resource_not_found"],
  ])("refuses the parent %s before any Git work", async (projectId, category, reason) => {
    const fake = fakeStore();
    const { ports, git } = build(fake, { id: () => REGISTRATION_ID });
    await expect(ports.prepare(request("registration.attach", attachInput(projectId)), undefined)).rejects.toEqual(refusal(category, reason));
    expect(git.canonicalRepositoryPath).not.toHaveBeenCalled();
    expect(fake.creation.inventory).not.toHaveBeenCalled();
  });

  it("maps a parent gone missing at the preflight to not_found", async () => {
    const fake = fakeStore();
    fake.creation.preflightAttach.mockImplementation(() => "project_not_found");
    const { ports } = build(fake, { id: () => REGISTRATION_ID });
    const attach = request("registration.attach", attachInput("project-a"));
    await ports.prepare(attach, undefined);
    const { scope: phase, commit } = scope(fake);
    expect(() => ports.execute(attach, phase)).toThrow(refusal("not_found", "resource_not_found"));
    expect(commit).not.toHaveBeenCalled();
  });
});

describe("registration.move and registration.detach", () => {
  const moveInput = { registrationId: "registration-a", expectedMappingVersion: 3, destinationProjectId: "project-b" };

  it("holds the registration from preparation to lease release and moves after the preflight", async () => {
    const fake = fakeStore();
    const { ports, holds, acquireRegistration, changed } = build(fake);
    const move = request("registration.move", moveInput);
    const lease = await ports.prepare(move, undefined);
    expect(acquireRegistration).toHaveBeenCalledWith("registration-a");
    const result = ports.execute(move, scope(fake).scope) as ProjectMutationResults["registration.move"];
    expect(fake.events).toEqual(["preflight", "commit", "move"]);
    expect(fake.transitions.preflight).toHaveBeenCalledWith("registration-a", 3, "project-b", AT);
    expect(fake.transitions.move).toHaveBeenCalledWith("registration-a", 3, "project-b", "admin-1", AT);
    expect(result).toEqual({ registration: { registrationId: "registration-a", projectId: "project-b", name: "Alpha web", port: 4100, mappingVersion: 9 } });
    expect(JSON.stringify(result)).not.toContain(HIDDEN);
    // The hold outlives execute and the notification.
    ports.changed(move, result, {
      source: resolved("registration", "registration-a", "project-a", 3), destination: resolved("project", "project-b", "project-b", 1),
    } as unknown as ResolvedResources);
    expect(changed.mock.calls).toEqual([["project-a", "registration-a", "registration.move"], ["project-b", "registration-a", "registration.move"]]);
    expect(holds[0]!.release).not.toHaveBeenCalled();
    lease.release();
    lease.release();
    expect(holds[0]!.release).toHaveBeenCalledTimes(1);
  });

  it("notifies the parent read before the commit point when the resources carry none", async () => {
    const fake = fakeStore();
    const { ports, changed } = build(fake);
    const move = request("registration.move", { registrationId: "registration-loose", expectedMappingVersion: 5, destinationProjectId: "project-b" });
    const lease = await ports.prepare(move, undefined);
    const result = ports.execute(move, scope(fake).scope);
    ports.changed(move, result, {} as ResolvedResources);
    expect(changed.mock.calls).toEqual([[null, "registration-loose", "registration.move"], ["project-b", "registration-loose", "registration.move"]]);
    lease.release();
  });

  it("refuses a busy registration and a failing hold without leaving state behind", async () => {
    const fake = fakeStore();
    const busy = build(fake, { acquireRegistration: async () => null });
    const move = request("registration.move", moveInput);
    await expect(busy.ports.prepare(move, undefined)).rejects.toEqual(refusal("conflict", "registration_busy"));
    expect(() => busy.ports.execute(move, scope(fake).scope)).toThrow(refusal("internal", "preparation_missing"));
    const failing = build(fake, { acquireRegistration: async () => { throw new Error(`lock of ${HIDDEN}`); } });
    const failure = await failing.ports.prepare(move, undefined).then(() => null, (error: unknown) => error);
    expect(failure).toEqual(refusal("internal", "registration_hold_failed"));
    expect(String((failure as Error).message)).not.toContain(HIDDEN);
    const invalid = build(fake, { acquireRegistration: async () => ({}) as { release(): void } });
    await expect(invalid.ports.prepare(move, undefined)).rejects.toEqual(refusal("internal", "registration_hold_failed"));
  });

  it("releases a hold that arrives after cancellation, once, and never asks for one after an abort", async () => {
    const fake = fakeStore();
    const hold = { release: vi.fn() };
    let resolveHold!: (value: { release(): void }) => void;
    const acquireRegistration = vi.fn(() => new Promise<{ release(): void } | null>(resolve => { resolveHold = resolve; }));
    const { ports } = build(fake, { acquireRegistration });
    const controller = new AbortController();
    const detach = request("registration.detach", { registrationId: "registration-a", expectedMappingVersion: 3 });
    const pending = ports.prepare(detach, controller.signal);
    controller.abort();
    resolveHold(hold);
    await expect(pending).rejects.toEqual(refusal("unavailable", "request_cancelled"));
    expect(hold.release).toHaveBeenCalledTimes(1);
    expect(() => ports.execute(detach, scope(fake).scope)).toThrow(refusal("internal", "preparation_missing"));

    acquireRegistration.mockClear();
    await expect(ports.prepare(request("registration.detach", { registrationId: "registration-a", expectedMappingVersion: 3 }), controller.signal))
      .rejects.toEqual(refusal("unavailable", "request_cancelled"));
    expect(acquireRegistration).not.toHaveBeenCalled();
  });

  it("reports a hold release that throws to the runner with a fixed refusal, once per call, calling the hold once", async () => {
    const fake = fakeStore();
    const release = vi.fn(() => { throw new Error(`release of ${HIDDEN}`); });
    const { ports } = build(fake, { acquireRegistration: async () => ({ release }) });
    const move = request("registration.move", moveInput);
    const lease = await ports.prepare(move, undefined);
    const first = (() => { try { lease.release(); return null; } catch (error) { return error; } })();
    expect(first).toEqual(refusal("internal", "registration_release_failed"));
    expect(String((first as Error).message)).not.toContain(HIDDEN);
    expect((first as Error).cause).toBeUndefined();
    // Idempotent: the same answer again, without a second call of the hold.
    expect(() => lease.release()).toThrow(refusal("internal", "registration_release_failed"));
    expect(release).toHaveBeenCalledTimes(1);
    // The preparation is forgotten all the same.
    expect(() => ports.execute(move, scope(fake).scope)).toThrow(refusal("internal", "preparation_missing"));
    expect(fake.transitions.preflight).not.toHaveBeenCalled();
  });

  it("reports a committed move whose hold release throws, keeping the result and the notifications", async () => {
    const fake = fakeStore();
    const release = vi.fn(() => { throw new Error("busy"); });
    const { ports, changed } = build(fake, { acquireRegistration: async () => ({ release }) });
    const move = request("registration.move", moveInput);
    const lease = await ports.prepare(move, undefined);
    const result = ports.execute(move, scope(fake).scope);
    expect(fake.events).toEqual(["preflight", "commit", "move"]);
    ports.changed(move, result, {} as ResolvedResources);
    expect(changed.mock.calls).toEqual([["project-a", "registration-a", "registration.move"], ["project-b", "registration-a", "registration.move"]]);
    expect(() => lease.release()).toThrow(refusal("internal", "registration_release_failed"));
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a rejected promise", () => Promise.reject(new Error(`release of ${HIDDEN}`))],
    ["a fulfilled promise", () => Promise.resolve()],
  ])("signals a hold release answering %s as failed and absorbs it", async (_name, answer) => {
    const fake = fakeStore();
    const release = vi.fn(answer);
    const { ports } = build(fake, { acquireRegistration: async () => ({ release }) });
    const lease = await ports.prepare(request("registration.detach", { registrationId: "registration-a", expectedMappingVersion: 3 }), undefined);
    expect(() => lease.release()).toThrow(refusal("internal", "registration_release_failed"));
    expect(() => lease.release()).toThrow(refusal("internal", "registration_release_failed"));
    expect(release).toHaveBeenCalledTimes(1);
    // An unabsorbed rejection would fail the run as unhandled.
    await new Promise(resolve => setImmediate(resolve));
  });

  it("absorbs a thenable hold answer and treats an unreadable then as asynchronous", async () => {
    const fake = fakeStore();
    const then = vi.fn((_resolve: unknown, reject: (reason: unknown) => void) => reject(new Error(HIDDEN)));
    const thenable = build(fake, { acquireRegistration: async () => ({ release: () => ({ then }) }) });
    const lease = await thenable.ports.prepare(request("registration.move", moveInput), undefined);
    expect(() => lease.release()).toThrow(refusal("internal", "registration_release_failed"));
    await new Promise(resolve => setImmediate(resolve));
    expect(then).toHaveBeenCalledTimes(1);

    const unreadable = build(fakeStore(), {
      acquireRegistration: async () => ({ release: () => Object.defineProperty({}, "then", { get() { throw new Error(HIDDEN); } }) }),
    });
    const second = await unreadable.ports.prepare(request("registration.move", moveInput), undefined);
    expect(() => second.release()).toThrow(refusal("internal", "registration_release_failed"));
    await new Promise(resolve => setImmediate(resolve));
  });

  it("confirms a synchronous hold release without throwing, on every call", async () => {
    const fake = fakeStore();
    const release = vi.fn(() => 1);
    const { ports } = build(fake, { acquireRegistration: async () => ({ release }) });
    const lease = await ports.prepare(request("registration.move", moveInput), undefined);
    expect(() => lease.release()).not.toThrow();
    expect(() => lease.release()).not.toThrow();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("keeps the cancellation of a preparation when the late hold's release fails, and never reports that release", async () => {
    const fake = fakeStore();
    const release = vi.fn(() => { throw new Error(`release of ${HIDDEN}`); });
    let resolveHold!: (value: { release(): void }) => void;
    const { ports } = build(fake, { acquireRegistration: () => new Promise<{ release(): void } | null>(resolve => { resolveHold = resolve; }) });
    const controller = new AbortController();
    const detach = request("registration.detach", { registrationId: "registration-a", expectedMappingVersion: 3 });
    const pending = ports.prepare(detach, controller.signal);
    controller.abort();
    resolveHold({ release });
    const failure = await pending.then(() => null, (error: unknown) => error);
    expect(failure).toEqual(refusal("unavailable", "request_cancelled"));
    expect(String((failure as Error).message)).not.toContain(HIDDEN);
    expect(release).toHaveBeenCalledTimes(1);
    expect(() => ports.execute(detach, scope(fake).scope)).toThrow(refusal("internal", "preparation_missing"));
    // The same input can be prepared again: its private slot was removed.
    const again = ports.prepare(detach, undefined);
    const hold = { release: vi.fn() };
    resolveHold(hold);
    const lease = await again;
    expect(() => lease.release()).not.toThrow();
    expect(hold.release).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["registration_not_found", "not_found", "resource_not_found"],
    ["project_not_found", "not_found", "resource_not_found"],
    ["same_project", "invalid_request", "same_project"],
    ["mapping_version_conflict", "conflict", "mapping_version_conflict"],
    ["vault_present", "conflict", "vault_present"],
    ["registration_claimed", "conflict", "registration_claimed"],
    ["mapping_clock_exhausted", "conflict", "mapping_clock_exhausted"],
    ["something_new", "internal", "unexpected_refusal"],
    ["Not a code", "internal", "unexpected_refusal"],
  ])("maps the transition refusal %s to %s/%s before the commit point", async (code, category, reason) => {
    const fake = fakeStore();
    fake.transitions.preflight.mockImplementation(() => code);
    const { ports } = build(fake);
    const move = request("registration.move", moveInput);
    await ports.prepare(move, undefined);
    const { scope: phase, commit } = scope(fake);
    expect(() => ports.execute(move, phase)).toThrow(refusal(category, reason));
    expect(commit).not.toHaveBeenCalled();
    expect(fake.transitions.move).not.toHaveBeenCalled();
  });

  it.each([
    ["an over-long name", "x".repeat(STORED_REGISTRATION_NAME_MAX_LENGTH + 1), "payload_too_large", "result_too_large"],
    ["control characters past the JSON bound", "\u0001".repeat(Math.floor(STORED_REGISTRATION_NAME_JSON_BYTES / 6) + 1), "payload_too_large", "result_too_large"],
    ["an empty name", "", "internal", "invalid_stored_registration"],
    ["a lone surrogate", "Alpha \uD800", "internal", "invalid_stored_registration"],
    ["a name that is not text", 42, "internal", "invalid_stored_registration"],
  ])("refuses a stored registration with %s before the commit point", async (_name, name, category, reason) => {
    const fake = fakeStore();
    fake.registrations.get("registration-a")!.name = name;
    const { ports } = build(fake);
    const move = request("registration.move", moveInput);
    await ports.prepare(move, undefined);
    const { scope: phase, commit } = scope(fake);
    expect(() => ports.execute(move, phase)).toThrow(refusal(category, reason));
    expect(commit).not.toHaveBeenCalled();
  });

  it("releases a legacy name of control characters within both bounds and a legacy port", async () => {
    const fake = fakeStore();
    const name = "\u0001".repeat(Math.floor((STORED_REGISTRATION_NAME_JSON_BYTES - 2) / 6));
    Object.assign(fake.registrations.get("registration-a")!, { name, port: 80 });
    const { ports } = build(fake);
    const move = request("registration.move", moveInput);
    await ports.prepare(move, undefined);
    const result = ports.execute(move, scope(fake).scope) as ProjectMutationResults["registration.move"];
    expect(result.registration.name).toBe(name);
    expect(result.registration.port).toBe(80);
    expect(Buffer.byteLength(JSON.stringify(name), "utf8")).toBeLessThanOrEqual(STORED_REGISTRATION_NAME_JSON_BYTES);
  });

  it("detaches a parentless registration and notifies its null parent", async () => {
    const fake = fakeStore();
    const { ports, changed, holds } = build(fake);
    const detach = request("registration.detach", { registrationId: "registration-loose", expectedMappingVersion: 5 });
    const lease = await ports.prepare(detach, undefined);
    const result = ports.execute(detach, scope(fake).scope) as ProjectMutationResults["registration.detach"];
    expect(fake.events).toEqual(["preflight", "commit", "detach"]);
    expect(fake.transitions.preflight).toHaveBeenCalledWith("registration-loose", 5, null, AT);
    expect(fake.transitions.detach).toHaveBeenCalledWith("registration-loose", 5, "admin-1", AT);
    expect(result).toEqual({ registrationId: "registration-loose", projectId: null, detached: true });
    ports.changed(detach, result, { registration: resolved("registration", "registration-loose", null, 5) } as unknown as ResolvedResources);
    expect(changed.mock.calls).toEqual([[null, "registration-loose", "registration.detach"]]);
    lease.release();
    expect(holds[0]!.release).toHaveBeenCalledTimes(1);
  });

  it("detaches a parented registration with its prior project in the result", async () => {
    const fake = fakeStore();
    const { ports } = build(fake);
    const detach = request("registration.detach", { registrationId: "registration-a", expectedMappingVersion: 3 });
    await ports.prepare(detach, undefined);
    expect(ports.execute(detach, scope(fake).scope)).toEqual({ registrationId: "registration-a", projectId: "project-a", detached: true });
  });

  it.each([
    ["registration.detach", { registrationId: "registration-a", expectedMappingVersion: 3 }],
    ["registration.move", moveInput],
  ] as const)("%s refuses a stored row the store cannot map before the commit point, without its detail", async (operation, input) => {
    const fake = fakeStore();
    // As `mapProject` on a malformed stored configuration.
    fake.raw.getProject.mockImplementation(() => { throw new SyntaxError(`Unexpected token in JSON of ${HIDDEN}`); });
    const { ports, holds } = build(fake);
    const mutation = request(operation, input);
    const lease = await ports.prepare(mutation, undefined);
    const { scope: phase, commit } = scope(fake);
    const failure = (() => { try { ports.execute(mutation, phase); return null; } catch (error) { return error; } })();
    expect(failure).toEqual(refusal("internal", "invalid_stored_registration"));
    expect(String((failure as Error).message)).not.toContain(HIDDEN);
    expect((failure as Error).cause).toBeUndefined();
    // Read after the transition preflight, before the commit point; no write.
    expect(fake.events).toEqual(["preflight"]);
    expect(fake.raw.getProject).toHaveBeenCalledWith("registration-a");
    expect(commit).not.toHaveBeenCalled();
    expect(fake.transitions.detach).not.toHaveBeenCalled();
    expect(fake.transitions.move).not.toHaveBeenCalled();
    lease.release();
    expect(holds[0]!.release).toHaveBeenCalledTimes(1);
  });

  it("keeps the transition refusal ahead of an unreadable stored row on detach", async () => {
    const fake = fakeStore();
    fake.transitions.preflight.mockImplementation(() => "vault_present");
    fake.raw.getProject.mockImplementation(() => { throw new SyntaxError(HIDDEN); });
    const { ports } = build(fake);
    const detach = request("registration.detach", { registrationId: "registration-a", expectedMappingVersion: 3 });
    await ports.prepare(detach, undefined);
    const { scope: phase, commit } = scope(fake);
    expect(() => ports.execute(detach, phase)).toThrow(refusal("conflict", "vault_present"));
    expect(fake.raw.getProject).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it("refuses a detach whose stored row is gone before the commit point as not found", async () => {
    const fake = fakeStore();
    fake.raw.getProject.mockImplementation(() => null);
    const { ports } = build(fake);
    const detach = request("registration.detach", { registrationId: "registration-a", expectedMappingVersion: 3 });
    await ports.prepare(detach, undefined);
    const { scope: phase, commit } = scope(fake);
    expect(() => ports.execute(detach, phase)).toThrow(refusal("not_found", "resource_not_found"));
    expect(commit).not.toHaveBeenCalled();
    expect(fake.transitions.detach).not.toHaveBeenCalled();
  });

  it.each([
    ["an over-long name", "x".repeat(STORED_REGISTRATION_NAME_MAX_LENGTH + 1)],
    ["an empty name", ""],
    ["a name that is not text", 42],
  ])("detaches a registration with %s: its result carries no name", async (_name, name) => {
    const fake = fakeStore();
    fake.registrations.get("registration-a")!.name = name;
    const { ports } = build(fake);
    const detach = request("registration.detach", { registrationId: "registration-a", expectedMappingVersion: 3 });
    await ports.prepare(detach, undefined);
    expect(ports.execute(detach, scope(fake).scope)).toEqual({ registrationId: "registration-a", projectId: "project-a", detached: true });
    expect(fake.events).toEqual(["preflight", "commit", "detach"]);
  });
});

describe("project.archive and project.restore", () => {
  it("archives at the expected revision with the trusted author's principal and method only", async () => {
    const fake = fakeStore();
    const { ports, changed } = build(fake);
    const archive = request("project.archive", { projectId: "project-a", expectedRevision: 4 });
    await expect(ports.prepare(archive, undefined)).rejects.toEqual(refusal("internal", "invalid_operation"));
    const { scope: phase, commit } = scope(fake);
    const result = ports.execute(archive, phase) as ProjectMutationResults["project.archive"];
    expect(fake.events).toEqual(["commit", "updateKnowledgeProject"]);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(fake.raw.updateKnowledgeProject).toHaveBeenCalledWith(
      { id: "project-a", name: " Alpha ", status: "archived", revision: 5, createdAt: AT, updatedAt: AT }, 4,
      { via: "operations", projectId: "project-a", actor: { principalId: "admin-1", authenticationMethod: "provider_session" } },
    );
    // An untrimmed imported name is released as stored.
    expect(result).toEqual({ project: { projectId: "project-a", name: " Alpha ", status: "archived", revision: 5 } });
    ports.changed(archive, result, { project: resolved("project", "project-a", "project-a", 4) } as unknown as ResolvedResources);
    expect(changed.mock.calls).toEqual([["project-a", null, "project.archive"]]);
  });

  it("restores an archived project", () => {
    const fake = fakeStore();
    const { ports } = build(fake);
    const result = ports.execute(request("project.restore", { projectId: "project-archived", expectedRevision: 2 }), scope(fake).scope);
    expect(result).toEqual({ project: { projectId: "project-archived", name: "Old", status: "active", revision: 3 } });
  });

  it.each([
    ["a stale revision, checked before the status", "project.archive", "project-archived", 1, {}, "conflict", "revision_conflict"],
    ["an archived project", "project.archive", "project-archived", 2, {}, "conflict", "project_already_archived"],
    ["an active project", "project.restore", "project-a", 4, {}, "conflict", "project_already_active"],
    ["an exhausted revision", "project.archive", "project-a", Number.MAX_SAFE_INTEGER, { revision: Number.MAX_SAFE_INTEGER }, "conflict", "revision_exhausted"],
    ["a missing project", "project.archive", "project-missing", 1, {}, "not_found", "resource_not_found"],
    ["an over-long stored name", "project.archive", "project-a", 4, { name: "x".repeat(121) }, "internal", "invalid_stored_project"],
    ["an empty stored name", "project.archive", "project-a", 4, { name: "" }, "internal", "invalid_stored_project"],
  ] as const)("refuses %s before the commit point", (_name, operation, projectId, expectedRevision, stored, category, reason) => {
    const fake = fakeStore();
    const current = fake.knowledge.get(projectId);
    if (current) fake.knowledge.set(projectId, { ...current, ...stored });
    const { ports } = build(fake);
    const { scope: phase, commit } = scope(fake);
    expect(() => ports.execute(request(operation, { projectId, expectedRevision }), phase)).toThrow(refusal(category, reason));
    expect(commit).not.toHaveBeenCalled();
    expect(fake.raw.updateKnowledgeProject).not.toHaveBeenCalled();
  });
});

describe("execute scope checks", () => {
  it.each([
    ["a non-canonical clock", { now: "2026-12-21T10:00:00Z" }, "invalid_clock"],
    ["an operator method on an account", { author: { principalId: "admin-1", authenticationMethod: "local_socket" } }, "author_unavailable"],
    ["the operator ID with an account method", { author: { principalId: "operator", authenticationMethod: "provider_session" } }, "author_unavailable"],
    ["an unknown method", { author: { principalId: "admin-1", authenticationMethod: "password" } }, "author_unavailable"],
  ])("refuses %s before any store call", (_name, overrides, reason) => {
    const fake = fakeStore();
    const { ports } = build(fake);
    const { scope: phase, commit } = scope(fake, overrides);
    expect(() => ports.execute(request("project.archive", { projectId: "project-a", expectedRevision: 4 }), phase)).toThrow(refusal("internal", reason));
    expect(commit).not.toHaveBeenCalled();
    expect(fake.raw.getKnowledgeProject).not.toHaveBeenCalled();
  });

  it("attributes an operator write to the reserved author with its local method", () => {
    const fake = fakeStore();
    const { ports } = build(fake);
    ports.execute(request("project.archive", { projectId: "project-a", expectedRevision: 4 }),
      scope(fake, { author: { principalId: "operator", authenticationMethod: "local_socket", kinds: ["operator"] } }).scope);
    expect(fake.raw.updateKnowledgeProject.mock.calls[0]![2]).toEqual({ via: "operations", projectId: "project-a", actor: { principalId: "operator", authenticationMethod: "local_socket" } });
  });
});

describe("changed", () => {
  it("is total when the notification throws or rejects", async () => {
    const fake = fakeStore();
    const throwing = build(fake, { changed: () => { throw new Error("publisher down"); } });
    const create = request("project.create", { name: "Alpha" });
    const result = { project: { projectId: PROJECT_ID, name: "Alpha", status: "active", revision: 1 }, registration: null } as ProjectMutationResults["project.create"];
    expect(() => throwing.ports.changed(create, result, {} as ResolvedResources)).not.toThrow();
    const rejection = vi.fn(() => Promise.reject(new Error("later")));
    const rejecting = build(fake, { changed: rejection });
    expect(() => rejecting.ports.changed(create, result, {} as ResolvedResources)).not.toThrow();
    expect(rejection).toHaveBeenCalledWith(PROJECT_ID, null, "project.create");
    await Promise.resolve();
    expect(() => rejecting.ports.changed(create, null as unknown as ProjectMutationResults["project.create"], {} as ResolvedResources)).not.toThrow();
  });

  it("notifies a created project with its first registration", () => {
    const fake = fakeStore();
    const { ports, changed } = build(fake);
    ports.changed(request("project.create", { name: "Alpha" }), {
      project: { projectId: PROJECT_ID, name: "Alpha", status: "active", revision: 1 },
      registration: { registrationId: REGISTRATION_ID, projectId: PROJECT_ID, name: "Alpha", port: 3000, mappingVersion: 7 },
    }, {} as ResolvedResources);
    expect(changed.mock.calls).toEqual([[PROJECT_ID, REGISTRATION_ID, "project.create"]]);
  });
});

describe("runtime hooks (D3-3b)", () => {
  const moveInput = { registrationId: "registration-a", expectedMappingVersion: 3, destinationProjectId: "project-b" };
  const detachInput = { registrationId: "registration-a", expectedMappingVersion: 3 };
  const detachResources = { registration: resolved("registration", "registration-a", "project-a", 3) } as unknown as ResolvedResources;

  function hooked(fake: Fake, settledAnswer: () => unknown = () => true, overrides: Partial<ProjectMutationOptions> = {}) {
    const registrationSettled = vi.fn((_id: string): unknown => { fake.events.push("settled"); return settledAnswer(); });
    const registrationDetached = vi.fn((_id: string, _path: string): unknown => { fake.events.push("detached"); return undefined; });
    const built = build(fake, { registrationSettled, registrationDetached, ...overrides } as unknown as Partial<ProjectMutationOptions>);
    built.changed.mockImplementation(() => { fake.events.push("changed"); return undefined; });
    return { ...built, registrationSettled, registrationDetached };
  }

  it("refuses hooks that are given but are not functions", () => {
    const store = new Proxy({}, { get: () => undefined }) as SqliteStateStore;
    const options = { git: {}, commands: {}, acquireRegistration: async () => null, changed: () => undefined } as unknown as ProjectMutationOptions;
    expect(() => projectMutationPorts(store, { ...options, registrationSettled: true } as unknown as ProjectMutationOptions)).toThrow(TypeError);
    expect(() => projectMutationPorts(store, { ...options, registrationDetached: "later" } as unknown as ProjectMutationOptions)).toThrow(TypeError);
    expect(() => projectMutationPorts(store, { ...options, registrationSettled: () => true, registrationDetached: () => undefined })).not.toThrow();
  });

  it.each([
    ["registration.move", moveInput, "move"],
    ["registration.detach", detachInput, "detach"],
  ] as const)("%s asks for settlement once, under the hold, after the preflight and before the commit point", async (operation, input, write) => {
    const fake = fakeStore();
    const { ports, registrationSettled, holds } = hooked(fake);
    const mutation = request(operation, input);
    const lease = await ports.prepare(mutation, undefined);
    ports.execute(mutation, scope(fake).scope);
    expect(fake.events).toEqual(["preflight", "settled", "commit", write]);
    expect(registrationSettled.mock.calls).toEqual([["registration-a"]]);
    expect(holds[0]!.release).not.toHaveBeenCalled();
    lease.release();
    expect(holds[0]!.release).toHaveBeenCalledTimes(1);
  });

  it("never asks for settlement after a transition refusal, nor on creation, attachment, archive or restore", async () => {
    const fake = fakeStore();
    fake.transitions.preflight.mockImplementation(() => "registration_claimed");
    const { ports, registrationSettled } = hooked(fake);
    const move = request("registration.move", moveInput);
    await ports.prepare(move, undefined);
    expect(() => ports.execute(move, scope(fake).scope)).toThrow(refusal("conflict", "registration_claimed"));
    const create = request("project.create", { name: "Alpha" });
    await ports.prepare(create, undefined);
    ports.execute(create, scope(fake).scope);
    ports.execute(request("project.archive", { projectId: "project-a", expectedRevision: 4 }), scope(fake).scope);
    expect(registrationSettled).not.toHaveBeenCalled();
  });

  it.each([
    ["registration.move", moveInput],
    ["registration.detach", detachInput],
  ] as const)("%s refuses an unsettled registration as tests_pending with no write and no cleanup", async (operation, input) => {
    const fake = fakeStore();
    const { ports, registrationDetached, changed, holds } = hooked(fake, () => false);
    const mutation = request(operation, input);
    const lease = await ports.prepare(mutation, undefined);
    const { scope: phase, commit } = scope(fake);
    expect(() => ports.execute(mutation, phase)).toThrow(refusal("conflict", "tests_pending"));
    expect(commit).not.toHaveBeenCalled();
    expect(fake.transitions.move).not.toHaveBeenCalled();
    expect(fake.transitions.detach).not.toHaveBeenCalled();
    lease.release();
    expect(holds[0]!.release).toHaveBeenCalledTimes(1);
    expect(registrationDetached).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it.each([
    ["a throw", () => { throw new Error(`runtime of ${HIDDEN}`); }],
    ["a promise of true", () => Promise.resolve(true)],
    ["a rejected promise", () => Promise.reject(new Error(HIDDEN))],
    ["no answer", () => undefined],
    ["a truthy non-boolean", () => 1],
  ])("never treats %s as settled", async (_case, answer) => {
    const fake = fakeStore();
    const { ports } = hooked(fake, answer);
    const detach = request("registration.detach", detachInput);
    const lease = await ports.prepare(detach, undefined);
    const { scope: phase, commit } = scope(fake);
    const failure = (() => { try { ports.execute(detach, phase); return null; } catch (error) { return error; } })();
    expect(failure).toEqual(refusal("internal", "registration_settlement_failed"));
    expect(String((failure as Error).message)).not.toContain(HIDDEN);
    expect((failure as Error).cause).toBeUndefined();
    expect(commit).not.toHaveBeenCalled();
    expect(fake.transitions.detach).not.toHaveBeenCalled();
    lease.release();
    // A rejected answer stays absorbed.
    await Promise.resolve();
  });

  it("hands a committed detach's repository path to the cleanup once, under the hold, before the notifications", async () => {
    const fake = fakeStore();
    const { ports, registrationDetached, changed, holds } = hooked(fake);
    const detach = request("registration.detach", detachInput);
    const lease = await ports.prepare(detach, undefined);
    const result = ports.execute(detach, scope(fake).scope);
    expect(JSON.stringify(result)).not.toContain(HIDDEN);
    expect(registrationDetached).not.toHaveBeenCalled();
    fake.events.length = 0;
    ports.changed(detach, result, detachResources);
    expect(fake.events).toEqual(["detached", "changed"]);
    expect(registrationDetached.mock.calls).toEqual([["registration-a", HIDDEN]]);
    expect(changed.mock.calls).toEqual([["project-a", "registration-a", "registration.detach"]]);
    expect(JSON.stringify(changed.mock.calls)).not.toContain(HIDDEN);
    expect(holds[0]!.release).not.toHaveBeenCalled();
    // A repeated finalize does not clean up again.
    ports.changed(detach, result, detachResources);
    expect(registrationDetached).toHaveBeenCalledTimes(1);
    lease.release();
    expect(holds[0]!.release).toHaveBeenCalledTimes(1);
  });

  it("never cleans up after the hold was released, for a move, or for a detach that did not commit", async () => {
    const fake = fakeStore();
    const { ports, registrationDetached } = hooked(fake);
    const released = request("registration.detach", detachInput);
    const lease = await ports.prepare(released, undefined);
    const result = ports.execute(released, scope(fake).scope);
    lease.release();
    ports.changed(released, result, detachResources);
    const move = request("registration.move", moveInput);
    const moveLease = await ports.prepare(move, undefined);
    ports.changed(move, ports.execute(move, scope(fake).scope), {} as ResolvedResources);
    moveLease.release();
    const unprepared = request("registration.detach", detachInput);
    ports.changed(unprepared, { registrationId: "registration-a", projectId: "project-a", detached: true }, detachResources);
    expect(registrationDetached).not.toHaveBeenCalled();
  });

  it("keeps the notifications when the cleanup throws or rejects", async () => {
    for (const cleanup of [() => { throw new Error(HIDDEN); }, () => Promise.reject(new Error(HIDDEN))]) {
      const fake = fakeStore();
      const { ports, changed } = hooked(fake, () => true, { registrationDetached: vi.fn(cleanup) } as unknown as Partial<ProjectMutationOptions>);
      const detach = request("registration.detach", detachInput);
      const lease = await ports.prepare(detach, undefined);
      const result = ports.execute(detach, scope(fake).scope);
      expect(() => ports.changed(detach, result, detachResources)).not.toThrow();
      expect(changed.mock.calls).toEqual([["project-a", "registration-a", "registration.detach"]]);
      lease.release();
      await Promise.resolve();
    }
  });

  it("refuses a detach whose stored row carries no repository path before the commit point", async () => {
    const fake = fakeStore();
    fake.raw.getProject.mockImplementation((id: string) => ({ id, name: "Alpha web", port: 4100 }) as never);
    const { ports, registrationSettled } = hooked(fake);
    const detach = request("registration.detach", detachInput);
    const lease = await ports.prepare(detach, undefined);
    const { scope: phase, commit } = scope(fake);
    expect(() => ports.execute(detach, phase)).toThrow(refusal("internal", "invalid_stored_registration"));
    expect(registrationSettled).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    lease.release();
  });
});

describe("unavailableProjectMutationPorts", () => {
  it("touches no store method at construction and fails every mutation closed before any work", async () => {
    const touched: PropertyKey[] = [];
    const store = new Proxy({}, { get: (_target, key) => { touched.push(key); return undefined; } }) as SqliteStateStore;
    const ports = unavailableProjectMutationPorts(store);
    expect(touched).toEqual([]);
    for (const [operation, input] of [
      ["project.create", { name: "Alpha", registration: { repositoryPath: "/synthetic/alpha", launchPreset: "node" } }],
      ["registration.attach", { projectId: "project-a", name: "Alpha", repositoryPath: "/synthetic/alpha", launchPreset: "node" }],
      ["registration.move", { registrationId: "registration-a", expectedMappingVersion: 3, destinationProjectId: "project-b" }],
      ["registration.detach", { registrationId: "registration-a", expectedMappingVersion: 3 }],
    ] as const) {
      await expect(ports.prepare(request(operation, input), undefined), operation).rejects.toEqual(refusal("unavailable", "project_mutations_unavailable"));
    }
    const commit = vi.fn();
    for (const [operation, input] of [
      ["project.archive", { projectId: "project-a", expectedRevision: 4 }],
      ["project.restore", { projectId: "project-a", expectedRevision: 4 }],
    ] as const) {
      expect(() => ports.execute(request(operation, input), { now: AT, author: AUTHOR, commit } as unknown as ProjectMutationScope))
        .toThrow(refusal("unavailable", "project_mutations_unavailable"));
    }
    expect(commit).not.toHaveBeenCalled();
    expect(() => ports.changed(request("project.create", { name: "Alpha" }), null as never, {} as ResolvedResources)).not.toThrow();
    expect(touched).toEqual([]);
  });

  it("answers principals from the store's thread writer, taken lazily once", () => {
    const fake = fakeStore();
    const ports = unavailableProjectMutationPorts(fake.store);
    expect(fake.raw.knowledgeThreadWriter).not.toHaveBeenCalled();
    expect(ports.principal("admin-1")).toEqual({ kind: "human", status: "active" });
    ports.principal("agent-1");
    expect(fake.raw.knowledgeThreadWriter).toHaveBeenCalledTimes(1);
  });
});

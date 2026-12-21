import { describe, expect, it } from "vitest";
import type { AccountId, ProjectId } from "@/shared/contracts/operations";
import { projectMutationIds, type ProjectMutationId, type ProjectMutationRequest } from "@/shared/contracts/project-mutations";
import type { CurrentAuthority } from "./authentication-context";
import { trustedAuthor } from "./author";
import { OperationError } from "./errors";
import { OperationRegistry, type AdmittedCommitScope, type EffectOutcome, type FinalizeScope, type Lease, type TransitionResult } from "./operation";
import { projectMutationKeys, projectMutationResult } from "./project-mutation-projection";
import { createProjectMutations, type ProjectMutationPorts, type ProjectMutationScope } from "./project-mutations";
import type { ReleaseContext } from "./release";
import type { ResolvedResource, ResolvedResources, ResourceRef } from "./requirements";
import type { ResourceResolver } from "./resolver";

/**
 * D3-3a: the six unmounted project and registration mutations over fake
 * ports and a fake admitted scope. The definitions, the identity of the
 * request from `parse` through `prepare`, `execute` and `changed`, the
 * pre-commit refusals, the one commit, the result checks, the declared
 * transitions after a successful write and the single fresh notification.
 * The runner's own handling of `acquire` (#06) and the adapter (#11) are
 * covered with them.
 */

/** The fields of a definition these tests drive, without its generic types. */
interface Definition {
  id: string;
  kind: string;
  retain?: true;
  excludedListeners?: readonly string[];
  requirement: unknown;
  transitions?: readonly string[];
  publicKeys: readonly string[];
  parse(raw: unknown): object;
  resources(input: object): Readonly<Record<string, ResourceRef>>;
  acquire?(input: object, signal: AbortSignal | undefined): Promise<Lease>;
  effect: { mode: string; commitPoint?: string; run(input: object, scope: AdmittedCommitScope): unknown };
  finalize?(input: object, outcome: EffectOutcome<unknown>, scope: FinalizeScope): void;
  project(result: unknown, release: ReleaseContext): object;
}

const NOW = Date.UTC(2026, 11, 21, 9, 30, 0, 123);
const HUMAN: CurrentAuthority = Object.freeze({
  actor: Object.freeze({ kind: "human", accountId: "ada" as AccountId }), mode: "better-auth", listener: "api", evidence: null, coordinationSession: null,
}) as CurrentAuthority;
const ACTIVE_HUMAN = Object.freeze({ kind: "human", status: "active" });

const project = (id: string, version = 3): ResolvedResource =>
  Object.freeze({ ref: Object.freeze({ kind: "project" as const, id }), projectId: id as ProjectId, version, relation: null });
const registration = (id: string, parent: string | null, version = 7): ResolvedResource =>
  Object.freeze({ ref: Object.freeze({ kind: "registration" as const, id }), projectId: parent as ProjectId | null, version, relation: null });
const slots = (entries: Record<string, ResolvedResource>): ResolvedResources => Object.freeze({ ...entries });

const INPUTS: Readonly<Record<ProjectMutationId, Record<string, unknown>>> = {
  "project.create": { name: "Alpha" },
  "project.archive": { projectId: "project-a", expectedRevision: 1 },
  "project.restore": { projectId: "project-a", expectedRevision: 2 },
  "registration.attach": { projectId: "project-a", name: "web", repositoryPath: "/srv/web" },
  "registration.detach": { registrationId: "reg-a", expectedMappingVersion: 7 },
  "registration.move": { registrationId: "reg-a", expectedMappingVersion: 7, destinationProjectId: "project-b" },
};
const RESOURCES: Readonly<Record<ProjectMutationId, ResolvedResources>> = {
  "project.create": slots({}),
  "project.archive": slots({ project: project("project-a") }),
  "project.restore": slots({ project: project("project-a") }),
  "registration.attach": slots({ project: project("project-a") }),
  "registration.detach": slots({ registration: registration("reg-a", "project-a") }),
  "registration.move": slots({ source: registration("reg-a", "project-a"), destination: project("project-b") }),
};
const RESULTS: Readonly<Record<ProjectMutationId, unknown>> = {
  "project.create": { project: { projectId: "project-new", name: "Alpha", status: "active", revision: 1 }, registration: null },
  "project.archive": { project: { projectId: "project-a", name: "A", status: "archived", revision: 2 } },
  "project.restore": { project: { projectId: "project-a", name: "A", status: "active", revision: 3 } },
  "registration.attach": { registration: { registrationId: "reg-new", projectId: "project-a", name: "web", port: 4100, mappingVersion: 1 } },
  "registration.detach": { registrationId: "reg-a", projectId: "project-a", detached: true },
  "registration.move": { registration: { registrationId: "reg-a", projectId: "project-b", name: "web", port: 4100, mappingVersion: 8 } },
};
const ACQUIRING: readonly ProjectMutationId[] = ["project.create", "registration.attach", "registration.detach", "registration.move"];
const clone = <T>(value: T): T => structuredClone(value);

interface Log {
  principal: string[];
  prepare: { request: ProjectMutationRequest; signal: AbortSignal | undefined }[];
  execute: { request: ProjectMutationRequest; scope: ProjectMutationScope }[];
  changed: { request: ProjectMutationRequest; result: unknown; resources: ResolvedResources }[];
  released: number;
}
type Execute = (request: ProjectMutationRequest, scope: ProjectMutationScope) => unknown;

function world(options: { execute?: Execute; principal?: (id: string) => unknown; changed?: () => unknown; prepare?: () => Promise<{ release(): void }> } = {}) {
  const log: Log = { principal: [], prepare: [], execute: [], changed: [], released: 0 };
  const lease = { release: () => { log.released++; } };
  const ports: ProjectMutationPorts = {
    principal: id => { log.principal.push(id); return options.principal ? options.principal(id) : ACTIVE_HUMAN; },
    prepare: (request, signal) => { log.prepare.push({ request, signal }); return options.prepare ? options.prepare() : Promise.resolve(lease); },
    execute: (request, scope) => {
      log.execute.push({ request, scope });
      if (options.execute) return options.execute(request, scope) as never;
      scope.commit();
      return clone(RESULTS[request.operation]) as never;
    },
    // Returns what the fake answers, so an asynchronous notification reaches the definition.
    changed: (request, result, resources) => { log.changed.push({ request, result, resources }); return options.changed?.() as void; },
  };
  const operations = createProjectMutations(ports);
  const op = (id: ProjectMutationId) => operations[id] as unknown as Definition;
  return { log, lease, ports, operations, op };
}

interface Recorder { commits: number; transitions: [string, TransitionResult][] }
/** A fake admitted phase: `commit` and `transition` behave as the runner's (no transition before the commit point). */
function phase(resources: ResolvedResources, options: { authority?: CurrentAuthority; now?: number; commit?: () => void } = {}) {
  const recorder: Recorder = { commits: 0, transitions: [] };
  let committed = false;
  const scope: AdmittedCommitScope = Object.freeze({
    authority: options.authority ?? HUMAN,
    resources,
    release: {} as ReleaseContext,
    resolver: {} as ResourceResolver,
    now: options.now ?? NOW,
    signal: undefined,
    authorizePrincipal: () => { throw new Error("unused"); },
    transition: (name: string, result: TransitionResult) => {
      if (!committed) throw new OperationError("internal", "transition_before_commit");
      recorder.transitions.push([name, result]);
    },
    commit: () => { options.commit?.(); committed = true; recorder.commits++; },
  });
  return { scope, recorder };
}

const refusal = (call: () => unknown): string => {
  try { call(); } catch (error) {
    const e = error as { category?: unknown; reason?: unknown; effect?: unknown };
    return error instanceof OperationError ? `${String(e.category)}:${String(e.reason)}${e.effect === "unknown" ? ":unknown" : ""}` : `untyped:${String(error)}`;
  }
  return "none";
};
const rejection = async (call: () => Promise<unknown>): Promise<string> => {
  try { await call(); } catch (error) { return error instanceof OperationError ? `${error.category}:${error.reason}` : `untyped:${String(error)}`; }
  return "none";
};

/** Parse, and prepare when the operation prepares. */
async function prepared(w: ReturnType<typeof world>, id: ProjectMutationId, raw: unknown = INPUTS[id]) {
  const definition = w.op(id);
  const input = definition.parse(clone(raw));
  const lease = definition.acquire ? await definition.acquire(input, undefined) : null;
  return { definition, input, lease };
}

describe("project mutations: definitions", () => {
  it("defines the six operations, frozen and keyed by full ID in the catalogue's order", () => {
    const { operations } = world();
    expect(Object.keys(operations)).toEqual([...projectMutationIds]);
    expect(Object.isFrozen(operations)).toBe(true);
    for (const id of projectMutationIds) {
      const op = operations[id] as unknown as Definition;
      expect(Object.isFrozen(op), id).toBe(true);
      expect(op, id).toMatchObject({ id, kind: "mutation", retain: true, excludedListeners: ["worker"] });
      expect(op.effect, id).toMatchObject({ mode: "admitted", commitPoint: "declared" });
      expect(op.publicKeys, id).toEqual(projectMutationKeys(id));
      expect(typeof op.acquire === "function", id).toBe(ACQUIRING.includes(id));
      expect(typeof op.finalize, id).toBe("function");
    }
  });

  it("declares the dispositions' requirements and transitions", () => {
    const { op } = world();
    const manage = (resource: string) => ({ kind: "project", permission: "project:manage", resource });
    expect(op("project.create").requirement).toEqual({ require: { kind: "installation", permission: "projects:create" } });
    for (const id of ["project.archive", "project.restore", "registration.attach"] as const) expect(op(id).requirement, id).toEqual({ require: manage("project") });
    expect(op("registration.detach").requirement).toEqual({ require: manage("registration") });
    expect(op("registration.move").requirement).toEqual({ require: { kind: "all", of: [manage("source"), manage("destination")] } });
    expect(op("registration.detach").transitions).toEqual(["registration"]);
    expect(op("registration.move").transitions).toEqual(["source"]);
    for (const id of ["project.create", "project.archive", "project.restore", "registration.attach"] as const) expect("transitions" in op(id), id).toBe(false);
  });

  it("registers in the operation registry; the sealed copies share the definitions' attempts", async () => {
    const w = world();
    const registry = new OperationRegistry();
    for (const id of projectMutationIds) registry.register(w.operations[id]);
    expect(registry.ids()).toEqual([...projectMutationIds].sort());
    expect(registry.availableOn("registration.move", "worker")).toBe(false);
    expect(registry.availableOn("registration.move", "mcp")).toBe(true);
    const sealed = registry.get("registration.attach") as unknown as Definition;
    const input = sealed.parse(clone(INPUTS["registration.attach"]));
    await sealed.acquire!(input, undefined);
    const { scope } = phase(RESOURCES["registration.attach"]);
    expect(sealed.effect.run(input, scope)).toEqual(RESULTS["registration.attach"]);
  });

  it("refuses malformed ports and calls only the ports bound at construction", () => {
    const valid: ProjectMutationPorts = { principal: () => ACTIVE_HUMAN, prepare: () => Promise.resolve({ release() {} }), execute: () => { throw new Error("x"); }, changed: () => {} };
    for (const name of ["principal", "prepare", "execute", "changed"] as const) {
      expect(() => createProjectMutations({ ...valid, [name]: undefined } as unknown as ProjectMutationPorts), name).toThrow(TypeError);
    }
    expect(() => createProjectMutations(null as unknown as ProjectMutationPorts)).toThrow(TypeError);
    const w = world();
    const swapped: string[] = [];
    (w.ports as { principal: ProjectMutationPorts["principal"] }).principal = () => { swapped.push("principal"); return null; };
    const op = w.op("project.archive");
    const { scope } = phase(RESOURCES["project.archive"]);
    expect(op.effect.run(op.parse(clone(INPUTS["project.archive"])), scope)).toEqual(RESULTS["project.archive"]);
    expect(swapped).toEqual([]);
  });
});

describe("project mutations: input and resources", () => {
  it("parses a fresh, deeply frozen copy and refuses any invalid input as invalid_request/invalid_input", () => {
    const { op } = world();
    const raw = { name: "  Alpha  ", registration: { repositoryPath: "/srv/alpha" } };
    const input = op("project.create").parse(raw) as { name: string; registration: { repositoryPath: string; launchPreset: string } };
    expect(input).toEqual({ name: "Alpha", registration: { repositoryPath: "/srv/alpha", launchPreset: "auto" } });
    expect(input).not.toBe(raw);
    expect(Object.isFrozen(input) && Object.isFrozen(input.registration)).toBe(true);
    raw.registration.repositoryPath = "/elsewhere";
    expect(input.registration.repositoryPath).toBe("/srv/alpha");
    expect(op("project.create").parse(clone(INPUTS["project.create"]))).not.toBe(op("project.create").parse(clone(INPUTS["project.create"])));
    for (const id of projectMutationIds) {
      for (const bad of [null, "x", [], { ...INPUTS[id], extra: 1 }, {}]) {
        expect(refusal(() => op(id).parse(bad)), `${id} ${JSON.stringify(bad)}`).toBe("invalid_request:invalid_input");
      }
    }
    expect(refusal(() => op("registration.move").parse({ ...INPUTS["registration.move"], expectedMappingVersion: 0 }))).toBe("invalid_request:invalid_input");
  });

  it("names exactly the requested references in each slot", () => {
    const { op } = world();
    const refs = (id: ProjectMutationId) => op(id).resources(op(id).parse(clone(INPUTS[id])));
    expect(refs("project.create")).toEqual({});
    for (const id of ["project.archive", "project.restore", "registration.attach"] as const) expect(refs(id), id).toEqual({ project: { kind: "project", id: "project-a" } });
    expect(refs("registration.detach")).toEqual({ registration: { kind: "registration", id: "reg-a" } });
    expect(refs("registration.move")).toEqual({ source: { kind: "registration", id: "reg-a" }, destination: { kind: "project", id: "project-b" } });
  });

  it("accepts only an input this definition set parsed for the same operation", async () => {
    const w = world(), other = world();
    const foreign = other.op("registration.attach").parse(clone(INPUTS["registration.attach"]));
    const lookalike = { ...INPUTS["registration.attach"], launchPreset: "auto" };
    const otherOperation = w.op("registration.move").parse(clone(INPUTS["registration.move"]));
    const attach = w.op("registration.attach");
    for (const input of [foreign, lookalike, otherOperation]) {
      expect(await rejection(() => attach.acquire!(input, undefined))).toBe("internal:unknown_input");
      expect(refusal(() => attach.effect.run(input, phase(RESOURCES["registration.attach"]).scope))).toBe("internal:unknown_input");
    }
    expect(refusal(() => attach.resources(lookalike))).toBe("internal:unknown_input");
    expect(w.log.prepare).toEqual([]);
    expect(w.log.execute).toEqual([]);
  });
});

describe("project mutations: preparation and identity", () => {
  it("prepares every mutation but archive and restore, a bare create included, and returns bootstrap's lease unchanged", async () => {
    for (const id of ACQUIRING) {
      const w = world();
      const { input, lease } = await prepared(w, id);
      expect(lease, id).toBe(w.lease);
      expect(w.log.prepare, id).toHaveLength(1);
      expect(w.log.prepare[0]!.request, id).toEqual({ operation: id, input });
      expect(w.log.prepare[0]!.request.input, id).toBe(input);
      expect(Object.isFrozen(w.log.prepare[0]!.request), id).toBe(true);
    }
    const signal = new AbortController().signal;
    const w = world();
    const create = w.op("project.create");
    await create.acquire!(create.parse({ name: "Bare" }), signal);
    expect(w.log.prepare[0]!.signal).toBe(signal);
  });

  it("hands the same request, with the same input object, to prepare, execute and changed", async () => {
    for (const id of projectMutationIds) {
      const w = world();
      const { definition, input } = await prepared(w, id);
      const { scope } = phase(RESOURCES[id]);
      const result = definition.effect.run(input, scope);
      definition.finalize!(input, { ok: true, value: result }, { resources: RESOURCES[id] });
      const request = w.log.execute[0]!.request;
      expect(request.input, id).toBe(input);
      if (ACQUIRING.includes(id)) expect(w.log.prepare[0]!.request, id).toBe(request);
      else expect(w.log.prepare, id).toEqual([]);
      expect(w.log.changed, id).toHaveLength(1);
      expect(w.log.changed[0]!.request, id).toBe(request);
      expect(w.log.changed[0]!.result, id).toBe(result);
      expect(w.log.changed[0]!.resources, id).toBe(RESOURCES[id]);
    }
  });

  it("prepares at most once and refuses an effect that was not prepared, before any read", async () => {
    const w = world();
    const attach = w.op("registration.attach");
    const input = attach.parse(clone(INPUTS["registration.attach"]));
    expect(refusal(() => attach.effect.run(input, phase(RESOURCES["registration.attach"]).scope))).toBe("internal:preparation_missing");
    expect(w.log.principal).toEqual([]);
    expect(w.log.execute).toEqual([]);
    const again = attach.parse(clone(INPUTS["registration.attach"]));
    await attach.acquire!(again, undefined);
    expect(await rejection(() => attach.acquire!(again, undefined))).toBe("internal:preparation_repeated");
    expect(w.log.prepare).toHaveLength(1);
  });

  it("passes a preparation refusal through unchanged", async () => {
    const refused = new OperationError("conflict", "port_unavailable");
    const w = world({ prepare: () => Promise.reject(refused) });
    const attach = w.op("registration.attach");
    const input = attach.parse(clone(INPUTS["registration.attach"]));
    await expect(attach.acquire!(input, undefined)).rejects.toBe(refused);
  });

  it("runs an effect at most once per parsed input", async () => {
    const w = world();
    const { definition, input } = await prepared(w, "project.archive");
    definition.effect.run(input, phase(RESOURCES["project.archive"]).scope);
    expect(refusal(() => definition.effect.run(input, phase(RESOURCES["project.archive"]).scope))).toBe("internal:effect_repeated");
    expect(w.log.execute).toHaveLength(1);
  });
});

describe("project mutations: checks before the commit point", () => {
  it("refuses a stale mapping version for detach and move with nothing read or executed", async () => {
    for (const id of ["registration.detach", "registration.move"] as const) {
      const w = world();
      const { definition, input } = await prepared(w, id);
      const stale = id === "registration.detach"
        ? slots({ registration: registration("reg-a", "project-a", 8) })
        : slots({ source: registration("reg-a", "project-a", 8), destination: project("project-b") });
      const { scope, recorder } = phase(stale);
      expect(refusal(() => definition.effect.run(input, scope)), id).toBe("conflict:mapping_version_conflict");
      expect(recorder.commits, id).toBe(0);
      expect(w.log.principal, id).toEqual([]);
      expect(w.log.execute, id).toEqual([]);
    }
  });

  it("refuses a move to the registration's own project as invalid_request/same_project", async () => {
    const w = world();
    const { definition, input } = await prepared(w, "registration.move", { ...INPUTS["registration.move"], destinationProjectId: "project-a" });
    const { scope, recorder } = phase(slots({ source: registration("reg-a", "project-a"), destination: project("project-a") }));
    expect(refusal(() => definition.effect.run(input, scope))).toBe("invalid_request:same_project");
    expect(recorder.commits).toBe(0);
    expect(w.log.execute).toEqual([]);
  });

  it("moves a parentless registration: no parent is never the same project", async () => {
    const w = world();
    const { definition, input } = await prepared(w, "registration.move");
    const resources = slots({ source: registration("reg-a", null), destination: project("project-b") });
    const { scope, recorder } = phase(resources);
    expect(definition.effect.run(input, scope)).toEqual(RESULTS["registration.move"]);
    expect(recorder.transitions).toEqual([["source", { kind: "changed", projectId: "project-b", relation: null }]]);
  });

  it("verifies the phase's author against its stored row before executing", async () => {
    const rows: [unknown, string][] = [
      [null, "internal:author_unverified"],
      [{ kind: "agent", status: "active" }, "internal:author_unverified"],
      [{ kind: "human", status: "disabled" }, "internal:author_unverified"],
    ];
    for (const [row, expected] of rows) {
      const w = world({ principal: () => row });
      const { definition, input } = await prepared(w, "registration.attach");
      expect(refusal(() => definition.effect.run(input, phase(RESOURCES["registration.attach"]).scope)), JSON.stringify(row)).toBe(expected);
      expect(w.log.principal).toEqual(["ada"]);
      expect(w.log.execute).toEqual([]);
    }
    for (const principal of [() => { throw new Error("db"); }, () => Promise.resolve(ACTIVE_HUMAN)]) {
      const w = world({ principal });
      const { definition, input } = await prepared(w, "project.create");
      expect(refusal(() => definition.effect.run(input, phase(RESOURCES["project.create"]).scope))).toBe("internal:principal_read_failed");
      expect(w.log.execute).toEqual([]);
    }
    const w = world();
    const { definition, input } = await prepared(w, "project.create");
    const operator: CurrentAuthority = Object.freeze({ ...HUMAN, actor: Object.freeze({ kind: "operator", via: "socket" }) }) as unknown as CurrentAuthority;
    expect(refusal(() => definition.effect.run(input, phase(RESOURCES["project.create"], { authority: operator }).scope))).toBe("internal:author_unavailable");
    expect(w.log.principal).toEqual([]);
  });

  it("gives execute the verified author and the phase clock as canonical ISO text", async () => {
    const w = world();
    const { definition, input } = await prepared(w, "project.create");
    definition.effect.run(input, phase(RESOURCES["project.create"]).scope);
    const scope = w.log.execute[0]!.scope;
    expect(Object.isFrozen(scope)).toBe(true);
    expect(scope.now).toBe("2026-12-21T09:30:00.123Z");
    expect(scope.author).toEqual(trustedAuthor(HUMAN));
    for (const now of [Number.NaN, 8.64e15 + 1]) {
      const again = world();
      const { definition: create, input: fresh } = await prepared(again, "project.create");
      expect(refusal(() => create.effect.run(fresh, phase(RESOURCES["project.create"], { now }).scope)), String(now)).toBe("internal:invalid_clock");
      expect(again.log.execute).toEqual([]);
    }
  });
});

describe("project mutations: the commit point, the result and the transitions", () => {
  it("crosses the runner's commit point exactly once, only while execute runs", async () => {
    const kept: { scope: ProjectMutationScope | null } = { scope: null };
    const twice = world({ execute: (request, scope) => { scope.commit(); scope.commit(); return clone(RESULTS[request.operation]); } });
    const { definition, input } = await prepared(twice, "project.archive");
    const first = phase(RESOURCES["project.archive"]);
    expect(refusal(() => definition.effect.run(input, first.scope))).toBe("internal:commit_repeated");
    expect(first.recorder.commits).toBe(1);

    const late = world({ execute: (_request, scope) => { kept.scope = scope; throw new OperationError("conflict", "revision_conflict"); } });
    const archive = await prepared(late, "project.archive");
    const second = phase(RESOURCES["project.archive"]);
    expect(refusal(() => archive.definition.effect.run(archive.input, second.scope))).toBe("conflict:revision_conflict");
    expect(refusal(() => kept.scope!.commit())).toBe("internal:project_scope_closed");
    expect(second.recorder.commits).toBe(0);
  });

  it("lets a refused runner commit reach execute and records no commit", async () => {
    const closed = new OperationError("internal", "effect_scope_closed");
    const w = world();
    const { definition, input } = await prepared(w, "registration.attach");
    const { scope, recorder } = phase(RESOURCES["registration.attach"], { commit: () => { throw closed; } });
    expect(() => definition.effect.run(input, scope)).toThrow(closed);
    expect(recorder.commits).toBe(0);
    expect(recorder.transitions).toEqual([]);
  });

  it("returns a fresh copy of a committed, consistent result; transitions only detach and move, after the write", async () => {
    for (const id of projectMutationIds) {
      const order: string[] = [];
      const w = world({ execute: (request, scope) => { scope.commit(); order.push("written"); return clone(RESULTS[request.operation]); } });
      const { definition, input } = await prepared(w, id);
      const { scope, recorder } = phase(RESOURCES[id], { commit: () => order.push("commit") });
      const transition = scope.transition;
      const traced = Object.freeze({ ...scope, transition: (name: string, result: TransitionResult) => { order.push("transition"); transition(name, result); } });
      const result = definition.effect.run(input, traced);
      expect(result, id).toEqual(RESULTS[id]);
      expect(recorder.commits, id).toBe(1);
      const expected = id === "registration.detach" ? [["registration", { kind: "removed" }]]
        : id === "registration.move" ? [["source", { kind: "changed", projectId: "project-b", relation: null }]] : [];
      expect(recorder.transitions, id).toEqual(expected);
      expect(order, id).toEqual(expected.length ? ["commit", "written", "transition"] : ["commit", "written"]);
    }
  });

  it("creates a project with its registration under the new project", async () => {
    const registered = {
      project: { projectId: "project-new", name: "Alpha", status: "active", revision: 1 },
      registration: { registrationId: "reg-new", projectId: "project-new", name: "Alpha", port: 4100, mappingVersion: 1 },
    };
    const w = world({ execute: (_request, scope) => { scope.commit(); return clone(registered); } });
    const { definition, input } = await prepared(w, "project.create", { name: "Alpha", registration: { repositoryPath: "/srv/alpha" } });
    expect(definition.effect.run(input, phase(RESOURCES["project.create"]).scope)).toEqual(registered);
  });

  it("refuses a committed result that does not name the request as an unknown outcome, with no transition", async () => {
    const cases: [ProjectMutationId, unknown, Record<string, unknown>?][] = [
      ["project.archive", { project: { projectId: "project-a", name: "A", status: "active", revision: 2 } }],
      ["project.restore", { project: { projectId: "project-z", name: "A", status: "active", revision: 3 } }],
      ["registration.attach", { registration: { registrationId: "reg-new", projectId: "project-z", name: "web", port: 4100, mappingVersion: 1 } }],
      ["registration.detach", { registrationId: "reg-z", projectId: "project-a", detached: true }],
      ["registration.detach", { registrationId: "reg-a", projectId: null, detached: true }],
      ["registration.move", { registration: { registrationId: "reg-a", projectId: "project-a", name: "web", port: 4100, mappingVersion: 8 } }],
      ["registration.move", { registration: { registrationId: "reg-z", projectId: "project-b", name: "web", port: 4100, mappingVersion: 8 } }],
      ["project.create", { project: { projectId: "project-new", name: "Alpha", status: "active", revision: 1 }, registration: null },
        { name: "Alpha", registration: { repositoryPath: "/srv/alpha" } }],
      ["project.create", { ...(RESULTS["project.create"] as object), extra: true }],
      ["project.archive", { project: { projectId: "project-a", name: "A", status: "archived", revision: 2 }, path: "/srv" }],
    ];
    for (const [id, value, raw] of cases) {
      const w = world({ execute: (_request, scope) => { scope.commit(); return value; } });
      const { definition, input } = await prepared(w, id, raw ?? INPUTS[id]);
      const { scope, recorder } = phase(RESOURCES[id]);
      expect(refusal(() => definition.effect.run(input, scope)), `${id} ${JSON.stringify(value)}`).toBe("outcome_unknown:inconsistent_result:unknown");
      expect(recorder.transitions, id).toEqual([]);
      definition.finalize!(input, { ok: true, value }, { resources: RESOURCES[id] });
      expect(w.log.changed, id).toEqual([]);
    }
  });

  it("returns an uncommitted or asynchronous answer unchecked and untransitioned, and never notifies for it", async () => {
    const uncommitted = { anything: true };
    const pending = Promise.resolve(clone(RESULTS["registration.detach"]));
    for (const value of [uncommitted, pending]) {
      const w = world({ execute: () => value });
      const { definition, input } = await prepared(w, "registration.detach");
      const { scope, recorder } = phase(RESOURCES["registration.detach"]);
      expect(definition.effect.run(input, scope)).toBe(value);
      expect(recorder.transitions).toEqual([]);
      definition.finalize!(input, { ok: true, value }, { resources: RESOURCES["registration.detach"] });
      expect(w.log.changed).toEqual([]);
    }
    const committedLater = world({ execute: (request, scope) => { scope.commit(); return Promise.resolve(clone(RESULTS[request.operation])); } });
    const { definition, input } = await prepared(committedLater, "registration.move");
    const { scope, recorder } = phase(RESOURCES["registration.move"]);
    expect(definition.effect.run(input, scope)).toBeInstanceOf(Promise);
    expect(recorder.transitions).toEqual([]);
  });

  it("lets a failure after the commit point through, with no transition", async () => {
    const failure = new Error("disk");
    const w = world({ execute: (_request, scope) => { scope.commit(); throw failure; } });
    const { definition, input } = await prepared(w, "registration.move");
    const { scope, recorder } = phase(RESOURCES["registration.move"]);
    expect(() => definition.effect.run(input, scope)).toThrow(failure);
    expect(recorder.commits).toBe(1);
    expect(recorder.transitions).toEqual([]);
  });
});

describe("project mutations: finalization and projection", () => {
  it("notifies once, only for the exact result of a successful fresh effect", async () => {
    const w = world();
    const { definition, input } = await prepared(w, "registration.attach");
    const result = definition.effect.run(input, phase(RESOURCES["registration.attach"]).scope);
    definition.finalize!(input, { ok: false, error: new Error("x") }, { resources: RESOURCES["registration.attach"] });
    definition.finalize!(input, { ok: true, value: clone(result) }, { resources: RESOURCES["registration.attach"] });
    expect(w.log.changed).toEqual([]);
    definition.finalize!(input, { ok: true, value: result }, { resources: RESOURCES["registration.attach"] });
    definition.finalize!(input, { ok: true, value: result }, { resources: RESOURCES["registration.attach"] });
    expect(w.log.changed).toHaveLength(1);
    // An input never parsed here, or never executed, notifies nothing.
    const fresh = definition.parse(clone(INPUTS["registration.attach"]));
    definition.finalize!(fresh, { ok: true, value: result }, { resources: RESOURCES["registration.attach"] });
    definition.finalize!({ ...INPUTS["registration.attach"] }, { ok: true, value: result }, { resources: RESOURCES["registration.attach"] });
    expect(w.log.changed).toHaveLength(1);
  });

  it("contains a throwing or asynchronous notification", async () => {
    for (const changed of [() => { throw new Error("subscriber"); }, () => Promise.reject(new Error("late"))]) {
      const w = world({ changed });
      const { definition, input } = await prepared(w, "project.restore");
      const result = definition.effect.run(input, phase(RESOURCES["project.restore"]).scope);
      expect(() => definition.finalize!(input, { ok: true, value: result }, { resources: RESOURCES["project.restore"] })).not.toThrow();
      expect(w.log.changed).toHaveLength(1);
    }
  });

  it("projects through the shared projection over the release's resources", () => {
    const { op } = world();
    for (const id of projectMutationIds) {
      const release = { resources: RESOURCES[id] } as unknown as ReleaseContext;
      expect(op(id).project(clone(RESULTS[id]), release), id).toEqual(projectMutationResult(id, clone(RESULTS[id]), RESOURCES[id]));
      expect(refusal(() => op(id).project({ unexpected: true }, release)), id).toBe("internal:invalid_projection");
    }
  });
});

import { describe, expect, it } from "vitest";

import {
  PROJECT_NAME_MAX_LENGTH, REGISTRATION_NAME_MAX_LENGTH, projectMutationIds,
  type ProjectMutationId, type ProjectMutationResults, type ProjectMutationSummary, type RegistrationMutationSummary,
} from "@/shared/contracts/project-mutations";
import { OperationError } from "./errors";
import {
  STORED_REGISTRATION_NAME_MAX_LENGTH, projectMutationKeys, projectMutationResult,
} from "./project-mutation-projection";
import type { ResolvedResources } from "./requirements";

const P = "project-1";
const OTHER = "project-2";
const R = "registration-1";
const invalid = expect.objectContaining({ category: "internal", reason: "invalid_projection" });

// ---------------------------------------------------------------------------
// Resources as the runner resolves them: a frozen null-prototype record of frozen slots.
// ---------------------------------------------------------------------------

const projectSlot = (id = P) => Object.freeze({ ref: Object.freeze({ kind: "project", id }), projectId: id, version: 1, relation: null });
const registrationSlot = (parent: string | null = P, version = 7, id = R) =>
  Object.freeze({ ref: Object.freeze({ kind: "registration", id }), projectId: parent, version, relation: null });
const exactly = (slots: Record<string, unknown> = {}): ResolvedResources =>
  Object.freeze(Object.assign(Object.create(null) as Record<string, unknown>, slots)) as unknown as ResolvedResources;

const forProject = (id = P) => exactly({ project: projectSlot(id) });
const forDetach = (parent: string | null = P, version = 7) => exactly({ registration: registrationSlot(parent, version) });
const forMove = (parent: string | null = P, version = 7, destination = OTHER) =>
  exactly({ source: registrationSlot(parent, version), destination: projectSlot(destination) });

// ---------------------------------------------------------------------------
// Results.
// ---------------------------------------------------------------------------

const summary = (overrides: Partial<ProjectMutationSummary> = {}): ProjectMutationSummary =>
  ({ projectId: P, name: "Worktree Control", status: "active", revision: 1, ...overrides });
const registration = (overrides: Partial<RegistrationMutationSummary> = {}): RegistrationMutationSummary =>
  ({ registrationId: R, projectId: P, name: "Worktree Control", port: 3000, mappingVersion: 8, ...overrides });

const created = (withRegistration = true, project: Partial<ProjectMutationSummary> = {}, child: Partial<RegistrationMutationSummary> = {}) =>
  ({ project: summary(project), registration: withRegistration ? registration(child) : null });
const archived = (overrides: Partial<ProjectMutationSummary> = {}) => ({ project: summary({ status: "archived", revision: 2, ...overrides }) });
const restored = (overrides: Partial<ProjectMutationSummary> = {}) => ({ project: summary({ status: "active", revision: 3, ...overrides }) });
const attached = (overrides: Partial<RegistrationMutationSummary> = {}) => ({ registration: registration(overrides) });
const moved = (overrides: Partial<RegistrationMutationSummary> = {}) => ({ registration: registration({ projectId: OTHER, ...overrides }) });
const detached = (projectId: string | null = P, registrationId = R) => ({ registrationId, projectId, detached: true });

/** One valid value and its resources per operation. */
const VALID: Readonly<Record<ProjectMutationId, () => { value: unknown; resources: ResolvedResources }>> = {
  "project.create": () => ({ value: created(), resources: exactly() }),
  "project.archive": () => ({ value: archived(), resources: forProject() }),
  "project.restore": () => ({ value: restored(), resources: forProject() }),
  "registration.attach": () => ({ value: attached(), resources: forProject() }),
  "registration.detach": () => ({ value: detached(), resources: forDetach() }),
  "registration.move": () => ({ value: moved(), resources: forMove() }),
};

const run = (id: string, value: unknown, resources: ResolvedResources) => projectMutationResult(id as ProjectMutationId, value, resources);
function accepted<N extends ProjectMutationId>(id: N, value: unknown, resources: ResolvedResources): ProjectMutationResults[N] {
  const result = projectMutationResult(id, value, resources);
  expect(result).toEqual(value);
  return result;
}
function refused(id: string, value: unknown, resources: ResolvedResources) {
  let error: unknown;
  try { run(id, value, resources); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(OperationError);
  expect(error).toEqual(invalid);
  expect((error as Error).message).toBe("internal: invalid_projection");
  expect((error as Error).cause).toBeUndefined();
  return error as OperationError;
}

describe("projectMutationKeys", () => {
  it("lists the exact top-level keys of every operation", () => {
    expect(Object.fromEntries(projectMutationIds.map(id => [id, projectMutationKeys(id)]))).toEqual({
      "project.create": ["project", "registration"],
      "project.archive": ["project"],
      "project.restore": ["project"],
      "registration.attach": ["registration"],
      "registration.detach": ["registrationId", "projectId", "detached"],
      "registration.move": ["registration"],
    });
    for (const id of projectMutationIds) expect(Object.isFrozen(projectMutationKeys(id))).toBe(true);
  });

  it("refuses every other name, prototype keys included", () => {
    for (const name of ["project.list", "project.delete", "toString", "__proto__", "constructor", "", "PROJECT.CREATE"]) {
      expect(() => projectMutationKeys(name as ProjectMutationId)).toThrow(invalid);
    }
    expect(() => projectMutationKeys(1 as unknown as ProjectMutationId)).toThrow(invalid);
  });
});

describe("projectMutationResult", () => {
  it("releases a valid result of each operation as a fresh plain copy", () => {
    for (const id of projectMutationIds) {
      const { value, resources } = VALID[id]();
      const result = accepted(id, value, resources);
      expect(result).not.toBe(value);
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
      expect(Object.keys(result)).toEqual(Object.keys(value as object));
    }
  });

  it("keeps the result unchanged: no trimming, renaming or reordering", () => {
    const value = { registration: null, project: summary({ name: "Ä Project ☃" }) };
    const result = accepted("project.create", value, exactly());
    expect(Object.keys(result)).toEqual(["registration", "project"]);
  });

  it("refuses an unknown operation, whatever its value", () => {
    for (const name of ["project.list", "project.status", "toString", "__proto__", "hasOwnProperty"]) refused(name, created(), exactly());
  });

  describe("project.create", () => {
    it("accepts a project without a registration", () => {
      accepted("project.create", created(false), exactly());
    });

    it("accepts the trimmed name bounds and the new port bounds", () => {
      accepted("project.create", created(false, { name: "x".repeat(PROJECT_NAME_MAX_LENGTH) }), exactly());
      const name = "y".repeat(REGISTRATION_NAME_MAX_LENGTH);
      accepted("project.create", created(true, { name }, { name, port: 1024 }), exactly());
      accepted("project.create", created(true, {}, { port: 65535, mappingVersion: Number.MAX_SAFE_INTEGER }), exactly());
      accepted("project.create", created(true, { name: "A" }, { name: "A", mappingVersion: 1 }), exactly());
    });

    it("refuses names outside the trimmed bounds", () => {
      refused("project.create", created(false, { name: "x".repeat(PROJECT_NAME_MAX_LENGTH + 1) }), exactly());
      const name = "y".repeat(REGISTRATION_NAME_MAX_LENGTH + 1);
      refused("project.create", created(true, { name }, { name }), exactly());
      for (const bad of ["", " Name", "Name ", "\tName", "Name\n"]) {
        refused("project.create", created(false, { name: bad }), exactly());
        refused("project.create", created(true, { name: bad }, { name: bad }), exactly());
      }
    });

    it("refuses a project that is not new and active", () => {
      for (const overrides of [{ revision: 2 }, { revision: 0 }, { status: "archived" as const }]) {
        refused("project.create", created(false, overrides), exactly());
        refused("project.create", created(true, overrides), exactly());
      }
    });

    it("refuses a registration that is foreign, renamed, shares the project ID or has an old port", () => {
      refused("project.create", created(true, {}, { projectId: OTHER }), exactly());
      refused("project.create", created(true, {}, { name: "Other" }), exactly());
      refused("project.create", created(true, {}, { registrationId: P }), exactly());
      for (const port of [1023, 80, 1, 0, 65536, 3000.5, -3000]) refused("project.create", created(true, {}, { port }), exactly());
      for (const mappingVersion of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) refused("project.create", created(true, {}, { mappingVersion }), exactly());
    });

    it("refuses a missing registration key or a missing value", () => {
      refused("project.create", { project: summary() }, exactly());
      refused("project.create", { registration: null }, exactly());
      refused("project.create", { project: summary(), registration: undefined }, exactly());
    });

    it("refuses any slot: creation resolves none", () => {
      refused("project.create", created(), forProject());
      refused("project.create", created(false), exactly({ registration: registrationSlot() }));
    });
  });

  describe("project.archive and project.restore", () => {
    it("accepts the status each action leaves and a revision of at least 2", () => {
      accepted("project.archive", archived({ revision: 2 }), forProject());
      accepted("project.archive", archived({ revision: Number.MAX_SAFE_INTEGER }), forProject());
      accepted("project.restore", restored({ revision: 2 }), forProject());
    });

    it("refuses the other status and a first revision", () => {
      refused("project.archive", archived({ status: "active" }), forProject());
      refused("project.restore", restored({ status: "archived" }), forProject());
      for (const revision of [1, 0, -2, 2.5]) {
        refused("project.archive", archived({ revision }), forProject());
        refused("project.restore", restored({ revision }), forProject());
      }
      refused("project.archive", archived({ status: "deleted" as "active" }), forProject());
    });

    it("accepts a stored name that a project import left untrimmed, within 120", () => {
      for (const name of [" Imported ", " ", "x".repeat(PROJECT_NAME_MAX_LENGTH)]) {
        accepted("project.archive", archived({ name }), forProject());
        accepted("project.restore", restored({ name }), forProject());
      }
      refused("project.archive", archived({ name: "" }), forProject());
      refused("project.archive", archived({ name: "x".repeat(PROJECT_NAME_MAX_LENGTH + 1) }), forProject());
    });

    it("refuses a foreign project and any slot other than the project", () => {
      refused("project.archive", archived({ projectId: OTHER }), forProject());
      refused("project.restore", restored(), forProject(OTHER));
      refused("project.archive", archived(), exactly());
      refused("project.archive", archived(), exactly({ project: projectSlot(), other: projectSlot(OTHER) }));
      refused("project.archive", archived(), exactly({ target: projectSlot() }));
      refused("project.restore", restored(), exactly({ project: registrationSlot() }));
    });
  });

  describe("registration.attach", () => {
    it("accepts a new registration of the resolved project at the bounds", () => {
      accepted("registration.attach", attached({ name: "y".repeat(REGISTRATION_NAME_MAX_LENGTH), port: 1024, mappingVersion: 1 }), forProject());
      accepted("registration.attach", attached({ port: 65535 }), forProject());
    });

    it("refuses a foreign parent, the project's own ID, an untrimmed or long name and an old port", () => {
      refused("registration.attach", attached({ projectId: OTHER }), forProject());
      refused("registration.attach", attached(), forProject(OTHER));
      refused("registration.attach", attached({ registrationId: P }), forProject());
      for (const name of ["", " Name", "Name ", "y".repeat(REGISTRATION_NAME_MAX_LENGTH + 1)]) refused("registration.attach", attached({ name }), forProject());
      for (const port of [1023, 1, 65536]) refused("registration.attach", attached({ port }), forProject());
    });

    it("refuses a registration slot in place of the project", () => {
      refused("registration.attach", attached(), exactly({ project: registrationSlot() }));
      refused("registration.attach", attached(), exactly({ registration: registrationSlot() }));
    });
  });

  describe("registration.move", () => {
    it("accepts the registration under the destination with a larger mapping version", () => {
      accepted("registration.move", moved({ mappingVersion: 8 }), forMove(P, 7));
      accepted("registration.move", moved({ mappingVersion: Number.MAX_SAFE_INTEGER }), forMove(P, Number.MAX_SAFE_INTEGER - 1));
    });

    it("accepts a parentless source", () => {
      accepted("registration.move", moved(), forMove(null));
    });

    it("accepts the stored name and port a legacy writer could leave", () => {
      for (const name of [" Spaced ", "z".repeat(REGISTRATION_NAME_MAX_LENGTH + 1), "z".repeat(STORED_REGISTRATION_NAME_MAX_LENGTH)]) {
        accepted("registration.move", moved({ name }), forMove());
      }
      for (const port of [1, 80, 1023, 65535]) accepted("registration.move", moved({ port }), forMove());
      refused("registration.move", moved({ name: "" }), forMove());
      refused("registration.move", moved({ name: "z".repeat(STORED_REGISTRATION_NAME_MAX_LENGTH + 1) }), forMove());
      for (const port of [0, -1, 65536, 1.5]) refused("registration.move", moved({ port }), forMove());
    });

    it("refuses an unchanged or smaller mapping version", () => {
      refused("registration.move", moved({ mappingVersion: 7 }), forMove(P, 7));
      refused("registration.move", moved({ mappingVersion: 6 }), forMove(P, 7));
    });

    it("refuses a parent other than the destination, an unchanged parent and another registration", () => {
      refused("registration.move", moved({ projectId: P }), forMove());
      refused("registration.move", moved({ projectId: "project-3" }), forMove());
      refused("registration.move", moved({ projectId: P }), forMove(P, 7, P));
      refused("registration.move", moved({ registrationId: "registration-2" }), forMove());
    });

    it("refuses the slots of another shape", () => {
      refused("registration.move", moved(), exactly({ source: registrationSlot() }));
      refused("registration.move", moved(), exactly({ destination: projectSlot(OTHER) }));
      refused("registration.move", moved(), exactly({ source: projectSlot(), destination: projectSlot(OTHER) }));
      refused("registration.move", moved(), exactly({ source: registrationSlot(), destination: registrationSlot(OTHER, 1, "registration-2") }));
      refused("registration.move", moved(), exactly({ registration: registrationSlot(), destination: projectSlot(OTHER) }));
      refused("registration.move", moved(), exactly({ source: registrationSlot(), destination: projectSlot(OTHER), project: projectSlot() }));
    });
  });

  describe("registration.detach", () => {
    it("accepts the registration with its old parent, none included", () => {
      accepted("registration.detach", detached(P), forDetach(P));
      accepted("registration.detach", detached(null), forDetach(null));
    });

    it("refuses a parent other than the old one and another registration", () => {
      refused("registration.detach", detached(OTHER), forDetach(P));
      refused("registration.detach", detached(null), forDetach(P));
      refused("registration.detach", detached(P), forDetach(null));
      refused("registration.detach", detached(P, "registration-2"), forDetach(P));
    });

    it("refuses any value of detached other than true", () => {
      for (const flag of [false, "true", 1, null]) refused("registration.detach", { ...detached(), detached: flag }, forDetach());
      refused("registration.detach", { registrationId: R, projectId: P }, forDetach());
    });

    it("refuses a project slot in place of the registration", () => {
      refused("registration.detach", detached(), exactly({ registration: projectSlot() }));
      refused("registration.detach", detached(), exactly({ project: projectSlot() }));
    });
  });

  describe("identifiers", () => {
    it("refuses IDs outside the contract grammar in the result", () => {
      for (const bad of ["", " project-1", "-project", "a/b", "x".repeat(161), "project 1"]) {
        refused("project.create", created(false, { projectId: bad }), exactly());
        refused("project.create", created(true, {}, { registrationId: bad }), exactly());
        refused("registration.detach", detached(P, bad), exactly({ registration: registrationSlot(P, 7, bad) }));
      }
      accepted("project.create", created(true, { projectId: "A".repeat(160) }, { projectId: "A".repeat(160) }), exactly());
    });

    it("refuses resolved slots whose IDs or parents leave the grammar or disagree", () => {
      const slot = (overrides: Record<string, unknown>) => Object.freeze({ ...projectSlot(), ...overrides });
      refused("project.archive", archived(), exactly({ project: slot({ projectId: OTHER }) }));
      refused("project.archive", archived(), exactly({ project: slot({ projectId: null }) }));
      refused("project.archive", archived({ projectId: "a/b" }), exactly({ project: slot({ ref: { kind: "project", id: "a/b" }, projectId: "a/b" }) }));
      refused("registration.detach", detached("a/b"), exactly({ registration: registrationSlot("a/b") }));
    });

    it("refuses slot versions and relations a project or registration never resolves to", () => {
      for (const version of [0, -1, 1.5, Number.NaN, "1", null]) {
        refused("registration.move", moved(), exactly({ source: { ...registrationSlot(), version }, destination: projectSlot(OTHER) }));
        refused("project.archive", archived(), exactly({ project: { ...projectSlot(), version } }));
      }
      refused("project.archive", archived(), exactly({ project: { ...projectSlot(), relation: { kind: "claim", holder: null } } }));
      refused("project.archive", archived(), exactly({ project: { ...projectSlot(), relation: undefined } }));
      refused("project.archive", archived(), exactly({ project: { ref: projectSlot().ref, projectId: P, version: 1 } }));
      refused("project.archive", archived(), exactly({ project: { ...projectSlot(), extra: true } }));
      refused("project.archive", archived(), exactly({ project: { ...projectSlot(), ref: { kind: "project", id: P, extra: 1 } } }));
      refused("project.archive", archived(), exactly({ project: { ...projectSlot(), ref: { kind: "knowledge_record", id: P } } }));
      refused("project.archive", archived(), exactly({ project: null }));
      refused("project.archive", archived(), exactly({ project: "project-1" }));
    });
  });

  describe("hidden and extra properties", () => {
    const hidden = { repositoryPath: "/srv/repo", selectedWorktreePath: "/srv/repo", executable: "/usr/bin/node", args: ["server.js"],
      environment: { TOKEN: "secret" }, launchPreset: "node", godotWeb: null, tlsMode: "off", incarnation: 3 };

    it("refuses every executable, path or internal field at every level", () => {
      for (const [key, extra] of Object.entries(hidden)) {
        const field = { [key]: extra };
        refused("project.create", { ...created(), ...field }, exactly());
        refused("project.create", { project: { ...summary(), ...field }, registration: null }, exactly());
        refused("project.create", { project: summary(), registration: { ...registration(), ...field } }, exactly());
        refused("registration.attach", { registration: { ...registration(), ...field } }, forProject());
        refused("registration.move", { registration: { ...registration({ projectId: OTHER }), ...field } }, forMove());
        refused("registration.detach", { ...detached(), ...field }, forDetach());
        refused("project.archive", { project: { ...archived().project, ...field } }, forProject());
      }
    });

    it("refuses another operation's result", () => {
      refused("project.archive", attached(), forProject());
      refused("registration.attach", archived(), forProject());
      refused("registration.detach", moved(), forDetach());
      refused("registration.move", detached(), forMove());
      refused("project.create", archived(), exactly());
    });

    it("refuses a missing field at every level", () => {
      for (const key of Object.keys(summary())) {
        const partial: Record<string, unknown> = { ...archived().project };
        delete partial[key];
        refused("project.archive", { project: partial }, forProject());
      }
      for (const key of Object.keys(registration())) {
        const partial: Record<string, unknown> = { ...registration() };
        delete partial[key];
        refused("registration.attach", { registration: partial }, forProject());
      }
    });
  });

  describe("malformed values", () => {
    it("refuses non-objects and arrays", () => {
      for (const id of projectMutationIds) {
        const { resources } = VALID[id]();
        for (const value of [null, undefined, "result", 1, true, [], [VALID[id]().value]]) refused(id, value, resources);
      }
    });

    it("refuses accessors, proxies, toJSON, class instances, symbols and non-enumerable keys", () => {
      const getter = { ...archived() };
      Object.defineProperty(getter, "project", { get: () => archived().project, enumerable: true });
      refused("project.archive", getter, forProject());
      const nested = { ...archived().project };
      Object.defineProperty(nested, "name", { get: () => "Worktree Control", enumerable: true });
      refused("project.archive", { project: nested }, forProject());
      refused("project.archive", new Proxy(archived(), {}), forProject());
      refused("project.archive", { project: new Proxy(archived().project, {}) }, forProject());
      refused("project.archive", { ...archived(), toJSON: () => archived() }, forProject());
      refused("project.archive", { project: { ...archived().project, toJSON: () => null } }, forProject());
      class Summary { project = archived().project; }
      refused("project.archive", new Summary(), forProject());
      refused("project.archive", { project: Object.assign(new Map(), archived().project) }, forProject());
      refused("project.archive", { ...archived(), [Symbol("secret")]: true }, forProject());
      const hiddenKey = { ...archived() };
      Object.defineProperty(hiddenKey, "secret", { value: "x", enumerable: false });
      refused("project.archive", hiddenKey, forProject());
      refused("project.archive", { project: { ...archived().project, revision: 2n } }, forProject());
      refused("project.archive", { project: { ...archived().project, revision: Number.POSITIVE_INFINITY } }, forProject());
      refused("registration.detach", { ...detached(), detached: () => true }, forDetach());
    });

    it("refuses a cyclic value", () => {
      const cyclic: Record<string, unknown> = { ...archived() };
      (cyclic.project as Record<string, unknown>).self = cyclic;
      refused("project.archive", cyclic, forProject());
    });

    it("accepts a null-prototype value and releases it with a plain prototype", () => {
      const value = Object.assign(Object.create(null) as Record<string, unknown>, { project: Object.assign(Object.create(null) as object, archived().project) });
      const result = accepted("project.archive", value, forProject());
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(result.project)).toBe(Object.prototype);
    });

    it("reads every property once, so a later change does not reach the release", () => {
      const value = archived();
      const result = accepted("project.archive", value, forProject());
      value.project.name = "Changed";
      expect(result.project.name).toBe("Worktree Control");
    });
  });

  describe("malformed resources", () => {
    it("refuses non-records, proxies and accessors", () => {
      for (const resources of [null, undefined, "project", 1, []]) refused("project.archive", archived(), resources as unknown as ResolvedResources);
      refused("project.archive", archived(), new Proxy(forProject(), {}));
      const getter = Object.create(null) as Record<string, unknown>;
      Object.defineProperty(getter, "project", { get: () => projectSlot(), enumerable: true });
      refused("project.archive", archived(), getter as unknown as ResolvedResources);
      const hiddenSlot = Object.create(null) as Record<string, unknown>;
      Object.defineProperty(hiddenSlot, "project", { value: projectSlot(), enumerable: false });
      refused("project.archive", archived(), hiddenSlot as unknown as ResolvedResources);
      const symbol = Object.assign(Object.create(null) as Record<PropertyKey, unknown>, { project: projectSlot(), [Symbol("slot")]: projectSlot() });
      refused("project.archive", archived(), symbol as unknown as ResolvedResources);
      refused("project.archive", archived(), exactly({ project: new Proxy(projectSlot(), {}) }));
      const slotGetter = { ...projectSlot() };
      Object.defineProperty(slotGetter, "projectId", { get: () => P, enumerable: true });
      refused("project.archive", archived(), exactly({ project: slotGetter }));
    });

    it("never reads an inherited slot", () => {
      const inherited = Object.create({ project: projectSlot() }) as ResolvedResources;
      refused("project.archive", archived(), inherited);
    });

    it("accepts a slot copied by the runner with non-writable descriptors", () => {
      const copy = Object.create(null) as Record<string, unknown>;
      Object.defineProperty(copy, "project", { value: projectSlot(), enumerable: true });
      accepted("project.archive", archived(), Object.freeze(copy) as unknown as ResolvedResources);
    });
  });

  describe("faults", () => {
    it("discloses nothing about the value in the error", () => {
      const secret = "s3cr3t-token-value";
      const error = refused("project.create", { ...created(), environment: { TOKEN: secret } }, exactly());
      expect(JSON.stringify(error)).not.toContain(secret);
      expect(String(error)).not.toContain(secret);
      expect(error.stack ?? "").not.toContain(secret);
    });

    it("answers a throwing getter with the fixed error, not the getter's", () => {
      const value = { ...archived() };
      Object.defineProperty(value, "project", { get: () => { throw new Error("leaked detail"); }, enumerable: true });
      const error = refused("project.archive", value, forProject());
      expect(error.message).not.toContain("leaked");
    });
  });
});

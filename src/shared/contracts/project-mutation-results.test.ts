import { describe, expect, it } from "vitest";
import {
  PROJECT_MUTATION_RESULT_MAX_TEXT_UNITS, ProjectMutationResultError, STORED_REGISTRATION_NAME_MAX_LENGTH, parseProjectMutationResult,
  type ProjectMutationResultFault,
} from "./project-mutation-results";
import { PROJECT_MUTATION_INVALID_INPUT, parseProjectMutation, type ProjectMutationId, type ProjectMutationInput } from "./project-mutations";

const P = "k7a-project";
const R = "reg-1";
const PATH = "/home/user/repo";

const inputs = {
  "project.create": () => parseProjectMutation("project.create", { name: "Project", registration: { repositoryPath: PATH, port: 3000 } }),
  "project.create bare": () => parseProjectMutation("project.create", { name: "Project" }),
  "project.create any port": () => parseProjectMutation("project.create", { name: "Project", registration: { repositoryPath: PATH } }),
  "project.archive": () => parseProjectMutation("project.archive", { projectId: P, expectedRevision: 4 }),
  "project.restore": () => parseProjectMutation("project.restore", { projectId: P, expectedRevision: 5 }),
  "registration.attach": () => parseProjectMutation("registration.attach", { projectId: P, name: "Registration", repositoryPath: PATH, port: 4000 }),
  "registration.detach": () => parseProjectMutation("registration.detach", { registrationId: R, expectedMappingVersion: 2 }),
  "registration.move": () => parseProjectMutation("registration.move", { registrationId: R, expectedMappingVersion: 3, destinationProjectId: "other" }),
};

const project = (extra: Record<string, unknown> = {}) => ({ projectId: "new-project", name: "Project", status: "active", revision: 1, ...extra });
const registration = (extra: Record<string, unknown> = {}) => ({
  registrationId: "new-registration", projectId: "new-project", name: "Project", port: 3000, mappingVersion: 1, ...extra,
});
const archived = (extra: Record<string, unknown> = {}) => ({ project: { projectId: P, name: " Imported ", status: "archived", revision: 5, ...extra } });
const restored = (extra: Record<string, unknown> = {}) => ({ project: { projectId: P, name: "Project", status: "active", revision: 6, ...extra } });
const attached = (extra: Record<string, unknown> = {}) => ({ registration: registration({ projectId: P, name: "Registration", port: 4000, ...extra }) });
const detached = (extra: Record<string, unknown> = {}) => ({ registrationId: R, projectId: P, detached: true, ...extra });
const moved = (extra: Record<string, unknown> = {}) => ({
  registration: { registrationId: R, projectId: "other", name: " legacy name ", port: 80, mappingVersion: 9, ...extra },
});

function fault<N extends ProjectMutationId>(operation: N, input: ProjectMutationInput<N>, value: unknown): ProjectMutationResultFault | null {
  try {
    parseProjectMutationResult(operation, input, value);
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectMutationResultError);
    // Nothing of the value reaches the error.
    expect(Object.keys(error as object).sort()).toEqual(["fault", "name"]);
    expect((error as Error).message).toBe((error as ProjectMutationResultError).fault);
    return (error as ProjectMutationResultError).fault;
  }
}

describe("project mutation results: accepted answers", () => {
  it("returns a fresh copy of each operation's result", () => {
    const cases: [ProjectMutationId, object, unknown][] = [
      ["project.create", inputs["project.create"](), { project: project(), registration: registration() }],
      ["project.create", inputs["project.create bare"](), { project: project(), registration: null }],
      ["project.create", inputs["project.create any port"](), { project: project(), registration: registration({ port: 61_000 }) }],
      ["project.archive", inputs["project.archive"](), archived()],
      ["project.restore", inputs["project.restore"](), restored()],
      ["registration.attach", inputs["registration.attach"](), attached()],
      ["registration.detach", inputs["registration.detach"](), detached()],
      ["registration.detach", inputs["registration.detach"](), detached({ projectId: null })],
      ["registration.move", inputs["registration.move"](), moved()],
    ];
    for (const [operation, input, value] of cases) {
      const result = parseProjectMutationResult(operation, input as never, value);
      expect(result).toEqual(value);
      expect(result).not.toBe(value);
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
      for (const nested of Object.values(result as object)) {
        if (typeof nested === "object" && nested !== null) expect(Object.getPrototypeOf(nested)).toBe(Object.prototype);
      }
    }
  });

  it("refuses an accessor without calling it", () => {
    let reads = 0;
    const value = { registrationId: R, projectId: P };
    Object.defineProperty(value, "detached", { enumerable: true, get: () => { reads++; return true; } });
    // An accessor is not plain data.
    expect(fault("registration.detach", inputs["registration.detach"](), value)).toBe("malformed_result");
    expect(reads).toBe(0);
  });

  it("accepts a stored registration name up to the command-line bound on a move", () => {
    const long = "n".repeat(STORED_REGISTRATION_NAME_MAX_LENGTH);
    expect(fault("registration.move", inputs["registration.move"](), moved({ name: long }))).toBeNull();
    expect(fault("registration.move", inputs["registration.move"](), moved({ name: `${long}n` }))).toBe("malformed_result");
    expect(STORED_REGISTRATION_NAME_MAX_LENGTH).toBeLessThan(PROJECT_MUTATION_RESULT_MAX_TEXT_UNITS);
  });
});

describe("project mutation results: malformed answers", () => {
  it("refuses values that are not plain JSON data", () => {
    const input = inputs["registration.detach"]();
    const cycle: Record<string, unknown> = detached();
    cycle.self = cycle;
    const cases: unknown[] = [
      undefined, null, "ok", 1, [], [detached()], new Map(), Object.assign(Object.create({ inherited: 1 }) as object, detached()),
      detached({ detached: Number.NaN }), detached({ extra: undefined }), detached({ extra: () => 1 }), detached({ projectId: "\uD800" }),
      { ...detached(), [Symbol("x")]: 1 }, JSON.parse(`{"registrationId":"${R}","projectId":"${P}","detached":true,"__proto__":{}}`), cycle,
      new Proxy(detached(), { ownKeys: () => { throw new Error("trap"); } }),
    ];
    for (const value of cases) expect(fault("registration.detach", input, value)).toBe("malformed_result");
  });

  it("refuses missing, extra and mistyped fields at every level", () => {
    const create = inputs["project.create"]();
    const createCases: unknown[] = [
      { project: project() },
      { project: project(), registration: registration(), extra: 1 },
      { project: project({ repositoryPath: PATH }), registration: registration() },
      { project: project(), registration: registration({ repositoryPath: PATH }) },
      { project: project(), registration: registration({ launch: { executable: "pnpm", args: [] } }) },
      { project: project({ revision: 2 }), registration: registration() },
      { project: project({ status: "archived" }), registration: registration() },
      { project: project({ projectId: "-bad" }), registration: registration() },
      { project: project({ name: " Project " }), registration: registration({ name: " Project " }) },
      { project: project(), registration: registration({ projectId: "elsewhere" }) },
      { project: project(), registration: registration({ registrationId: "new-project" }) },
      { project: project(), registration: registration({ name: "Other" }) },
      { project: project(), registration: registration({ port: 80 }) },
      { project: project(), registration: registration({ port: 3000.5 }) },
      { project: project(), registration: registration({ mappingVersion: 0 }) },
      { project: project(), registration: registration({ mappingVersion: null }) },
      { project: project(), registration: [registration()] },
    ];
    for (const value of createCases) expect(fault("project.create", create, value)).toBe("malformed_result");
    const archive = inputs["project.archive"]();
    for (const value of [archived({ revision: 1 }), archived({ status: "deleted" }), archived({ name: "" }), archived({ name: "x".repeat(121) }), { project: null }]) {
      expect(fault("project.archive", archive, value)).toBe("malformed_result");
    }
    const move = inputs["registration.move"]();
    for (const value of [moved({ port: 0 }), moved({ port: 65_536 }), moved({ name: "" }), moved({ mappingVersion: Number.MAX_SAFE_INTEGER + 1 })]) {
      expect(fault("registration.move", move, value)).toBe("malformed_result");
    }
    const detach = inputs["registration.detach"]();
    for (const value of [detached({ detached: false }), detached({ projectId: "" }), { registrationId: R, detached: true }]) {
      expect(fault("registration.detach", detach, value)).toBe("malformed_result");
    }
  });

  it("refuses a result over its node or text bound", () => {
    const wide = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`k${index}`, index]));
    expect(fault("registration.detach", inputs["registration.detach"](), { ...detached(), ...wide })).toBe("malformed_result");
    const deep = { registration: { ...moved().registration, name: { nested: "x" } } };
    expect(fault("registration.move", inputs["registration.move"](), deep)).toBe("malformed_result");
  });
});

describe("project mutation results: answers about another request", () => {
  it("refuses a result that does not confirm the requested IDs, name, port, status, revision or mapping", () => {
    const cases: [ProjectMutationId, object, unknown][] = [
      ["project.create", inputs["project.create"](), { project: project({ name: "Other" }), registration: registration({ name: "Other" }) }],
      ["project.create", inputs["project.create"](), { project: project(), registration: registration({ port: 3001 }) }],
      ["project.create", inputs["project.create"](), { project: project(), registration: null }],
      ["project.create", inputs["project.create bare"](), { project: project(), registration: registration() }],
      ["project.archive", inputs["project.archive"](), archived({ projectId: "other" })],
      ["project.archive", inputs["project.archive"](), archived({ status: "active" })],
      ["project.archive", inputs["project.archive"](), archived({ revision: 6 })],
      ["project.archive", inputs["project.archive"](), archived({ revision: 4 })],
      ["project.restore", inputs["project.restore"](), restored({ status: "archived" })],
      ["project.restore", inputs["project.restore"](), restored({ revision: 5 })],
      ["registration.attach", inputs["registration.attach"](), attached({ projectId: "other" })],
      ["registration.attach", inputs["registration.attach"](), attached({ name: "Other" })],
      ["registration.attach", inputs["registration.attach"](), attached({ port: 4001 })],
      ["registration.detach", inputs["registration.detach"](), detached({ registrationId: "reg-2" })],
      ["registration.move", inputs["registration.move"](), moved({ registrationId: "reg-2" })],
      ["registration.move", inputs["registration.move"](), moved({ projectId: P })],
      ["registration.move", inputs["registration.move"](), moved({ mappingVersion: 3 })],
    ];
    for (const [operation, input, value] of cases) expect(fault(operation, input as never, value), `${operation} ${JSON.stringify(value)}`).toBe("mismatched_result");
  });

  it("refuses an input the request could never have sent, before the value is looked at", () => {
    const refusals: [string, unknown][] = [
      ["project.delete", { projectId: P }],
      ["registration.detach", { registrationId: R }],
      ["registration.detach", { registrationId: R, expectedMappingVersion: 2, idempotencyKey: "k" }],
    ];
    for (const [operation, input] of refusals) {
      let caught: unknown;
      try { parseProjectMutationResult(operation as ProjectMutationId, input as never, detached()); } catch (error) { caught = error; }
      expect(Object.getPrototypeOf(caught)).toBe(Error.prototype);
      expect((caught as Error).message).toBe(PROJECT_MUTATION_INVALID_INPUT);
    }
  });
});

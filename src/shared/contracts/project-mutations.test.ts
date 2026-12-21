import { describe, expect, expectTypeOf, it } from "vitest";
import type { LaunchPreset } from "../contracts";
import { DEFAULT_GODOT_WEB_CONFIG } from "./godot-web";
import { projectId as brandProjectId, registrationId as brandRegistrationId } from "./operations";
import {
  PROJECT_MUTATION_INVALID_INPUT, PROJECT_MUTATION_MAX_DEPTH, PROJECT_MUTATION_MAX_NODES, PROJECT_MUTATION_MAX_TEXT_UNITS,
  parseProjectMutation, projectMutationIds, projectMutationSchemas,
  type ProjectMutationId, type ProjectMutationInput, type ProjectMutationRequest, type ProjectMutationResults, type ProjectRegistrationInput,
} from "./project-mutations";

const P = "k7a-project";
const R = "reg-1";
const PATH = "/home/user/repo";

/** One valid input per operation. */
const samples = (): Record<ProjectMutationId, Record<string, unknown>> => ({
  "project.create": { name: "Project", registration: { repositoryPath: PATH, port: 3000, launchPreset: "node" } },
  "project.archive": { projectId: P, expectedRevision: 1 },
  "project.restore": { projectId: P, expectedRevision: 2 },
  "registration.attach": { projectId: P, name: "Registration", repositoryPath: PATH, port: 4000, launchPreset: "django" },
  "registration.detach": { registrationId: R, expectedMappingVersion: 1 },
  "registration.move": { registrationId: R, expectedMappingVersion: 3, destinationProjectId: "other-project" },
});

function refused(name: string, raw: unknown): boolean {
  try {
    parseProjectMutation(name as ProjectMutationId, raw);
    return false;
  } catch (error) {
    // Every refusal is the same plain Error: no validator detail, no input.
    expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
    expect((error as Error).message).toBe(PROJECT_MUTATION_INVALID_INPUT);
    return true;
  }
}
const accepted = (name: ProjectMutationId, raw: unknown) => !refused(name, raw);
const input = (name: ProjectMutationId, raw: unknown) => parseProjectMutation(name, raw) as Record<string, unknown>;
const create = (registration: Record<string, unknown>, name = "Project") => ({ name, registration: { repositoryPath: PATH, ...registration } });
const attach = (fields: Record<string, unknown>) => ({ projectId: P, name: "Registration", repositoryPath: PATH, ...fields });
const registrationOf = (raw: unknown) => input("project.create", raw).registration as Record<string, unknown>;

/** Every object and array is plain, every property an enumerable data property. */
function assertPlainJson(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  expect([Object.prototype, Array.prototype, null]).toContain(Object.getPrototypeOf(value));
  for (const key of Reflect.ownKeys(value)) {
    expect(typeof key).toBe("string");
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    expect("value" in descriptor).toBe(true);
    if (!Array.isArray(value) || key !== "length") {
      expect(descriptor.enumerable).toBe(true);
      expect(descriptor.value).not.toBeUndefined();
      assertPlainJson(descriptor.value);
    }
  }
}

describe("allowlist", () => {
  it("is exactly the six mutations of catalogue section 3.2, keyed by full ID", () => {
    const ids = ["project.create", "project.archive", "project.restore", "registration.attach", "registration.detach", "registration.move"];
    expect([...projectMutationIds]).toEqual(ids);
    expect(Object.keys(projectMutationSchemas)).toEqual(ids);
    expect(Object.isFrozen(projectMutationIds)).toBe(true);
    expect(Object.isFrozen(projectMutationSchemas)).toBe(true);
  });

  it("refuses IDs outside the allowlist, inherited ones included", () => {
    for (const name of ["project.add", "project.remove", "project.list", "project.status", "project.wait", "registration.list",
      "create", "Project.create", "project.create ", "__proto__", "toString", "constructor", "hasOwnProperty", ""]) {
      expect(refused(name, { name: "Project" }), name).toBe(true);
    }
  });

  it("declares the input, request and result types", () => {
    expectTypeOf<ProjectMutationInput<"project.archive">>().toEqualTypeOf<{ projectId: string; expectedRevision: number }>();
    expectTypeOf<ProjectMutationInput<"registration.detach">>().toEqualTypeOf<{ registrationId: string; expectedMappingVersion: number }>();
    expectTypeOf<ProjectMutationInput<"registration.move">>()
      .toEqualTypeOf<{ registrationId: string; expectedMappingVersion: number; destinationProjectId: string }>();
    expectTypeOf<ProjectRegistrationInput["launchPreset"]>().toEqualTypeOf<LaunchPreset>();
    expectTypeOf<ProjectMutationRequest["operation"]>().toEqualTypeOf<ProjectMutationId>();
    expectTypeOf<Extract<ProjectMutationRequest, { operation: "project.create" }>["input"]>().toEqualTypeOf<ProjectMutationInput<"project.create">>();
    expectTypeOf<ProjectMutationResults["registration.detach"]>()
      .toEqualTypeOf<{ registrationId: string; projectId: string | null; detached: true }>();
    expectTypeOf<keyof ProjectMutationResults>().toEqualTypeOf<ProjectMutationId>();
  });
});

describe("common inputs", () => {
  it("accepts every sample and returns fresh plain JSON data", () => {
    const all = samples();
    for (const name of projectMutationIds) {
      const raw = all[name];
      const parsed = input(name, raw);
      expect(parsed, name).not.toBe(raw);
      assertPlainJson(parsed);
      expect(JSON.parse(JSON.stringify(parsed)), name).toEqual(parsed);
    }
    expect(input("project.archive", all["project.archive"])).toEqual(all["project.archive"]);
    expect(input("registration.move", all["registration.move"])).toEqual(all["registration.move"]);
  });

  it("refuses a top-level idempotency key and any unknown field on every operation", () => {
    const all = samples();
    for (const name of projectMutationIds) {
      for (const extra of [{ idempotencyKey: "key-1" }, { actor: "installation" }, { principalId: "someone" }, { force: true }]) {
        expect(refused(name, { ...all[name], ...extra }), `${name} ${Object.keys(extra)[0]}`).toBe(true);
      }
    }
    expect(refused("project.create", { name: "Project", projectId: P })).toBe(true);
    expect(refused("project.create", create({ name: "Other" }))).toBe(true);
    expect(refused("project.create", create({ projectId: P }))).toBe(true);
    expect(refused("project.create", create({ idempotencyKey: "key-1" }))).toBe(true);
    expect(refused("project.archive", { ...all["project.archive"], name: "Project" })).toBe(true);
    expect(refused("registration.detach", { ...all["registration.detach"], projectId: P })).toBe(true);
  });

  it("refuses a missing required field on every operation", () => {
    const all = samples();
    for (const name of projectMutationIds) {
      for (const field of Object.keys(all[name]).filter(key => !["registration", "port", "launchPreset"].includes(key))) {
        const missing = { ...all[name] };
        delete missing[field];
        expect(refused(name, missing), `${name}.${field}`).toBe(true);
      }
    }
    expect(refused("project.create", { name: "Project", registration: { port: 3000 } })).toBe(true);
  });

  it("takes project and registration IDs exactly in the grammar of operations.ts", () => {
    const grammar = (brand: (value: unknown) => unknown) => (value: unknown) => {
      try { brand(value); return true; } catch { return false; }
    };
    const candidates: unknown[] = [P, R, "A.b_c:d-9", "0", "p".repeat(160), "p".repeat(161), ` ${P}`, `${P} `, "", " ", "-p", ".p", "_p",
      ":p", "p/x", "p q", "p\u0000", "p\n", "ą", "p\u{1F600}", "P:1.2_3-4", 1, null, true, ["p"], { id: "p" }];
    const fields: Array<[ProjectMutationId, string, (value: unknown) => boolean]> = [
      ["project.archive", "projectId", grammar(brandProjectId)],
      ["project.restore", "projectId", grammar(brandProjectId)],
      ["registration.attach", "projectId", grammar(brandProjectId)],
      ["registration.move", "destinationProjectId", grammar(brandProjectId)],
      ["registration.detach", "registrationId", grammar(brandRegistrationId)],
      ["registration.move", "registrationId", grammar(brandRegistrationId)],
    ];
    for (const [name, field, valid] of fields) {
      for (const candidate of candidates) {
        const raw = { ...samples()[name], [field]: candidate };
        expect(accepted(name, raw), `${name}.${field} ${JSON.stringify(candidate)}`).toBe(valid(candidate));
        if (valid(candidate)) expect(input(name, raw)[field]).toBe(candidate);
      }
    }
  });

  it("takes revisions and mapping versions as positive safe integers", () => {
    const fields: Array<[ProjectMutationId, string]> = [
      ["project.archive", "expectedRevision"], ["project.restore", "expectedRevision"],
      ["registration.detach", "expectedMappingVersion"], ["registration.move", "expectedMappingVersion"],
    ];
    for (const [name, field] of fields) {
      for (const bad of [0, -0, -1, 1.5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY, "1", null, true]) {
        expect(refused(name, { ...samples()[name], [field]: bad }), `${name}.${field} ${String(bad)}`).toBe(true);
      }
      expect(input(name, { ...samples()[name], [field]: 1 })[field]).toBe(1);
      expect(input(name, { ...samples()[name], [field]: Number.MAX_SAFE_INTEGER })[field]).toBe(Number.MAX_SAFE_INTEGER);
    }
  });
});

describe("names", () => {
  it("trims a project name of 1 to 120 code units", () => {
    expect(input("project.create", { name: "  Project \n" })).toEqual({ name: "Project" });
    expect(input("project.create", { name: "p".repeat(120) }).name).toBe("p".repeat(120));
    expect(input("project.create", { name: ` ${"p".repeat(120)} ` }).name).toBe("p".repeat(120));
    expect(input("project.create", { name: "é".repeat(120) }).name).toBe("é".repeat(120));
    for (const bad of ["", " ", "\t\n", "p".repeat(121), 1, null, ["Project"]]) {
      expect(refused("project.create", { name: bad }), JSON.stringify(bad)).toBe(true);
    }
  });

  it("bounds a project created with a registration by the registration name bound", () => {
    expect(accepted("project.create", create({}, "p".repeat(80)))).toBe(true);
    expect(input("project.create", create({}, ` ${"p".repeat(80)} `)).name).toBe("p".repeat(80));
    expect(refused("project.create", create({}, "p".repeat(81)))).toBe(true);
    expect(accepted("project.create", { name: "p".repeat(81) })).toBe(true);
  });

  it("trims a registration name of 1 to 80 code units", () => {
    expect(input("registration.attach", attach({ name: "  Registration  " })).name).toBe("Registration");
    expect(input("registration.attach", attach({ name: "r".repeat(80) })).name).toBe("r".repeat(80));
    for (const bad of ["", "   ", "r".repeat(81), 1, null]) {
      expect(refused("registration.attach", attach({ name: bad })), JSON.stringify(bad)).toBe(true);
    }
  });
});

describe("registration fields", () => {
  it("adds the auto preset and nothing else to a minimal registration", () => {
    expect(input("project.create", create({}))).toEqual({ name: "Project", registration: { repositoryPath: PATH, launchPreset: "auto" } });
    expect(Object.keys(registrationOf(create({})))).toEqual(["repositoryPath", "launchPreset"]);
    const attached = input("registration.attach", attach({}));
    expect(attached).toEqual({ projectId: P, name: "Registration", repositoryPath: PATH, launchPreset: "auto" });
    expect("port" in attached || "godotWeb" in attached).toBe(false);
  });

  it("takes the repository path exactly as an absolute POSIX path", () => {
    for (const good of ["/", PATH, "/srv/repo ", "/a b/ą/\u{1F600}", "/a/../b", "/a\\b", `/${"p".repeat(4095)}`]) {
      expect(registrationOf(create({ repositoryPath: good })).repositoryPath, good.slice(0, 20)).toBe(good);
      expect(input("registration.attach", attach({ repositoryPath: good })).repositoryPath).toBe(good);
    }
    for (const bad of ["", " /srv/repo", "srv/repo", "./repo", "~/repo", "C:\\repo", `/${"p".repeat(4096)}`, "/a\u0000b", "/a\nb",
      "/a\tb", "/a\u007fb", "/a\u0085b", "/a\uD800b", "/a\uDC00", 1, null, ["/srv"]]) {
      expect(refused("project.create", create({ repositoryPath: bad })), JSON.stringify(bad)).toBe(true);
      expect(refused("registration.attach", attach({ repositoryPath: bad })), JSON.stringify(bad)).toBe(true);
    }
  });

  it("takes an optional port from 1024 to 65535", () => {
    for (const good of [1024, 3000, 65535]) {
      expect(registrationOf(create({ port: good })).port).toBe(good);
      expect(input("registration.attach", attach({ port: good })).port).toBe(good);
    }
    for (const bad of [0, 80, 1023, 65536, 3000.5, -3000, "3000", null, Number.NaN]) {
      expect(refused("project.create", create({ port: bad })), String(bad)).toBe(true);
      expect(refused("registration.attach", attach({ port: bad })), String(bad)).toBe(true);
    }
  });

  it("takes every legacy launch preset and defaults to auto", () => {
    const every: Record<LaunchPreset, true> = { auto: true, node: true, django: true, none: true, "godot-web": true };
    for (const preset of Object.keys(every)) {
      expect(registrationOf(create({ launchPreset: preset })).launchPreset).toBe(preset);
      expect(input("registration.attach", attach({ launchPreset: preset })).launchPreset).toBe(preset);
    }
    for (const bad of ["Auto", "godot", "python", "", " node", null, 1]) {
      expect(refused("project.create", create({ launchPreset: bad })), JSON.stringify(bad)).toBe(true);
      expect(refused("registration.attach", attach({ launchPreset: bad })), JSON.stringify(bad)).toBe(true);
    }
  });
});

describe("Godot Web configuration", () => {
  const minimal = { exporter: { kind: "preset", preset: "Web" } };

  it("is accepted beside an explicit godot-web preset, with the config defaults", () => {
    expect(registrationOf(create({ launchPreset: "godot-web", godotWeb: minimal })).godotWeb).toEqual(DEFAULT_GODOT_WEB_CONFIG);
    expect(input("registration.attach", attach({ launchPreset: "godot-web", godotWeb: minimal })).godotWeb).toEqual(DEFAULT_GODOT_WEB_CONFIG);
    const command = {
      exporter: { kind: "command", command: ["bash", "scripts/project.sh", "export"], outputDirectory: "exports/web/" },
      watch: { paths: ["game"], ignore: ["tmp"] }, liveReload: false,
    };
    const parsed = registrationOf(create({ launchPreset: "godot-web", godotWeb: command })).godotWeb;
    expect(parsed).toEqual({
      version: 1,
      exporter: { kind: "command", command: ["bash", "scripts/project.sh", "export"], outputDirectory: "exports/web" },
      watch: { paths: ["game"], ignore: ["tmp"], debounceMs: 750 }, liveReload: false, crossOriginIsolation: true,
    });
    assertPlainJson(parsed);
  });

  it("is optional beside the godot-web preset", () => {
    const registration = registrationOf(create({ launchPreset: "godot-web" }));
    expect(registration).toEqual({ repositoryPath: PATH, launchPreset: "godot-web" });
    expect("godotWeb" in registration).toBe(false);
  });

  it("is refused without an explicit godot-web preset", () => {
    for (const launchPreset of [undefined, "auto", "node", "django", "none"]) {
      const fields = launchPreset === undefined ? { godotWeb: minimal } : { launchPreset, godotWeb: minimal };
      expect(refused("project.create", create(fields)), String(launchPreset)).toBe(true);
      expect(refused("registration.attach", attach(fields)), String(launchPreset)).toBe(true);
    }
  });

  it("uses the strict configuration schema", () => {
    for (const godotWeb of [
      {}, null, "Web", { ...minimal, extra: true }, { exporter: { ...minimal.exporter, extra: true } },
      { exporter: { kind: "command", command: ["bash", "x.sh"], outputDirectory: "../outside" } },
      { exporter: { kind: "command", command: ["/bin/sh", "x.sh"], outputDirectory: "out" } },
      { ...minimal, watch: { paths: [] } }, { ...minimal, version: 2 },
    ]) {
      expect(refused("project.create", create({ launchPreset: "godot-web", godotWeb })), JSON.stringify(godotWeb)).toBe(true);
      expect(refused("registration.attach", attach({ launchPreset: "godot-web", godotWeb })), JSON.stringify(godotWeb)).toBe(true);
    }
  });
});

describe("raw input traversal", () => {
  const archive = () => ({ projectId: P, expectedRevision: 1 });

  it("refuses anything but a plain object at the top", () => {
    for (const raw of [null, undefined, "x", 1, true, [], [archive()], new Date(), new Map(), () => archive()]) {
      expect(refused("project.archive", raw)).toBe(true);
    }
  });

  it("refuses hostile and non-plain prototypes", () => {
    expect(refused("project.archive", Object.assign(Object.create({ projectId: P }), { expectedRevision: 1 }))).toBe(true);
    expect(refused("project.archive", Object.assign(Object.create({ force: true }), archive()))).toBe(true);
    class Input { projectId = P; expectedRevision = 1; }
    expect(refused("project.archive", new Input())).toBe(true);
    expect(accepted("project.archive", Object.assign(Object.create(null), archive()))).toBe(true);
    const inheritedPort = Object.assign(Object.create({ port: 3000 }), { repositoryPath: PATH });
    expect(refused("project.create", { name: "Project", registration: inheritedPort })).toBe(true);
    expect(refused("project.create", { name: Object("Project") as unknown })).toBe(true);
    class Paths extends Array<string> {}
    const godotWeb = { exporter: { kind: "preset", preset: "Web" }, watch: { paths: Paths.from(["game"]) } };
    expect(refused("project.create", create({ launchPreset: "godot-web", godotWeb }))).toBe(true);
  });

  it("refuses __proto__ keys, symbols, accessors and non-enumerable fields", () => {
    expect(refused("project.archive", JSON.parse(`{"projectId":"${P}","expectedRevision":1,"__proto__":{"force":true}}`))).toBe(true);
    expect(refused("project.create", JSON.parse(`{"name":"Project","registration":{"repositoryPath":"${PATH}","__proto__":{"port":3000}}}`))).toBe(true);
    expect(refused("project.archive", { ...archive(), [Symbol("x")]: 1 })).toBe(true);
    let reads = 0;
    const getter = Object.defineProperty({ projectId: P }, "expectedRevision", { enumerable: true, get: () => { reads++; return 1; } });
    expect(refused("project.archive", getter)).toBe(true);
    expect(reads).toBe(0);
    expect(refused("project.archive", Object.defineProperty(archive(), "force", { value: true, enumerable: false }))).toBe(true);
    const registration = Object.defineProperty({ repositoryPath: PATH }, "port", { enumerable: true, get: () => 3000 });
    expect(refused("project.create", { name: "Project", registration })).toBe(true);
  });

  it("refuses non-JSON values", () => {
    for (const value of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 1n, Symbol("x"), () => 1, new Date(0)]) {
      expect(refused("registration.attach", attach({ port: value })), String(typeof value)).toBe(true);
    }
    expect(refused("project.create", { name: "Project", registration: undefined })).toBe(true);
    expect(refused("project.archive", { ...archive(), toJSON: () => archive() })).toBe(true);
  });

  it("refuses sparse arrays and arrays with extra properties", () => {
    const sparse: string[] = ["game"];
    sparse[2] = "scenes";
    const config = (paths: unknown) => ({ exporter: { kind: "preset", preset: "Web" }, watch: { paths } });
    expect(refused("project.create", create({ launchPreset: "godot-web", godotWeb: config(sparse) }))).toBe(true);
    expect(refused("project.create", create({ launchPreset: "godot-web", godotWeb: config(Object.assign(["game"], { x: 1 })) }))).toBe(true);
    const huge: string[] = [];
    huge.length = 2 ** 32 - 1;
    expect(refused("project.create", create({ launchPreset: "godot-web", godotWeb: config(huge) }))).toBe(true);
    expect(accepted("project.create", create({ launchPreset: "godot-web", godotWeb: config(["game"]) }))).toBe(true);
  });

  it("bounds depth, nodes, text and cycles before validation", () => {
    let nested: unknown = "leaf";
    for (let level = 0; level < PROJECT_MUTATION_MAX_DEPTH; level++) nested = { nested };
    expect(refused("project.archive", { ...archive(), extra: nested })).toBe(true);
    const cycle: Record<string, unknown> = { ...archive() };
    cycle.self = cycle;
    expect(refused("project.archive", cycle)).toBe(true);
    const wide = Object.fromEntries(Array.from({ length: PROJECT_MUTATION_MAX_NODES }, (_, index) => [`k${index}`, 1]));
    expect(refused("project.archive", { ...archive(), ...wide })).toBe(true);
    expect(refused("project.create", { name: ` ${" ".repeat(PROJECT_MUTATION_MAX_TEXT_UNITS)}Project` })).toBe(true);
    // The largest valid Godot Web configuration fits every bound.
    const largest = {
      exporter: { kind: "command", command: Array.from({ length: 32 }, (_, index) => (index === 0 ? "bash" : "a".repeat(512))), outputDirectory: "o".repeat(240) },
      watch: {
        paths: Array.from({ length: 16 }, (_, index) => `${index}`.padEnd(240, "p")),
        ignore: Array.from({ length: 64 }, (_, index) => `${index}`.padEnd(240, "i")),
        debounceMs: 10_000,
      },
      liveReload: true, crossOriginIsolation: true, version: 1,
    };
    expect(accepted("registration.attach", attach({ name: "r".repeat(80), repositoryPath: `/${"p".repeat(4095)}`, port: 65535,
      launchPreset: "godot-web", godotWeb: largest }))).toBe(true);
  });

  it("reads every property once and validates only that copy", () => {
    const counts = new Map<string, number>();
    let projectReads = 0;
    const shifting = new Proxy(archive(), {
      getOwnPropertyDescriptor(object, key) {
        counts.set(String(key), (counts.get(String(key)) ?? 0) + 1);
        const descriptor = Reflect.getOwnPropertyDescriptor(object, key);
        if (key === "projectId" && descriptor) return { ...descriptor, value: projectReads++ === 0 ? P : "other-project" };
        return descriptor;
      },
      get() { throw new Error("get must not be used"); },
    });
    expect(parseProjectMutation("project.archive", shifting)).toEqual(archive());
    expect(Object.fromEntries(counts)).toEqual({ projectId: 1, expectedRevision: 1 });
    const revoked = Proxy.revocable(archive(), {});
    revoked.revoke();
    expect(refused("project.archive", revoked.proxy)).toBe(true);
    expect(refused("project.archive", new Proxy(archive(), { ownKeys() { throw new Error("hostile detail"); } }))).toBe(true);
  });

  it("does not mutate the raw input and keeps input out of the refusal", () => {
    const raw = Object.freeze({ name: "  Project  ", registration: Object.freeze({ repositoryPath: PATH }) });
    const parsed = input("project.create", raw);
    expect(raw).toEqual({ name: "  Project  ", registration: { repositoryPath: PATH } });
    expect(parsed).toEqual({ name: "Project", registration: { repositoryPath: PATH, launchPreset: "auto" } });
    expect(parsed.registration).not.toBe(raw.registration);
    try {
      parseProjectMutation("registration.attach", attach({ repositoryPath: "relative/secret-path", port: 1 }));
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain("secret-path");
      expect(Object.keys(error as object)).toEqual([]);
    }
  });
});

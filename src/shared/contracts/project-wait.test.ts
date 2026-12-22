import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { projectId as brandProjectId, type ProjectId, type ProjectStatusResult, type RegistrationSummary } from "./operations";
import {
  PROJECT_WAIT_CURSOR_MAX, PROJECT_WAIT_DEFAULT_MS, PROJECT_WAIT_INVALID_INPUT, PROJECT_WAIT_MAX_MS,
  parseProjectWait, projectWaitSchema, type ProjectWaitInput, type ProjectWaitResult,
} from "./project-wait";

const P = "k7a-project";

function refused(raw: unknown): boolean {
  try {
    parseProjectWait(raw);
    return false;
  } catch (error) {
    // Every refusal is the same plain Error: no validator detail, no input.
    expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
    expect((error as Error).message).toBe(PROJECT_WAIT_INVALID_INPUT);
    return true;
  }
}
const withCursor = (cursor: unknown) => ({ projectId: P, cursor });
const withTimeout = (timeoutMs: unknown) => ({ projectId: P, cursor: "c", timeoutMs });

/** Cursors on both sides of every text rule, with the expected answer. */
const cursorCases: [string, boolean][] = [
  ["unobserved", true], ["x", true], ["x".repeat(PROJECT_WAIT_CURSOR_MAX), true], ["", false], ["x".repeat(PROJECT_WAIT_CURSOR_MAX + 1), false],
  [" padded ", true], ["\u00a0", true], ["\u{1F600}".repeat(PROJECT_WAIT_CURSOR_MAX / 2), true], [`${"\u{1F600}".repeat(PROJECT_WAIT_CURSOR_MAX / 2)}x`, false],
  ["a\u0000", false], ["a\u001f", false], ["a\t", false], ["a\n", false], ["a\u007f", false], ["a\u0080", false], ["a\u009f", false],
  ["a\uD800", false], ["\uDC00a", false], ["\uDBFF\uDBFF\uDC00", false], ["\uD83D\uDE00", true],
];
/** Project IDs on both sides of the grammar. */
const idCases = ["a", "A1", "k7a-project", "a._:-z", "a".repeat(160), "a".repeat(161), "", "-a", ".a", " a", "a ", "a/b", "a b", "ą", "a\u0000"];

describe("parseProjectWait", () => {
  it("normalizes to exactly three own fields of fresh plain data and applies the default", () => {
    const raw = { projectId: P, cursor: "unobserved" };
    const parsed = parseProjectWait(raw);
    expect(parsed).toEqual({ projectId: P, cursor: "unobserved", timeoutMs: PROJECT_WAIT_DEFAULT_MS });
    expect(parsed).not.toBe(raw);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Reflect.ownKeys(parsed)).toEqual(["projectId", "cursor", "timeoutMs"]);
    for (const key of Reflect.ownKeys(parsed)) {
      const descriptor = Object.getOwnPropertyDescriptor(parsed, key)!;
      expect(descriptor).toMatchObject({ enumerable: true, writable: true });
      expect("value" in descriptor).toBe(true);
    }
    expect(parseProjectWait({ projectId: P, cursor: "c", timeoutMs: 1 }).timeoutMs).toBe(1);
    expect(parseProjectWait(Object.assign(Object.create(null) as object, { projectId: P, cursor: "c" }))).toEqual({ projectId: P, cursor: "c", timeoutMs: PROJECT_WAIT_DEFAULT_MS });
  });

  it("keeps the constants of the plan", () => {
    expect([PROJECT_WAIT_DEFAULT_MS, PROJECT_WAIT_MAX_MS, PROJECT_WAIT_CURSOR_MAX]).toEqual([10_000, 20_000, 128]);
  });

  it("accepts exactly the project IDs that operations.ts brands, untrimmed", () => {
    for (const id of idCases) {
      let branded: boolean;
      try {
        brandProjectId(id);
        branded = true;
      } catch {
        branded = false;
      }
      expect(refused({ projectId: id, cursor: "c" }), id).toBe(!branded);
    }
    for (const id of [1, null, undefined, true, ["a"], { id: "a" }]) expect(refused({ projectId: id, cursor: "c" })).toBe(true);
  });

  it("takes any well-formed cursor of 1 to 128 code units without controls, untrimmed", () => {
    for (const [cursor, ok] of cursorCases) {
      expect(refused(withCursor(cursor)), JSON.stringify(cursor)).toBe(!ok);
      if (ok) expect(parseProjectWait(withCursor(cursor)).cursor).toBe(cursor);
    }
    for (const cursor of [1, null, undefined, ["c"], { c: 1 }]) expect(refused(withCursor(cursor))).toBe(true);
  });

  it("bounds timeoutMs to integers from 1 to 20000", () => {
    for (const timeoutMs of [1, 2, 19_999, PROJECT_WAIT_MAX_MS]) expect(parseProjectWait(withTimeout(timeoutMs)).timeoutMs).toBe(timeoutMs);
    for (const timeoutMs of [0, -0, -1, PROJECT_WAIT_MAX_MS + 1, 1.5, Number.NaN, Infinity, -Infinity, "1000", null, undefined, true, 10n]) {
      expect(refused(withTimeout(timeoutMs)), String(timeoutMs)).toBe(true);
    }
  });

  it("refuses missing, extra and reserved fields", () => {
    for (const raw of [{}, { projectId: P }, { cursor: "c" }, { projectId: P, cursor: "c", extra: 1 }, { projectId: P, cursor: "c", idempotencyKey: "k" },
      { projectId: P, cursor: "c", timeoutMs: 1, compact: true }, JSON.parse(`{"projectId":"${P}","cursor":"c","__proto__":{}}`) as unknown]) {
      expect(refused(raw), JSON.stringify(raw)).toBe(true);
    }
  });

  it("refuses non-plain containers and inherited fields", () => {
    class Input { projectId = P; cursor = "c"; }
    const inherited = Object.create({ projectId: P, cursor: "c" }) as object;
    for (const raw of [null, undefined, "x", 1, true, [P, "c"], new Input(), inherited, new Map([["projectId", P]]), () => undefined]) {
      expect(refused(raw)).toBe(true);
    }
  });

  it("refuses accessors, hidden and symbol keys without calling a getter", () => {
    let reads = 0;
    const getter = Object.defineProperty({ cursor: "c" }, "projectId", { enumerable: true, get: () => { reads += 1; return P; } });
    const hidden = Object.defineProperty({ cursor: "c" }, "projectId", { enumerable: false, value: P });
    const symbol = { projectId: P, cursor: "c", [Symbol("x")]: 1 };
    for (const raw of [getter, hidden, symbol]) expect(refused(raw)).toBe(true);
    expect(reads).toBe(0);
  });

  it("reads each property of a proxy once and keeps no reference to it", () => {
    const traps: string[] = [];
    let cursor = "first";
    const proxy = new Proxy({ projectId: P, cursor: "first" }, {
      ownKeys: target => { traps.push("ownKeys"); return Reflect.ownKeys(target); },
      getOwnPropertyDescriptor: (target, key) => {
        traps.push(`describe:${String(key)}`);
        const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
        if (key === "cursor" && descriptor) { descriptor.value = cursor; cursor = "second"; }
        return descriptor;
      },
      get: (target, key) => { traps.push(`get:${String(key)}`); return Reflect.get(target, key) as unknown; },
    });
    expect(parseProjectWait(proxy)).toEqual({ projectId: P, cursor: "first", timeoutMs: PROJECT_WAIT_DEFAULT_MS });
    expect(traps.filter(trap => trap.startsWith("get:"))).toEqual([]);
    expect(traps.filter(trap => trap === "describe:cursor")).toHaveLength(1);
  });

  it("refuses oversized and hostile text without echoing it", () => {
    const secret = "SECRET-VALUE";
    for (const raw of [withCursor(`${secret}${"x".repeat(1_000_000)}`), { projectId: `${secret}${"a".repeat(1_000_000)}`, cursor: "c" }, withCursor(`${secret}\u0000`)]) {
      try {
        parseProjectWait(raw);
        expect.unreachable();
      } catch (error) {
        expect(String(error)).not.toContain(secret);
        expect(Object.keys(error as object)).toEqual([]);
      }
    }
  });
});

describe("projectWaitSchema", () => {
  const options = { target: "draft-2020-12", unrepresentable: "throw", cycles: "throw", reused: "inline" } as const;
  const inputSchema = z.toJSONSchema(projectWaitSchema, { ...options, io: "input" }) as Record<string, unknown>;

  it("generates a strict MCP input schema with no default or transform", () => {
    expect(z.toJSONSchema(projectWaitSchema, { ...options, io: "output" })).toEqual(inputSchema);
    expect(inputSchema).toMatchObject({ type: "object", additionalProperties: false, required: ["projectId", "cursor"] });
    expect(Object.keys(inputSchema.properties as object)).toEqual(["projectId", "cursor", "timeoutMs"]);
    expect(JSON.stringify(inputSchema)).not.toContain("\"default\"");
    const properties = inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(properties.cursor).toMatchObject({ type: "string", minLength: 1, maxLength: PROJECT_WAIT_CURSOR_MAX });
    expect(properties.timeoutMs).toMatchObject({ type: "integer", minimum: 1, maximum: PROJECT_WAIT_MAX_MS });
  });

  it("agrees with parseProjectWait on plain inputs", () => {
    const samples: unknown[] = [
      ...cursorCases.map(([cursor]) => withCursor(cursor)),
      ...idCases.map(id => ({ projectId: id, cursor: "c" })),
      ...[0, 1, PROJECT_WAIT_MAX_MS, PROJECT_WAIT_MAX_MS + 1, 1.5].map(withTimeout),
      { projectId: P, cursor: "c", extra: 1 }, { projectId: P, cursor: "c", idempotencyKey: "k" }, { projectId: P },
    ];
    for (const raw of samples) {
      const parsed = projectWaitSchema.safeParse(raw);
      expect(parsed.success, JSON.stringify(raw)).toBe(!refused(raw));
      // No transform: the schema output is its input.
      if (parsed.success) expect(parsed.data).toEqual(raw);
    }
  });

  it("publishes patterns that mean the same with and without the u flag", () => {
    const properties = inputSchema.properties as Record<string, { pattern: string }>;
    const cursorRules = [new RegExp(properties.cursor.pattern), new RegExp(properties.cursor.pattern, "u")];
    for (const [cursor, ok] of cursorCases) {
      const withinLength = cursor.length >= 1 && cursor.length <= PROJECT_WAIT_CURSOR_MAX;
      for (const rule of cursorRules) expect(rule.test(cursor) && withinLength, JSON.stringify(cursor)).toBe(ok);
    }
    const idRules = [new RegExp(properties.projectId.pattern), new RegExp(properties.projectId.pattern, "u")];
    for (const id of idCases) for (const rule of idRules) expect(rule.test(id), id).toBe(!refused({ projectId: id, cursor: "c" }));
  });
});

describe("types", () => {
  it("normalizes the input and splits the result on changed", () => {
    expectTypeOf(parseProjectWait).returns.toEqualTypeOf<ProjectWaitInput>();
    expectTypeOf<ProjectWaitInput>().toEqualTypeOf<{ projectId: ProjectId; cursor: string; timeoutMs: number }>();
    expectTypeOf<z.input<typeof projectWaitSchema>>().toEqualTypeOf<z.output<typeof projectWaitSchema>>();
    expectTypeOf<Extract<ProjectWaitResult, { changed: true }>["status"]>()
      .toEqualTypeOf<ProjectStatusResult & { compact: true; registrations: RegistrationSummary[] }>();
    expectTypeOf<Extract<ProjectWaitResult, { changed: true }>["status"]["compact"]>().toEqualTypeOf<true>();
    type Compact = Extract<ProjectWaitResult, { changed: true }>["status"]["registrations"][number];
    expectTypeOf<Compact["claimWorktreePath"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Extract<keyof Compact, "claimHolder" | "ownClaim" | "forceReleaseClaimId" | "holder" | "expiresAt">>().toEqualTypeOf<never>();
    expectTypeOf<ProjectWaitResult["projectId"]>().toEqualTypeOf<ProjectId>();
    expectTypeOf<Extract<ProjectWaitResult, { changed: false }>["status"]>().toEqualTypeOf<undefined>();
  });
});

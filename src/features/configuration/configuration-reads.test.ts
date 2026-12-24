import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { ProjectReadError } from "@/features/projects/project-reads-client";
import type { RegistrationSnapshot } from "@/features/projects/registration-snapshot";
import { NO_TEST_ACTIVITY } from "@/features/verification/test-activity";
import { configure, readConfigurations } from "./configuration-reads";

const mocked = vi.hoisted(() => ({
  calls: [] as Array<{ operation: string; input: unknown; options: Record<string, unknown> }>,
  answer: (async () => null) as (operation: string, input: { registrationId: string }) => Promise<unknown>,
}));
const calls = mocked.calls;

vi.mock("@/features/projects/project-reads-client", async importOriginal => ({
  ...(await importOriginal<typeof import("@/features/projects/project-reads-client")>()),
  configurationOperation: (_credential: unknown, operation: string, input: { registrationId: string }, options: Record<string, unknown>) => {
    mocked.calls.push({ operation, input, options });
    return mocked.answer(operation, input);
  },
}));


const tab = {} as TabCoordination;
const options = (extra: Partial<Parameters<typeof readConfigurations>[1]> = {}) => ({
  credential: { kind: "open" as const }, tab, signal: new AbortController().signal,
  structure: true, discover: () => false, fatal: () => false, ...extra,
});
const read = (registrationId: string) => ({ registrationId, revision: 1 });
const snapshot = (id: string) => ({ project: { id }, runtime: {}, worktrees: [], storage: [] }) as unknown as RegistrationSnapshot;

beforeEach(() => {
  calls.length = 0;
  mocked.answer = async (_operation, input) => read(input.registrationId);
});

describe("readConfigurations", () => {
  it("reads structure at low priority and discovers only where asked", async () => {
    const results = await readConfigurations(["a", "b"], options({ discover: id => id === "b" }));
    expect(calls.filter(call => call.operation === "config.read").map(call => call.options.priority)).toEqual(["low", "low"]);
    expect(calls.filter(call => call.operation === "test_preset.list").map(call => call.input)).toEqual([{ registrationId: "b" }]);
    expect(results.get("a")?.presets).toBeNull();
    expect(results.get("b")?.presets).toEqual({ ok: true, value: read("b") });
  });

  it("sends no structure read in a discovery pass", async () => {
    await readConfigurations(["a"], options({ structure: false, discover: () => true }));
    expect(calls.map(call => call.operation)).toEqual(["test_preset.list"]);
  });

  it("keeps a failure with its registration and rethrows a fatal one", async () => {
    mocked.answer = async (_operation, input) => {
      if (input.registrationId === "busy") throw new ProjectReadError(503, "controller_busy", "busy");
      if (input.registrationId === "gone") throw new ProjectReadError(403, "forbidden");
      return read(input.registrationId);
    };
    const results = await readConfigurations(["busy", "gone", "ok"], options());
    expect(results.get("busy")?.configuration).toMatchObject({ ok: false });
    expect(results.get("gone")?.configuration).toEqual({ ok: false, failure: "access" });
    expect(results.get("ok")?.configuration).toEqual({ ok: true, value: read("ok") });

    const refused = new ProjectReadError(401, "invalid_credential");
    mocked.answer = async () => { throw refused; };
    await expect(readConfigurations(["a"], options({ fatal: cause => cause === refused }))).rejects.toBe(refused);
  });
});

describe("configure", () => {
  const configuration = { registrationId: "a", revision: 2 } as never;

  it("clears a refused structure and keeps another failure beside the last value", () => {
    const previous = { ...snapshot("a"), configuration, configurationFailure: null, presets: null, presetsFailure: null, tests: NO_TEST_ACTIVITY };
    expect(configure(snapshot("a"), previous, { configuration: { ok: false, failure: "access" }, presets: null }).configuration).toBeNull();
    const stale = configure(snapshot("a"), previous, { configuration: { ok: false, failure: "busy" }, presets: null });
    expect(stale.configuration).toBe(configuration);
    expect(stale.configurationFailure).toBe("busy");
  });

  it("keeps what a pass did not read", () => {
    const presets = { registrationId: "a", worktrees: [] };
    const tests = { runs: [], failure: null, truncated: false };
    const previous = { ...snapshot("a"), configuration, configurationFailure: null, presets, presetsFailure: null, tests };
    const next = configure(snapshot("a"), previous, { configuration: null, presets: null });
    expect(next.configuration).toBe(configuration);
    expect(next.presets).toBe(presets);
    expect(configure(snapshot("a"), previous, undefined).presets).toBe(presets);
    // The runs come from their own reads: a refresh of the card keeps them, and a first snapshot starts with none.
    expect(next.tests).toBe(tests);
    expect(configure(snapshot("a"), undefined, undefined).tests).toBe(NO_TEST_ACTIVITY);
  });
});

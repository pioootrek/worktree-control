import { describe, expect, it } from "vitest";

import { ReservationError } from "@/server/state-store";
import { HumanConfigurationService } from "./human-configuration";

/**
 * D3-5 cutover fence of the legacy human configuration writes: a live
 * session claim refuses `select_environment_profile` and
 * `set_test_preset_timeout` before an intent is stored and again before the
 * commit, whatever the legacy reservation projection answers. No provider
 * session is an exact-session bridge to a coordination session.
 */
const PROJECT = "6f0c2a52-6d1e-4c39-9b7a-0b6f1d2c3e4f";
const authority = { principalId: "alice", sessionKey: "s", evidenceKey: "e", generation: 1, membershipRevision: 1, deadline: "2099-01-01T00:00:00.000Z", permissions: ["profiles:select"] };

function service(claimed: () => boolean) {
  const calls: string[] = [];
  const store = {
    admission: { run: <T>(operation: () => T | Promise<T>) => Promise.resolve().then(operation), idle: <T>(operation: () => Promise<T>) => operation() },
    getProject: () => ({ id: PROJECT, environmentProfiles: [{ name: "staging" }], selectedEnvironmentProfile: "default", repositoryPath: "/code/a" }),
    // The legacy projection shows nothing: the fence must not depend on it.
    getActiveReservation: () => null,
    getProjectConfigurationRevision: () => 1,
    beginHumanConfiguration: () => { calls.push("begin"); return null; },
    commitHumanConfiguration: () => { calls.push("commit"); return { outcome: "completed" }; },
  };
  const lifecycle = {
    serialized: <T>(_id: string, operation: () => Promise<T>) => operation(),
    resolveWorktree: () => { throw new Error("unused"); },
    assertNoSessionClaim: () => { calls.push("fence"); if (claimed()) throw new ReservationError("claim_conflict", "claimed"); },
  };
  const processes = { snapshot: () => ({ phase: "stopped", pid: null }), statusSummary: () => ({ ownsProcess: false }) };
  const configuration = new HumanConfigurationService(
    { resolveHumanRuntimeAuthority: () => authority } as never, store as never, { lease: () => undefined } as never,
    { list: async () => [] } as never, processes as never, lifecycle as never, () => [],
  );
  return { configuration, calls };
}

const select = { operation: "select_environment_profile", projectId: PROJECT, name: "staging", expectedRevision: 1, idempotencyKey: "k-1" };
const actor = { principalId: "alice" } as never;

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; } catch (error) { return error; }
  throw new Error("expected a refusal");
}

describe("human configuration: cutover fence", () => {
  it("refuses a selection while a session claim is live, before any intent is stored", async () => {
    const { configuration, calls } = service(() => true);
    expect(await refusal(configuration.execute(select, actor))).toMatchObject({ code: "claim_stale" });
    expect(calls).toEqual(["fence"]);
  });

  it("refuses at the commit when a claim appears after the intent was stored", async () => {
    let fenceCalls = 0;
    const { configuration, calls } = service(() => ++fenceCalls > 1);
    expect(await refusal(configuration.execute(select, actor))).toMatchObject({ code: "claim_stale" });
    // The intent is stored behind the first fence; the serialized phase's fence refuses before the commit.
    expect(calls).toEqual(["fence", "begin", "fence"]);
  });

  it("commits with an empty slot, fenced before the intent, in the serialized phase, before the commit and before delivery", async () => {
    const { configuration, calls } = service(() => false);
    expect(await configuration.execute(select, actor)).toMatchObject({ outcome: "completed" });
    expect(calls).toEqual(["fence", "begin", "fence", "fence", "commit", "fence"]);
  });
});

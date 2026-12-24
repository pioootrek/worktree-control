import { describe, expect, it } from "vitest";

import type { Project, RuntimePhase } from "@/shared/contracts";
import { OperationError } from "../operations";
import { RUNTIME_METRICS_ROW_LIMIT, RuntimeEffects, type RuntimeClaimPin, type RuntimeEffectGate } from "./index";

/**
 * D3-5: the runtime effects of the operations runtime over fakes of the
 * store, Git, the process manager, capacity and the runner's gate. Every
 * step's last decision (`gate.decideNow`) and the store's pin comparison run
 * inside one admitted section, immediately before the spawn, the stop signal
 * or the claim's move; preflight refusals never reach the commit point.
 */
const REG = "reg-a", MAIN = "/code/a/.worktrees/main", OTHER = "/code/a/.worktrees/other";
const HOLDER = { id: "11111111-1111-4111-8111-111111111111", generation: 1, binding: { kind: "credential" as const, path: "agent_token" as const, credentialId: "c", generation: 1 } };
const EMPTY: RuntimeClaimPin = { registrationId: REG, version: 3, claimId: null, holder: null, worktreePath: null };
const HELD: RuntimeClaimPin = { registrationId: REG, version: 4, claimId: "c1", holder: HOLDER, worktreePath: MAIN };

const resources = { status: "idle" as const, currentRssBytes: null, peakRssBytes: null, cpuPercent: null, processCount: null, sampledAt: null,
  sampleAgeSeconds: null, warningThresholdBytes: null, history: Array.from({ length: 150 }, (_, index) => ({ sampledAt: `t${index}`, rssBytes: index, cpuPercent: 0 })) };

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: REG, name: "a", repositoryPath: "/code/a", port: 4100, launchPreset: "next", tlsMode: "off", tlsKeyPath: null, tlsCertPath: null, tlsCaPath: null,
    executable: "pnpm", args: ["dev"], environment: {}, environmentProfiles: [], selectedEnvironmentProfile: "default", testEnvironmentProfiles: [],
    testPresetProfiles: {}, testPresetTimeouts: {}, godotWeb: null, healthcheckPath: "/", startupTimeoutMs: 1000, selectedWorktreePath: MAIN,
    createdAt: "2026-12-22T00:00:00.000Z", updatedAt: "2026-12-22T00:00:00.000Z", ...overrides,
  } as Project;
}

interface Options {
  project?: Partial<Project>;
  phase?: RuntimePhase;
  owned?: boolean;
  worktreePath?: string | null;
  trees?: Array<{ path: string; prunable: boolean }> | Error;
  portInUse?: boolean;
  capacity?: boolean;
  recheck?: boolean;
  switchAnswer?: unknown;
  startFails?: { code: string; owned: boolean };
  stopFails?: boolean;
  /** The audit write throws. */
  evidenceFails?: boolean;
  /** How many registrations the store lists (one by default). */
  registrations?: number;
}

function harness(options: Options = {}) {
  const events: string[] = [];
  let depth = 0;
  const state = { phase: options.phase ?? "stopped", owned: options.owned ?? false, worktreePath: options.worktreePath ?? null, failure: null as string | null };
  let stored = project(options.project);
  const admitted = (label: string) => { if (depth === 0) throw new Error(`${label} outside admission`); };
  const admission = {
    async run<T>(operation: () => T | Promise<T>): Promise<T> {
      depth++;
      try { return await operation(); } finally { depth--; }
    },
  };
  const rechecks: unknown[] = [];
  const audits: Array<{ type: string; actor: string; details: unknown }> = [];
  const store = {
    recordProjectEvent: (_id: string, type: string, actor: string, details: unknown) => {
      admitted("recordProjectEvent");
      if (options.evidenceFails) throw new Error("audit unavailable");
      audits.push({ type, actor, details });
    },
    getProject: (id: string) => { admitted("getProject"); return id === REG ? stored : null; },
    listProjects: () => {
      admitted("listProjects");
      return options.registrations === undefined ? [stored] : Array.from({ length: options.registrations }, (_, index) => ({ ...stored, id: `reg-${index}` }));
    },
    updateProjectLaunch: (_id: string, launch: Partial<Project>) => { admitted("updateProjectLaunch"); events.push("launch"); stored = { ...stored, ...launch }; },
    setSelectedWorktree: (_id: string, path: string) => { admitted("setSelectedWorktree"); events.push(`select:${path}`); stored = { ...stored, selectedWorktreePath: path }; },
    claimSlots: () => ({
      readSlot: (id: string, now: number) => ({ registrationId: id, version: 4, legacyOccupied: false, claim: now > 0 ? { ...HELD, registrationId: id, expiresAt: now + 1, holder: HOLDER, claimId: "c1", worktreePath: MAIN } : null }),
      recheck: (input: unknown) => { admitted("recheck"); rechecks.push(input); events.push("store-recheck"); return options.recheck ?? true; },
      switchWorktree: (input: { worktreePath: string }) => {
        admitted("switchWorktree"); events.push(`switch:${input.worktreePath}`);
        return options.switchAnswer ?? { outcome: "switched", version: 5, claim: { ...HELD, version: 5, worktreePath: input.worktreePath } };
      },
    }),
  };
  const git = {
    async listTrees() {
      if (depth !== 0) throw new Error("listing inside admission");
      events.push("list");
      if (options.trees instanceof Error) throw options.trees;
      return options.trees ?? [{ path: MAIN, prunable: false }, { path: OTHER, prunable: false }, { path: "/code/a/.worktrees/broken", prunable: true }];
    },
  };
  const processes = {
    snapshot: () => ({ phase: state.phase, pid: state.owned ? 77 : null, worktreePath: state.worktreePath, startedAt: state.owned ? "2026-12-22T00:00:01.000Z" : null,
      error: null, failure: state.failure ? { code: state.failure, title: "", message: "", technicalDetails: "", suggestion: "" } : null, logs: [], resources }),
    statusSummary: () => ({ phase: state.phase, worktreePath: state.worktreePath, ownsProcess: state.owned, failureCode: state.failure }),
    async start(_project: Project, path: string, beforeSpawn?: () => void) {
      await Promise.resolve();
      beforeSpawn?.();
      events.push(`spawn:${path}`);
      state.owned = true; state.phase = "starting"; state.worktreePath = path;
      await Promise.resolve();
      if (options.startFails) {
        state.failure = options.startFails.code; state.owned = options.startFails.owned; state.phase = "failed";
        throw new Error("launch failed");
      }
      state.phase = "running";
    },
    stop(id: string) {
      admitted("stop signal");
      events.push(`stop:${id}`);
      return (async () => {
        await Promise.resolve();
        if (options.stopFails) { state.phase = "failed"; state.failure = "process_exit"; throw new Error("cleanup"); }
        state.owned = false; state.phase = "stopped"; state.worktreePath = null;
      })();
    },
  };
  let capacityHeld = false;
  const maintained = new Set<string>();
  const lifecycle = {
    underMaintenance: (path: string) => { admitted("underMaintenance"); return maintained.has(path); },
    acquireCapacity: () => { admitted("acquireCapacity"); if (options.capacity === false) throw new Error("limit"); capacityHeld = true; events.push("capacity"); },
    releaseCapacity: () => { capacityHeld = false; events.push("capacity-release"); },
    // As the lifecycle counts: a pending (re)start or an owned process tree, a failed one whose cleanup is unconfirmed included.
    capacityStatus: () => {
      const holds = capacityHeld || state.owned;
      return { enabled: true, limit: 2, used: holds ? 1 : 0, available: holds ? 1 : 2,
        holders: holds ? [{ projectId: REG, projectName: "a", phase: state.owned ? "running" as const : "starting" as const }] : [] };
    },
  };
  const effects = new RuntimeEffects({
    admission, store: store as never, git, processes: processes as never, lifecycle,
    commands: { resolve: () => ({ executable: "pnpm", args: ["dev", "--port", "4100"], tls: { mode: "off", keyPath: null, certPath: null, caPath: null } }) } as never,
    portInUse: async () => { events.push("probe"); return options.portInUse ?? false; },
    changed: () => { events.push("changed"); },
  } as never);
  let clock = 100;
  const decisions: number[] = [];
  const refusals: { decideNow?: OperationError; recheck?: OperationError; commit?: OperationError } = {};
  const switched: unknown[] = [];
  const gate: RuntimeEffectGate = {
    signal: undefined,
    async commit() { events.push("commit"); if (refusals.commit) throw refusals.commit; },
    async recheck() { events.push("recheck"); if (refusals.recheck) throw refusals.recheck; },
    decideNow() {
      admitted("decideNow");
      events.push("decide");
      if (refusals.decideNow) throw refusals.decideNow;
      clock += 1;
      decisions.push(clock);
      return { now: clock };
    },
    slotSwitched(answer) { events.push("slot-switched"); switched.push(answer); },
  };
  return { effects, gate, admission, events, state, rechecks, decisions, refusals, switched, audits, maintained, capacity: () => capacityHeld, stored: () => stored };
}

const steps = (events: string[]) => events.filter(event => event !== "changed");

async function refused(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; } catch (error) { return error; }
  throw new Error("expected a refusal");
}

describe("a worktree whose cache is being deleted", () => {
  const BUSY = { category: "conflict", reason: "worktree_busy" };

  it("refuses a start, restart and switch to it before the commit point", async () => {
    for (const act of ["start", "restart", "switch"] as const) {
      const h = harness({ project: { selectedWorktreePath: MAIN } });
      h.maintained.add(MAIN);
      expect(await refused(h.effects[act]({ registrationId: REG, worktreePath: MAIN, pin: EMPTY }, h.gate)), act).toMatchObject(BUSY);
      expect(h.events, act).not.toContain("commit");
      expect(h.events, act).not.toContain(`spawn:${MAIN}`);
      expect(h.capacity(), act).toBe(false);
    }
  });

  it("spawns nothing when the deletion begins between the commit point and the spawn", async () => {
    const h = harness();
    const commit = h.gate.commit.bind(h.gate);
    h.gate.commit = async () => { await commit(); h.maintained.add(MAIN); };
    expect(await refused(h.effects.start({ registrationId: REG, worktreePath: MAIN, pin: EMPTY }, h.gate))).toMatchObject(BUSY);
    expect(h.events).not.toContain(`spawn:${MAIN}`);
    expect(h.capacity()).toBe(false);
  });

  it("does not stand in the way of another worktree", async () => {
    const h = harness();
    h.maintained.add(OTHER);
    expect(await h.effects.start({ registrationId: REG, worktreePath: MAIN, pin: EMPTY }, h.gate)).toMatchObject({ outcome: "completed" });
  });
});

describe("runtime.start", () => {
  it("probes the port and reserves capacity before the commit point, then decides and compares the pin inside the spawn hook", async () => {
    const h = harness({ project: { selectedWorktreePath: OTHER } });
    const result = await h.effects.start({ registrationId: REG, worktreePath: MAIN, pin: EMPTY }, h.gate);
    expect(steps(h.events)).toEqual(["list", "probe", "capacity", "commit", "decide", "store-recheck", "launch", `select:${MAIN}`, "decide", "store-recheck", `spawn:${MAIN}`, "capacity-release"]);
    expect(h.rechecks).toEqual([
      { registrationId: REG, expectedVersion: 3, claimId: null, holder: null, now: h.decisions[0] },
      { registrationId: REG, expectedVersion: 3, claimId: null, holder: null, now: h.decisions[1] },
    ]);
    expect(result).toMatchObject({ registrationId: REG, action: "start", outcome: "completed", error: null, stopped: false, spawned: true, claim: null, slotVersion: 3,
      runtime: { phase: "running", worktreePath: MAIN }, occupiesCapacity: true });
    expect(h.capacity()).toBe(false);
  });

  it("refuses before the commit point with nothing changed and capacity given back", async () => {
    const cases: Array<[Options, RuntimeClaimPin, string, string]> = [
      [{ project: { launchPreset: "none" } }, EMPTY, "conflict", "no_managed_server"],
      [{}, { ...HELD, worktreePath: OTHER }, "conflict", "claim_worktree_mismatch"],
      [{ phase: "stopping", owned: true }, EMPTY, "conflict", "runtime_busy"],
      [{ phase: "running", owned: true, worktreePath: OTHER }, EMPTY, "conflict", "runtime_busy"],
      [{ phase: "failed", owned: true, worktreePath: MAIN }, EMPTY, "conflict", "runtime_busy"],
      [{ trees: [{ path: MAIN, prunable: true }] }, EMPTY, "conflict", "worktree_unavailable"],
      [{ trees: new Error("git") }, EMPTY, "unavailable", "worktree_discovery_failed"],
      [{ portInUse: true }, EMPTY, "conflict", "port_in_use"],
      [{ capacity: false }, EMPTY, "busy", "capacity_exhausted"],
    ];
    for (const [options, pin, category, reason] of cases) {
      const h = harness(options);
      expect(await refused(h.effects.start({ registrationId: REG, worktreePath: MAIN, pin }, h.gate)), reason).toMatchObject({ category, reason });
      expect(h.events, reason).not.toContain("commit");
      expect(h.events.some(event => event.startsWith("spawn") || event === "launch" || event.startsWith("select")), reason).toBe(false);
      expect(h.capacity(), reason).toBe(false);
    }
  });

  it("answers a server already running on the worktree as noop after the commit point, with no probe and no spawn", async () => {
    const h = harness({ phase: "running", owned: true, worktreePath: MAIN });
    expect(await h.effects.start({ registrationId: REG, worktreePath: MAIN, pin: HELD }, h.gate))
      .toMatchObject({ outcome: "noop", spawned: false, claim: { claimId: "c1", worktreePath: MAIN, version: 4 }, slotVersion: 4 });
    expect(steps(h.events)).toEqual(["list", "commit"]);
  });

  it("spawns nothing when the store disagrees with an allowing decision, or rethrows the last decision's refusal unchanged", async () => {
    const disagreeing = harness({ recheck: false });
    expect(await refused(disagreeing.effects.start({ registrationId: REG, worktreePath: MAIN, pin: EMPTY }, disagreeing.gate)))
      .toMatchObject({ category: "internal", reason: "claim_store_disagreed" });
    expect(disagreeing.events.some(event => event.startsWith("spawn") || event === "launch")).toBe(false);

    const held = harness();
    const refusal = new OperationError("claim_held", "claim_held_by_another_session");
    let decisions = 0;
    const gate = { ...held.gate, decideNow: () => { if (++decisions === 2) throw refusal; return held.gate.decideNow(); } };
    expect(await refused(held.effects.start({ registrationId: REG, worktreePath: MAIN, pin: EMPTY }, gate))).toBe(refusal);
    expect(held.events.some(event => event.startsWith("spawn"))).toBe(false);
    expect(held.capacity()).toBe(false);
  });

  it("reports a verified launch failure as failed with its safe code, and an unverified one as unknown", async () => {
    const failed = harness({ startFails: { code: "startup_timeout", owned: false } });
    expect(await failed.effects.start({ registrationId: REG, worktreePath: MAIN, pin: EMPTY }, failed.gate))
      .toMatchObject({ outcome: "failed", error: { code: "startup_timeout" }, spawned: true });
    const odd = harness({ startFails: { code: "Weird Code", owned: false } });
    expect(await odd.effects.start({ registrationId: REG, worktreePath: MAIN, pin: EMPTY }, odd.gate)).toMatchObject({ outcome: "failed", error: { code: "launch_failed" } });
    const unverified = harness({ startFails: { code: "process_exit", owned: true } });
    expect(await refused(unverified.effects.start({ registrationId: REG, worktreePath: MAIN, pin: EMPTY }, unverified.gate)))
      .toMatchObject({ category: "internal", reason: "runtime_state_unverified" });
  });

  it("refuses a malformed pin before reading anything", async () => {
    const h = harness();
    for (const pin of [{ ...EMPTY, registrationId: "reg-b" }, { ...EMPTY, claimId: "c1" }, { ...HELD, holder: null }, { ...EMPTY, version: -1 }]) {
      expect(await refused(h.effects.start({ registrationId: REG, worktreePath: MAIN, pin: pin as RuntimeClaimPin }, h.gate))).toMatchObject({ reason: "claim_pin_invalid" });
    }
    expect(h.events).toEqual([]);
  });
});

describe("receipt capacity", () => {
  it("gives the pending slot back before sampling the receipt: a verified failed launch occupies nothing", async () => {
    const h = harness({ startFails: { code: "process_exit", owned: false } });
    expect(await h.effects.start({ registrationId: REG, worktreePath: MAIN, pin: EMPTY }, h.gate))
      .toMatchObject({ outcome: "failed", occupiesCapacity: false, capacity: { used: 0, available: 2 } });
    const refusedAfterStop = harness({ phase: "running", owned: true, worktreePath: MAIN });
    refusedAfterStop.refusals.recheck = new OperationError("claim_held", "claim_held_by_another_session");
    await refused(refusedAfterStop.effects.restart({ registrationId: REG, pin: EMPTY }, refusedAfterStop.gate));
    expect(refusedAfterStop.capacity()).toBe(false);
  });

  it("keeps the slot of a server whose cleanup is unconfirmed, through its owned process", async () => {
    const h = harness({ phase: "running", owned: true, worktreePath: MAIN, stopFails: true });
    expect(await h.effects.restart({ registrationId: REG, pin: EMPTY }, h.gate))
      .toMatchObject({ outcome: "failed", error: { code: "cleanup_unconfirmed" }, occupiesCapacity: true, capacity: { used: 1 } });
    expect(h.capacity()).toBe(false);
    const stop = harness({ phase: "running", owned: true, stopFails: true });
    expect(await stop.effects.stop({ registrationId: REG, pin: EMPTY }, stop.gate)).toMatchObject({ outcome: "failed", occupiesCapacity: true });
  });

  it("reports a completed stop as occupying nothing", async () => {
    const h = harness({ phase: "running", owned: true });
    expect(await h.effects.stop({ registrationId: REG, pin: EMPTY }, h.gate)).toMatchObject({ outcome: "completed", occupiesCapacity: false, runtime: { phase: "stopped" } });
  });
});

describe("runtime.restart", () => {
  it("stops, decides again after the stop, and starts on the running worktree keeping the claim and the capacity slot", async () => {
    const h = harness({ phase: "running", owned: true, worktreePath: MAIN });
    const result = await h.effects.restart({ registrationId: REG, pin: HELD }, h.gate);
    expect(steps(h.events)).toEqual(["list", "capacity", "commit", "decide", "store-recheck", `stop:${REG}`, "recheck", "decide", "store-recheck", "launch",
      "decide", "store-recheck", `spawn:${MAIN}`, "capacity-release"]);
    expect(result).toMatchObject({ action: "restart", outcome: "completed", stopped: true, spawned: true, claim: { claimId: "c1" }, slotVersion: 4 });
  });

  it("rethrows a refusal after the stop with the stop done and nothing spawned", async () => {
    const h = harness({ phase: "running", owned: true, worktreePath: MAIN });
    h.refusals.recheck = new OperationError("claim_held", "claim_held_by_another_session");
    expect(await refused(h.effects.restart({ registrationId: REG, pin: EMPTY }, h.gate))).toBe(h.refusals.recheck);
    expect(h.events).toContain(`stop:${REG}`);
    expect(h.events.some(event => event.startsWith("spawn"))).toBe(false);
    expect(h.capacity()).toBe(false);
  });

  it("reports a stop whose cleanup is unconfirmed as failed, and never starts", async () => {
    const h = harness({ phase: "running", owned: true, worktreePath: MAIN, stopFails: true });
    expect(await h.effects.restart({ registrationId: REG, pin: EMPTY }, h.gate)).toMatchObject({ outcome: "failed", error: { code: "cleanup_unconfirmed" }, stopped: true, spawned: false });
    expect(h.events).not.toContain("recheck");
  });

  it("starts a stopped server on its selected worktree after probing the port, and refuses a claim pinned elsewhere", async () => {
    const h = harness();
    expect(await h.effects.restart({ registrationId: REG, pin: EMPTY }, h.gate)).toMatchObject({ outcome: "completed", stopped: false, spawned: true });
    expect(h.events).toContain("probe");
    const pinned = harness({ project: { selectedWorktreePath: OTHER } });
    expect(await refused(pinned.effects.restart({ registrationId: REG, pin: HELD }, pinned.gate))).toMatchObject({ reason: "claim_worktree_mismatch" });
  });
});

describe("runtime.stop and runtime.force_stop", () => {
  it("decides and compares the pin in the admitted section that signals the owned tree; the claim is never touched", async () => {
    const h = harness({ phase: "running", owned: true, worktreePath: MAIN });
    expect(await h.effects.stop({ registrationId: REG, pin: HELD }, h.gate)).toMatchObject({ action: "stop", outcome: "completed", stopped: true, claim: { claimId: "c1" }, slotVersion: 4 });
    expect(steps(h.events)).toEqual(["commit", "decide", "store-recheck", `stop:${REG}`]);
  });

  it("answers noop without committing or deciding when no owned process exists, and failed on an unconfirmed cleanup", async () => {
    const idle = harness();
    expect(await idle.effects.stop({ registrationId: REG, pin: EMPTY }, idle.gate)).toMatchObject({ outcome: "noop", stopped: false });
    expect(idle.events).toEqual([]);
    const forced = harness();
    expect(await forced.effects.forceStop({ registrationId: REG }, forced.gate)).toMatchObject({ outcome: "noop", stopped: false, spawned: false });
    expect(forced.events).toEqual([]);
    const failing = harness({ phase: "running", owned: true, stopFails: true });
    expect(await failing.effects.stop({ registrationId: REG, pin: EMPTY }, failing.gate)).toMatchObject({ outcome: "failed", error: { code: "cleanup_unconfirmed" } });
  });

  it("signals nothing when the commit point refuses, and commits before the stop of a server still starting", async () => {
    for (const action of ["stop", "force_stop"] as const) {
      const h = harness({ phase: "running", owned: true });
      h.refusals.commit = new OperationError("forbidden", "permission_denied");
      const run = action === "stop" ? h.effects.stop({ registrationId: REG, pin: EMPTY }, h.gate) : h.effects.forceStop({ registrationId: REG }, h.gate);
      expect(await refused(run), action).toBe(h.refusals.commit);
      expect(steps(h.events), action).toEqual(["commit"]);
    }
    const starting = harness({ phase: "starting", owned: false });
    expect(await starting.effects.stop({ registrationId: REG, pin: EMPTY }, starting.gate)).toMatchObject({ stopped: true });
    expect(steps(starting.events).slice(0, 2)).toEqual(["commit", "decide"]);
  });

  it("refuses a gate without a commit point before signalling anything", async () => {
    const h = harness({ phase: "running", owned: true });
    const gate = { ...h.gate, commit: undefined } as unknown as RuntimeEffectGate;
    expect(await refused(h.effects.stop({ registrationId: REG, pin: EMPTY }, gate))).toMatchObject({ category: "internal", reason: "commit_point_missing" });
    expect(h.events.some(event => event.startsWith("stop:"))).toBe(false);
  });

  it("signals nothing when the last decision refuses or the store disagrees", async () => {
    const h = harness({ phase: "running", owned: true });
    h.refusals.decideNow = new OperationError("claim_held", "claim_held_by_another_session");
    expect(await refused(h.effects.stop({ registrationId: REG, pin: EMPTY }, h.gate))).toBe(h.refusals.decideNow);
    const disagreeing = harness({ phase: "running", owned: true, recheck: false });
    expect(await refused(disagreeing.effects.stop({ registrationId: REG, pin: EMPTY }, disagreeing.gate))).toMatchObject({ reason: "claim_store_disagreed" });
    for (const events of [h.events, disagreeing.events]) expect(events.some(event => event.startsWith("stop:"))).toBe(false);
  });

  it("force stops with the last decision and no pin comparison", async () => {
    const h = harness({ phase: "running", owned: true });
    expect(await h.effects.forceStop({ registrationId: REG }, h.gate)).toMatchObject({ action: "force_stop", outcome: "completed", claim: null, slotVersion: 0 });
    expect(steps(h.events)).toEqual(["commit", "decide", `stop:${REG}`]);
    expect(h.rechecks).toEqual([]);
  });
});

describe("runtime.switch", () => {
  it("stops, decides, moves the selection and the holder's claim in one store write, reports it, then starts under the moved pin", async () => {
    const h = harness({ phase: "running", owned: true, worktreePath: MAIN });
    const result = await h.effects.switch({ registrationId: REG, worktreePath: OTHER, pin: HELD, actor: "account:alice" }, h.gate);
    expect(steps(h.events)).toEqual(["list", "capacity", "commit", "decide", "store-recheck", `stop:${REG}`, "recheck", "decide", `switch:${OTHER}`, "slot-switched",
      "decide", "store-recheck", "launch", "decide", "store-recheck", `spawn:${OTHER}`, "capacity-release"]);
    expect(h.switched).toEqual([{ slotVersion: 5, claim: { claimId: "c1", worktreePath: OTHER, version: 5 } }]);
    expect(h.rechecks.at(-1)).toMatchObject({ expectedVersion: 5, claimId: "c1", holder: HOLDER });
    expect(h.events.some(event => event.startsWith("select:"))).toBe(false);
    expect(result).toMatchObject({ action: "switch", outcome: "completed", claim: { claimId: "c1", worktreePath: OTHER, version: 5 }, slotVersion: 5 });
  });

  it("creates no claim on an empty slot and keeps its version", async () => {
    const h = harness({ switchAnswer: { outcome: "switched", version: 3, claim: null } });
    expect(await h.effects.switch({ registrationId: REG, worktreePath: OTHER, pin: EMPTY }, h.gate)).toMatchObject({ outcome: "completed", claim: null, slotVersion: 3, stopped: false });
    expect(h.switched).toEqual([{ slotVersion: 3, claim: null }]);
  });

  it("moves the claim without a slotSwitched report when the gate has none, and rethrows the report's refusal before any start", async () => {
    const plain = harness({ phase: "running", owned: true, worktreePath: MAIN });
    const gate: RuntimeEffectGate = { signal: undefined, commit: plain.gate.commit, recheck: plain.gate.recheck, decideNow: plain.gate.decideNow };
    expect(await plain.effects.switch({ registrationId: REG, worktreePath: OTHER, pin: HELD }, gate))
      .toMatchObject({ outcome: "completed", claim: { claimId: "c1", worktreePath: OTHER, version: 5 }, slotVersion: 5, spawned: true });
    const disagreed = new OperationError("internal", "claim_store_disagreed");
    const h = harness({ phase: "running", owned: true, worktreePath: MAIN });
    const refusing: RuntimeEffectGate = { ...h.gate, slotSwitched: () => { throw disagreed; } };
    expect(await refused(h.effects.switch({ registrationId: REG, worktreePath: OTHER, pin: HELD }, refusing))).toBe(disagreed);
    expect(h.events).toContain(`switch:${OTHER}`);
    expect(h.events.some(event => event.startsWith("spawn"))).toBe(false);
    expect(h.capacity()).toBe(false);
  });

  it("refuses an unavailable destination before the commit point, and never starts when the store's move disagrees", async () => {
    const h = harness();
    expect(await refused(h.effects.switch({ registrationId: REG, worktreePath: "/code/a/.worktrees/broken", pin: EMPTY }, h.gate))).toMatchObject({ reason: "worktree_unavailable" });
    expect(h.events).not.toContain("commit");
    for (const [answer, reason] of [[{ outcome: "changed" }, "claim_store_disagreed"], [{ outcome: "clock_reversal" }, "claim_clock_reversal"]] as const) {
      const moved = harness({ switchAnswer: answer });
      expect(await refused(moved.effects.switch({ registrationId: REG, worktreePath: OTHER, pin: EMPTY }, moved.gate))).toMatchObject({ category: "internal", reason });
      expect(moved.events.some(event => event.startsWith("spawn") || event === "slot-switched")).toBe(false);
    }
  });
});

describe("runtime evidence", () => {
  it("records each successful launch in the launch history with its actor, and nothing for a failed one", async () => {
    const h = harness();
    await h.effects.start({ registrationId: REG, worktreePath: MAIN, pin: EMPTY, actor: "account:alice" }, h.gate);
    expect(h.audits).toEqual([{ type: "worktree.launched", actor: "account:alice", details: { worktreePath: MAIN } }]);
    const switched = harness({ phase: "running", owned: true, worktreePath: MAIN });
    await switched.effects.switch({ registrationId: REG, worktreePath: OTHER, pin: HELD }, switched.gate);
    expect(switched.audits).toEqual([{ type: "worktree.launched", actor: "operations:runtime", details: { worktreePath: OTHER } }]);
    const failed = harness({ startFails: { code: "startup_timeout", owned: false } });
    await failed.effects.start({ registrationId: REG, worktreePath: MAIN, pin: EMPTY }, failed.gate);
    expect(failed.audits).toEqual([]);
  });

  it("audits a force stop that ran with its actor and outcome, not a noop, and never lets a failed audit change the outcome", async () => {
    const h = harness({ phase: "running", owned: true });
    await h.effects.forceStop({ registrationId: REG, actor: "account:maria" }, h.gate);
    expect(h.audits).toEqual([{ type: "runtime.force_stopped", actor: "account:maria", details: { outcome: "completed", errorCode: null } }]);
    const failing = harness({ phase: "running", owned: true, stopFails: true });
    await failing.effects.forceStop({ registrationId: REG, actor: "account:maria" }, failing.gate);
    expect(failing.audits).toEqual([{ type: "runtime.force_stopped", actor: "account:maria", details: { outcome: "failed", errorCode: "cleanup_unconfirmed" } }]);
    const idle = harness();
    await idle.effects.forceStop({ registrationId: REG, actor: "account:maria" }, idle.gate);
    expect(idle.audits).toEqual([]);
    const unaudited = harness({ phase: "running", owned: true, evidenceFails: true });
    expect(await unaudited.effects.forceStop({ registrationId: REG, actor: "account:maria" }, unaudited.gate)).toMatchObject({ outcome: "completed", stopped: true });
    const unrecorded = harness({ evidenceFails: true });
    expect(await unrecorded.effects.start({ registrationId: REG, worktreePath: MAIN, pin: EMPTY }, unrecorded.gate)).toMatchObject({ outcome: "completed", spawned: true });
  });
});

describe("runtime.metrics and the live claim", () => {
  it("samples every registration inside the caller's admitted phase, with a bounded history", async () => {
    const h = harness();
    // The metrics read runs inside the read's admitted phase; the fake store refuses anything else.
    expect(() => h.effects.metrics()).toThrow("outside admission");
    const rows = await h.admission.run(() => h.effects.metrics());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ registrationId: REG, resources: { status: "idle" } });
    expect(rows[0]!.resources.history).toHaveLength(120);
    expect(rows[0]!.resources.history[0]).toMatchObject({ sampledAt: "t30" });
  });

  it("samples the registration catalog's whole limit and refuses more instead of dropping the last ones", async () => {
    expect(RUNTIME_METRICS_ROW_LIMIT).toBe(5000);
    for (const count of [4097, RUNTIME_METRICS_ROW_LIMIT]) {
      const h = harness({ registrations: count });
      const rows = await h.admission.run(() => h.effects.metrics());
      expect(rows).toHaveLength(count);
      expect(rows.at(-1)).toMatchObject({ registrationId: `reg-${count - 1}` });
    }
    const over = harness({ registrations: RUNTIME_METRICS_ROW_LIMIT + 1 });
    expect(await refused(over.admission.run(() => over.effects.metrics()))).toMatchObject({ category: "internal", reason: "runtime_metrics_limit_exceeded" });
  });

  it("answers the slot's live claim as the pin source", () => {
    const h = harness();
    expect(h.effects.liveClaim(REG, 10)).toEqual({ claimId: "c1", worktreePath: MAIN, version: 4, holder: HOLDER });
    expect(h.effects.liveClaim(REG, 0)).toBeNull();
  });
});

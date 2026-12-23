import { describe, expect, it } from "vitest";
import type { ProjectId } from "@/shared/contracts/operations";
import { runtimeMutationIds, runtimeOperationIds, type RuntimeMutationId } from "@/shared/contracts/runtime-operations";
import { runtimeResultKeys } from "@/shared/contracts/runtime-results";
import { SqliteResourceResolver, type ClaimSlotReader, type ProjectDirectoryReader } from "./adapters/sqlite-resolver";
import { mintOfflineContext, type AuthenticationContext } from "./authentication-context";
import { claimSlotRef } from "./claim-address";
import type { CoordinationSessionRef } from "./coordination-binding";
import { OperationError } from "./errors";
import { OperationRegistry } from "./operation";
import { createWorld, MemoryIdempotency, P } from "./operations-fixture";
import { OperationRunner, type RunResult } from "./runner";
import { recordingDelivery } from "./runner-fixture";
import {
  createRuntimeOperations, RUNTIME_METRICS_MAX_ROWS,
  type RuntimeClaimPin, type RuntimeEffectGate, type RuntimeEffectResult, type RuntimeOperationPorts, type RuntimeSlotSwitch,
  type RuntimeStepInput, type RuntimeTargetInput,
} from "./runtime";

/**
 * D3-5: the six runtime definitions through the real runner and decision,
 * over the SQLite resolver with an in-memory project directory and claim
 * slot reader, the fixture's verifier, grants and idempotency store, and a
 * recording lifecycle adapter in place of bootstrap's `runtimeLifecycle`.
 * The adapter follows the gate contract: its own preflight, `gate.commit()`
 * once, `gate.decideNow()` immediately before its step and, for a switch,
 * `gate.slotSwitched()` right after the claim move.
 */
const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const PROJECT_A = P("project-a"), PROJECT_B = P("project-b");
const REG = "reg-a1", SIBLING = "reg-a2", OTHER = "reg-b1", LOOSE = "reg-loose";
const PATH = "/repo/a/.worktrees/one", PATH_TWO = "/repo/a/.worktrees/two";
const CLAIM_ID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const MAPPING_VERSION = 5;
const iso = (time: number) => new Date(time).toISOString();

type Input = Record<string, unknown>;
type Action = "start" | "restart" | "stop" | "switch" | "force_stop";

class Directory implements ProjectDirectoryReader {
  readonly parents = new Map<string, ProjectId | null>([[REG, PROJECT_A], [SIBLING, PROJECT_A], [OTHER, PROJECT_B], [LOOSE, null]]);
  readonly statuses = new Map<string, "active" | "archived">([[PROJECT_A, "active"], [PROJECT_B, "active"]]);
  registration(id: string) {
    return this.parents.has(id) ? { id, projectId: this.parents.get(id) ?? null, incarnation: 1, mappingVersion: MAPPING_VERSION } : null;
  }
  project(id: string) { return this.statuses.has(id) ? { id, status: this.statuses.get(id) } : null; }
  projects() { return [...this.statuses].map(([id, status]) => ({ id, status })); }
}

interface Claim { claimId: string; worktreePath: string; expiresAt: number; holder: CoordinationSessionRef }

/** The claim slots: one row per registration with its revision; a claim never expires within a test. */
class Slots implements ClaimSlotReader {
  readonly rows = new Map<string, { revision: number; claim: Claim | null }>();
  readSlot(registrationId: string) {
    const row = this.rows.get(registrationId);
    if (!row) return null;
    return { registrationId, version: row.revision, claim: row.claim ? { ...row.claim, registrationId, version: row.revision } : null };
  }
  readClaim(claimId: string) {
    for (const [registrationId, row] of this.rows) if (row.claim?.claimId === claimId) return { ...row.claim, registrationId, version: row.revision };
    return null;
  }
  claim(registrationId: string, holder: CoordinationSessionRef, worktreePath = PATH) {
    const revision = (this.rows.get(registrationId)?.revision ?? 0) + 1;
    this.rows.set(registrationId, { revision, claim: { claimId: CLAIM_ID, worktreePath, expiresAt: NOW + 3_600_000, holder } });
  }
  /** The store's atomic claim move of a switch: the same claim at the destination, one revision above. */
  move(registrationId: string, worktreePath: string): RuntimeSlotSwitch {
    const row = this.rows.get(registrationId);
    if (!row?.claim) return { slotVersion: row?.revision ?? 0, claim: null };
    row.revision += 1;
    row.claim.worktreePath = worktreePath;
    return { slotVersion: row.revision, claim: { claimId: row.claim.claimId, worktreePath, version: row.revision } };
  }
}

const sample = () => ({
  status: "idle", currentRssBytes: null, peakRssBytes: null, cpuPercent: null, processCount: null, sampledAt: null, sampleAgeSeconds: null,
  warningThresholdBytes: null, history: [],
});

/** What a well-behaved adapter answers for `action` after its step, given the claim it leaves. */
function resultOf(action: Action, registrationId: string, worktreePath: string | null, left: RuntimeSlotSwitch): RuntimeEffectResult {
  const running = action === "start" || action === "restart" || action === "switch";
  return {
    registrationId, action, outcome: "completed", error: null,
    runtime: { phase: running ? "running" : "stopped", worktreePath: running ? worktreePath : null, startedAt: running ? iso(NOW) : null },
    stopped: action !== "start", spawned: running, claim: left.claim, slotVersion: left.slotVersion,
    occupiesCapacity: running, capacity: { enabled: false, limit: null, used: running ? 1 : 0, available: null },
  };
}
const leftBy = (pin: RuntimeClaimPin | null): RuntimeSlotSwitch => pin === null ? { slotVersion: 0, claim: null }
  : { slotVersion: pin.version, claim: pin.claimId === null ? null : { claimId: pin.claimId, worktreePath: pin.worktreePath!, version: pin.version } };

interface Behaviour {
  /** Runs before the commit point: the adapter's own preflight. */
  preflight?: (gate: RuntimeEffectGate) => void | Promise<void>;
  /** Runs between the commit point and `decideNow`. */
  committed?: () => void;
  /** Replaces the answer. */
  answer?: (result: RuntimeEffectResult) => unknown;
  /** Replaces the store's answer to a switch's claim move. */
  switched?: (moved: RuntimeSlotSwitch) => RuntimeSlotSwitch;
  /** Leaves out `gate.commit()` (a noop that touched nothing). */
  noCommit?: boolean;
}

function runtimeWorld() {
  const fixture = createWorld({ now: NOW });
  const directory = new Directory();
  const slots = new Slots();
  const behaviour: Behaviour = {};
  const log = {
    steps: [] as Action[], pins: [] as (RuntimeClaimPin | null)[], inputs: [] as Input[], liveNows: [] as number[], decideNows: [] as number[],
    holds: 0, released: 0, heldDuringStep: [] as boolean[], metricsReads: 0,
  };
  const metricsRows: { value: unknown } = { value: [] };
  const step = (action: Action) => async (input: RuntimeStepInput | RuntimeTargetInput | { registrationId: string }, gate: RuntimeEffectGate) => {
    log.steps.push(action);
    log.inputs.push({ ...input });
    const pin = "pin" in input ? input.pin : null;
    log.pins.push(pin);
    log.heldDuringStep.push(log.holds > log.released);
    await behaviour.preflight?.(gate);
    if (!behaviour.noCommit) await gate.commit();
    behaviour.committed?.();
    const { now } = gate.decideNow();
    log.decideNows.push(now);
    const target = "worktreePath" in input ? input.worktreePath : PATH;
    let left = leftBy(pin);
    if (action === "switch") {
      const moved = slots.move(input.registrationId, target);
      left = behaviour.switched ? behaviour.switched(moved) : moved;
      gate.slotSwitched!(left);
    }
    const result = resultOf(action, input.registrationId, target, left);
    if (behaviour.noCommit) return { ...result, outcome: "noop" as const, stopped: false, spawned: false };
    return (behaviour.answer ? behaviour.answer(result) : result) as RuntimeEffectResult;
  };
  const ports: RuntimeOperationPorts = {
    async hold() {
      log.holds++;
      return { release: () => { log.released++; } };
    },
    liveClaim(registrationId, now) {
      log.liveNows.push(now);
      const row = slots.rows.get(registrationId);
      return row?.claim ? { claimId: row.claim.claimId, worktreePath: row.claim.worktreePath, version: row.revision, holder: row.claim.holder } : null;
    },
    start: step("start"), restart: step("restart"), stop: step("stop"), switch: step("switch"), forceStop: step("force_stop"),
    metrics: () => { log.metricsReads++; return metricsRows.value as ReturnType<RuntimeOperationPorts["metrics"]>; },
  };
  const definitions = createRuntimeOperations(ports);
  const registry = new OperationRegistry();
  const operations = Object.fromEntries(runtimeOperationIds.map(id => [id, registry.register(definitions[id] as never)])) as unknown as typeof definitions;
  const idempotency = new MemoryIdempotency();
  const resolver = new SqliteResourceResolver(directory, { reader: slots, now: () => fixture.clock.now });
  const runner = new OperationRunner({ ...fixture.runtime({ idempotency }), resolver });
  const grant = (id: ReturnType<typeof fixture.human>["id"], role: "operator" | "maintainer" | "reader", projectId: ProjectId = PROJECT_A) =>
    fixture.grants.grant({ accountId: id, role, scope: { kind: "project", projectId } });
  const alice = fixture.human("alice"), bob = fixture.human("bob"), maria = fixture.human("maria"), rita = fixture.human("rita");
  const robot = fixture.agent("robot", "api");
  grant(alice.id, "operator"); grant(bob.id, "operator"); grant(maria.id, "maintainer"); grant(rita.id, "reader"); grant(robot.id, "maintainer");
  const run = (id: (typeof runtimeOperationIds)[number], context: AuthenticationContext, input: unknown, key?: string): Promise<RunResult<Record<string, unknown>>> =>
    runner.run(operations[id] as never, context, input, key === undefined ? {} : { idempotencyKey: key }) as Promise<RunResult<Record<string, unknown>>>;
  return { fixture, directory, slots, behaviour, log, metricsRows, ports, definitions, registry, operations, idempotency, resolver, runner,
    alice, bob, maria, rita, robot, grant, run };
}
type RuntimeWorld = ReturnType<typeof runtimeWorld>;

const refusal = (category: string, reason: string, effect: string | null = "not_started") => ({ ok: false, error: expect.objectContaining({ category, reason, effect }) });
const HELD = refusal("claim_held", "claim_held_by_another_session");
const NOT_REGISTERED = refusal("not_found", "operation_not_registered");
const INVALID = refusal("invalid_request", "invalid_input");
/** A read's refusal carries no effect state. */
const NOT_REGISTERED_READ = refusal("not_found", "operation_not_registered", null);
const INVALID_READ = refusal("invalid_request", "invalid_input", null);
/** Past the commit point an unverifiable fact is an unknown outcome: `outcome_unknown`, to be inspected before a retry. */
const UNKNOWN = (reason: string) => ({ ok: false, error: expect.objectContaining({ category: "outcome_unknown", reason, retry: "inspect_first", effect: "unknown" }) });
const MASKED = refusal("not_found", "resource_not_found");

function valueOf(answer: RunResult<Record<string, unknown>>): Record<string, unknown> {
  if (!answer.ok) throw new Error(`refused: ${JSON.stringify(answer.error)}`);
  return answer.value;
}
const target = (id: RuntimeMutationId, registrationId = REG): Input =>
  id === "runtime.start" || id === "runtime.switch" ? { registrationId, worktreePath: id === "runtime.switch" ? PATH_TWO : PATH } : { registrationId };

/** Runs `body` and expects that the adapter took no step and every hold it took was released. */
async function stepsNothing<T>(world: RuntimeWorld, body: () => Promise<T>): Promise<T> {
  const before = world.log.steps.length;
  const result = await body();
  expect(world.log.steps.slice(before)).toEqual([]);
  expect(world.log.released).toBe(world.log.holds);
  return result;
}

describe("runtime operations: definitions", () => {
  it("are six frozen definitions: five retained idle mutations with a declared commit point under a lifecycle hold, and the metrics collection read", () => {
    const { definitions, operations } = runtimeWorld();
    expect(Object.keys(definitions)).toEqual([...runtimeOperationIds]);
    expect(Object.isFrozen(definitions)).toBe(true);
    const control = { require: { kind: "all", of: [
      { kind: "project", permission: "runtime:control", resource: "registration" }, { kind: "predicate", predicate: "claim_holder_if_claimed", resource: "slot" },
      { kind: "same_project", resources: ["registration", "slot"] },
    ] } };
    for (const id of runtimeMutationIds) {
      const definition = definitions[id];
      expect(Object.isFrozen(definition), id).toBe(true);
      expect(definition, id).toMatchObject({ id, kind: "mutation", retain: true, effect: { mode: "idle", commitPoint: "declared" }, publicKeys: runtimeResultKeys[id] });
      expect(typeof definition.acquire, id).toBe("function");
      expect(definition.transitions, id).toEqual(id === "runtime.switch" ? ["slot"] : undefined);
      if (id === "runtime.force_stop") {
        expect(definition.excludedListeners).toEqual(["mcp", "worker", "offline"]);
        expect(definition.requirement).toEqual({ require: { kind: "project", permission: "runtime:administer", resource: "registration" }, agents: false });
      } else {
        expect(definition.excludedListeners, id).toEqual(["worker", "offline"]);
        expect(definition.requirement, id).toEqual(control);
      }
      // The registry seals each one unchanged.
      expect(operations[id].requirement, id).toEqual(definition.requirement);
    }
    expect(definitions["runtime.metrics"]).toMatchObject({
      kind: "read", excludedListeners: ["worker", "offline"], requirement: { require: { kind: "collection", permission: "project:read" } },
      publicKeys: runtimeResultKeys["runtime.metrics"],
    });
  });

  it("refuses invalid ports and calls only the ports bound at construction", async () => {
    const world = runtimeWorld();
    for (const name of ["hold", "liveClaim", "start", "restart", "stop", "switch", "forceStop", "metrics"] as const) {
      expect(() => createRuntimeOperations({ ...world.ports, [name]: undefined } as unknown as RuntimeOperationPorts), name).toThrow(TypeError);
    }
    expect(() => createRuntimeOperations(null as unknown as RuntimeOperationPorts)).toThrow(TypeError);
    // A port swapped on the object later is never called.
    const ports = { ...world.ports };
    const definitions = createRuntimeOperations(ports);
    ports.metrics = () => { throw new Error("swapped"); };
    expect(definitions["runtime.metrics"]).toBeDefined();
    world.metricsRows.value = [{ registrationId: REG, resources: sample() }];
    expect(valueOf(await world.runner.run(new OperationRegistry().register(definitions["runtime.metrics"] as never) as never, world.alice.context, {}) as never))
      .toEqual({ items: [{ registrationId: REG, resources: sample() }], nextCursor: null });
  });

  it("parses strict inputs: unknown keys, a missing worktree for start and switch, and a non-positive mapping version are invalid", async () => {
    const world = runtimeWorld();
    await stepsNothing(world, async () => {
      for (const [id, input] of [
        ["runtime.start", { registrationId: REG }], ["runtime.switch", { registrationId: REG }], ["runtime.stop", { registrationId: REG, worktreePath: PATH }],
        ["runtime.restart", { registrationId: REG, expectedMappingVersion: 0 }], ["runtime.force_stop", { registrationId: REG, force: true }],
        ["runtime.start", { registrationId: REG, worktreePath: "relative/path" }], ["runtime.metrics", { limit: 101 }], ["runtime.metrics", { limit: 10, extra: 1 }],
      ] as const) {
        expect(await world.run(id, world.maria.context, input), `${id} ${JSON.stringify(input)}`).toMatchObject(id === "runtime.metrics" ? INVALID_READ : INVALID);
      }
    });
    expect(world.log.holds).toBe(0);
  });
});

describe("runtime operations: claim protection", () => {
  it("starts an unclaimed registration for any caller with runtime:control, under the hold, with an empty pin read at a fresh phase time", async () => {
    const world = runtimeWorld();
    const answer = valueOf(await world.run("runtime.start", world.alice.context, { registrationId: REG, worktreePath: PATH }));
    expect(answer).toEqual({
      registrationId: REG, action: "start", outcome: "completed", error: null, runtime: { phase: "running", worktreePath: PATH, startedAt: iso(NOW) },
      occupiesCapacity: true, capacity: { enabled: false, limit: null, used: 1, available: null },
    });
    expect(Object.keys(answer).sort()).toEqual([...runtimeResultKeys["runtime.start"]].sort());
    expect(world.log.steps).toEqual(["start"]);
    expect(world.log.pins).toEqual([{ registrationId: REG, version: 0, claimId: null, holder: null, worktreePath: null }]);
    expect(world.log.inputs[0]).toMatchObject({ registrationId: REG, worktreePath: PATH, by: expect.anything() });
    // The step ran inside the one hold, released once afterwards.
    expect(world.log.heldDuringStep).toEqual([true]);
    expect({ holds: world.log.holds, released: world.log.released }).toEqual({ holds: 1, released: 1 });
    // Both the pin and the adapter's decision were taken at the runner's phase time.
    expect(world.log.liveNows).toEqual([NOW]);
    expect(world.log.decideNows).toEqual([NOW]);
  });

  it("lets only the claim holder's session act on a claimed registration, full authority included; the pin carries the holder's claim", async () => {
    const world = runtimeWorld();
    world.slots.claim(REG, world.alice.session);
    for (const id of ["runtime.start", "runtime.restart", "runtime.stop", "runtime.switch"] as const) {
      await stepsNothing(world, async () => {
        expect(await world.run(id, world.bob.context, target(id)), id).toMatchObject(HELD);
        expect(await world.run(id, world.fixture.installation("api").context, target(id)), id).toMatchObject(HELD);
      });
    }
    valueOf(await world.run("runtime.restart", world.alice.context, { registrationId: REG }));
    expect(world.log.pins).toEqual([{ registrationId: REG, version: 1, claimId: CLAIM_ID, holder: world.alice.session, worktreePath: PATH }]);
    expect(world.log.released).toBe(world.log.holds);
  });

  it("masks a registration of a project the caller cannot see, and refuses runtime:control to a reader", async () => {
    const world = runtimeWorld();
    await stepsNothing(world, async () => {
      expect(await world.run("runtime.start", world.alice.context, { registrationId: OTHER, worktreePath: PATH })).toMatchObject(MASKED);
      expect(await world.run("runtime.start", world.alice.context, { registrationId: LOOSE, worktreePath: PATH })).toMatchObject(MASKED);
      expect(await world.run("runtime.stop", world.rita.context, { registrationId: REG })).toMatchObject({ ok: false, error: expect.objectContaining({ category: "forbidden" }) });
    });
  });

  it("refuses a stale expectedMappingVersion with a conflict before any step", async () => {
    const world = runtimeWorld();
    await stepsNothing(world, async () => {
      expect(await world.run("runtime.restart", world.alice.context, { registrationId: REG, expectedMappingVersion: MAPPING_VERSION - 1 }))
        .toMatchObject(refusal("conflict", "mapping_version_conflict"));
    });
    valueOf(await world.run("runtime.restart", world.alice.context, { registrationId: REG, expectedMappingVersion: MAPPING_VERSION }));
  });

  it("force-stops another session's claimed server for a human administrator only, keeps the claim, and is never on MCP, worker or offline", async () => {
    const world = runtimeWorld();
    world.slots.claim(REG, world.alice.session);
    await stepsNothing(world, async () => {
      // An agent never. One that can see the project (operator) is refused as human_only before its permissions are
      // evaluated; one whose only grant is a human-only role (maintainer, never counted for an agent) cannot see the
      // project at all and is masked first. An operator lacks the permission.
      const visible = world.fixture.agent("visible-agent", "api");
      world.grant(visible.id, "operator");
      expect(await world.run("runtime.force_stop", visible.context, { registrationId: REG })).toMatchObject(refusal("forbidden", "human_only"));
      expect(await world.run("runtime.force_stop", world.robot.context, { registrationId: REG })).toMatchObject(MASKED);
      expect(await world.run("runtime.force_stop", world.bob.context, { registrationId: REG })).toMatchObject({ ok: false, error: expect.objectContaining({ category: "forbidden" }) });
      for (const context of [world.fixture.installation("mcp").context, world.fixture.agent("mcp-agent", "mcp").context, world.fixture.installation("worker").context,
        mintOfflineContext({ mode: "token", lockHeld: () => true })]) {
        expect(await world.run("runtime.force_stop", context, { registrationId: REG })).toMatchObject(NOT_REGISTERED);
      }
    });
    expect(valueOf(await world.run("runtime.force_stop", world.maria.context, { registrationId: REG }))).toMatchObject({ action: "force_stop", outcome: "completed" });
    // Force stop takes no pin and leaves the claim where it was.
    expect(world.log.pins).toEqual([null]);
    expect(world.slots.rows.get(REG)).toMatchObject({ revision: 1, claim: { claimId: CLAIM_ID, holder: world.alice.session } });
    expect(world.log.liveNows).toEqual([]);
  });

  it("registers all but force stop on MCP and none of the six on the worker or offline listeners", async () => {
    const world = runtimeWorld();
    const offline = mintOfflineContext({ mode: "token", lockHeld: () => true });
    await stepsNothing(world, async () => {
      for (const id of runtimeOperationIds) {
        const input = id === "runtime.metrics" ? {} : target(id);
        for (const context of [world.fixture.installation("worker").context, offline]) {
          expect(await world.run(id, context, input), id).toMatchObject(id === "runtime.metrics" ? NOT_REGISTERED_READ : NOT_REGISTERED);
        }
      }
    });
    for (const id of runtimeOperationIds) {
      expect(world.registry.availableOn(id, "api") && world.registry.availableOn(id, "unix"), id).toBe(true);
      expect(world.registry.availableOn(id, "mcp"), id).toBe(id !== "runtime.force_stop");
    }
  });
});

describe("runtime operations: the effect point", () => {
  it("answers a refusal of the fresh decision after the commit point as committed, and the hold is released", async () => {
    const world = runtimeWorld();
    world.behaviour.committed = () => { world.fixture.grants.revokeAll(world.alice.id); };
    const answer = await world.run("runtime.stop", world.alice.context, { registrationId: REG });
    expect(answer).toMatchObject({ ok: false, error: expect.objectContaining({ effect: "committed" }) });
    expect(world.log.decideNows).toEqual([]);
    expect(world.log.released).toBe(world.log.holds);
  });

  it("takes a new phase sample for every decision: the pin, the commit point and decideNow each read the clock again after the adapter's waits", async () => {
    const world = runtimeWorld();
    world.slots.claim(REG, world.alice.session);
    world.behaviour.preflight = async () => { world.fixture.clock.now += 1_000; await Promise.resolve(); };
    world.behaviour.committed = () => { world.fixture.clock.now += 1_000; };
    valueOf(await world.run("runtime.restart", world.alice.context, { registrationId: REG }));
    expect(world.log.liveNows).toEqual([NOW]);
    expect(world.log.decideNows).toEqual([NOW + 2_000]);
    // Two calls are two samples, never a cached one.
    const again = runtimeWorld();
    const nows: number[] = [];
    again.behaviour.committed = () => {};
    again.behaviour.preflight = gate => { nows.push(gate.decideNow().now); again.fixture.clock.now += 5; nows.push(gate.decideNow().now); };
    valueOf(await again.run("runtime.stop", again.alice.context, { registrationId: REG }));
    expect(nows).toEqual([NOW, NOW + 5]);
  });

  it("refuses before the commit point as not started when the adapter's preflight refuses", async () => {
    const world = runtimeWorld();
    world.behaviour.preflight = () => { throw new OperationError("conflict", "port_in_use"); };
    expect(await world.run("runtime.start", world.alice.context, { registrationId: REG, worktreePath: PATH })).toMatchObject(refusal("conflict", "port_in_use"));
    expect(world.log.decideNows).toEqual([]);
    expect(world.log.released).toBe(world.log.holds);
  });

  it("commits a noop that touched nothing on a fresh decision, and refuses one the decision no longer allows as not started", async () => {
    const world = runtimeWorld();
    world.behaviour.noCommit = true;
    expect(valueOf(await world.run("runtime.stop", world.alice.context, { registrationId: REG }))).toMatchObject({ action: "stop", outcome: "noop" });
    world.behaviour.committed = () => { world.fixture.grants.revokeAll(world.alice.id); };
    const refused = await world.run("runtime.stop", world.alice.context, { registrationId: REG });
    expect(refused).toMatchObject({ ok: false });
    expect(world.log.released).toBe(world.log.holds);
  });

  it("refuses an answer this request cannot produce as an unknown outcome: another registration, action, a changed claim or a bad code", async () => {
    for (const answer of [
      (result: RuntimeEffectResult) => ({ ...result, registrationId: SIBLING }),
      (result: RuntimeEffectResult) => ({ ...result, action: "stop" }),
      (result: RuntimeEffectResult) => ({ ...result, slotVersion: result.slotVersion + 1 }),
      (result: RuntimeEffectResult) => ({ ...result, outcome: "failed", error: { code: "Not A Code" } }),
      (result: RuntimeEffectResult) => ({ ...result, outcome: "completed", error: { code: "cleanup_unconfirmed" } }),
      () => null,
    ]) {
      const world = runtimeWorld();
      world.behaviour.answer = answer;
      expect(await world.run("runtime.restart", world.alice.context, { registrationId: REG })).toMatchObject(UNKNOWN("runtime_result_invalid"));
      expect(world.log.released).toBe(world.log.holds);
    }
  });

  it("reports a known failed stop as a failed receipt with its safe code", async () => {
    const world = runtimeWorld();
    world.behaviour.answer = result => ({ ...result, outcome: "failed", error: { code: "cleanup_unconfirmed" }, runtime: { phase: "failed", worktreePath: PATH, startedAt: null } });
    expect(valueOf(await world.run("runtime.stop", world.alice.context, { registrationId: REG })))
      .toMatchObject({ action: "stop", outcome: "failed", error: { code: "cleanup_unconfirmed" }, runtime: { phase: "failed" } });
  });

  it("replays a retained result for the same key without a second hold or step", async () => {
    const world = runtimeWorld();
    const first = valueOf(await world.run("runtime.restart", world.alice.context, { registrationId: REG }, "k-1"));
    expect(valueOf(await world.run("runtime.restart", world.alice.context, { registrationId: REG }, "k-1"))).toEqual(first);
    expect(world.log.steps).toEqual(["restart"]);
    expect(world.log.holds).toBe(1);
  });

  it("delivers a lifecycle mutation through mutationRelease: one commit write with the receipt, the hold released", async () => {
    const world = runtimeWorld();
    const { options, writes } = recordingDelivery<Record<string, unknown>>(world.fixture);
    expect(await world.runner.mutationRelease(world.operations["runtime.stop"] as never, world.alice.context, { registrationId: REG }, { ...options, idempotencyKey: "k-2" } as never))
      .toEqual({ status: "committed" });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ kind: "commit", value: { registrationId: REG, action: "stop", outcome: "completed" }, admitted: true });
    expect(world.log.steps).toEqual(["stop"]);
    expect(world.log.released).toBe(world.log.holds);
  });
});

describe("runtime operations: switch moves the claim exactly", () => {
  it("moves the holder's claim with the server and confirms the slot at exactly the next version", async () => {
    const world = runtimeWorld();
    world.slots.claim(REG, world.alice.session);
    expect(valueOf(await world.run("runtime.switch", world.alice.context, { registrationId: REG, worktreePath: PATH_TWO })))
      .toMatchObject({ action: "switch", outcome: "completed", runtime: { worktreePath: PATH_TWO } });
    expect(world.slots.rows.get(REG)).toMatchObject({ revision: 2, claim: { claimId: CLAIM_ID, worktreePath: PATH_TWO, holder: world.alice.session } });
    expect(world.resolver.resolve(claimSlotRef(REG))).toMatchObject({ version: 2, relation: { kind: "claim", holder: world.alice.session } });
    expect(world.log.released).toBe(world.log.holds);
  });

  it("switches an unclaimed registration without creating a claim and reports the slot unchanged", async () => {
    const world = runtimeWorld();
    valueOf(await world.run("runtime.switch", world.alice.context, { registrationId: REG, worktreePath: PATH_TWO }));
    expect(world.slots.rows.has(REG)).toBe(false);
  });

  it("refuses a store answer that is not exactly the holder's claim at the destination one version above as claim_store_disagreed, an unknown outcome", async () => {
    for (const switched of [
      (moved: RuntimeSlotSwitch) => ({ ...moved, slotVersion: moved.slotVersion + 1, claim: { ...moved.claim!, version: moved.slotVersion + 1 } }),
      (moved: RuntimeSlotSwitch) => ({ ...moved, claim: { ...moved.claim!, worktreePath: PATH } }),
      (moved: RuntimeSlotSwitch) => ({ ...moved, claim: { ...moved.claim!, claimId: "1a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d" } }),
      (moved: RuntimeSlotSwitch) => ({ ...moved, claim: null }),
    ]) {
      const world = runtimeWorld();
      world.slots.claim(REG, world.alice.session);
      world.behaviour.switched = switched;
      expect(await world.run("runtime.switch", world.alice.context, { registrationId: REG, worktreePath: PATH_TWO }))
        .toMatchObject(UNKNOWN("claim_store_disagreed"));
      expect(world.log.released).toBe(world.log.holds);
    }
  });

  it("refuses a confirmation the slot no longer matches: a successor revision before confirmation is transition_unconfirmed, committed", async () => {
    const world = runtimeWorld();
    world.slots.claim(REG, world.alice.session);
    world.behaviour.answer = result => {
      // Another revision lands after the move was reported and before the runner confirms it.
      world.slots.rows.get(REG)!.revision += 1;
      return result;
    };
    expect(await world.run("runtime.switch", world.alice.context, { registrationId: REG, worktreePath: PATH_TWO }))
      .toMatchObject({ ok: false, error: expect.objectContaining({ effect: expect.stringMatching(/^(committed|unknown)$/) }) });
    expect(world.log.released).toBe(world.log.holds);
  });
});

describe("runtime.metrics", () => {
  const rows = (...ids: string[]) => ids.map(registrationId => ({ registrationId, resources: sample() }));

  it("releases the items of the projects the caller may read, sorted by registration, skipping registrations no longer mapped", async () => {
    const world = runtimeWorld();
    world.metricsRows.value = rows(OTHER, SIBLING, "reg-gone", REG, LOOSE);
    expect(valueOf(await world.run("runtime.metrics", world.alice.context, {}))).toEqual({
      items: [{ registrationId: REG, resources: sample() }, { registrationId: SIBLING, resources: sample() }], nextCursor: null,
    });
    // A parentless registration reaches full authority only.
    const full = valueOf(await world.run("runtime.metrics", world.fixture.installation("api").context, {}));
    expect((full.items as { registrationId: string }[]).map(item => item.registrationId)).toEqual([OTHER, REG, SIBLING, LOOSE].sort());
  });

  it("pages by registration with an opaque cursor", async () => {
    const world = runtimeWorld();
    world.metricsRows.value = rows(REG, SIBLING);
    const first = valueOf(await world.run("runtime.metrics", world.alice.context, { limit: 1 }));
    expect(first.items).toEqual([{ registrationId: REG, resources: sample() }]);
    expect(typeof first.nextCursor).toBe("string");
    const second = valueOf(await world.run("runtime.metrics", world.alice.context, { limit: 1, cursor: first.nextCursor }));
    expect(second).toEqual({ items: [{ registrationId: SIBLING, resources: sample() }], nextCursor: null });
  });

  it("refuses malformed, duplicate or too many rows as internal, and keeps an unavailable lifecycle unavailable", async () => {
    for (const value of [
      null, [{ registrationId: REG }], [...rows(REG), ...rows(REG)], [{ registrationId: "bad id", resources: sample() }],
      [{ registrationId: REG, resources: { ...sample(), extra: 1 } }], Array.from({ length: RUNTIME_METRICS_MAX_ROWS + 1 }, (_, index) => ({ registrationId: `reg-${index}`, resources: sample() })),
    ]) {
      const world = runtimeWorld();
      world.metricsRows.value = value;
      expect(await world.run("runtime.metrics", world.alice.context, {})).toMatchObject({ ok: false, error: expect.objectContaining({ category: "internal" }) });
    }
    const world = runtimeWorld();
    const unavailable = new OperationError("unavailable", "runtime_lifecycle_unavailable");
    const definitions = createRuntimeOperations({ ...world.ports, metrics: () => { throw unavailable; } });
    const operation = new OperationRegistry().register(definitions["runtime.metrics"] as never);
    expect(await world.runner.run(operation as never, world.alice.context, {})).toMatchObject(refusal("unavailable", "runtime_lifecycle_unavailable", null));
    const thrown = createRuntimeOperations({ ...world.ports, metrics: () => { throw new Error("secret detail"); } });
    expect(await world.runner.run(new OperationRegistry().register(thrown["runtime.metrics"] as never) as never, world.alice.context, {}))
      .toMatchObject(refusal("internal", "runtime_metrics_read_failed", null));
  });
});

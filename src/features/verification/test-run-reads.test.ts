import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { OperationError } from "@/features/operations/operation-client";
import { type ClaimedRegistrationStatus } from "@/features/projects/project-reads-client";
import type { RegistrationView } from "@/features/projects/registry-claims";
import { ownReservation } from "./own-reservation";
import { NO_TEST_ACTIVITY, TEST_WINDOW_MARGIN_MS, UNKNOWN_TEST_QUEUE, testsActiveIn, testWindowEnd } from "./test-activity";
import { activityInput, mergeActivity, mergeQueue, readTestActivity, readTestQueue, TEST_ACTIVITY_WINDOW_MS } from "./test-run-reads";

const mocked = vi.hoisted(() => ({
  calls: [] as Array<{ operation: string; input: Record<string, unknown>; options: Record<string, unknown> }>,
  answer: (async () => null) as (operation: string, input: Record<string, unknown>) => Promise<unknown>,
}));

vi.mock("@/features/projects/project-reads-client", async importOriginal => ({
  ...(await importOriginal<typeof import("@/features/projects/project-reads-client")>()),
  testRunOperation: (_credential: unknown, operation: string, input: Record<string, unknown>, options: Record<string, unknown>) => {
    mocked.calls.push({ operation, input, options });
    return mocked.answer(operation, input);
  },
}));

const tab = {} as TabCoordination;
const options = (extra: Partial<Parameters<typeof readTestActivity>[1]> = {}) => ({
  credential: { kind: "open" as const }, tab, signal: new AbortController().signal,
  now: Date.parse("2026-12-23T16:30:45.678Z"), fatal: () => false, ...extra,
});
const run = (runId: string, phase: string, worktreePath = "/w/a") => ({ runId, phase, worktreePath });
const page = (items: unknown[], extra: { nextCursor?: string | null; scanLimitReached?: boolean } = {}) => ({
  items: items.map(summary => ({ summary, detailAvailable: true })), nextCursor: extra.nextCursor ?? null,
  selection: { scanLimitReached: extra.scanLimitReached ?? false },
});

beforeEach(() => {
  mocked.calls.length = 0;
  mocked.answer = async () => page([]);
});

describe("activityInput", () => {
  it("reads the newest 50 runs of a 30-day window ending a minute past the next second, in the contract's canonical form", () => {
    const input = activityInput("r1", Date.parse("2026-12-23T16:30:45.678Z"));
    expect(input).toEqual({ registrationId: "r1", from: "2026-11-23T16:31:46.000Z", to: "2026-12-23T16:31:46.000Z", limit: 50 });
    expect(Date.parse(input.to) - Date.parse(input.from)).toBe(TEST_ACTIVITY_WINDOW_MS);
    expect(TEST_ACTIVITY_WINDOW_MS).toBeLessThanOrEqual(31 * 86_400_000);
  });

  it("covers a run the controller queued later in the same second, or a few seconds ahead of the browser's clock", () => {
    const now = Date.parse("2026-12-23T16:30:45.000Z");
    const to = Date.parse(activityInput("r1", now).to);
    for (const queuedAt of [now, now + 999, now + 5_000]) expect(queuedAt).toBeLessThanOrEqual(to);
    expect(testWindowEnd(now + 1)).toBe(now + 1_000 + TEST_WINDOW_MARGIN_MS);
  });
});

describe("readTestActivity", () => {
  it("reads one page per distinct registration, unbound by key, and keeps only the summaries", async () => {
    mocked.answer = async (_operation, input) => input.active ? page([]) : input.registrationId === "a"
      ? page([run("1", "running")], { nextCursor: "next" }) : page([run("2", "passed")], { scanLimitReached: input.registrationId === "c" });
    const read = await readTestActivity(["a", "b", "a", "c"], options());
    // One page each; only the two whose page did not cover the window are asked for their active runs.
    expect(mocked.calls.filter(call => !call.input.active).map(call => [call.operation, call.input.registrationId])).toEqual([
      ["test_run.history_list", "a"], ["test_run.history_list", "b"], ["test_run.history_list", "c"],
    ]);
    expect(mocked.calls.filter(call => call.input.active).map(call => call.input.registrationId).sort()).toEqual(["a", "c"]);
    for (const call of mocked.calls) {
      expect(call.options.tab).toBe(tab);
      expect(call.options).not.toHaveProperty("idempotencyKey");
    }
    expect(read.get("a")).toEqual({ ok: true, value: { runs: [run("1", "running")], failure: null, truncated: true } });
    expect(read.get("b")).toEqual({ ok: true, value: { runs: [run("2", "passed")], failure: null, truncated: false } });
    // A scan that stopped at its limit may have missed runs, like a next page.
    expect(read.get("c")).toMatchObject({ ok: true, value: { truncated: true } });
  });

  it("keeps a run that is still active behind a full page of newer ones, once and without finished runs", async () => {
    const newest = Array.from({ length: 50 }, (_, index) => run(`new-${index}`, index === 0 ? "running" : "passed"));
    mocked.answer = async (_operation, input) => input.active === true
      ? page([run("new-0", "running"), run("old-queued", "queued"), run("old-lost", "interrupted"), run("old-running", "running")])
      : page(newest, { nextCursor: "next" });
    const read = await readTestActivity(["a"], options());
    expect(read.get("a")).toEqual({ ok: true, value: { runs: [...newest, run("old-queued", "queued"), run("old-running", "running")], failure: null, truncated: true } });
    // The same window and bound; only the phase filter is added.
    expect(mocked.calls.map(call => call.input)).toEqual([mocked.calls[0]!.input, { ...mocked.calls[0]!.input, active: true }]);
  });

  it("reads every page of active runs and stops at its bound", async () => {
    const newest = Array.from({ length: 50 }, (_, index) => run(`new-${index}`, "queued"));
    const pages: Record<string, unknown> = {
      first: page(newest, { nextCursor: "p2" }),
      p2: page([], { nextCursor: "p3" }),
      p3: page([run("old-running", "running")]),
    };
    mocked.answer = async (_operation, input) => input.active === true
      ? pages[String(input.cursor ?? "first")] : page(newest, { nextCursor: "next" });
    const read = await readTestActivity(["a"], options());
    expect(read.get("a")).toEqual({ ok: true, value: { runs: [...newest, run("old-running", "running")], failure: null, truncated: true } });
    expect(mocked.calls.map(call => call.input.cursor)).toEqual([undefined, undefined, "p2", "p3"]);

    mocked.calls.length = 0;
    mocked.answer = async () => page([], { nextCursor: "again" });
    await readTestActivity(["a"], options());
    expect(mocked.calls).toHaveLength(5);
  });

  it("keeps a failure with its registration alone and rejects the refresh for a fatal one", async () => {
    mocked.answer = async (_operation, input) => {
      if (input.registrationId === "denied") throw new OperationError(403, "permission_denied");
      return page([]);
    };
    const read = await readTestActivity(["denied", "ok"], options());
    expect(read.get("denied")).toEqual({ ok: false, failure: "access" });
    expect(read.get("ok")).toMatchObject({ ok: true });

    const refused = new OperationError(401, "invalid_credential");
    mocked.answer = async () => { throw refused; };
    await expect(readTestActivity(["a"], options({ fatal: cause => cause === refused }))).rejects.toBe(refused);
  });

  it("reads the queue without a key", async () => {
    mocked.answer = async () => ({ limit: 2, shortRunSlot: false, running: 1, shortRunning: 0, queued: 0, available: 1, admissionAvailable: true });
    expect(await readTestQueue(options())).toEqual({ ok: true, value: { limit: 2, shortRunSlot: false, running: 1, shortRunning: 0, queued: 0, available: 1, admissionAvailable: true } });
    expect(mocked.calls).toEqual([expect.objectContaining({ operation: "test_queue.read", input: {} })]);
  });
});

describe("merging a refresh's reads", () => {
  const shown = { runs: [run("1", "queued")] as never, failure: null, truncated: false };

  it("replaces the runs on success, clears them on a refusal of access and keeps them beside another failure", () => {
    const fresh = { runs: [], failure: null, truncated: false };
    expect(mergeActivity(shown, { ok: true, value: fresh })).toBe(fresh);
    expect(mergeActivity(shown, { ok: false, failure: "access" })).toEqual({ runs: null, failure: "access", truncated: false });
    expect(mergeActivity(shown, { ok: false, failure: "busy" })).toEqual({ ...shown, failure: "busy" });
    expect(mergeActivity(shown, undefined)).toBe(shown);
  });

  it("treats the queue the same way", () => {
    const status = { limit: 1, shortRunSlot: false, running: 0, shortRunning: 0, queued: 0, available: 1, admissionAvailable: true };
    const known = mergeQueue(UNKNOWN_TEST_QUEUE, { ok: true, value: status });
    expect(known).toEqual({ status, failure: null });
    expect(mergeQueue(known, { ok: false, failure: "unavailable" })).toEqual({ status, failure: "unavailable" });
    expect(mergeQueue(known, { ok: false, failure: "access" })).toEqual({ status: null, failure: "access" });
    expect(mergeQueue(known, undefined)).toBe(known);
  });

  it("names a worktree busy only for its own queued or running runs", () => {
    expect(testsActiveIn(shown, "/w/a")).toBe(true);
    expect(testsActiveIn(shown, "/w/b")).toBe(false);
    expect(testsActiveIn({ ...shown, runs: [run("2", "passed")] as never }, "/w/a")).toBe(false);
    expect(testsActiveIn(NO_TEST_ACTIVITY, "/w/a")).toBe(false);
  });
});

describe("ownReservation", () => {
  const CLAIM = "0a1b2c3d-0000-4000-8000-000000000001";
  const view = (patch: Partial<RegistrationView>): RegistrationView => ({
    registrationId: "r1", relation: "none", mappingVersion: 1, claimWorktreePath: null, own: null, forceClaimId: null, holderKind: null, archived: false, ...patch,
  } as RegistrationView);
  const own = { claimId: CLAIM, worktreePath: "/w/a", expiresAt: "2026-12-23T17:00:00.000Z" };
  const noDetail = vi.fn(async () => null);

  it("presents nothing for an unclaimed registration or another session's claim, without reading the detail", async () => {
    expect(await ownReservation(undefined, "/w/a", noDetail)).toBeNull();
    expect(await ownReservation(view({ relation: "none" }), "/w/a", noDetail)).toBeNull();
    expect(await ownReservation(view({ relation: "other", claimWorktreePath: "/w/a" }), "/w/a", noDetail)).toBeNull();
    expect(noDetail).not.toHaveBeenCalled();
  });

  it("presents the own claim only when it pins the run's worktree", async () => {
    expect(await ownReservation(view({ relation: "own", own }), "/w/a", noDetail)).toBe(CLAIM);
    expect(await ownReservation(view({ relation: "own", own }), "/w/b", noDetail)).toBeNull();
  });

  it("reads the detail for an own claim the list did not name, and refuses to guess when it cannot", async () => {
    const detail = vi.fn(async () => ({ ownClaim: own }) as unknown as ClaimedRegistrationStatus);
    expect(await ownReservation(view({ relation: "own" }), "/w/a", detail)).toBe(CLAIM);
    expect(detail).toHaveBeenCalledTimes(1);
    await expect(ownReservation(view({ relation: "own" }), "/w/a", noDetail)).rejects.toThrow("own_claim_unknown");
  });
});

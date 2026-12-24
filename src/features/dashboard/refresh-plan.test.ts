import { describe, expect, it } from "vitest";

import { EVERYTHING_CHANGED } from "@/features/events/live-changes";
import { eventKinds, type EventKind } from "@/shared/contracts/event-operations";
import { covers, EVERYTHING, isIdle, mergePlan, NOTHING, ON_FOCUS, passing, planAfter, planFor, scopeSize, type RefreshPlan } from "./refresh-plan";

/** The reads a plan asks for, with the registrations of the ones that name some. */
const asked = (request: Partial<RefreshPlan>) => Object.fromEntries(Object.entries(mergePlan(NOTHING, request))
  .filter(([, value]) => value === "all" || value === true || (value instanceof Set && value.size > 0))
  .map(([key, value]) => [key, value instanceof Set ? [...value] : value]));
const change = (kinds: EventKind[], ...registrationIds: string[]) => asked(planFor({ kinds, registrationIds }));

describe("passing", () => {
  it("covers a busy or unavailable controller, never a refusal, a broken answer or a read not made", () => {
    expect((["busy", "unavailable", "access", "failed"] as const).filter(failure => passing({ ok: false, failure }))).toEqual(["busy", "unavailable"]);
    expect([passing({ ok: true }), passing(null), passing(undefined)]).toEqual([false, false, false]);
  });
});

describe("planFor", () => {
  it("reads only what an event names", () => {
    expect(change(["runtime"], "web")).toEqual({ details: ["web"], godotWeb: ["web"], capacity: true });
    expect(change(["logs"], "web")).toEqual({});
    expect(change(["tests"], "web")).toEqual({ runs: ["web"], queue: true });
    expect(change(["storage"], "web")).toEqual({ storage: ["web"] });
    expect(change(["controller"])).toEqual({ queue: true, capacity: true, mcp: true });
    expect(change(["reservation"], "web")).toEqual({ list: true, details: ["web"] });
    expect(change(["runtime", "storage"], "web", "api")).toEqual({ details: ["web", "api"], godotWeb: ["web", "api"], capacity: true, storage: ["web", "api"] });
    expect(change(["storage"])).toEqual({ storage: "all" });
  });

  it("scans Git only for a changed topology or metadata, and only the registrations named", () => {
    for (const kind of eventKinds) {
      const { worktrees, presets } = change([kind], "web");
      const scanned = kind === "topology" || kind === "metadata" ? ["web"] : undefined;
      expect([kind, worktrees, presets]).toEqual([kind, scanned, scanned]);
    }
    // A change of the registry names no registration: the list tells which ones came or went.
    expect(change(["topology"])).toEqual({ list: true, details: "all" });
    expect(asked(ON_FOCUS)).not.toHaveProperty("worktrees");
    expect(asked(ON_FOCUS)).not.toHaveProperty("presets");
  });

  it("reads every kind after changes that may have been missed", () => {
    const plan = mergePlan(NOTHING, planFor(EVERYTHING_CHANGED));
    expect({ ...plan, list: true }).toEqual(EVERYTHING);
  });
});

describe("planAfter", () => {
  it("reads what the session's own request changed, without a worktree scan", () => {
    expect(asked(planAfter("capacity.set", null))).toEqual({ capacity: true });
    expect(asked(planAfter("storage.cache_delete", "web"))).toEqual({ storage: ["web"] });
    expect(asked(planAfter("godot_web.rebuild", "web"))).toEqual({ godotWeb: ["web"] });
    expect(asked(planAfter("godot_web.configure", "web"))).toEqual({ details: ["web"], configuration: ["web"], presets: ["web"], godotWeb: ["web"] });
  });
});

describe("mergePlan", () => {
  it("joins scopes without changing either plan", () => {
    const first = mergePlan(NOTHING, { details: new Set(["a"]) });
    const both = mergePlan(first, { details: new Set(["b"]), queue: true });
    expect(asked(both)).toEqual({ details: ["a", "b"], queue: true });
    expect(asked(first)).toEqual({ details: ["a"] });
    expect(mergePlan(both, { details: "all" }).details).toBe("all");
    expect([isIdle(NOTHING), isIdle(first), covers("all", "x"), covers(first.details, "x"), scopeSize("all")]).toEqual([true, false, true, false, Infinity]);
  });
});

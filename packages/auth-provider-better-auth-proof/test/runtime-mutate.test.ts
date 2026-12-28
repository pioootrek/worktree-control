import { describe, expect, it } from "vitest";
import { REGISTRATION, runtimeFixture, SECRET, WORKTREE, type Reply } from "./runtime-operations-fixture";
import { gate } from "./strict-fixture";
import { UNKNOWN_API_PATH } from "../../../src/shared/contracts/unknown-api-path";

/** The retired legacy mutation routes (D3-4/D3-5), in the order a dashboard used them. */
const RETIRED_ROUTES = ["/api/runtime/mutate", `/api/projects/${REGISTRATION}/reservation`, `/api/projects/${REGISTRATION}/operation`, "/api/metrics"];

/** A refusal: an error body only, and nothing secret. */
function refused(reply: Reply) {
  expect(reply.status).not.toBe(200);
  expect(Object.keys(reply.body)).toEqual(["error"]);
  expect(JSON.stringify(reply.body)).not.toContain(SECRET);
}

describe("D3-4/D3-5: provider session claims and runtime on the mounted operations", () => {
  it("retires the legacy cookie mutation routes before any authority or effect", async () => {
    const f = await runtimeFixture();
    await f.startController();
    const [operator] = await f.humans(1);
    await f.grant(operator!.accountId);
    for (const route of RETIRED_ROUTES) {
      // With the session cookie: the fixed cookie refusal of a path the browser boundary does not own.
      expect(await operator!.call(route, { operation: "claim", projectId: REGISTRATION, worktreePath: WORKTREE, idempotencyKey: "legacy" }), route)
        .toMatchObject({ status: 401, body: { code: "invalid_credential" } });
      // Without any credential: the terminal not-found of an unknown path.
      expect(await operator!.call(route, {}, {}, false), route).toMatchObject({ status: 404, body: UNKNOWN_API_PATH });
    }
    expect(await f.slot()).toBeNull();
    expect(f.start).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
    expect(f.listTrees).not.toHaveBeenCalled();
  });

  it("acquires without starting, controls only as the holder's session, and releases", async () => {
    const f = await runtimeFixture();
    await f.startController();
    const [holder, other] = await f.humans(2);
    await f.grant(holder!.accountId); await f.grant(other!.accountId);
    // No coordination session: a claim needs one (D3-4 decision L5), and nothing is written.
    refused(await holder!.run("claim.acquire", { registrationId: REGISTRATION, worktreePath: WORKTREE, reason: SECRET }, "no-session"));
    expect(await f.slot()).toBeNull();

    await holder!.open(); await other!.open();
    const acquired = await holder!.run("claim.acquire", { registrationId: REGISTRATION, worktreePath: WORKTREE, reason: SECRET }, "acquire");
    expect(acquired).toMatchObject({ status: 200, body: { registrationId: REGISTRATION, worktreePath: WORKTREE, claimId: expect.any(String) } });
    expect(JSON.stringify(acquired.body)).not.toContain(SECRET);
    const claimId = acquired.body.claimId as string;
    // A claim is protection, never a start.
    expect(f.start).not.toHaveBeenCalled(); expect(f.phase()).toBe("stopped");
    expect(await f.slot()).toMatchObject({ claimId, worktreePath: WORKTREE });

    // Another human's session holds the same role and cannot act, claim or release while the claim lives.
    refused(await other!.run("runtime.start", { registrationId: REGISTRATION, worktreePath: WORKTREE }, "other-start"));
    refused(await other!.run("claim.acquire", { registrationId: REGISTRATION, worktreePath: WORKTREE }, "other-acquire"));
    refused(await other!.run("claim.release", { registrationId: REGISTRATION, claimId }, "other-release"));
    // The holder's cookie without its session is not the holder either.
    refused(await holder!.run("runtime.start", { registrationId: REGISTRATION, worktreePath: WORKTREE }, "unbound-start", ""));
    expect(f.start).not.toHaveBeenCalled();

    const started = await holder!.run("runtime.start", { registrationId: REGISTRATION, worktreePath: WORKTREE }, "start");
    expect(started).toMatchObject({ status: 200, body: { registrationId: REGISTRATION, action: "start", outcome: "completed", error: null, runtime: { phase: "running", worktreePath: WORKTREE } } });
    expect(f.start).toHaveBeenCalledOnce();
    refused(await other!.run("runtime.stop", { registrationId: REGISTRATION }, "other-stop"));
    expect(f.stop).not.toHaveBeenCalled();
    const stopped = await holder!.run("runtime.stop", { registrationId: REGISTRATION }, "stop");
    expect(stopped).toMatchObject({ status: 200, body: { registrationId: REGISTRATION, action: "stop", outcome: "completed" } });
    expect(f.stop).toHaveBeenCalledOnce();

    expect(await holder!.run("claim.release", { registrationId: REGISTRATION, claimId }, "release")).toMatchObject({ status: 200, body: { registrationId: REGISTRATION, claimId } });
    expect(await f.slot()).toBeNull();
    // Unclaimed again: the permission alone decides, for either session.
    expect(await other!.run("runtime.start", { registrationId: REGISTRATION, worktreePath: WORKTREE }, "unclaimed-start")).toMatchObject({ status: 200, body: { outcome: "completed" } });
    expect(f.start).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(f.seen)).not.toContain(SECRET);
  });

  it("denies a start whose authority was revoked during readiness, replays only with current rights, and spawns exactly once", async () => {
    const f = await runtimeFixture();
    await f.startController();
    const [operator] = await f.humans(1);
    await f.grant(operator!.accountId);
    await operator!.open();
    const spawned = gate(), ready = gate();
    f.hooks.readiness = async () => { spawned.open(); await ready.opened; };
    const input = { registrationId: REGISTRATION, worktreePath: WORKTREE };
    const pending = operator!.run("runtime.start", input, "start-once");
    await spawned.opened;
    expect(f.start).toHaveBeenCalledOnce();
    // Readiness holds no admission: the operator's revocation commits while the start waits.
    await f.revoke(operator!.accountId);
    ready.open();
    // Each phase re-runs the full decision: the release after readiness refuses the revoked session.
    refused(await pending);
    expect(f.phase()).toBe("running");
    // The same key without the rights: refused before any replay, and no second spawn.
    refused(await operator!.run("runtime.start", input, "start-once"));
    expect(f.start).toHaveBeenCalledOnce();
    // A regrant releases the retained receipt of the one completed spawn; nothing starts again.
    await f.grant(operator!.accountId);
    expect(await operator!.run("runtime.start", input, "start-once")).toMatchObject({ status: 200, body: { action: "start", outcome: "completed", runtime: { phase: "running" } } });
    expect(f.start).toHaveBeenCalledOnce();
    expect(JSON.stringify(f.seen)).not.toContain(SECRET);
  });
});

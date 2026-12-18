import { describe, expect, it } from "vitest";
import type { AuthenticationContext } from "./authentication-context";
import { fakeStart, input, key, setup, type StartOperation } from "./runner-fixture";

/**
 * The account-mode gate (OPEN-19) of the shared runner: an operation with
 * `requiresAccounts` answers `unavailable`/`accounts_not_enabled` outside
 * better-auth mode, on the live authority of the phase, before any record
 * lookup, reservation, resolution or effect. Planning refusals keep their
 * precedence, and a forged context stays `unauthenticated`.
 */
const NOT_ENABLED = { ok: false, error: { category: "unavailable", status: 503, reason: "accounts_not_enabled", retry: "none", effect: "not_started" } };

function gated() {
  const state = setup();
  const { operation, log } = fakeStart(state.world);
  const accounts: StartOperation = { ...operation, requiresAccounts: true };
  return { ...state, operation, accounts, log };
}

describe("runner: account-mode gate", () => {
  it("refuses the installation in token mode before any record lookup or effect; the same operation without the flag runs", async () => {
    const { world, runner, idempotency, operation, accounts, log } = gated();
    const installation = world.installation("api").context;
    expect(await runner.run(accounts, installation, input)).toEqual(NOT_ENABLED);
    expect(await runner.run(accounts, installation, input, key("k-1"))).toEqual(NOT_ENABLED);
    expect(idempotency.calls).toEqual([]);
    expect(log.effects).toEqual([]);
    expect(await runner.run(operation, installation, input, key("k-2"))).toMatchObject({ ok: true });
    expect(log.effects).toHaveLength(1);
  });

  it("lets the operator and accounts through in better-auth mode", async () => {
    const { world, runner, accounts, log } = gated();
    expect(await runner.run(accounts, world.operator(), input, key("k-op"))).toMatchObject({ ok: true });
    expect(await runner.run(accounts, world.human("alice-2").context, input)).toMatchObject({ ok: false, error: { category: "not_found" } });
    expect(log.effects).toHaveLength(1);
  });

  it("keeps planning refusals first and a forged context unauthenticated", async () => {
    const { world, runner, idempotency, accounts, log } = gated();
    const installation = world.installation("api").context;
    expect(await runner.run(accounts, installation, input, key("not a key"))).toMatchObject({ ok: false, error: { category: "invalid_request", reason: "invalid_idempotency_key" } });
    const forged = { ...installation } as AuthenticationContext;
    expect(await runner.run(accounts, forged, input, key("k-1"))).toMatchObject({ ok: false, error: { category: "unauthenticated" } });
    expect(idempotency.calls).toEqual([]);
    expect(log.effects).toEqual([]);
  });

  it("answers the same in every release path", async () => {
    const { world, runner, accounts } = gated();
    const installation = world.installation("api").context;
    const writes: unknown[] = [];
    const released = await runner.mutationRelease(accounts, installation, input, {
      eligible: () => true, connected: () => true, deadline: Number.MAX_SAFE_INTEGER, idempotencyKey: "k-r",
      commit(value) { writes.push(["commit", value]); }, refuse(error) { writes.push(["refuse", error]); },
    });
    expect(released).toEqual({ status: "committed" });
    expect(writes).toEqual([["refuse", NOT_ENABLED.error]]);
  });
});

import { describe, expect, it } from "vitest";
import type { AuthenticationContext } from "./authentication-context";
import { admittedWrite, fakeStart, input, key, recordingDelivery, setup, type StartOperation, type WriteOperation } from "./runner-fixture";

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

  it("answers the same through mutationRelease, writing the refusal inside admission with nothing reserved or run", async () => {
    const { world, runner, idempotency } = gated();
    const { operation, counts } = admittedWrite(world);
    const accounts: WriteOperation = { ...operation, requiresAccounts: true };
    const installation = world.installation("api").context;
    const { options, writes } = recordingDelivery<{ value: number }>(world, { idempotencyKey: "k-r" });
    expect(await runner.mutationRelease(accounts, installation, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([{ kind: "refuse", value: NOT_ENABLED.error, admitted: true, admission: expect.any(Number) }]);
    expect(idempotency.calls).toEqual([]);
    expect(counts.runs).toBe(0);
    // Control: the same write without the flag runs for the installation.
    const control = recordingDelivery<{ value: number }>(world, { idempotencyKey: "k-c" });
    expect(await runner.mutationRelease(operation, installation, { n: 2 }, control.options)).toEqual({ status: "committed" });
    expect(control.writes).toEqual([expect.objectContaining({ kind: "commit", value: { value: 2 } })]);
    expect(counts.runs).toBe(1);
  });
});

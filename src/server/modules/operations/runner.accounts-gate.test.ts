import { describe, expect, it } from "vitest";
import type { AuthenticationContext } from "./authentication-context";
import { OperationError } from "./errors";
import type { ReadOperation } from "./operation";
import { presented } from "./operations-fixture";
import { installation as installationPermission } from "./requirements";
import { OperationRunner, type ReadReleaseOptions } from "./runner";
import { admittedWrite, answer, fakeStart, input, key, recordingDelivery, setup, type StartOperation, type WriteOperation } from "./runner-fixture";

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

/**
 * The buffered refusal of an account read (`readRelease` with a refusal
 * delivery, as MCP stages it): which refusal is staged, and that a staged
 * refusal is committed only while the request's release policy and its
 * credential still hold. Before D3-1a review an input refusal was reproduced
 * through the mode gate (MCP answered accounts_not_enabled where HTTP
 * answered invalid_account_id), and the mode gate ran before the release
 * policy, so an identical accounts_not_enabled was committed after the caller
 * left, became ineligible or ran out of time while it was staged.
 */
describe("runner: account-mode gate and staged refusals", () => {
  type AccountReference = { accountId: string };
  type AccountRead = ReadOperation<AccountReference, AccountReference, AccountReference>;
  const NOT_ENABLED_READ = answer("unavailable", 503, "accounts_not_enabled", "none", null);
  const INVALID_ID = answer("invalid_request", 400, "invalid_account_id", "none", null);
  const CANCELLED = answer("unavailable", 503, "request_cancelled", "retry", null);
  const NOT_ELIGIBLE = answer("unavailable", 503, "release_not_eligible", "none", null);
  const TIMED_OUT = answer("unavailable", 503, "release_timed_out", "retry", null);

  function staging() {
    const { world } = setup();
    const lookups = { grants: 0, parse: 0, read: 0 };
    const operation: AccountRead = {
      id: "fixture.account_read", kind: "read", requiresAccounts: true,
      requirement: { require: installationPermission("accounts:manage"), agents: false },
      parse: raw => {
        lookups.parse++;
        const accountId = (raw as { accountId?: unknown } | null)?.accountId;
        if (typeof accountId !== "string" || accountId === "") throw new OperationError("invalid_request", "invalid_account_id");
        return { accountId };
      },
      resources: () => ({}),
      read: value => { lookups.read++; return { accountId: value.accountId }; },
      project: value => value, publicKeys: ["accountId"],
    };
    const runner = new OperationRunner({ ...world.runtime(), grants: () => { lookups.grants++; return world.grants; } });
    const policy = { eligible: true, connected: true };
    /** One buffered read; `during` runs while the refusal is staged, outside admission. */
    const release = (context: AuthenticationContext, raw: unknown, during: () => void = () => undefined, extra: Partial<ReadReleaseOptions<AccountReference>> = {}) => {
      const log = { staged: [] as unknown[], committed: [] as unknown[], success: [] as unknown[], admittedCommit: [] as boolean[] };
      const options: ReadReleaseOptions<AccountReference> = {
        eligible: () => policy.eligible, connected: () => policy.connected, deadline: world.clock.now + 1_000,
        commit: value => { log.success.push(value); },
        refusal: {
          async stage(error) { log.staged.push(error); during(); },
          commit(error) { log.admittedCommit.push(world.admission.admitted); log.committed.push(error); },
        },
        ...extra,
      };
      return { log, result: runner.readRelease(operation, context, raw, options) };
    };
    const tokenOperator = () => world.boundary("token", "unix").mint(presented());
    return { world, runner, operation, lookups, policy, release, tokenOperator };
  }

  it("stages and commits an input refusal ahead of the mode gate, as HTTP answers it, with no grant read or lookup", async () => {
    const f = staging();
    for (const context of [f.world.installation("mcp").context, f.tokenOperator()]) {
      for (const raw of [{ accountId: "" }, {}, null]) {
        const { log, result } = f.release(context, raw);
        expect(await result, JSON.stringify(raw)).toEqual({ status: "committed" });
        expect(log).toEqual({ staged: [INVALID_ID], committed: [INVALID_ID], success: [], admittedCommit: [true] });
      }
      // The same input through the unbuffered path (HTTP): the identical answer.
      expect(await f.runner.run(f.operation, context, { accountId: "" })).toEqual({ ok: false, error: INVALID_ID });
    }
    // Control: a valid request in token mode stages and commits the mode gate's answer.
    const valid = f.release(f.world.installation("mcp").context, { accountId: "someone" });
    expect(await valid.result).toEqual({ status: "committed" });
    expect(valid.log.committed).toEqual([NOT_ENABLED_READ]);
    expect(f.lookups).toMatchObject({ grants: 0, read: 0 });
  });

  it("better-auth control: the operator's valid read is released, an invalid one is the same input refusal", async () => {
    const f = staging();
    const ok = f.release(f.world.operator(), { accountId: "someone" });
    expect(await ok.result).toEqual({ status: "committed" });
    expect(ok.log).toMatchObject({ staged: [], committed: [], success: [{ accountId: "someone" }] });
    const invalid = f.release(f.world.operator(), { accountId: "" });
    expect(await invalid.result).toEqual({ status: "committed" });
    expect(invalid.log.committed).toEqual([INVALID_ID]);
    expect(f.lookups.read).toBe(1);
  });

  describe.each([
    ["valid", { accountId: "someone" }, NOT_ENABLED_READ],
    ["invalid", { accountId: "" }, INVALID_ID],
  ] as const)("a %s request whose refusal is staged", (_name, raw, staged) => {
    it.each<[string, (f: ReturnType<typeof staging>, credential: string, abort: AbortController) => void, unknown]>([
      ["the caller disconnects", f => { f.policy.connected = false; }, CANCELLED],
      ["the release becomes ineligible (stop or maintenance)", f => { f.policy.eligible = false; }, NOT_ELIGIBLE],
      ["the deadline passes", f => { f.world.clock.now += 1_000; }, TIMED_OUT],
      ["the credential is revoked", (f, credential) => { f.world.verifier.revoke("installation_token", credential); }, expect.objectContaining({ category: "unauthenticated" })],
      ["the request is aborted", (_f, _credential, abort) => { abort.abort(); }, CANCELLED],
    ])("commits nothing when %s while it is staged", async (_change, change, fresh) => {
      const f = staging();
      const caller = f.world.installation("mcp"), abort = new AbortController();
      const { log, result } = f.release(caller.context, raw, () => change(f, caller.credentialId, abort), { signal: abort.signal });
      expect(await result).toEqual({ status: "refused", error: fresh });
      expect(log.staged).toEqual([staged]);
      expect(log.committed).toEqual([]);
      expect(log.success).toEqual([]);
      expect(f.lookups).toMatchObject({ grants: 0, read: 0 });
    });
  });

  it("applies the policy after an identical refusal raised before it: a revoked credential is not committed to a caller who left", async () => {
    const f = staging();
    const caller = f.world.installation("mcp");
    f.world.verifier.revoke("installation_token", caller.credentialId);
    // Control: nothing changes while staging, so the same refusal is committed.
    const control = f.release(caller.context, { accountId: "someone" });
    expect(await control.result).toEqual({ status: "committed" });
    expect(control.log.committed).toEqual([expect.objectContaining({ category: "unauthenticated" })]);
    for (const [change, error] of [
      [() => { f.policy.connected = false; }, CANCELLED], [() => { f.policy.eligible = false; }, NOT_ELIGIBLE], [() => { f.world.clock.now += 1_000; }, TIMED_OUT],
    ] as const) {
      f.policy.connected = true; f.policy.eligible = true;
      const { log, result } = f.release(caller.context, { accountId: "someone" }, change);
      expect(await result).toEqual({ status: "refused", error });
      expect(log.staged).toEqual([expect.objectContaining({ category: "unauthenticated" })]);
      expect(log.committed).toEqual([]);
    }
    expect(f.lookups).toMatchObject({ grants: 0, read: 0 });
  });

  it("answers a request already out of policy with the policy, never the mode gate, and commits nothing", async () => {
    const f = staging();
    const context = f.world.installation("mcp").context;
    for (const [setPolicy, error] of [[() => { f.policy.connected = false; }, CANCELLED], [() => { f.policy.eligible = false; }, NOT_ELIGIBLE]] as const) {
      f.policy.connected = true; f.policy.eligible = true; setPolicy();
      for (const raw of [{ accountId: "someone" }, { accountId: "" }]) {
        const { log, result } = f.release(context, raw);
        expect(await result, JSON.stringify(raw)).toEqual({ status: "refused", error });
        // A valid request meets the policy in its first phase, before the mode gate: nothing is staged. An input
        // refusal is found before any phase, so it is staged, and its reproduction meets the policy.
        expect(log.staged, JSON.stringify(raw)).toEqual(raw.accountId === "" ? [INVALID_ID] : []);
        expect(log.committed).toEqual([]);
        expect(log.success).toEqual([]);
      }
    }
    // mutationRelease: the same precedence, and nothing is written, reserved or run.
    const { world, runner, idempotency } = gated();
    const { operation, counts } = admittedWrite(world);
    const accounts: WriteOperation = { ...operation, requiresAccounts: true };
    const installation = world.installation("api").context;
    for (const raw of [{ n: 1 }, { n: "x" }]) {
      const { options, writes } = recordingDelivery<{ value: number }>(world, { idempotencyKey: "k-p", connected: () => false });
      expect(await runner.mutationRelease(accounts, installation, raw, options), JSON.stringify(raw)).toEqual({ status: "refused", error: { ...CANCELLED, effect: "not_started" } });
      expect(writes).toEqual([]);
    }
    expect(idempotency.calls).toEqual([]);
    expect(counts.runs).toBe(0);
  });
});

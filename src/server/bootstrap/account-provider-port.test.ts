// test-tier: heavy (durable SQLite stores)
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileProviderConfiguration } from "@/server/authentication-provider-configuration";
import { SecurityFenceError } from "@/server/infrastructure/sqlite/security-fence";
import { resolveAppPaths } from "@/server/paths";
import { SqliteStateStore } from "@/server/sqlite-store";
import {
  AuthenticationProviderError, AuthenticationService, ProviderAdminError,
  type AuthenticationProviderRuntime, type LocalAdministrationHooks,
} from "@/server/modules/authentication";
import { OperationError, publicError, type AccountProviderHooks } from "@/server/modules/operations";
import { accountId } from "@/shared/contracts/operations";
import { accountProviderFailure, createControllerAuthentication } from "./authentication-provider-lifetime";
import { humanAccounts } from "../../../tests/support/stored-state";

/**
 * D3-1d: the provider administration's `accountProviderPort()`. The provider
 * runtime is a fake that records what the port hands it; the store,
 * admission, configuration, lifetime and drain are production. The hooked
 * runtime itself (borrow, statements, audit) is covered by the provider suites,
 * the operations over this port by the operations suites.
 */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

const REVISION = "0123456789abcdef0123456789abcdef";
const PASSWORD = "Correct horse battery 1";
const gate = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
const reasonOf = async (pending: Promise<unknown>): Promise<string> => {
  try { await pending; return "ok"; } catch (error) {
    return error instanceof OperationError ? `${error.category}:${error.reason}` : `untyped:${String(error)}`;
  }
};

const cause = Object.assign(new Error("failed at /private/state/control.sqlite"), { code: "SQLITE_IOERR" });
const storageFault = (code: string) => Object.assign(new Error("failed at /private/state/control.sqlite"), { code });
/** Faults that offer no retry, whatever the caller's signal says. */
const KEPT: ReadonlyArray<readonly [string, Error]> = [
  ["an unknown COMMIT", new SecurityFenceError("security_fence_pending", undefined, { phase: "commit", reason: "commit_unknown", commit: "unknown" }, cause)],
  ["a COMMIT only the diagnostic proves", new SecurityFenceError("security_fence_pending", undefined, { phase: "confirm", reason: "unreadable", commit: "committed" }, cause)],
  ["a fence that needs its recovery", new SecurityFenceError("security_fence_recovery_required")],
  ["a damaged file", storageFault("SQLITE_CORRUPT")],
  ["a file that may not be written", storageFault("SQLITE_READONLY")],
];
const UNAVAILABLE = { category: "unavailable", status: 503, reason: "database_unavailable", retry: "none", effect: null };
const CANCELLED = { category: "unavailable", reason: "request_cancelled", retry: "retry" };

interface Call { method: "provisionLocal" | "recoverLocal"; input: Record<string, unknown>; hooks: LocalAdministrationHooks }

async function fixture(options: { configure?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "account-provider-port-")), paths = resolveAppPaths(join(root, "data"));
  const store = new SqliteStateStore(paths.databasePath, undefined, { admission: "strict" });
  const authentication = await store.admission.run(() => {
    store.saveAuthenticationPolicy({ ...store.getAuthenticationPolicy(), mode: "better-auth" }, "fixture", "fixture");
    humanAccounts(store).createHumanPrincipal({ id: "ada", kind: "human", status: "active" }, "fixture");
    humanAccounts(store).createHumanPrincipal({ id: "hana", kind: "human", status: "active" }, "fixture");
    store.savePrincipal({ id: "bot", kind: "agent", status: "active" }, "fixture");
    return new AuthenticationService(store);
  });
  let maintenance = false;
  const calls: Call[] = [];
  const behaviour: { error?: unknown; hold?: Promise<void> } = {};
  const change = (method: Call["method"]) => vi.fn(async (input: Record<string, unknown>, hooks: LocalAdministrationHooks) => {
    calls.push({ method, input: { ...input }, hooks });
    if (behaviour.hold) await behaviour.hold;
    hooks.commit();
    hooks.recheck();
    if (behaviour.error !== undefined) throw behaviour.error;
    return method === "provisionLocal" ? { subject: "subject-1" } : undefined;
  });
  const runtime = {
    disposed: false, issuanceBounded: true, isSessionAuthorityEligible: () => true,
    provisionLocal: change("provisionLocal"), recoverLocal: change("recoverLocal"), dispose: vi.fn(async () => {}),
  } as unknown as AuthenticationProviderRuntime;
  const loadProvider = vi.fn(async () => runtime);
  const admin = createControllerAuthentication({ store, dataDirectory: paths.dataDirectory, authentication, actor: "local-admin",
    maintenance: () => maintenance, loadProvider, holdLifetime: () => () => {} });
  const configuration = new FileProviderConfiguration(join(paths.dataDirectory, "authentication-provider.json"));
  const entry = join(root, "provider.mjs"); writeFileSync(entry, "export {};\n", { mode: 0o600 });
  if (options.configure !== false) configuration.configure({ module: entry, origin: "https://fixture.example", signingSecret: { kind: "generate" } }, false);
  cleanups.push(async () => { await admin.dispose(); await store.closeAfterDrain(); rmSync(root, { recursive: true, force: true }); });
  const hooks = (over: Partial<AccountProviderHooks> = {}) => {
    const log: string[] = [];
    const value: AccountProviderHooks = { author: { principalId: "ada", authenticationMethod: "provider_session" }, revision: REVISION,
      commit() { log.push("commit"); }, recheck() { log.push("recheck"); }, ...over };
    return { log, hooks: value };
  };
  const enroll = (target = "hana", value: AccountProviderHooks = hooks().hooks) =>
    admin.accountProviderPort().enroll({ accountId: accountId(target), email: "hana@example.org", name: "Hana", password: PASSWORD }, value);
  const recover = (target = "hana", value: AccountProviderHooks = hooks().hooks, factors?: "preserve" | "reset") =>
    admin.accountProviderPort().recover({ accountId: accountId(target), newPassword: PASSWORD, ...(factors ? { factors } : {}) }, value);
  return { store, admin, runtime, loadProvider, calls, behaviour, hooks, enroll, recover, setMaintenance: (value: boolean) => { maintenance = value; } };
}

describe("browser authentication after the runtime cutover", () => {
  it("terminally refuses the retired mutation route with a provider cookie", async () => {
    const { admin } = await fixture();
    const browser = await admin.prepareBrowserAuthentication({ origin: "https://fixture.example" });
    const socket = new Socket();
    try {
      const request = new IncomingMessage(socket);
      request.method = "POST";
      request.url = "/api/runtime/mutate";
      request.headers = { host: "fixture.example", origin: "https://fixture.example", cookie: "__Secure-wtc.session=fixture" };
      const response = new ServerResponse(request);
      const end = vi.spyOn(response, "end");
      expect(await browser.handle(request, response)).toBe(true);
      expect(response.statusCode).toBe(401);
      expect(end).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ code: "invalid_credential" }));
    } finally { socket.destroy(); }
  });
});

describe("account provider port (D3-1d)", () => {
  it("is one stable port that hands the pinned lifetime's runtime the trusted author as actor and the hooked decision points", async () => {
    const f = await fixture();
    expect(f.admin.accountProviderPort()).toBe(f.admin.accountProviderPort());
    expect(Object.isFrozen(f.admin.accountProviderPort())).toBe(true);
    const first = f.hooks();
    await expect(f.enroll("hana", first.hooks)).resolves.toBeUndefined();
    expect(f.loadProvider).toHaveBeenCalledTimes(1);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ method: "provisionLocal",
      input: { principalId: "hana", email: "hana@example.org", name: "Hana", password: PASSWORD, actor: "ada" } });
    expect(Object.keys(f.calls[0].input).sort()).toEqual(["actor", "email", "name", "password", "principalId"]);
    const local = f.calls[0].hooks;
    expect(Object.isFrozen(local)).toBe(true);
    expect(Object.keys(local).sort()).toEqual(["authenticationMethod", "commit", "recheck", "revision"]);
    expect(local).toMatchObject({ revision: REVISION, authenticationMethod: "provider_session" });
    // The runtime's decision points are the operation's own hooks, in its order.
    expect(first.log).toEqual(["commit", "recheck"]);

    // The same lifetime: no second load. The caller's signal and an explicit factor reset reach the runtime.
    const signal = new AbortController().signal, second = f.hooks({ signal });
    await expect(f.recover("hana", second.hooks, "reset")).resolves.toBeUndefined();
    expect(f.loadProvider).toHaveBeenCalledTimes(1);
    expect(f.calls[1]).toMatchObject({ method: "recoverLocal", input: { principalId: "hana", newPassword: PASSWORD, actor: "ada", factors: "reset" } });
    expect(f.calls[1].hooks.signal).toBe(signal);
    expect(second.log).toEqual(["commit", "recheck"]);
    // No factors given: the runtime receives none and keeps its default.
    await f.recover("hana");
    expect("factors" in f.calls[2].input).toBe(false);
  });

  it("refuses the stored author and the target in an admitted preflight, before the provider is loaded", async () => {
    const f = await fixture();
    expect(await reasonOf(f.enroll("ghost"))).toBe("not_found:account_not_found");
    expect(await reasonOf(f.recover("bot"))).toBe("invalid_request:invalid_account_kind");
    expect(await reasonOf(f.recover("installation"))).toBe("not_found:account_not_found");
    expect(await reasonOf(f.enroll("hana", f.hooks({ author: { principalId: "bot", authenticationMethod: "provider_session" } }).hooks)))
      .toBe("internal:author_unverified");
    expect(await reasonOf(f.enroll("hana", f.hooks({ author: { principalId: "ada", authenticationMethod: "agent_token" } }).hooks)))
      .toBe("internal:author_unverified");
    expect(await reasonOf(f.enroll("hana", f.hooks({ author: { principalId: "ada", authenticationMethod: "unknown" } }).hooks)))
      .toBe("internal:author_unverified");
    expect(f.loadProvider).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);
  });

  it("answers provider_unavailable or request_cancelled before loading anything, and refuses malformed hooks", async () => {
    const missing = await fixture({ configure: false });
    expect(await reasonOf(missing.enroll())).toBe("unavailable:provider_unavailable");
    expect(missing.loadProvider).not.toHaveBeenCalled();

    const f = await fixture();
    f.setMaintenance(true);
    expect(await reasonOf(f.enroll())).toBe("unavailable:provider_unavailable");
    expect(await reasonOf(f.recover())).toBe("unavailable:provider_unavailable");
    f.setMaintenance(false);
    const aborted = new AbortController(); aborted.abort();
    const cancelled = f.enroll("hana", f.hooks({ signal: aborted.signal }).hooks);
    await expect(cancelled).rejects.toMatchObject({ category: "unavailable", reason: "request_cancelled", retry: "retry" });
    for (const over of [{ commit: undefined }, { recheck: "no" }, { revision: 7 }, { author: undefined }, { signal: {} }]) {
      expect(await reasonOf(f.enroll("hana", f.hooks(over as unknown as Partial<AccountProviderHooks>).hooks))).toBe("internal:invalid_provider_hooks");
    }
    expect(f.loadProvider).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);
  });

  it("turns provider failures into fixed refusals without the provider's text or cause, and keeps operation errors as they are", async () => {
    const f = await fixture();
    const cases: Array<[unknown, string]> = [
      [new AuthenticationProviderError("email_in_use", "detail hana@example.org"), "conflict:email_in_use"],
      [new AuthenticationProviderError("subject_conflict", "detail"), "conflict:subject_conflict"],
      [new AuthenticationProviderError("not_linked", "detail"), "conflict:not_linked"],
      [new AuthenticationProviderError("principal_unavailable", "detail"), "conflict:account_disabled"],
      [new AuthenticationProviderError("recovery_unavailable", "detail"), "unavailable:recovery_unavailable"],
      [new AuthenticationProviderError("provider_unavailable", "detail"), "unavailable:provider_unavailable"],
      [new AuthenticationProviderError("provider_disposed", "detail"), "unavailable:provider_unavailable"],
      [new AuthenticationProviderError("maintenance", "detail"), "unavailable:provider_unavailable"],
      [new AuthenticationProviderError("cancelled", "detail"), "unavailable:request_cancelled"],
      [new AuthenticationProviderError("outcome_unconfirmed", "detail"), "internal:provider_outcome_unconfirmed"],
      [new AuthenticationProviderError("invalidation_failed", "detail", true), "internal:provider_outcome_unconfirmed"],
      [new AuthenticationProviderError("provider_failed", "detail"), "internal:provider_failed"],
      [new AuthenticationProviderError("invalid_input", "detail"), "internal:provider_failed"],
      [new Error("detail of the provider"), "internal:provider_failed"],
      ["detail", "internal:provider_failed"],
    ];
    for (const [error, expected] of cases) {
      f.behaviour.error = error;
      let caught: unknown;
      try { await f.enroll(); } catch (thrown) { caught = thrown; }
      expect(caught instanceof OperationError ? `${caught.category}:${caught.reason}` : caught).toBe(expected);
      expect((caught as Error).cause).toBeUndefined();
      expect(String((caught as Error).message)).not.toContain("detail");
    }
    // A hook's refusal (or any other operation error) comes back as the same object.
    const refusal = new OperationError("forbidden", "permission_denied");
    f.behaviour.error = refusal;
    await expect(f.recover()).rejects.toBe(refusal);
  });

  it("keeps an uncertain or lasting storage fault when the caller's signal aborts during the change", async () => {
    const f = await fixture();
    const change = async (error: unknown) => {
      const controller = new AbortController();
      f.behaviour.error = error;
      // The change is past its last decision point, so the abort is no reason for what the storage then reports.
      const pending = f.enroll("hana", f.hooks({ signal: controller.signal, recheck() { controller.abort(); } }).hooks);
      const caught = await pending.then(() => null, (thrown: unknown) => thrown);
      expect(controller.signal.aborted).toBe(true);
      return caught;
    };
    for (const [, error] of KEPT) {
      const caught = await change(error);
      expect(caught).toBe(error);
      expect(publicError(caught)).toStrictEqual(UNAVAILABLE);
    }
    expect(await change(new SecurityFenceError("security_fence_pending"))).toMatchObject(CANCELLED);
    // The signal ends one request only; the lifetime keeps serving.
    f.behaviour.error = undefined;
    await expect(f.enroll()).resolves.toBeUndefined();
  });

  it("is tracked by the lifetime: dispose waits for an accepted change, and later calls are refused", async () => {
    const f = await fixture();
    const hold = gate();
    f.behaviour.hold = hold.promise;
    const pending = f.enroll();
    await vi.waitFor(() => expect(f.calls).toHaveLength(1));
    let disposed = false;
    const disposal = f.admin.dispose().then(() => { disposed = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(disposed).toBe(false);
    expect(await reasonOf(f.recover())).toBe("unavailable:provider_unavailable");
    hold.resolve();
    await expect(pending).resolves.toBeUndefined();
    await disposal;
    expect(disposed).toBe(true);
    expect(f.runtime.dispose).toHaveBeenCalledTimes(1);
    expect(f.calls).toHaveLength(1);
  });
});

describe("accountProviderFailure", () => {
  it("keeps connection-gate failures for the runner, except after the caller's signal aborted", () => {
    const busy = Object.assign(new Error("gate"), { name: "ExclusiveConnectionError", code: "busy" });
    expect(accountProviderFailure(busy)).toBe(busy);
    const aborted = new AbortController(); aborted.abort();
    expect(accountProviderFailure(busy, aborted.signal)).toMatchObject({ category: "unavailable", reason: "request_cancelled", retry: "retry" });
    for (const code of ["maintenance", "provider_configuration_restart_required", "configuration_missing", "configuration_invalid", "database_unavailable"] as const) {
      expect(accountProviderFailure(new ProviderAdminError(code))).toMatchObject({ category: "unavailable", reason: "provider_unavailable" });
    }
    expect(accountProviderFailure(new ProviderAdminError("disposal_unconfirmed"))).toMatchObject({ category: "internal", reason: "provider_failed" });
    const own = new OperationError("conflict", "account_disabled");
    expect(accountProviderFailure(own)).toBe(own);
  });

  const aborted = AbortSignal.abort();

  it.each(KEPT)("keeps %s with and without an aborted signal, and offers no retry", (_, error) => {
    for (const signal of [undefined, new AbortController().signal, aborted]) {
      expect(accountProviderFailure(error, signal)).toBe(error);
      expect(publicError(accountProviderFailure(error, signal))).toStrictEqual(UNAVAILABLE);
    }
  });

  it.each<[string, Error]>([
    ["a later request at the latched fence", new SecurityFenceError("security_fence_pending")],
    ["a proved rollback", new SecurityFenceError("security_fence_pending", undefined, { phase: "prepare", reason: "publication", commit: "not_committed" }, cause)],
    ["a passing storage fault", storageFault("SQLITE_FULL")],
    ["an admission timeout", Object.assign(new Error("gate"), { name: "ExclusiveConnectionError", code: "admission_timeout" })],
    ["an admission the abort ended", Object.assign(new Error("gate"), { name: "ExclusiveConnectionError", code: "cancelled" })],
  ])("still answers an aborted request as cancelled for %s", (_, error) => {
    expect(accountProviderFailure(error, new AbortController().signal)).toBe(error);
    expect(accountProviderFailure(error, aborted)).toMatchObject(CANCELLED);
  });

  it("keeps the proof of a committed change over the abort", () => {
    for (const error of [
      new SecurityFenceError("security_fence_pending", true, { phase: "confirm", reason: "publication", commit: "committed", republished: true }, cause),
      new AuthenticationProviderError("invalidation_failed", "detail", true), new AuthenticationProviderError("cancelled", "detail", true),
    ]) {
      const refusal = accountProviderFailure(error, aborted);
      expect(publicError(refusal)).toStrictEqual({ category: "internal", status: 500, reason: "provider_outcome_unconfirmed", retry: "none", effect: null });
      expect((refusal as Error).cause).toBeUndefined();
    }
  });

  it("never runs an accessor to learn about the commit, and takes an unreadable fact for no proof of a refusal", () => {
    const read = vi.fn(() => false);
    const hidden = <T extends Error>(error: T): T => Object.defineProperty(error, "committed", { configurable: true, get: read });
    for (const error of [hidden(new SecurityFenceError("security_fence_pending")), hidden(storageFault("SQLITE_FULL"))]) {
      expect(accountProviderFailure(error, aborted)).toBe(error);
      expect(publicError(accountProviderFailure(error, aborted))).toStrictEqual(UNAVAILABLE);
    }
    for (const code of ["provider_failed", "cancelled"] as const) {
      expect(accountProviderFailure(hidden(new AuthenticationProviderError(code, "detail")), aborted))
        .toMatchObject({ category: "internal", reason: "provider_outcome_unconfirmed", retry: "none" });
    }
    expect(read).not.toHaveBeenCalled();
  });
});

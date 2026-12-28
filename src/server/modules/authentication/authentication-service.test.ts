import { describe, expect, it, vi } from "vitest";

import { AuthenticationError, AuthenticationService, validateAuthenticationPolicy, type AuthenticationMode, type AuthenticationPolicy, type AuthenticationStore } from ".";
import { holdsInstallationToken } from "../../../../tests/support/stored-state";

const NOW = "2026-09-26T12:00:00.000Z";

function memoryStore(initial: AuthenticationPolicy = { mode: "open", token: null, generation: 0 }) {
  let policy = initial;
  const events: Array<{ event: string; actor: string; policy: AuthenticationPolicy }> = [];
  const store: AuthenticationStore = {
    getAuthenticationPolicy: () => policy,
    saveAuthenticationPolicy: (next, event, actor) => {
      policy = next;
      events.push({ event, actor, policy: next });
    },
  };
  return { store, events, current: () => policy };
}

function service(store: AuthenticationStore, enforced: AuthenticationMode[] = ["open"]) {
  let counter = 0;
  const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  return new AuthenticationService(
    store,
    () => NOW,
    () => ids[counter++]!,
    () => String(counter).repeat(64),
    new Set(enforced),
  );
}

function code(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    return error instanceof AuthenticationError ? error.code : `unexpected:${String(error)}`;
  }
  return undefined;
}

describe("installation authentication policy", () => {
  it("generates the installation token once and persists only its verifier", () => {
    const memory = memoryStore();
    const auth = service(memory.store);

    const issued = auth.generateToken("local-cli");

    expect(issued.token).toBe(`wsi_11111111-1111-4111-8111-111111111111_${"1".repeat(64)}`);
    expect(issued.status).toEqual({
      mode: "open", activeMode: "open", configuredMode: "open", restartRequired: false,
      token: { id: "11111111-1111-4111-8111-111111111111", prefix: "wsi_11111111-1111-4111-8111-111111111111", createdAt: NOW },
      generation: 1,
    });
    expect(JSON.stringify(memory.current())).not.toContain("1".repeat(64));
    expect(JSON.stringify(auth.status())).not.toContain("verifier");
    expect(code(() => auth.generateToken("local-cli"))).toBe("installation_token_exists");
    expect(memory.current().generation).toBe(1);
  });

  it("stores only the verifier of the current token, before and after a rotation", () => {
    const memory = memoryStore();
    const auth = service(memory.store);
    const first = auth.generateToken("local-cli").token;
    expect(holdsInstallationToken(memory.store, first)).toBe(true);

    const second = auth.rotateToken("local-cli");

    expect(second.status.generation).toBe(2);
    expect(holdsInstallationToken(memory.store, first)).toBe(false);
    expect(holdsInstallationToken(memory.store, second.token)).toBe(true);
    expect(memory.events.map(({ event }) => event)).toEqual([
      "authentication.token_generated", "authentication.token_rotated",
    ]);
  });

  it("requires an existing token before rotation", () => {
    const memory = memoryStore();
    expect(code(() => service(memory.store).rotateToken("local-cli"))).toBe("installation_token_missing");
    expect(memory.current()).toEqual({ mode: "open", token: null, generation: 0 });
  });

  it("reports Better Auth as unavailable and keeps the active mode", () => {
    const memory = memoryStore();
    const auth = service(memory.store, ["token", "open"]);

    const failure = (() => {
      try { auth.setMode("better-auth", "local-cli"); } catch (error) { return error as AuthenticationError; }
      return null;
    })();

    expect(failure?.code).toBe("auth_provider_unavailable");
    expect(failure?.message).toBe("Account authentication is unavailable.");
    expect(memory.current().mode).toBe("open");
    expect(memory.events).toEqual([]);
  });

  it("refuses modes without enforcement, unknown modes and the retired legacy mode", () => {
    const memory = memoryStore();
    const auth = service(memory.store);
    auth.generateToken("local-cli");

    expect(code(() => auth.setMode("token", "local-cli"))).toBe("auth_mode_unavailable");
    expect(code(() => auth.setMode("legacy", "local-cli"))).toBe("invalid_request");
    expect(code(() => auth.setMode("root", "local-cli"))).toBe("invalid_request");
    expect(memory.current().mode).toBe("open");
  });

  it("selects token mode only after a token exists once the mode is enforced", () => {
    const memory = memoryStore();
    const auth = service(memory.store, ["open", "token"]);

    expect(code(() => auth.setMode("token", "local-cli"))).toBe("installation_token_missing");
    auth.generateToken("local-cli");
    expect(auth.setMode("token", "local-cli")).toMatchObject({ mode: "open", configuredMode: "token", restartRequired: true });
    expect(memory.events.at(-1)).toMatchObject({ event: "authentication.mode_selected", actor: "local-cli" });
    expect(auth.setMode("token", "local-cli")).toMatchObject({ mode: "open", configuredMode: "token", restartRequired: true });
    expect(memory.events).toHaveLength(2);
  });

  it("fails startup closed for unavailable, unenforced or incomplete policies", () => {
    expect(service(memoryStore().store).assertStartupPolicy().mode).toBe("open");
    expect(code(() => service(memoryStore({ mode: "better-auth", token: null, generation: 0 }).store).assertStartupPolicy()))
      .toBe("auth_provider_unavailable");
    expect(code(() => service(memoryStore({ mode: "token", token: null, generation: 0 }).store).assertStartupPolicy()))
      .toBe("auth_mode_unavailable");
    expect(code(() => service(memoryStore({ mode: "token", token: null, generation: 0 }).store, ["open", "token"]).assertStartupPolicy()))
      .toBe("installation_token_missing");
  });
});

describe("configured versus boot authority", () => {
  it("cancels a pending selection, treats a repeated selection as a no-op and keeps generation for credentials", () => {
    const m = memoryStore({ mode: "token", token: null, generation: 0 }), auth = new AuthenticationService(m.store);
    auth.generateToken("fixture");
    expect(auth.setMode("open", "fixture")).toMatchObject({ mode: "token", activeMode: "token", configuredMode: "open", restartRequired: true, generation: 1 });
    auth.setMode("open", "fixture");
    expect(m.events).toHaveLength(2);
    expect(auth.setMode("token", "fixture")).toMatchObject({ mode: "token", configuredMode: "token", restartRequired: false, generation: 1 });
    expect(m.events).toHaveLength(3);
    const offline = new AuthenticationService(m.store, undefined, undefined, undefined, undefined, "offline");
    expect(offline.setMode("open", "fixture")).toMatchObject({ mode: "open", activeMode: null, configuredMode: "open", restartRequired: false });
    expect(auth.mode()).toBe("token");
  });

  it("leaves boot mode, selection and audit unchanged when persistence fails", () => {
    const m = memoryStore({ mode: "open", token: null, generation: 0 });
    const auth = new AuthenticationService({ ...m.store, saveAuthenticationPolicy() { throw new Error("write refused"); } });
    expect(() => auth.setMode("better-auth", "fixture")).toThrow("Account authentication");
    expect(() => auth.setMode("token", "fixture")).toThrow("auth token generate");
    const config = new AuthenticationService(m.store); config.generateToken("fixture");
    const before = m.current(), audit = [...m.events];
    expect(() => auth.setMode("token", "fixture")).toThrow("write refused");
    expect(m.current()).toEqual(before); expect(m.events).toEqual(audit);
    expect(auth.status()).toMatchObject({ activeMode: "open", configuredMode: "open", restartRequired: false });
  });

  it.each(["id", "prefix", "verifierHash", "createdAt"] as const)("refuses malformed token %s before startup or selection without repairing it", field => {
    const m = memoryStore({ mode: "token", token: null, generation: 0 });
    const auth = new AuthenticationService(m.store); auth.generateToken("fixture");
    const valid = m.current();
    m.store.saveAuthenticationPolicy({ ...valid, token: { ...valid.token!, [field]: "invalid" } }, "fixture", "fixture");
    const audit = [...m.events];
    expect(() => new AuthenticationService(m.store)).toThrow("Stored authentication policy is invalid");
    expect(() => auth.setMode("open", "fixture")).toThrow("Stored authentication policy is invalid");
    expect(m.events).toEqual(audit); expect(auth.mode()).toBe("token");
  });
});

describe("a stored mode this version does not support", () => {
  it.each(["legacy", "unknown", "", undefined])("refuses a service over stored mode %s, without choosing another or writing", mode => {
    const policy = { mode, token: null, generation: 3 } as unknown as AuthenticationPolicy, m = memoryStore(policy);
    for (const context of ["controller", "offline"] as const) {
      expect(() => new AuthenticationService(m.store, undefined, undefined, undefined, undefined, context)).toThrow("Stored authentication policy is invalid");
    }
    expect(m.current()).toBe(policy); expect(m.events).toEqual([]);
  });
});

describe("an installation converted from legacy mode", () => {
  const CONVERTED: AuthenticationPolicy = { mode: "token", token: null, generation: 4, requiresTokenGeneration: true };
  const offline = (store: AuthenticationStore) => new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline");

  it("starts nothing and selects no mode until the operator issues the token offline", async () => {
    const m = memoryStore(CONVERTED), prepare = vi.fn(async () => {}), assertReady = vi.fn();
    for (const auth of [new AuthenticationService(m.store), offline(m.store)]) {
      auth.bindAccountMode({ prepare, assertReady });
      expect(auth.status()).toMatchObject({ mode: "token", configuredMode: "token", token: null, generation: 4, requiresTokenGeneration: true });
      expect(code(() => auth.assertStartupPolicy())).toBe("installation_token_missing");
      for (const mode of ["open", "token", "better-auth"]) expect(code(() => auth.setMode(mode, "local-cli")), mode).toBe("installation_token_missing");
      expect(code(() => auth.setMode("legacy", "local-cli"))).toBe("invalid_request");
      expect(code(() => auth.rotateToken("local-cli"))).toBe("installation_token_missing");
      await expect(auth.prepareAccountMode()).rejects.toMatchObject({ code: "installation_token_missing" });
    }
    expect(prepare).not.toHaveBeenCalled(); expect(assertReady).not.toHaveBeenCalled();
    expect(m.current()).toBe(CONVERTED); expect(m.events).toEqual([]);
  });

  it("gets no token from a controller process", () => {
    const m = memoryStore(CONVERTED);
    expect(() => new AuthenticationService(m.store).generateToken("local-cli")).toThrow("auth token generate");
    expect(m.current()).toBe(CONVERTED); expect(m.events).toEqual([]);
  });

  it("is released by the offline token in one save, and then starts and selects modes", async () => {
    const m = memoryStore(CONVERTED), auth = offline(m.store), prepare = vi.fn(async () => {});
    auth.bindAccountMode({ prepare, assertReady: () => {} });
    const issued = auth.generateToken("local-cli");
    expect(m.events.map(({ event }) => event)).toEqual(["authentication.token_generated"]);
    expect(Object.keys(m.current()).sort()).toEqual(["generation", "mode", "token"]);
    expect(m.current()).toMatchObject({ mode: "token", generation: 5 });
    expect(issued.status).not.toHaveProperty("requiresTokenGeneration");
    expect(holdsInstallationToken(m.store, issued.token)).toBe(true);
    await auth.prepareAccountMode(); expect(prepare).toHaveBeenCalledOnce();
    expect(new AuthenticationService(m.store).assertStartupPolicy()).toMatchObject({ activeMode: "token", generation: 5 });
    expect(auth.setMode("open", "local-cli").configuredMode).toBe("open");
  });

  it("stays converted when the save fails or no generation is left", () => {
    const m = memoryStore(CONVERTED);
    expect(() => offline({ ...m.store, saveAuthenticationPolicy() { throw new Error("write refused"); } }).generateToken("local-cli")).toThrow("write refused");
    expect(m.current()).toBe(CONVERTED);
    const last = memoryStore({ ...CONVERTED, generation: Number.MAX_SAFE_INTEGER });
    expect(() => offline(last.store).generateToken("local-cli")).toThrow("Stored authentication policy is invalid");
    expect(last.current().requiresTokenGeneration).toBe(true); expect(last.events).toEqual([]);
  });

  it("differs from a new or quarantined installation, which a starting controller may still give its first token", () => {
    const m = memoryStore({ mode: "token", token: null, generation: 0 }), auth = new AuthenticationService(m.store);
    expect(auth.status()).not.toHaveProperty("requiresTokenGeneration");
    expect(auth.generateToken("local-cli").status.generation).toBe(1);
    expect(auth.assertStartupPolicy().mode).toBe("token");
  });

  it.each([
    ["a marker in open mode", { mode: "open" }], ["a marker in account mode", { mode: "better-auth" }], ["a false marker", { requiresTokenGeneration: false }],
    ["a null marker", { requiresTokenGeneration: null }], ["a textual marker", { requiresTokenGeneration: "true" }], ["an unknown field", { requiresToken: true }],
    ["a marker beside a token", { token: { id: "11111111-1111-4111-8111-111111111111", prefix: "wsi_11111111-1111-4111-8111-111111111111", verifierHash: "a".repeat(64), createdAt: NOW } }],
  ])("refuses a stored policy with %s", (_name, patch) => {
    expect(() => validateAuthenticationPolicy({ ...CONVERTED, ...patch })).toThrow("Stored authentication policy is invalid");
    expect(validateAuthenticationPolicy(CONVERTED)).toEqual(CONVERTED);
  });
});

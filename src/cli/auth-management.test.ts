import { unmanagedFixtureDatabase } from "../server/unmanaged-sqlite-fixture";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { listenAdminSocket } from "../server/admin-socket";
import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { AuthenticationService } from "../server/modules/authentication";
import { SqliteStateStore } from "../server/sqlite-store";
import { runAuthCommand } from "./auth-management";

const directories: string[] = [];

function paths() {
  const root = mkdtempSync(join(tmpdir(), "worktree-control-auth-cli-"));
  directories.push(root);
  return resolveAppPaths(join(root, "data"), join(root, "state"));
}

async function run(args: string[], appPaths: ReturnType<typeof paths>): Promise<Record<string, unknown>> {
  const output: string[] = [];
  await runAuthCommand(args, appPaths, { write: (line) => output.push(line) });
  expect(output).toHaveLength(1);
  return JSON.parse(output[0]!) as Record<string, unknown>;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("auth administration CLI", () => {
  it("reports status, emits the token once and rotates it without persisting the secret", async () => {
    const appPaths = paths();
    expect(await run(["status"], appPaths)).toEqual({ mode: "token", activeMode: null, configuredMode: "token", restartRequired: false, token: null, generation: 0 });

    const generated = await run(["token", "generate"], appPaths) as { token: string; status: { generation: number } };
    expect(generated.token).toMatch(/^wsi_[0-9a-f-]{36}_[0-9a-f]{64}$/);
    expect(generated.status.generation).toBe(1);
    await expect(runAuthCommand(["token", "generate"], appPaths)).rejects.toThrow("auth token rotate");

    const rotated = await run(["token", "rotate"], appPaths) as { token: string; status: { generation: number } };
    expect(rotated.token).not.toBe(generated.token);
    expect(rotated.status.generation).toBe(2);
    const status = await run(["status"], appPaths);
    expect(JSON.stringify(status)).not.toContain(rotated.token);

    const database = unmanagedFixtureDatabase(appPaths.databasePath, { readonly: true });
    const persisted = JSON.stringify(database.prepare("SELECT * FROM controller_settings").all())
      + JSON.stringify(database.prepare("SELECT * FROM controller_audit_events").all());
    database.close();
    for (const token of [generated.token, rotated.token]) expect(persisted).not.toContain(token.split("_").at(-1));
  });

  it("keeps the active mode when Better Auth or an unknown mode is requested", async () => {
    const appPaths = paths();
    await expect(runAuthCommand(["mode", "set", "better-auth"], appPaths)).rejects.toThrow("Protected provider configuration is missing.");
    await expect(runAuthCommand(["mode", "set", "legacy"], appPaths, { locale: "en" })).rejects.toThrow("Available modes");
    expect((await run(["status"], appPaths)).mode).toBe("token");
    expect((await run(["mode", "set", "open"], appPaths)).mode).toBe("open");
    await expect(runAuthCommand(["mode", "set", "better-auth"], appPaths)).rejects.toThrow("Protected provider configuration is missing.");
    expect((await run(["status"], appPaths)).mode).toBe("open");
  });

  it("rejects malformed commands before opening the database", async () => {
    const appPaths = paths();
    for (const args of [[], ["token"], ["token", "show"], ["mode", "set"], ["mode", "set", "token", "extra"], ["status", "now"]]) {
      await expect(runAuthCommand(args, appPaths)).rejects.toThrow("Available auth commands");
    }
  });

  it("never opens the database beside a running controller and uses its admin socket instead", async () => {
    const appPaths = paths();
    const lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      await expect(runAuthCommand(["status"], appPaths)).rejects.toThrow("without an admin socket");
      const requests: unknown[] = [];
      const admin = await listenAdminSocket(appPaths.adminSocketPath, (body) => { requests.push(body); return { mode: "token" }; });
      try {
        expect(await run(["mode", "set", "token"], appPaths)).toEqual({ mode: "token" });
        expect(requests).toEqual([{ command: "mode set", value: "token" }]);
      } finally {
        await admin.close();
      }
    } finally {
      lock.release();
    }
  });

  it("refuses in the language of the system, offline and through a running controller, with the code unchanged", async () => {
    const appPaths = paths(), refused = (args: string[], locale: "en" | "pl") => expect(runAuthCommand(args, appPaths, { locale })).rejects;
    const missing = { en: "Token mode requires an installation token. Use auth token generate.", pl: "Tryb token wymaga tokena instalacji. Użyj auth token generate." };
    const absent = { en: "There is no installation token. Use auth token generate.", pl: "Brak tokena instalacji. Użyj auth token generate." };
    for (const locale of ["en", "pl"] as const) {
      await refused(["mode", "set", "token"], locale).toMatchObject({ code: "installation_token_missing", message: missing[locale] });
      await refused(["token", "rotate"], locale).toMatchObject({ code: "installation_token_missing", message: absent[locale] });
    }
    const lock = acquireControllerLock(appPaths.controllerLockPath);
    const admin = await listenAdminSocket(appPaths.adminSocketPath, () => { throw Object.assign(new Error(missing.pl), { code: "installation_token_missing" }); });
    try {
      for (const locale of ["en", "pl"] as const) await refused(["mode", "set", "token"], locale).toMatchObject({ code: "installation_token_missing", message: missing[locale] });
    } finally { await admin.close(); lock.release(); }
    await run(["token", "generate"], appPaths);
    await refused(["token", "generate"], "en").toThrow("An installation token already exists. Use auth token rotate to replace it.");
  });

  it("keeps a new installation unusable until a token exists and then authenticates offline callers with it", async () => {
    const appPaths = paths();
    const offline = (store: SqliteStateStore) => new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline");
    await expect(runAuthCommand(["mode", "set", "token"], appPaths)).rejects.toThrow("auth token generate");
    let store = new SqliteStateStore(appPaths.databasePath);
    expect(offline(store).authenticateInstallation(`wsi_11111111-1111-4111-8111-111111111111_${"a".repeat(64)}`)).toBeNull();
    store.close();

    const { token } = await run(["token", "generate"], appPaths) as { token: string };
    expect((await run(["mode", "set", "token"], appPaths)).mode).toBe("token");
    store = new SqliteStateStore(appPaths.databasePath);
    try {
      expect(offline(store).authenticateInstallation(token)).toMatchObject({ principalId: "installation", authenticationMethod: "installation_token" });
      expect(offline(store).authenticateInstallation("pairing")).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe("retired auth provider enroll and recover (D3-1d)", () => {
  const enrollment = { email: "owner@fixture.invalid", name: "Owner", password: "password-sentinel-123" };
  const recovery = { newPassword: "fixture-private-recovery-password", factors: "reset" };
  const configuration = { module: "/opt/provider/better-auth.mjs", origin: "https://controller.test", signingSecret: { kind: "generate" } };
  const forms: Array<{ args: string[]; body: unknown }> = [
    { args: ["provider", "enroll", "--principal-id", "p", "--input-stdin"], body: enrollment },
    { args: ["provider", "recover", "--principal-id", "p", "--input-stdin"], body: recovery },
    { args: ["provider", "enroll", "--input-stdin"], body: enrollment },
    { args: ["provider", "recover", "p", "--input-stdin"], body: recovery },
  ];
  const stdin = (body: unknown) => {
    const counter = { reads: 0 };
    const input = new Readable({ read() { counter.reads++; this.push(JSON.stringify(body)); this.push(null); } });
    return { input, counter };
  };
  const refuses = async (args: string[], body: unknown, appPaths: ReturnType<typeof paths>) => {
    const { input, counter } = stdin(body), output: string[] = [];
    try {
      await expect(runAuthCommand(args, appPaths, { input, write: line => output.push(line) }))
        .rejects.toMatchObject({ name: "ProviderAdminError", code: "invalid_input" });
      expect(counter.reads).toBe(0);
      expect(input.listenerCount("data")).toBe(0);
      expect(output).toEqual([]);
    } finally { input.destroy(); }
  };

  it.each(forms)("refuses $args offline before reading input, taking the lock or opening the database", async ({ args, body }) => {
    const appPaths = paths();
    await refuses(args, body, appPaths);
    expect(existsSync(appPaths.controllerLockPath)).toBe(false);
    expect(existsSync(appPaths.databasePath)).toBe(false);
  });

  it("refuses --input-file forms before touching the file or the database", async () => {
    const appPaths = paths(), root = directories.at(-1)!, file = join(root, "input.json");
    writeFileSync(file, JSON.stringify(enrollment), { mode: 0o600 });
    for (const action of ["enroll", "recover"]) await refuses(["provider", action, "--principal-id", "p", "--input-file", file], {}, appPaths);
    expect(existsSync(appPaths.controllerLockPath)).toBe(false);
    expect(existsSync(appPaths.databasePath)).toBe(false);
  });

  it("serves the retained status offline (positive control: it takes ownership and opens the database)", async () => {
    const appPaths = paths();
    expect(await run(["provider", "status"], appPaths)).toMatchObject({ configuration: "missing", maintenance: "not_loaded" });
    expect(existsSync(appPaths.databasePath)).toBe(true);
  });

  it("never reaches a running controller's admin socket, while status and configure still do", async () => {
    const appPaths = paths();
    const lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      const requests: unknown[] = [];
      const admin = await listenAdminSocket(appPaths.adminSocketPath, (body) => { requests.push(body); return { ok: true }; });
      try {
        for (const { args, body } of forms) await refuses(args, body, appPaths);
        expect(requests).toEqual([]);
        // Positive controls through the same lock, socket and input reader.
        expect(await run(["provider", "status", "--principal-id", "p"], appPaths)).toEqual({ ok: true });
        const { input, counter } = stdin(configuration), output: string[] = [];
        await runAuthCommand(["provider", "configure", "--input-stdin"], appPaths, { input, write: line => output.push(line) });
        expect(counter.reads).toBeGreaterThan(0);
        expect(output.map(line => JSON.parse(line))).toEqual([{ ok: true }]);
        expect(requests).toEqual([
          { command: "auth-provider", action: "status", principalId: "p" },
          { command: "auth-provider", action: "configure", input: configuration },
        ]);
      } finally {
        await admin.close();
      }
    } finally {
      lock.release();
    }
  });
});

// test-tier: heavy (durable SQLite stores)
import { unmanagedFixtureDatabase } from "../server/unmanaged-sqlite-fixture";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { holdsInstallationToken } from "../../tests/support/stored-state";
import { acquireControllerLock } from "../server/controller-lock";
import { FileLogWriter } from "../server/log-writer";
import { writeRecord } from "../server/modules/backups/records";
import { assertBackupHandoffCompleted, BackupHandoffPendingError, BackupOperations, backupPolicySchema, recoverBackupHandoff, RestoreOperations } from "../server/modules/backups";
import { openControllerStore } from "../server/controller-storage";
import { resumeFixtureSecurity, upgradeFixture } from "../server/infrastructure/sqlite/fixtures/protected-security";
import { AuthenticationService } from "../server/modules/authentication";
import { resolveAppPaths } from "../server/paths";
import { SqliteStateStore } from "../server/sqlite-store";
import { runAuthCommand } from "./auth-management";
import { bootstrapInstallationToken, bootstrapServiceInstallationToken, FirstRunTokenRefusedError, type FirstRunTerminal } from "./first-run-token";

const TOKEN = /wsi_[0-9a-f-]{36}_[0-9a-f]{64}/g;
const directories: string[] = [];

function paths() {
  const root = mkdtempSync(join(tmpdir(), "worktree-control-first-run-"));
  directories.push(root);
  return resolveAppPaths(join(root, "data"), join(root, "state"));
}

function terminal(isTTY: boolean): FirstRunTerminal & { output: string[] } {
  const output: string[] = [];
  return { isTTY, output, write: (chunk: string) => output.push(chunk) };
}

function withStore<T>(databasePath: string, operation: (authentication: AuthenticationService, store: SqliteStateStore) => T): T {
  const store = new SqliteStateStore(databasePath);
  try {
    return operation(new AuthenticationService(store), store);
  } finally {
    store.close();
  }
}

function persisted(databasePath: string): { settings: string; audit: Array<{ event_type: string; actor: string }> } {
  const database = unmanagedFixtureDatabase(databasePath, { readonly: true });
  try {
    return {
      settings: JSON.stringify(database.prepare("SELECT * FROM controller_settings").all()),
      audit: database.prepare("SELECT event_type, actor, details_json FROM controller_audit_events ORDER BY id").all() as Array<{ event_type: string; actor: string }>,
    };
  } finally {
    database.close();
  }
}

function handoffPath(appPaths: ReturnType<typeof paths>): string {
  return join(`${appPaths.databasePath}.backup-operations`, "handoff.json");
}

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("first-run installation token", () => {
  it("issues the token once on an interactive terminal through the auth token generate path", () => {
    const appPaths = paths();
    const tty = terminal(true);
    const token = withStore(appPaths.databasePath, (authentication, store) => {
      expect(authentication.status()).toEqual({ mode: "token", activeMode: "token", configuredMode: "token", restartRequired: false, token: null, generation: 0 });
      expect(bootstrapInstallationToken(authentication, { terminal: tty, locale: "en" })).toBe(true);
      expect(tty.output).toHaveLength(1);
      const printed = tty.output[0]!.match(TOKEN) ?? [];
      expect(printed).toHaveLength(1);
      expect(tty.output[0]).toContain("Save it in a password manager now; it is not shown again");
      expect(tty.output[0]).toContain("auth token rotate");
      // The controller can now pass its startup policy and holds the printed token.
      expect(authentication.assertStartupPolicy()).toMatchObject({ mode: "token", generation: 1 });
      expect(holdsInstallationToken(store, printed[0]!)).toBe(true);

      expect(bootstrapInstallationToken(authentication, { terminal: tty, locale: "en" })).toBe(false);
      expect(tty.output).toHaveLength(1);
      return printed[0]!;
    });

    const stored = persisted(appPaths.databasePath);
    expect(stored.settings).not.toContain(token.split("_").at(-1));
    expect(stored.audit).toEqual([expect.objectContaining({ event_type: "authentication.token_generated", actor: "local-cli" })]);
  });

  it("matches the persisted state of auth token generate", async () => {
    const bootstrapped = paths();
    const generated = paths();
    withStore(bootstrapped.databasePath, (authentication) => bootstrapInstallationToken(authentication, { terminal: terminal(true), locale: "en" }));
    await runAuthCommand(["token", "generate"], generated, { write: () => {} });
    const shape = (path: string) => {
      const { audit } = persisted(path);
      return { audit: audit.map(({ event_type, actor }) => ({ event_type, actor })), status: withStore(path, (authentication) => authentication.status()) };
    };
    const left = shape(bootstrapped.databasePath), right = shape(generated.databasePath);
    expect(left.audit).toEqual(right.audit);
    expect({ ...left.status, token: null }).toEqual({ ...right.status, token: null });
  });

  it("refuses without issuing when the output is not an interactive terminal or the controller runs as a service", () => {
    const appPaths = paths();
    for (const options of [{ terminal: terminal(false) }, { terminal: terminal(true), serviceMode: true }, { terminal: { write: () => {} } }]) {
      withStore(appPaths.databasePath, (authentication) => {
        const call = () => bootstrapInstallationToken(authentication, { ...options, locale: "en" });
        expect(call).toThrow(FirstRunTokenRefusedError);
        expect(call).toThrow("worktree-control auth token generate");
        expect(authentication.status()).toEqual({ mode: "token", activeMode: "token", configuredMode: "token", restartRequired: false, token: null, generation: 0 });
      });
      if ("output" in options.terminal) expect(options.terminal.output).toEqual([]);
    }
    expect(persisted(appPaths.databasePath).audit).toEqual([]);
  });

  it("leaves installations that do not need a token unchanged", async () => {
    const withToken = paths();
    await runAuthCommand(["token", "generate"], withToken, { write: () => {} });
    const open = paths();
    await runAuthCommand(["mode", "set", "open"], open, { write: () => {} });
    for (const appPaths of [withToken, open]) {
      const tty = terminal(true);
      const before = withStore(appPaths.databasePath, (authentication) => authentication.status());
      withStore(appPaths.databasePath, (authentication) => {
        expect(bootstrapInstallationToken(authentication, { terminal: tty, locale: "en" })).toBe(false);
        expect(bootstrapInstallationToken(authentication, { terminal: terminal(false), locale: "en", serviceMode: true })).toBe(false);
        expect(authentication.status()).toEqual(before);
      });
      expect(tty.output).toEqual([]);
    }
  });

  it("writes the token only to the terminal, never to process output streams or controller logs", async () => {
    const appPaths = paths();
    const captured: string[] = [];
    const capture = (chunk: unknown) => { captured.push(String(chunk)); return true; };
    vi.spyOn(process.stdout, "write").mockImplementation(capture);
    vi.spyOn(process.stderr, "write").mockImplementation(capture);
    for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...values) => { captured.push(values.join(" ")); });
    const logs = new FileLogWriter(appPaths.logDirectory);
    const tty = terminal(true);
    try {
      withStore(appPaths.databasePath, (authentication) => {
        expect(bootstrapInstallationToken(authentication, { terminal: tty, locale: "en" })).toBe(true);
        logs.controller("authentication.status", { status: authentication.status() });
      });
    } finally {
      await logs.close();
    }
    const token = tty.output.join("").match(TOKEN)![0];
    const secret = token.split("_").at(-1)!;
    expect(captured.join("\n")).not.toContain(secret);
    const logFiles = filesUnder(appPaths.logDirectory).filter((path) => statSync(path).isFile());
    expect(logFiles.length).toBeGreaterThan(0);
    for (const path of logFiles) expect(readFileSync(path, "utf8")).not.toContain(secret);
  });

  it("prints the Polish warning for a Polish locale", () => {
    const tty = terminal(true);
    withStore(paths().databasePath, (authentication) => bootstrapInstallationToken(authentication, { terminal: tty, locale: "pl" }));
    expect(tty.output[0]).toContain("nie zostanie pokazany ponownie");
  });
});

describe("an installation the upgrade converted to token mode", () => {
  /** The policy the conversion leaves: token mode, no token, and the marker only `auth token generate` clears. */
  function converted() {
    const appPaths = paths();
    withStore(appPaths.databasePath, (_, store) => {
      const { generation } = store.getAuthenticationPolicy();
      store.saveAuthenticationPolicy({ mode: "token", generation: generation + 1, token: null, requiresTokenGeneration: true }, "fixture", "fixture");
    });
    return appPaths;
  }

  it("is refused a token by start and service install, on an interactive terminal too, until the operator generates one offline", async () => {
    const appPaths = converted();
    const state = () => ({ status: withStore(appPaths.databasePath, (authentication) => authentication.status()), audit: persisted(appPaths.databasePath).audit });
    const before = state();
    expect(before.status).toMatchObject({ mode: "token", token: null, requiresTokenGeneration: true });
    for (const [locale, text] of [["en", "The upgrade moved this installation to token mode"], ["pl", "Aktualizacja przełączyła tę instalację na tryb token"]] as const) {
      for (const isTTY of [true, false]) {
        const tty = terminal(isTTY);
        const refusals = [
          () => withStore(appPaths.databasePath, (authentication) => bootstrapInstallationToken(authentication, { terminal: tty, locale })),
          () => withStore(appPaths.databasePath, (authentication) => bootstrapInstallationToken(authentication, { terminal: tty, locale, serviceMode: true })),
          () => bootstrapServiceInstallationToken(appPaths, { terminal: tty, locale }),
        ];
        for (const refused of refusals) {
          expect(refused).toThrow(FirstRunTokenRefusedError);
          expect(refused).toThrow(text);
          expect(refused).toThrow("worktree-control auth token generate");
        }
        expect(tty.output).toEqual([]);
      }
    }
    // Nothing was issued, and the lock is free for the offline command.
    expect(state()).toEqual(before);

    const output: string[] = [];
    await runAuthCommand(["token", "generate"], appPaths, { write: (line) => output.push(line) });
    const { token } = JSON.parse(output[0]!) as { token: string };
    const tty = terminal(true);
    expect(bootstrapServiceInstallationToken(appPaths, { terminal: tty, locale: "en" })).toBe(false);
    withStore(appPaths.databasePath, (authentication, store) => {
      expect(bootstrapInstallationToken(authentication, { terminal: tty, locale: "en" })).toBe(false);
      expect(authentication.assertStartupPolicy()).not.toHaveProperty("requiresTokenGeneration");
      expect(holdsInstallationToken(store, token)).toBe(true);
    });
    expect(tty.output).toEqual([]);
  });
});

describe("service install first-run token", () => {
  it("issues the token offline before installation and only once", () => {
    const appPaths = paths();
    const tty = terminal(true);
    expect(bootstrapServiceInstallationToken(appPaths, { terminal: tty, locale: "en" })).toBe(true);
    expect(bootstrapServiceInstallationToken(appPaths, { terminal: tty, locale: "en" })).toBe(false);
    expect(tty.output).toHaveLength(1);
    expect(tty.output[0]!.match(TOKEN)).toHaveLength(1);
    // The lock is released for the service that starts next.
    acquireControllerLock(appPaths.controllerLockPath).release();
    expect(withStore(appPaths.databasePath, (authentication) => authentication.assertStartupPolicy().generation)).toBe(1);
  });

  it("refuses the installation on a non-interactive terminal and keeps the token missing", () => {
    const appPaths = paths();
    const pipe = terminal(false);
    expect(() => bootstrapServiceInstallationToken(appPaths, { terminal: pipe, locale: "en" })).toThrow("worktree-control auth token generate");
    expect(pipe.output).toEqual([]);
    acquireControllerLock(appPaths.controllerLockPath).release();
    expect(withStore(appPaths.databasePath, (authentication) => authentication.status().token)).toBeNull();
  });

  it("leaves a running controller to the controller, and refuses an older database before any token instead of leaving its migration to the controller", () => {
    const running = paths();
    const lock = acquireControllerLock(running.controllerLockPath);
    const tty = terminal(true);
    try {
      expect(bootstrapServiceInstallationToken(running, { terminal: tty, locale: "en" })).toBe(false);
    } finally {
      lock.release();
    }

    const pending = paths();
    mkdirSync(pending.dataDirectory, { recursive: true, mode: 0o700 });
    const database = unmanagedFixtureDatabase(pending.databasePath);
    database.exec(readFileSync(new URL("../server/infrastructure/sqlite/fixtures/schema-v26.sql", import.meta.url), "utf8"));
    database.close();
    // The ordinary admission refuses it (here: no fence yet) before a token is issued or a service definition changes.
    expect(() => bootstrapServiceInstallationToken(pending, { terminal: tty, locale: "en" })).toThrowError(expect.objectContaining({ code: "security_fence_establishment_required" }));
    const inspected = unmanagedFixtureDatabase(pending.databasePath, { readonly: true });
    try {
      expect((inspected.prepare("SELECT max(version) version FROM schema_migrations").get() as { version: number }).version).toBe(26);
    } finally {
      inspected.close();
    }
    expect(tty.output).toEqual([]);
  });

  it("leaves a pending restore handoff to the controller", () => {
    const appPaths = paths();
    mkdirSync(`${appPaths.databasePath}.backup-operations`, { recursive: true, mode: 0o700 });
    writeRecord(handoffPath(appPaths), {
      format: 1, operationId: "11111111-1111-4111-8111-111111111111", createdAt: "2026-10-08T00:00:00.000Z", state: "executing",
      actor: { actorId: "local-cli", backupId: "backup-1", idempotencyKey: "restore-1" }, authentication: null, local: true,
    });
    const tty = terminal(true);
    expect(bootstrapServiceInstallationToken(appPaths, { terminal: tty, locale: "en" })).toBe(false);
    expect(tty.output).toEqual([]);
    // The database was not opened, so it was not created either.
    expect(readdirSync(appPaths.dataDirectory)).toEqual(["state.sqlite3.backup-operations"]);
    acquireControllerLock(appPaths.controllerLockPath).release();
  });

  it("proceeds without a token when a restore handoff is pending; the service's start completes the restore and is refused until resume and the upgrade", async () => {
    // The deliberate exception to "service install refuses before any change": the pre-bootstrap
    // leaves a pending handoff to the controller, returns false, and `service install` goes on to
    // write and start the service (its caller ignores the result).
    const appPaths = paths();
    const attachments = appPaths.knowledgeAttachmentDirectory;
    const store = new SqliteStateStore(appPaths.databasePath), authentication = new AuthenticationService(store);
    authentication.generateToken("fixture");
    const owner = { kind: "installation" } as const;
    const policy = backupPolicySchema.parse({ directory: join(appPaths.dataDirectory, "..", "copies"), uiActions: ["create", "restore"] });
    let maintenance = false, work: (() => void) | null = null;
    const backups = new BackupOperations(policy, { databasePath: appPaths.databasePath, attachmentDirectory: attachments, applicationVersion: "fixture", source: store,
      estimateBytes: () => store.backupEstimateBytes(), permitted: () => true, maintenance: () => maintenance });
    try {
      const backup = backups.create(owner, "copy"); await backups.drain();
      const restores = new RestoreOperations(backups, appPaths.databasePath, attachments, { authentication: () => store.getAuthenticationPolicy(), executionMode: () => authentication.mode(),
        enterMaintenance: () => { maintenance = true; }, restart: async execute => { work = execute; }, refused: vi.fn(), failure: vi.fn() });
      await restores.accept({ owner, backupId: backup.backupId, key: "restore-one" }, async () => {});
      restores.launch();
      // The replacement needs the controller's restart; with the store open it stops at the pending handoff.
      const execute = () => { if (!work) throw new Error("No handoff was launched."); work(); };
      expect(execute).toThrow(/already running/);
    } finally { await backups.close(); store.close(); }
    expect(() => assertBackupHandoffCompleted(appPaths.databasePath)).toThrow(BackupHandoffPendingError);

    const database = () => createHash("sha256").update(readFileSync(appPaths.databasePath)).digest("hex"), before = database();
    const tty = terminal(true);
    expect(bootstrapServiceInstallationToken(appPaths, { terminal: tty, locale: "en" })).toBe(false);
    expect(tty.output).toEqual([]);
    expect(database()).toBe(before);
    acquireControllerLock(appPaths.controllerLockPath).release();

    // The service's start, in its order (src/cli/index.ts): the handoff replay completes the restore, then the
    // ordinary opening refuses the restored database as fenced, before any token or listener.
    const handoff = recoverBackupHandoff(appPaths.databasePath, attachments, policy);
    expect(handoff?.state).toBe("executing");
    // The start holds the controller lock while it opens the store, as `main` does.
    const start = () => { const lock = acquireControllerLock(appPaths.controllerLockPath); try { openControllerStore(appPaths.databasePath, lock).close(); } finally { lock.release(); } };
    expect(start).toThrowError(expect.objectContaining({ code: "security_fence_recovery_required" }));
    // After `auth fence resume` the database needs the upgrade, and only after it does the start open it.
    await resumeFixtureSecurity(appPaths.databasePath, "token", { attachmentDirectory: attachments, upgrade: false });
    expect(start).toThrowError(expect.objectContaining({ code: "upgrade_required" }));
    await upgradeFixture(appPaths.databasePath, { attachmentDirectory: attachments });
    start();
  }, 30_000);

  it("fails the installation on an unreadable restore handoff record instead of skipping", () => {
    const appPaths = paths();
    mkdirSync(`${appPaths.databasePath}.backup-operations`, { recursive: true, mode: 0o700 });
    const tty = terminal(true);
    writeFileSync(handoffPath(appPaths), JSON.stringify({ payload: { format: 1 }, sha256: "0".repeat(64) }), { mode: 0o600 });
    expect(() => bootstrapServiceInstallationToken(appPaths, { terminal: tty, locale: "en" })).toThrow();
    writeRecord(handoffPath(appPaths), {
      format: 1, operationId: "11111111-1111-4111-8111-111111111111", createdAt: "2026-10-08T00:00:00.000Z", state: "executing",
      actor: { actorId: "local-cli", backupId: "backup-1", idempotencyKey: "restore-1" }, authentication: null, local: true,
    });
    const record = JSON.parse(readFileSync(handoffPath(appPaths), "utf8")) as { payload: Record<string, unknown>; sha256: string };
    writeFileSync(handoffPath(appPaths), JSON.stringify({ ...record, payload: { ...record.payload, state: "verified" } }), { mode: 0o600 });
    expect(() => bootstrapServiceInstallationToken(appPaths, { terminal: tty, locale: "en" })).toThrow("Corrupt backup operation record");
    expect(tty.output).toEqual([]);
    // The lock is released after the failure.
    acquireControllerLock(appPaths.controllerLockPath).release();
  });

  it("leaves a database held by another owner alone", () => {
    const appPaths = paths();
    const owner = new SqliteStateStore(appPaths.databasePath);
    const tty = terminal(true);
    try {
      expect(bootstrapServiceInstallationToken(appPaths, { terminal: tty, locale: "en" })).toBe(false);
    } finally {
      owner.close();
    }
    expect(tty.output).toEqual([]);
    acquireControllerLock(appPaths.controllerLockPath).release();
  });
});

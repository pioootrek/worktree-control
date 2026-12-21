import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAccountCommand, SessionDescribeError } from "@/cli/session-describe";
import { requestAdminSocket } from "@/server/admin-socket";
import { FileProviderConfiguration } from "@/server/authentication-provider-configuration";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { loadAuthenticationProvider, ProviderKnowledgeApplication } from "@/server/modules/authentication";
import { IdentityService } from "@/server/modules/identity";
import { KnowledgeService } from "@/server/modules/knowledge";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { Client, count, ISSUANCE, HUMAN_EMAIL, HUMAN_PASSWORD, readCommitted, readyIssuance } from "./fixture";
import { cliFixture, onlineCliFixture, type OnlineCliFixture } from "./cli-provider-fixture";
import { gate } from "./strict-fixture";
import type { ProofFaultInjection } from "../src/index";
import { createControllerServer } from "@/server/http-server";
import type { ControlService } from "@/server/control-service";
import type { DirectoryBrowser } from "@/server/directory-browser";
import { EventStream } from "@/server/events";
import { BrowserClient } from "./browser-authentication-fixture";
import { projectStatusWrite } from "./legacy-knowledge-probes";
import { disableSeededAccount, seedAgent, seedHuman, seedHumanKnowledge, seedKnowledgeProject } from "./account-seeds";

afterEach(() => vi.restoreAllMocks());
const enrollment = { email: HUMAN_EMAIL, name: "Human", password: HUMAN_PASSWORD };
const nextPassword = "fixture-new-cli-password-2";
const rows = (path: string, table: string) => readCommitted(path, db => db.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all());
const recovered = (path: string) => rows(path, "controller_audit_events")
  .filter(row => (row as { event_type: string }).event_type === "authentication.provider.password_recovered");
let peer = 1;
const client = (f: OnlineCliFixture) => new Client(f.runtime(), `198.19.0.${peer++}`);
/** The released receipt of `account enroll` and `account recover`: exactly the account and a fresh revision. */
const receipt = (accountId: string) => ({ accountId, revision: expect.stringMatching(/^[0-9a-f]{32}$/) });
/** The public error of an operation refusal; anything else (a success, another failure) fails the test. */
const refusal = (pending: Promise<unknown>): Promise<PublicOperationError> => pending.then(
  () => { throw new Error("Expected an operation refusal."); },
  (error: unknown) => { if (!(error instanceof SessionDescribeError)) throw error; return error.error; });

describe("protected CLI provider administration against actual SQLite/Better Auth", () => {
  it("runs offline without listeners, enrolls a seeded human, recovers and reopens preserved material", async () => {
    const f = cliFixture();
    let loads = 0;
    // The production offline composition, counting its loads; each offline command is one provider lifetime.
    const seams = { provider: { loadProvider: ((input: Parameters<typeof loadAuthenticationProvider>[0]) => { loads++; return loadAuthenticationProvider(input); }) as typeof loadAuthenticationProvider } };
    try {
      await f.configure(); const principalId = await f.create();
      const material = readFileSync(join(f.paths.dataDirectory, "authentication-provider.json"));
      for (const table of ["principal_credentials", "knowledge_project_grants", "knowledge_role_bindings", "authentication_ba_user"]) expect(count(f.paths.databasePath, table)).toBe(0);
      expect(await f.run(["status", "--principal-id", principalId])).toMatchObject({ maintenance: "not_loaded", principal: { id: principalId, enrollment: "absent" } });
      for (const retired of [["owner", "create"], ["human", "create"], ["enroll", "--principal-id", principalId, ...f.input(enrollment)],
        ["recover", "--principal-id", principalId, ...f.input({ newPassword: nextPassword })]]) {
        await expect(f.run(retired)).rejects.toMatchObject({ code: "invalid_input" });
      }
      // Outside better-auth the account verbs are refused before the provider is loaded.
      expect(await refusal(f.account(["enroll", principalId, ...f.input(enrollment)], seams))).toMatchObject({ reason: "accounts_not_enabled", effect: "not_started" });
      expect(loads).toBe(0);
      for (const table of ["principal_credentials", "knowledge_project_grants", "authentication_ba_user"]) expect(count(f.paths.databasePath, table)).toBe(0);
      expect(await f.enableAccounts()).toMatchObject({ mode: "better-auth", configuredMode: "better-auth" });
      const enrolled = await f.account(["enroll", principalId, ...f.input(enrollment)], seams);
      expect(enrolled).toEqual(receipt(principalId));
      const user = rows(f.paths.databasePath, "authentication_ba_user"), account = rows(f.paths.databasePath, "authentication_ba_account");
      const recovery = await f.account(["recover", principalId, ...f.input({ newPassword: nextPassword })], seams);
      expect(recovery).toEqual(receipt(principalId)); expect(recovery.revision).not.toBe(enrolled.revision);
      expect(loads).toBe(2); expect(recovered(f.paths.databasePath)).toHaveLength(1);
      expect(rows(f.paths.databasePath, "authentication_ba_user")).toEqual(user);
      expect(rows(f.paths.databasePath, "authentication_ba_account").map(row => (row as { id: string }).id)).toEqual(account.map(row => (row as { id: string }).id));
      expect(readFileSync(join(f.paths.dataDirectory, "authentication-provider.json"))).toEqual(material);
      expect(existsSync(f.paths.adminSocketPath)).toBe(false); expect(existsSync(f.paths.controllerLockPath)).toBe(false);
      expect(existsSync(`${f.paths.databasePath}.owner.lock`)).toBe(false);
      const store = new SqliteStateStore(f.paths.databasePath), config = new FileProviderConfiguration(join(f.paths.dataDirectory, "authentication-provider.json")).read()!;
      await readyIssuance(store);
      const runtime = await loadAuthenticationProvider({ entry: config.entry, providerId: "better-auth", storage: store.authenticationProviderStorage(), ...ISSUANCE,
        options: { baseURL: config.baseURL, secret: config.secret, clientIpHeader: "x-worktree-control-client-ip" } });
      try {
        expect((await new Client(runtime, "198.19.1.1").signIn()).status).toBe(401);
        expect((await new Client(runtime, "198.19.1.2").signIn(nextPassword)).status).toBe(200);
      } finally { await runtime.dispose(); await store.closeAfterDrain(); }
    } finally { f.remove(); }
  });

  it.each(["open", "token"] as const)("refuses account operations in active %s mode without a provider load and leaves active/pending authority unchanged", async mode => {
    const f = await onlineCliFixture({ mode });
    try {
      const initial = await f.runCore(() => f.authentication.status());
      await f.runCore(() => f.authentication.setMode(mode === "open" ? "token" : "open", "fixture"));
      const pending = await f.runCore(() => f.authentication.status());
      expect((await f.run(["status"])).maintenance).toBe("not_loaded"); expect(f.loads()).toBe(0);
      for (const args of [["enroll", f.principalId, ...f.input(enrollment)], ["recover", f.principalId, ...f.input({ newPassword: nextPassword })],
        ["recover", "missing-human", ...f.input({ newPassword: nextPassword })]]) {
        expect(await refusal(f.account(args))).toMatchObject({ reason: "accounts_not_enabled", effect: "not_started" });
      }
      expect(f.loads()).toBe(0); expect(await f.runCore(() => f.authentication.status())).toEqual(pending);
      expect(initial.activeMode).toBe(mode);
      if (mode === "token") expect(await f.runCore(() => f.authentication.authenticateInstallation(f.token))).not.toBeNull();
      expect((await f.run(["status", "--principal-id", f.principalId])).principal).toEqual({ id: f.principalId, kind: "human", status: "active", enrollment: "absent" });
      for (const table of ["authentication_ba_user", "authentication_provider_subjects"]) expect(count(f.paths.databasePath, table)).toBe(0);
      expect(() => new SqliteStateStore(f.paths.databasePath)).toThrow();
      await expect(f.runCore(() => f.authentication.setMode("better-auth", "fixture"))).rejects.toMatchObject({ code: "provider_unavailable" });
      expect(f.loads()).toBe(0);
    } finally { await f.close(); }
  });

  it("shares one lazy initialization between concurrent account operations in active better-auth mode", async () => {
    const held = gate();
    const f = await onlineCliFixture({ beforeLoad: () => held.opened });
    try {
      expect(await f.runCore(() => f.authentication.status())).toMatchObject({ activeMode: "better-auth", configuredMode: "better-auth", restartRequired: false });
      const second = await f.create();
      expect((await f.run(["status"])).maintenance).toBe("not_loaded"); expect(f.loads()).toBe(0);
      const first = f.account(["enroll", f.principalId, ...f.input(enrollment)]);
      await vi.waitFor(() => expect(f.loads()).toBe(1));
      const other = f.account(["enroll", second, ...f.input({ ...enrollment, email: "second@fixture.invalid", name: "Second" })]);
      // A refused target needs no provider: it is answered while the one load is still held.
      expect(await refusal(f.account(["recover", "missing-human", ...f.input({ newPassword: nextPassword })])))
        .toMatchObject({ category: "not_found", reason: "account_not_found", effect: "not_started" });
      held.open();
      expect(await first).toEqual(receipt(f.principalId)); expect(await other).toEqual(receipt(second));
      expect(f.loads()).toBe(1);
      expect(count(f.paths.databasePath, "authentication_ba_user")).toBe(2); expect(count(f.paths.databasePath, "authentication_provider_subjects")).toBe(2);
      for (const id of [f.principalId, second]) {
        expect((await f.run(["status", "--principal-id", id])).principal).toEqual({ id, kind: "human", status: "active", enrollment: "active" });
      }
      expect((await client(f).signIn()).status).toBe(200);
      expect(() => new SqliteStateStore(f.paths.databasePath)).toThrow();
      await f.configure("https://next.test", "preserve");
      expect(await f.run(["status"])).toMatchObject({ maintenance: "ready", configurationRestartRequired: true });
      expect(await refusal(f.account(["recover", f.principalId, ...f.input({ newPassword: nextPassword })])))
        .toMatchObject({ reason: "provider_unavailable", effect: "not_started" });
      expect(recovered(f.paths.databasePath)).toHaveLength(0); expect(f.loads()).toBe(1);
    } finally { held.open(); await f.close(); }
  });

  it("reports a real enrollment rolled back after a user write as an unknown outcome, preserves principal, then permits an explicit healthy retry", async () => {
    const faults: ProofFaultInjection = { afterProvisionedUser: async () => { throw new Error("sentinel-private-password"); } }, f = await onlineCliFixture({ faults });
    try {
      const before = rows(f.paths.databasePath, "controller_audit_events");
      // Past the declared commit point every failure is an unknown outcome, even one the provider rolled back.
      const failed = await refusal(f.account(["enroll", f.principalId, ...f.input(enrollment)]));
      expect(failed).toMatchObject({ reason: "provider_failed", effect: "unknown" }); expect(JSON.stringify(failed)).not.toContain("sentinel");
      expect(count(f.paths.databasePath, "authentication_ba_user")).toBe(0); expect(count(f.paths.databasePath, "authentication_ba_account")).toBe(0);
      expect(count(f.paths.databasePath, "authentication_provider_subjects")).toBe(0);
      expect(rows(f.paths.databasePath, "controller_audit_events")).toEqual(before);
      expect(await f.runCore(() => f.store.getPrincipal(f.principalId))).toMatchObject({ status: "active" });
      faults.afterProvisionedUser = undefined;
      expect(await f.account(["enroll", f.principalId, ...f.input(enrollment)])).toEqual(receipt(f.principalId));
      expect(await refusal(f.account(["enroll", f.principalId, ...f.input({ ...enrollment, password: nextPassword })])))
        .toMatchObject({ category: "conflict", reason: "subject_conflict", effect: "not_started" });
      await f.runtime().revokeSubject({ principalId: f.principalId, actor: "fixture" });
      expect(await f.run(["status", "--principal-id", f.principalId])).toMatchObject({ principal: { enrollment: "revoked" } });
      expect(await refusal(f.account(["enroll", f.principalId, ...f.input(enrollment)]))).toMatchObject({ category: "conflict", reason: "subject_conflict", effect: "not_started" });
      expect(await refusal(f.account(["recover", f.principalId, ...f.input({ newPassword: nextPassword })]))).toMatchObject({ category: "conflict", reason: "not_linked", effect: "not_started" });
      expect(recovered(f.paths.databasePath)).toHaveLength(0); expect(f.loads()).toBe(1);
    } finally { await f.close(); }
  });

  it("recovers >100 actual sessions immediately, preserves IDs/grants/tombstones and keeps provider actors unprivileged", async () => {
    const f = await onlineCliFixture();
    try {
      await f.account(["enroll", f.principalId, ...f.input(enrollment)]);
      const credentials = [];
      for (let index = 0; index < 101; index++) {
        const c = client(f); expect((await c.signIn()).status).toBe(200); credentials.push(c.cookieHeader());
      }
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(101);
      const identity = new IdentityService(f.store, undefined, undefined, undefined, undefined, f.store, f.runtime());
      const project = await f.runCore(() => {
        const p = seedKnowledgeProject(f.store, "CLI grant");
        seedHumanKnowledge(f.store, f.principalId, p.id, ["knowledge:read", "knowledge:write"]);
        return p;
      });
      const before = Object.fromEntries(["remote_principals", "knowledge_project_grants", "knowledge_role_bindings", "principal_credentials", "authentication_provider_subjects"].map(table => [table, rows(f.paths.databasePath, table)]));
      const users = rows(f.paths.databasePath, "authentication_ba_user");
      // A pending next-start selection changes nothing for the active better-auth boot.
      await f.runCore(() => f.authentication.setMode("token", "fixture"));
      expect(await f.account(["recover", f.principalId, ...f.input({ newPassword: nextPassword })])).toEqual(receipt(f.principalId));
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(0);
      for (const cookie of credentials) expect(await client(f).resolve(cookie)).toBeNull();
      expect((await client(f).signIn()).status).toBe(401);
      const current = client(f); expect((await current.signIn(nextPassword)).status).toBe(200);
      const actor = await f.runtime().authenticate(new Headers({ cookie: current.cookieHeader() }));
      expect(actor).toMatchObject({ principalId: f.principalId, credentialId: null, authenticationMethod: "provider_session" });
      const app = new ProviderKnowledgeApplication(f.store.admission, identity, new KnowledgeService(f.store, identity));
      expect((await app.describeIdentity(actor!)).knowledgeGrants).toEqual([{ projectId: project.id, permissions: ["knowledge:read", "knowledge:write"] }]);
      // The legacy agent token writers are removed (D3-1c); the remaining worker token writer refuses the recovered human.
      for (const retired of ["issueAgentToken", "issueRuntimeCredential", "rotateRuntimeCredential", "revokeCredential"]) expect(retired in identity, retired).toBe(false);
      await expect(f.runCore(() => identity.issueWorkerToken({ principalId: "agent", label: "denied" }, actor!))).rejects.toMatchObject({ code: "owner_authentication_required" });
      for (const [table, snapshot] of Object.entries(before)) expect(rows(f.paths.databasePath, table)).toEqual(snapshot);
      expect(rows(f.paths.databasePath, "authentication_ba_user")).toEqual(users);
      await f.runCore(() => seedHumanKnowledge(f.store, f.principalId, project.id, "revoke"));
      const tombstones = rows(f.paths.databasePath, "knowledge_role_bindings"), grants = rows(f.paths.databasePath, "knowledge_project_grants");
      expect(await f.account(["recover", f.principalId, ...f.input({ newPassword: HUMAN_PASSWORD })])).toEqual(receipt(f.principalId));
      expect(rows(f.paths.databasePath, "knowledge_role_bindings")).toEqual(tombstones);
      expect(rows(f.paths.databasePath, "knowledge_project_grants")).toEqual(grants);
      const relogin = client(f); await relogin.signIn(); const denied = await f.runtime().authenticate(new Headers({ cookie: relogin.cookieHeader() }));
      expect((await app.describeIdentity(denied!)).knowledgeGrants).toEqual([]);
      // The legacy tasks read left the envelope in D3-2b; its surviving status write shows the tombstoned membership.
      await expect(app.execute(projectStatusWrite(project.id, "after-recovery"), denied!)).rejects.toMatchObject({ code: "knowledge_forbidden" });
    } finally { await f.close(); }
  });

  it("rolls back recovery atomically and refuses revoked principals/mappings without reactivation", async () => {
    const faults: ProofFaultInjection = {}, f = await onlineCliFixture({ faults });
    try {
      await f.account(["enroll", f.principalId, ...f.input(enrollment)]);
      const c = client(f); await c.signIn(); const before = rows(f.paths.databasePath, "controller_audit_events");
      faults.beforeRecoveryCommit = async () => { throw new Error("sentinel-recovery-password"); };
      // The fault is past the declared commit point: rolled back, and reported as an unknown outcome.
      const failed = await refusal(f.account(["recover", f.principalId, ...f.input({ newPassword: nextPassword })]));
      expect(failed).toMatchObject({ reason: "provider_failed", effect: "unknown" }); expect(JSON.stringify(failed)).not.toContain("sentinel");
      expect(await c.resolve()).not.toBeNull(); expect((await client(f).signIn()).status).toBe(200);
      expect(rows(f.paths.databasePath, "controller_audit_events")).toEqual(before);
      faults.beforeRecoveryCommit = undefined;
      await f.runCore(() => disableSeededAccount(f.store, f.principalId));
      const accounts = rows(f.paths.databasePath, "authentication_ba_account"), sessions = rows(f.paths.databasePath, "authentication_ba_session");
      expect(await refusal(f.account(["recover", f.principalId, ...f.input({ newPassword: nextPassword })])))
        .toMatchObject({ category: "conflict", reason: "account_disabled", effect: "not_started" });
      expect(rows(f.paths.databasePath, "authentication_ba_account")).toEqual(accounts); expect(rows(f.paths.databasePath, "authentication_ba_session")).toEqual(sessions);
      await expect(f.run(["status", "--principal-id", f.principalId])).resolves.toMatchObject({ principal: { id: f.principalId, kind: "human", status: "revoked" } });
      // A disabled human neither keeps a session nor gets one from the still-mapped password.
      expect(await c.resolve()).toBeNull();
      const late = client(f); await late.signIn(); expect(await late.resolve()).toBeNull();
    } finally { await f.close(); }
  });

  it("transports committed notifier failure through actual socket and CLI as an unknown outcome without replay or sentinel disclosure", async () => {
    let invalidationCalls = 0;
    const f = await onlineCliFixture({ onInvalidation: () => { invalidationCalls++; throw new Error("sentinel-signing-secret"); } });
    try {
      await f.account(["enroll", f.principalId, ...f.input(enrollment)]);
      const c = client(f); await c.signIn();
      const error = await f.account(["recover", f.principalId, ...f.input({ newPassword: nextPassword })]).catch(thrown => thrown);
      expect(error).toBeInstanceOf(SessionDescribeError);
      expect((error as SessionDescribeError).error).toMatchObject({ reason: "provider_outcome_unconfirmed", effect: "unknown" });
      expect(String(error)).not.toContain("sentinel"); expect(JSON.stringify((error as SessionDescribeError).error)).not.toContain("sentinel");
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(0); expect(await c.resolve()).toBeNull();
      expect(invalidationCalls).toBeGreaterThan(0);
      expect(recovered(f.paths.databasePath)).toHaveLength(1);
    } finally { await f.close(); }
  });

  it("does not regenerate absent configuration when an installation already has provider data", async () => {
    const f = cliFixture();
    try {
      await f.configure(); const id = await f.create(); await f.enableAccounts();
      expect(await f.account(["enroll", id, ...f.input(enrollment)])).toEqual(receipt(id));
      rmSync(join(f.paths.dataDirectory, "authentication-provider.json"));
      await expect(f.configure()).rejects.toMatchObject({ code: "configuration_restore_required" });
      expect(await refusal(f.account(["recover", id, ...f.input({ newPassword: nextPassword })]))).toMatchObject({ reason: "provider_unavailable", effect: "not_started" });
      expect(existsSync(join(f.paths.dataDirectory, "authentication-provider.json"))).toBe(false);
      expect(recovered(f.paths.databasePath)).toHaveLength(0);
    } finally { f.remove(); }
  });

  it("refuses retired owner rows and wrong principal kinds, projects no owner and never maps duplicate email", async () => {
    const f = await onlineCliFixture();
    try {
      const second = await f.runCore(() => {
        expect(() => f.store.savePrincipal({ id: "historical-owner", kind: "owner", status: "active" }, "fixture")).toThrow();
        seedAgent(f.store, "machine-agent"); return seedHuman(f.store);
      });
      expect(await f.run(["status"])).not.toHaveProperty("owner");
      await expect(f.run(["status", "--principal-id", "historical-owner"])).rejects.toMatchObject({ code: "principal_unavailable" });
      // Wrong targets are refused in the preflight, before the provider is loaded.
      expect(await refusal(f.account(["enroll", "machine-agent", ...f.input(enrollment)]))).toMatchObject({ category: "invalid_request", reason: "invalid_account_kind", effect: "not_started" });
      expect(await refusal(f.account(["enroll", "historical-owner", ...f.input(enrollment)]))).toMatchObject({ category: "not_found", reason: "account_not_found", effect: "not_started" });
      expect(f.loads()).toBe(0);
      expect(await f.account(["enroll", f.principalId, ...f.input(enrollment)])).toEqual(receipt(f.principalId));
      expect(await refusal(f.account(["enroll", second, ...f.input(enrollment)]))).toMatchObject({ category: "conflict", reason: "email_in_use", effect: "not_started" });
      expect(await f.run(["status", "--principal-id", second])).toMatchObject({ principal: { enrollment: "absent" } });
      expect(count(f.paths.databasePath, "authentication_ba_user")).toBe(1); expect(count(f.paths.databasePath, "authentication_provider_subjects")).toBe(1);
      for (const retired of [["owner", "create"], ["human", "create"], ["human", "list"], ["human", "disable", "--principal-id", second],
        ["enroll", "--principal-id", second, ...f.input({ ...enrollment, email: "second@fixture.invalid" })], ["recover", "--principal-id", f.principalId, ...f.input({ newPassword: nextPassword })]]) {
        await expect(f.run(retired)).rejects.toMatchObject({ code: "invalid_input" });
      }
      expect(count(f.paths.databasePath, "authentication_ba_user")).toBe(1); expect(recovered(f.paths.databasePath)).toHaveLength(0); expect(f.loads()).toBe(1);
    } finally { await f.close(); }
  });

  it("keeps production public login unavailable after real account administration and rejects forged private fields and retired bodies", async () => {
    const f = await onlineCliFixture();
    const http = createControllerServer({ service: {} as ControlService, authentication: f.authentication,
      identity: new IdentityService(f.store), admission: f.store.admission, directoryBrowser: {} as DirectoryBrowser,
      events: new EventStream(f.store.admission), webRoot: f.root, host: "127.0.0.1", port: 0, accessToken: "fixture",
      mcpStatus: () => ({ phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }) });
    try {
      for (const action of ["status", "owner-create", "human-create", "human-list", "human-disable", "enroll", "recover"]) {
        for (const extra of ["actor", "subject", "role", "faultInjection", "mode", "credentialId"]) {
          await expect(requestAdminSocket(f.paths.adminSocketPath, { command: "auth-provider", action, [extra]: "sentinel" }))
            .rejects.toMatchObject({ code: "invalid_input" });
        }
      }
      for (const action of ["owner-create", "human-create", "human-list", "human-disable"]) {
        await expect(requestAdminSocket(f.paths.adminSocketPath, { command: "auth-provider", action, principalId: f.principalId }))
          .rejects.toMatchObject({ code: "invalid_input" });
      }
      // The retired provider bodies (D3-1d) are invalid input like any unknown action, with no alias to account.enroll/recover.
      for (const body of [{ command: "auth-provider", action: "enroll", principalId: f.principalId, input: enrollment },
        { command: "auth-provider", action: "recover", principalId: f.principalId, input: { newPassword: nextPassword } }]) {
        await expect(requestAdminSocket(f.paths.adminSocketPath, body)).rejects.toMatchObject({ code: "invalid_input" });
      }
      expect(f.loads()).toBe(0); expect(count(f.paths.databasePath, "authentication_ba_user")).toBe(0);
      expect(await f.account(["enroll", f.principalId, ...f.input(enrollment)])).toEqual(receipt(f.principalId));
      expect(await f.account(["recover", f.principalId, ...f.input({ newPassword: nextPassword })])).toEqual(receipt(f.principalId));
      const socket = join(f.root, "public.sock");
      await new Promise<void>(resolve => { http.server.listen(socket, resolve); });
      const browser = new BrowserClient(socket);
      expect(await browser.call("/api/auth/status", { method: "GET" })).toMatchObject({ status: 200, body: { mode: "better-auth", loginAvailable: false } });
      for (const path of ["/api/auth/sign-in/email", "/api/auth/enroll", "/api/auth/recover", "/api/auth/provider", "/api/auth/mode"]) {
        expect(await browser.call(path, { body: { command: "auth-provider", action: "recover", principalId: f.principalId, input: { newPassword: HUMAN_PASSWORD } } }))
          .toMatchObject({ status: 401, body: { code: "invalid_credential" } });
      }
      expect(f.loads()).toBe(1); expect(count(f.paths.databasePath, "principal_credentials")).toBe(0);
      expect(recovered(f.paths.databasePath)).toHaveLength(1);
      expect((await client(f).signIn(nextPassword)).status).toBe(200);
    } finally { await http.close(); await f.close(); }
  });

  it("never replays a recovery after the private IPC broke past its commit point and reports an unknown outcome, never a rollback", async () => {
    const entered = gate(), resume = gate(), faults: ProofFaultInjection = {}, f = await onlineCliFixture({ faults });
    // Every controller-side connection from the start: a later request may reuse a kept-alive one.
    const sockets = new Set<Socket>();
    f.admin.server.on("connection", (connection: Socket) => { sockets.add(connection); connection.once("close", () => { sockets.delete(connection); }); });
    try {
      await f.account(["enroll", f.principalId, ...f.input(enrollment)]);
      faults.beforeRecoveryCommit = async () => { entered.open(); await resume.opened; };
      const lines: string[] = [], errors: string[] = [];
      const call = runAccountCommand(["recover", f.principalId, ...f.input({ newPassword: nextPassword }), "--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory],
        { write: line => { lines.push(line); }, reportError: line => { errors.push(line); } }).catch(error => error);
      // Past both decision points, inside the provider's transaction: the controller side of the connection breaks.
      await entered.opened;
      for (const connection of sockets) connection.destroy();
      const failure = await call;
      expect(failure).toBeInstanceOf(SessionDescribeError);
      expect((failure as SessionDescribeError).error).toEqual({ category: "outcome_unknown", status: expect.any(Number), reason: "admin_outcome_unknown", retry: expect.any(String), effect: "unknown" });
      expect(lines).toEqual([]); expect(errors).toEqual([]);
      resume.open();
      await vi.waitFor(() => expect(recovered(f.paths.databasePath)).toHaveLength(1));
      expect((await client(f).signIn(nextPassword)).status).toBe(200);
      expect(recovered(f.paths.databasePath)).toHaveLength(1);
    } finally { resume.open(); await f.close(); }
  });
});

import { AdminRequestError, requestAdminSocket } from "@/server/admin-socket";
import { SessionDescribeError } from "@/cli/session-describe";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { composeIsolatedBrowserAuthentication } from "@/server/bootstrap/authentication";
import { createControllerServer } from "@/server/http-server";
import { createMcpControllerServer } from "@/server/mcp-http-server";
import { EventStream } from "@/server/events";
import type { ControlService } from "@/server/control-service";
import type { DirectoryBrowser } from "@/server/directory-browser";
import { ProviderAdminError } from "@/server/modules/authentication";
import type { ProviderSessionActor } from "@/server/modules/identity";
import { KnowledgeService } from "@/server/modules/knowledge";
import { knowledgePermissions } from "@/shared/contracts/authorization";
import { runtimeActions } from "@/shared/contracts/runtime-access";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import { aroundBrowser, BrowserClient, TRANSPORT_LIMITS } from "./browser-authentication-fixture";
import { cliFixture, onlineCliFixture } from "./cli-provider-fixture";
import { count, ORIGIN, HUMAN_PASSWORD, readCommitted } from "./fixture";
import { enrollTotp, enrollPasskey, passkeyLogin } from "./browser-factor-helpers";
import { factorOptions, STEP } from "./integrated-fixture";
import { gate } from "./strict-fixture";
import { disableSeededAccount, SEED_AUTHOR, seedHuman } from "./account-seeds";
import { legacyMemberships, RETIRED_ACCESS_ACTIONS, retiredAccessArgv } from "./legacy-memberships";
import { projectStatusWrite } from "./legacy-knowledge-probes";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
let peer = 1;
const email = (n: number) => `human${n}@fixture.invalid`;
const enroll = (n: number) => ({ email: email(n), name: `Human ${n}`, password: HUMAN_PASSWORD });
// Humans come from the account.create writer (D3-1a); provider administration no longer creates, lists or disables them.
const create = (f: Awaited<ReturnType<typeof onlineCliFixture>>) => f.runCore(() => seedHuman(f.store));
const disable = (f: Awaited<ReturnType<typeof onlineCliFixture>>, id: string) => f.runCore(() => disableSeededAccount(f.store, id));
const retired = [["human", "create"], ["human", "list"], ["human", "list", "--limit", "1"], ["human", "disable", "--principal-id", "p"], ["owner", "create"]];
async function project(f: Awaited<ReturnType<typeof onlineCliFixture>>, id: string) {
  await f.runCore(() => f.store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, "fixture"));
  return id;
}
/** The released receipt of `account enroll` and `account recover` (D3-1d): exactly the account and a fresh revision. */
const receipt = (accountId: string) => ({ accountId, revision: expect.stringMatching(/^[0-9a-f]{32}$/) });
/** The public error of an operation refusal; a success or any other failure fails the test. */
const refusal = (pending: Promise<unknown>): Promise<PublicOperationError> => pending.then(
  () => { throw new Error("Expected an operation refusal."); },
  (error: unknown) => { if (!(error instanceof SessionDescribeError)) throw error; return error.error; });
const notEnabled = { category: "unavailable", reason: "accounts_not_enabled", effect: "not_started" } as const;
/** One provider audit event type: author, account, the change's revision and the author's method. */
const providerEvents = (path: string, eventType: string) => readCommitted(path, db => db.prepare("SELECT actor,json_extract(details_json,'$.principalId') account,"
  + "json_extract(details_json,'$.revision') revision,json_extract(details_json,'$.authenticationMethod') method FROM controller_audit_events WHERE event_type=? ORDER BY id").all(eventType));
const sessionsOf = (path: string, principalId: string) => readCommitted(path, db => (db.prepare("SELECT count(*) n FROM authentication_ba_session s "
  + "JOIN authentication_provider_subjects m ON m.subject=s.userId WHERE m.principal_id=?").get(principalId) as { n: number }).n);
const OPEN_SEED_ACTOR = "human-account-open-seed";
/**
 * Sign-ins for an open-boot negative control. account.enroll needs better-auth and is refused here before any
 * effect (checked first), so the sign-ins are seeded test-only on THIS owner's own provider lifetime: its supported
 * `prepareBrowserAuthentication` runs the one guarded load of the pinned configuration, and the runtime's low-level
 * protected `provisionLocal` checks the active human with no provider history and links it in the guarded borrow.
 * No account operation succeeds in open boot, and nothing is added to the product.
 */
async function seedOpenSignIns(f: Awaited<ReturnType<typeof onlineCliFixture>>, humans: ReadonlyArray<readonly [string, number]>) {
  expect(await f.runCore(() => f.authentication.mode())).toBe("open");
  for (const [id, n] of humans) expect(await refusal(f.account(["enroll", id, ...f.input(enroll(n))]))).toMatchObject(notEnabled);
  expect(f.loads()).toBe(0); expect(count(f.paths.databasePath, "authentication_ba_user")).toBe(0);
  await f.administration.prepareBrowserAuthentication({ origin: ORIGIN, knowledge: new KnowledgeService(f.store, f.administration.identity) });
  expect(f.loads()).toBe(1);
  for (const [id, n] of humans) {
    const { subject } = await f.runtime().provisionLocal({ principalId: id, ...enroll(n), actor: OPEN_SEED_ACTOR });
    expect(readCommitted(f.paths.databasePath, db => db.prepare("SELECT subject,status FROM authentication_provider_subjects WHERE principal_id=?").all(id)))
      .toEqual([{ subject, status: "active" }]);
  }
  expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(0);
}
const membership = (principalId: string, id: string, expectedRevision = 0, role = "operator", permissions = ["knowledge:read", "knowledge:write"]) =>
  ({ principalId, scope: { kind: "knowledge-project", id }, expectedRevision, role, permissions });
/**
 * The deferred human Knowledge membership through the store's own CAS writer in one admitted core phase
 * (legacy-memberships.ts); the provider knowledge-access actions that wrote it are retired (D3-1b).
 */
async function set(f: Awaited<ReturnType<typeof onlineCliFixture>>, input: ReturnType<typeof membership>) { return legacyMemberships(f.store).knowledge.set(input); }
async function setup(options: Parameters<typeof onlineCliFixture>[0] = {}) {
  const f = await onlineCliFixture(options);
  let cleanupHttp: ReturnType<typeof createControllerServer> | undefined;
  try {
  const h1 = await create(f), h2 = await create(f), k1 = await project(f, "k1"), k2 = await project(f, "k2");
  if ((options.mode ?? "better-auth") === "better-auth") {
    // The operator enrolls both sign-ins through account.enroll on the private socket; that issues no session.
    for (const [id, n] of [[h1, 1], [h2, 2]] as const) expect(await f.account(["enroll", id, ...f.input(enroll(n))])).toEqual(receipt(id));
    expect(providerEvents(f.paths.databasePath, "authentication.provider.account_provisioned")).toEqual([h1, h2]
      .map(account => ({ actor: OPERATOR_PRINCIPAL_ID, account, revision: expect.stringMatching(/^[0-9a-f]{32}$/), method: "local_socket" })));
    expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(0);
  } else await seedOpenSignIns(f, [[h1, 1], [h2, 2]]);
  const composed = composeIsolatedBrowserAuthentication({ store: f.store, authentication: f.authentication,
    runtime: f.runtime(), origin: ORIGIN, admission: f.store.admission, maxInFlight: 8,
    trustedFixturePeer: `198.18.10.${peer++}`, limits: TRANSPORT_LIMITS });
  const http = createControllerServer({ service: {} as ControlService, directoryBrowser: {} as DirectoryBrowser,
    identity: composed.identity, authentication: f.authentication, browserAuthentication: composed.browserAuthentication,
    admission: f.store.admission, events: new EventStream(f.store.admission), webRoot: f.root, host: "127.0.0.1", port: 0, accessToken: "fixture",
    mcpStatus: () => ({ phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }) });
  cleanupHttp = http;
  const path = join(f.root, "human-browser.sock");
  await new Promise<void>((resolve, reject) => { http.server.once("error", reject); http.server.listen(path, resolve); });
  const a = new BrowserClient(path), b = new BrowserClient(path);
  expect(await a.login(HUMAN_PASSWORD, email(1))).toMatchObject({ status: 200, body: { authenticated: true } });
  expect(await b.login(HUMAN_PASSWORD, email(2))).toMatchObject({ status: 200, body: { authenticated: true } });
  expect(await a.session()).toMatchObject({ status: 200, body: { principal: { id: h1, kind: "human" } } });
  expect(await b.session()).toMatchObject({ status: 200, body: { principal: { id: h2, kind: "human" } } });
  const actor = async (client: BrowserClient) => { const value = await f.runtime().authenticate(new Headers({ cookie: client.cookie })); expect(value).not.toBeNull(); return value!; };
  return { ...f, h1, h2, k1, k2, a, b, ...composed, actor, close: async () => { await http.close(); await f.close(); } };
  } catch (error) { await cleanupHttp?.close(); await f.close(); throw error; }
}
const content = (client: BrowserClient, operation: string, input: unknown) => client.call("/api/knowledge", { body: { operation, input } });
const task = (projectId: string, key = "write") => ({ projectId, title: "visible needle", description: "human content", idempotencyKey: key });
/** The surviving legacy write on the cookie route (D3-2b): a project status write, archive at odd revisions, restore at even. */
const statusWrite = (client: BrowserClient, projectId: string, key: string, expectedRevision = 1) => client.call("/api/knowledge", { body: projectStatusWrite(projectId, key, expectedRevision) });
const projectRow = (path: string, id: string) => readCommitted(path, db => db.prepare("SELECT status,revision FROM knowledge_projects WHERE id=?").get(id));
/** Every Knowledge name this cookie route no longer serves for a project (D3-2b), with otherwise valid input. */
const retiredOn = (projectId: string) => [["projects", {}], ["project", { projectId }], ["tasks", { projectId, query: "needle" }],
  ["search", { projectId, query: "needle" }], ["history", { projectId, recordKind: "project", recordId: projectId }],
  ["create_task", task(projectId, "retired")], ["create_thread", { projectId, title: "Retired", body: "Retired", idempotencyKey: "retired" }]] as const;
async function sql(f: Awaited<ReturnType<typeof onlineCliFixture>>, sql: string, values: Array<string | number | null> = []) {
  const storage = f.store.authenticationProviderStorage(), connection = storage.createProviderConnection();
  try { await storage.borrow(async () => { connection.prepare(sql).run(values); }); } finally { connection.close(); }
}

/** The exact status and JSON body the legacy admin channel writes, bounded by a deadline. */
function rawAdmin(socketPath: string, body: unknown, timeoutMs: number) {
  return new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
    const payload = JSON.stringify(body);
    const call = httpRequest({ socketPath, path: "/auth", method: "POST", timeout: timeoutMs,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => {
        try { resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); } catch (error) { reject(error); }
      });
    });
    call.on("timeout", () => call.destroy(Error("raw admin request timed out")));
    call.on("error", reject); call.end(payload);
  });
}

describe("protected ordinary humans and real isolated Knowledge cookies", () => {
  it("shares offline/private-IPC lifecycle and legacy memberships without importing a provider, and refuses the retired access actions", async () => {
    const f = cliFixture();
    try {
      const human = { id: await f.create() };
      const now = new Date().toISOString();
      await f.offline(store => store.saveKnowledgeProject({ id: "k", name: "k", status: "active", revision: 1, createdAt: now, updatedAt: now }, "fixture"));
      // Offline, under the held controller lock: the deferred membership through the store's own writer.
      expect(await f.offline(store => legacyMemberships(store).knowledge.set(membership(human.id, "k")))).toMatchObject({ revision: 1 });
      const listed = await f.offline(store => legacyMemberships(store).knowledge.list({ principalId: human.id }));
      expect(listed).toMatchObject({ items: [{ revision: 1 }], nextAfter: null });
      expect(await f.run(["status", "--principal-id", human.id])).toMatchObject({ principal: { id: human.id, kind: "human", status: "active", enrollment: "absent" } });
      // Every retired provider action, account and access alike, is invalid input before ownership: nothing changes.
      for (const args of [...retired, ...retiredAccessArgv(f.input, human.id, "k", "r")]) await expect(f.run(args), args.join(" ")).rejects.toMatchObject({ code: "invalid_input" });
      expect(await f.offline(store => legacyMemberships(store).knowledge.list({ principalId: human.id }))).toEqual(listed);
      expect(await f.offline(store => legacyMemberships(store).runtime.list({ principalId: human.id }))).toEqual({ items: [], nextAfter: null });
      expect(count(f.paths.databasePath, "principal_credentials")).toBe(0); expect(count(f.paths.databasePath, "authentication_ba_user")).toBe(0);
      expect(count(f.paths.databasePath, "account_grants")).toBe(0);
    } finally { f.remove(); }
    const online = await onlineCliFixture({ beforeLoad: async () => { throw Error("must not load"); } });
    try {
      const id = await create(online), k = await project(online, "k"), legacy = legacyMemberships(online.store);
      await set(online, membership(id, k));
      expect(await legacy.knowledge.list({ principalId: id })).toMatchObject({ items: [{ revision: 1 }], nextAfter: null });
      await legacy.knowledge.revoke({ principalId: id, scope: { kind: "knowledge-project", id: k }, expectedRevision: 1 });
      // Strict input as the retired facade: a supplementary field, a foreign scope or a wrong kind is invalid before any write.
      for (const input of [{ ...membership(id, k, 2), actor: "local-cli" }, { ...membership(id, k, 2), scope: { kind: "runtime-project", id: k } }, { ...membership(id, k, 2), role: "manager" }]) {
        await expect(legacy.knowledge.set(input)).rejects.toMatchObject({ code: "invalid_input" });
      }
      for (const args of [...retired, ...retiredAccessArgv(online.input, id, k, "r")]) await expect(online.run(args), args.join(" ")).rejects.toMatchObject({ code: "invalid_input" });
      expect(await legacy.knowledge.list({ principalId: id })).toMatchObject({ items: [{ revision: 2, revokedAt: expect.any(String) }], nextAfter: null });
      await disable(online, id);
      await expect(set(online, membership(id, k, 2))).rejects.toMatchObject({ code: "principal_unavailable" });
      expect(online.loads()).toBe(0);
    } finally { await online.close(); }
  });

  it("keeps two humans/projects isolated on the legacy cookie route: retired content refused, status writes under explicit role ceilings", async () => {
    const f = await setup();
    try {
      expect(count(f.paths.databasePath, "principal_credentials")).toBe(0);
      await set(f, membership(f.h1, f.k1, 0, "reader")); await set(f, membership(f.h2, f.k2));
      // D3-2b: content, thread creation and the project reads left this route for /api/operations (the filtered
      // discovery, counts, search and history of two humans are proven there, in provider-project-reads.test.ts).
      // For an authenticated cookie every retired name is invalid before authorization, on its own project or another.
      for (const client of [f.a, f.b]) for (const projectId of [f.k1, f.k2]) for (const [operation, input] of retiredOn(projectId)) {
        expect(await content(client, operation, input), operation).toMatchObject({ status: 400, body: { code: "invalid_request" } });
      }
      expect(count(f.paths.databasePath, "knowledge_tasks")).toBe(0); expect(count(f.paths.databasePath, "knowledge_threads")).toBe(0);
      // The operator writes its own project once and replays it; the stored history names it with the provider method.
      expect(await statusWrite(f.b, f.k2, "own")).toMatchObject({ status: 200, body: { replayed: false, value: { id: f.k2, status: "archived", revision: 2 } } });
      expect(await statusWrite(f.b, f.k2, "own")).toMatchObject({ status: 200, body: { replayed: true } });
      expect(await f.runCore(() => f.store.listHistory(f.k2, "project", f.k2, 10, 0))).toMatchObject({
        items: [expect.objectContaining({ operation: "archived", principalId: f.h2, authenticationMethod: "provider_session" })] });
      // Each write below would succeed at its revision if authorized: neither human writes the other's project,
      // and the reader does not write its own (reader intersects the broader explicit grant).
      expect(await statusWrite(f.a, f.k2, "foreign", 2)).toMatchObject({ status: 403, body: { code: "knowledge_forbidden" } });
      expect(await statusWrite(f.b, f.k1, "foreign")).toMatchObject({ status: 403, body: { code: "knowledge_forbidden" } });
      expect(await statusWrite(f.a, f.k1, "reader")).toMatchObject({ status: 403, body: { code: "knowledge_forbidden" } });
      const reader = await f.actor(f.a);
      await expect(f.runCore(() => f.identity.authorizeKnowledge(reader, f.k2, "knowledge:read"))).rejects.toMatchObject({ code: "knowledge_forbidden" });
      // A membership is set only on an active project, so the operator restores its own project before it is narrowed.
      expect(await statusWrite(f.b, f.k2, "restore", 2)).toMatchObject({ status: 200, body: { replayed: false, value: { id: f.k2, status: "active", revision: 3 } } });
      await set(f, membership(f.h2, f.k2, 1, "operator", ["knowledge:read"]));
      expect(await statusWrite(f.b, f.k2, "read-only", 3)).toMatchObject({ status: 403, body: { code: "knowledge_forbidden" } });
      expect([projectRow(f.paths.databasePath, f.k1), projectRow(f.paths.databasePath, f.k2)]).toEqual([{ status: "active", revision: 1 }, { status: "active", revision: 3 }]);
      expect((await f.runCore(() => f.store.listHistory(f.k2, "project", f.k2, 10, 0))).items).toHaveLength(2);
      const metadata = await f.providerKnowledge.describeIdentity(reader);
      expect(metadata).toMatchObject({ principal: { kind: "human" }, credential: null, knowledgeGrants: [{ projectId: f.k1, permissions: ["knowledge:read"] }] });
      const text = JSON.stringify(metadata); for (const privateValue of [email(1), HUMAN_PASSWORD, f.a.cookie]) expect(text).not.toContain(privateValue);
    } finally { await f.close(); }
  });

  it("requires both rows and denies supplementary actions even if broader grants are stored", async () => {
    const f = await setup();
    try {
      await set(f, membership(f.h1, f.k1)); const actor = await f.actor(f.a);
      await sql(f, "DELETE FROM knowledge_role_bindings WHERE principal_id=?", [f.h1]);
      expect((await f.providerKnowledge.describeIdentity(actor)).knowledgeGrants).toEqual([]);
      await expect(f.providerKnowledge.execute(projectStatusWrite(f.k1, "unbound"), actor)).rejects.toMatchObject({ code: "knowledge_forbidden" });
      await set(f, membership(f.h1, f.k1));
      await sql(f, "DELETE FROM knowledge_project_grants WHERE principal_id=?", [f.h1]);
      expect((await f.providerKnowledge.describeIdentity(actor)).knowledgeGrants).toEqual([]);
      await set(f, membership(f.h1, f.k1, 1));
      await sql(f, "UPDATE knowledge_project_grants SET permissions_json=? WHERE principal_id=?", [JSON.stringify(knowledgePermissions), f.h1]);
      for (const permission of knowledgePermissions.filter(p => p !== "knowledge:read" && p !== "knowledge:write")) {
        await expect(f.runCore(() => f.identity.authorizeKnowledge(actor, f.k1, permission))).rejects.toMatchObject({ code: "knowledge_forbidden" });
      }
      expect((await f.providerKnowledge.describeIdentity(actor)).knowledgeGrants).toEqual([{ projectId: f.k1, permissions: ["knowledge:read", "knowledge:write"] }]);
      await sql(f, "UPDATE knowledge_role_bindings SET revoked_at='2026-11-02T00:00:00.000Z' WHERE principal_id=?", [f.h1]);
      expect((await f.providerKnowledge.describeIdentity(actor)).knowledgeGrants).toEqual([]);
    } finally { await f.close(); }
  });

  it.each(["narrow", "revoke", "disable"] as const)("applies %s before queued effects and retained-result replay", async action => {
    const f = await setup(), release = gate(), entered = gate();
    let held: Promise<unknown> | undefined;
    try {
      await set(f, membership(f.h1, f.k1)); const actor = await f.actor(f.a);
      // The retained result is a restore, so the project is active again when the held operation narrows the
      // membership (a membership is set only on an active project); revoke and disable take the same path.
      expect(await f.providerKnowledge.execute(projectStatusWrite(f.k1, "archive"), actor)).toMatchObject({ replayed: false, value: { status: "archived", revision: 2 } });
      const request = projectStatusWrite(f.k1, "write", 2);
      expect(await f.providerKnowledge.execute(request, actor)).toMatchObject({ replayed: false, value: { status: "active", revision: 3 } });
      const storage = f.store.authenticationProviderStorage();
      held = storage.borrow(async () => {
        storage.runControllerOperation(() => {
          // The store's own CAS writer inside the held controller operation, as the retired facade wrote it.
          const humans = f.store.humanAccounts(), at = new Date().toISOString();
          if (action === "narrow") humans.saveHumanMembership({ principalId: f.h1, scope: { kind: "knowledge-project", id: f.k1 }, role: "reader", permissions: ["knowledge:read", "knowledge:write"], expectedRevision: 1 }, "local-admin", at);
          else if (action === "revoke") humans.saveHumanMembership({ principalId: f.h1, scope: { kind: "knowledge-project", id: f.k1 }, expectedRevision: 1 }, "local-admin", at);
          else disableSeededAccount(f.store, f.h1);
        });
        entered.open(); await release.opened;
      });
      await entered.opened;
      const replay = f.providerKnowledge.execute(request, actor).catch(error => error);
      // A fresh key at the current revision: it would archive the project if authority still held.
      const effect = f.providerKnowledge.execute(projectStatusWrite(f.k1, "queued", 3), actor).catch(error => error);
      release.open(); await held;
      const code = action === "disable" ? "invalid_credential" : "knowledge_forbidden";
      expect(await replay).toMatchObject({ code }); expect(await effect).toMatchObject({ code });
      expect(projectRow(f.paths.databasePath, f.k1)).toEqual({ status: "active", revision: 3 });
      expect(count(f.paths.databasePath, "knowledge_history")).toBe(2);
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(action === "disable" ? 1 : 2); // First reclamation joins disable; other human remains.
      expect(await statusWrite(f.b, f.k1, "other-human", 3)).toMatchObject({ status: 403 });
    } finally { release.open(); await held; await f.close(); }
  });

  it("recovers global session capacity after account.disable and preserves other humans", async () => {
    const f = await setup({ sessionPolicy: { sessionRows: 3, sessionReconcileBatch: 1 } });
    try {
      await set(f, membership(f.h1, f.k1)); const actor = await f.actor(f.a);
      expect((await f.a.login(HUMAN_PASSWORD, email(1))).status).toBe(200);
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(3);
      expect((await f.b.login(HUMAN_PASSWORD, email(2))).status).toBe(503);
      expect(await disable(f, f.h1)).toMatchObject({ changed: true, reclaimedSessions: 2, sessionsRemaining: false });
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(1);
      await expect(f.providerKnowledge.describeIdentity(actor)).rejects.toMatchObject({ code: "invalid_credential" });
      expect((await f.a.session()).body).toEqual({ authenticated: false });
      expect((await f.b.session()).status).toBe(200);
      expect((await f.b.login(HUMAN_PASSWORD, email(2))).status).toBe(200);
      expect((await f.a.login(HUMAN_PASSWORD, email(1))).status).toBeGreaterThanOrEqual(400);
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(2);
      expect(await disable(f, f.h1)).toMatchObject({ changed: false, reclaimedSessions: 0 });
    } finally { await f.close(); }
  });

  it("reports committed revocation on bounded reclamation and finishes it on a repeated disable", async () => {
    const f = await setup();
    try {
      expect((await f.a.login(HUMAN_PASSWORD, email(1))).status).toBe(200);
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(3);
      const bounded = (sessionLimit: number) => f.runCore(() => f.store.accountAdministration().disable(f.h1,
        { protectLastAdmin: false, at: new Date().toISOString(), sessionLimit, author: SEED_AUTHOR }));
      expect(await bounded(1)).toMatchObject({ kind: "human", changed: true, reclaimedSessions: 1, sessionsRemaining: true });
      expect((await f.a.session()).body).toEqual({ authenticated: false });
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(2);
      expect(await bounded(1)).toMatchObject({ changed: false, reclaimedSessions: 1, sessionsRemaining: false });
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(1);
      expect((await f.b.session()).status).toBe(200);
      expect(readCommitted(f.paths.databasePath, db => db.prepare("SELECT count(*) n FROM controller_audit_events WHERE event_type='account.disabled'").get())).toEqual({ n: 2 });
      expect(readCommitted(f.paths.databasePath, db => db.prepare("SELECT count(*) n FROM controller_audit_events WHERE event_type='identity.human_disabled'").get())).toEqual({ n: 0 });
    } finally { await f.close(); }
  });

  it("denies a successful human login retained until disable committed, with no late capacity leak", async () => {
    const f = await setup();
    try {
      const original = f.runtime().browser.bind(f.runtime());
      vi.spyOn(f.runtime(), "browser").mockImplementation((...args) => args[0] !== "sign-in" ? original(...args) : aroundBrowser(async () => {
        const lifetime = original(...args); await lifetime.result;
        await disable(f, f.h1); return lifetime;
      }));
      const result = await f.a.login(HUMAN_PASSWORD, email(1));
      expect(result.status).toBeGreaterThanOrEqual(400);
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(1);
      expect((await f.b.session()).body).toMatchObject({ authenticated: true });
      expect((await f.a.session()).body).toEqual({ authenticated: false });
    } finally { await f.close(); }
  });

  it("denies runtime links before lookup/replay while preserving Knowledge archive/restore", async () => {
    const f = await setup();
    try {
      await set(f, membership(f.h1, f.k1)); const actor = await f.actor(f.a);
      const knowledge = new KnowledgeService(f.store, f.identity);
      const lookup = vi.spyOn(f.store, "hasRuntimeProject"), receipt = vi.spyOn(f.store, "findIdempotentResult");
      for (const runtime of ["known", "unknown", null]) {
        await expect(f.runCore(() => knowledge.setRuntimeLink(f.k1, runtime, 1, { idempotencyKey: "same" }, actor))).rejects.toMatchObject({ code: "knowledge_forbidden" });
      }
      expect(lookup).not.toHaveBeenCalled(); expect(receipt).not.toHaveBeenCalled();
      expect(await content(f.a, "archive_project", { projectId: f.k1, expectedRevision: 1, idempotencyKey: "archive" })).toMatchObject({ status: 200 });
      expect(await content(f.a, "restore_project", { projectId: f.k1, expectedRevision: 2, idempotencyKey: "restore" })).toMatchObject({ status: 200 });
    } finally { await f.close(); }
  });

  it("rejects cloned/kind-forged/foreign-runtime actors and changed current mapping/kind", async () => {
    const f = await setup(), other = await setup();
    try {
      await set(f, membership(f.h1, f.k1)); const actor = await f.actor(f.a);
      for (const forged of [{ ...actor }, structuredClone(actor), { ...actor, principalKind: "owner" }, await other.actor(other.a)]) {
        await expect(f.providerKnowledge.describeIdentity(forged as ProviderSessionActor)).rejects.toMatchObject({ code: "invalid_credential" });
      }
      await expect(sql(f, "UPDATE remote_principals SET kind='owner' WHERE id=?", [f.h1])).rejects.toThrow(/owner principals are retired/);
      await sql(f, "UPDATE remote_principals SET kind='agent' WHERE id=?", [f.h1]);
      await expect(f.providerKnowledge.describeIdentity(actor)).rejects.toMatchObject({ code: "invalid_credential" });
      await sql(f, "UPDATE remote_principals SET kind='human' WHERE id=?", [f.h1]);
      await sql(f, "UPDATE authentication_provider_subjects SET linked_at='2026-11-01T00:00:00.000Z' WHERE principal_id=?", [f.h1]);
      await expect(f.providerKnowledge.describeIdentity(actor)).rejects.toMatchObject({ code: "invalid_credential" });
    } finally { await other.close(); await f.close(); }
  });

  it("denies browser recovery and all administrative/runtime/vault/unconverted entry points in open boot", async () => {
    const f = await setup({ mode: "open" });
    try {
      await set(f, membership(f.h1, f.k1)); const actor = await f.actor(f.a);
      // Protected OS recovery is supported by P3a. An active human cookie still
      // cannot invoke that operator workflow through a remote route.
      for (const path of ["/api/identity/admin", "/api/auth/recover"]) {
        expect((await f.a.call(path, { body: { command: "auth-provider", action: "recover", principalId: f.h1,
          input: { newPassword: "fixture-reset-denied-123", factors: "reset" } } })).status).not.toBe(200);
      }
      // Nor through the operator's account.recover: open boot has no account operations, so nothing changes.
      const passwords = readCommitted(f.paths.databasePath, db => db.prepare("SELECT * FROM authentication_ba_account ORDER BY id").all());
      expect(await refusal(f.account(["recover", f.h1, ...f.input({ newPassword: "fixture-reset-denied-123", factors: "reset" })]))).toMatchObject(notEnabled);
      expect(readCommitted(f.paths.databasePath, db => db.prepare("SELECT * FROM authentication_ba_account ORDER BY id").all())).toEqual(passwords);
      expect(providerEvents(f.paths.databasePath, "authentication.provider.password_recovered")).toEqual([]);
      expect(await f.a.session()).toMatchObject({ status: 200, body: { principal: { id: f.h1, kind: "human" } } });
      for (const action of runtimeActions) await expect(f.runCore(() => f.identity.authorizeRuntime(actor, f.k1, action))).rejects.toMatchObject({ code: "runtime_forbidden" });
      // The legacy agent token and runtime credential writers are removed (D3-1c); the remaining owner-session entry points refuse the human.
      for (const retired of ["issueAgentToken", "issueRuntimeCredential", "rotateRuntimeCredential", "revokeCredential"]) expect(retired in f.identity, retired).toBe(false);
      for (const effect of [() => f.identity.issueWorkerToken({ principalId: "agent", label: "denied" }, actor),
        () => f.identity.createWorker(actor), () => f.identity.requireOwnerSession(actor)]) await expect(f.runCore(effect)).rejects.toMatchObject({ code: "owner_authentication_required" });
      for (const path of ["/api/identity/admin", "/api/projects", "/api/backups", "/api/dev-vault", "/api/remote-verification", "/api/events"]) {
        for (const action of ["human-create", "owner-create", "recover"]) {
          expect((await f.a.call(path, { body: { command: "auth-provider", action, actor: "local-cli" } })).status).toBe(401);
        }
      }
      const password = "fixture-human-self-changed-123";
      expect(await f.a.call("/api/auth/change-password", { body: { currentPassword: HUMAN_PASSWORD, newPassword: password } })).toMatchObject({ status: 200 });
      expect(await new BrowserClient(f.a.socketPath).login(password, email(1))).toMatchObject({ status: 200 });
    } finally { await f.close(); }
  });

  it("allows protected human recovery while retaining the original reader role and denying old authority", async () => {
    const f = await setup();
    try {
      await set(f, membership(f.h1, f.k1, 0, "reader", ["knowledge:read"]));
      const prior = await legacyMemberships(f.store).knowledge.list({ principalId: f.h1 });
      const actor = await f.actor(f.a), password = "fixture-recovered-human-reader-123";
      // The operator's account.recover on the private socket: the receipt alone, audited under its revision.
      const recovered = await f.account(["recover", f.h1, ...f.input({ newPassword: password })]);
      expect(recovered).toEqual(receipt(f.h1));
      expect(providerEvents(f.paths.databasePath, "authentication.provider.password_recovered"))
        .toEqual([{ actor: OPERATOR_PRINCIPAL_ID, account: f.h1, revision: recovered.revision, method: "local_socket" }]);
      expect(providerEvents(f.paths.databasePath, "authentication.provider.factors_reset")).toEqual([]);
      // Every session of the recovered human ended; the other human's goes on.
      expect(sessionsOf(f.paths.databasePath, f.h1)).toBe(0); expect(sessionsOf(f.paths.databasePath, f.h2)).toBe(1);
      expect(await f.b.session()).toMatchObject({ status: 200, body: { principal: { id: f.h2 } } });
      await expect(f.providerKnowledge.describeIdentity(actor)).rejects.toMatchObject({ code: "invalid_credential" });
      expect(await content(f.a, "tasks", { projectId: f.k1 })).toMatchObject({ status: 401 });
      const fresh = new BrowserClient(f.a.socketPath);
      expect(await fresh.login(password, email(1))).toMatchObject({ status: 200, body: { authenticated: true } });
      expect(await fresh.session()).toMatchObject({ status: 200, body: { principal: { id: f.h1, kind: "human" } } });
      // The fresh session authenticates (a retired name is invalid_request, not a credential failure) and keeps read only.
      expect(await content(fresh, "tasks", { projectId: f.k1 })).toMatchObject({ status: 400, body: { code: "invalid_request" } });
      const current = await f.actor(fresh);
      await expect(f.runCore(() => f.identity.authorizeKnowledge(current, f.k1, "knowledge:read"))).resolves.toBeUndefined();
      expect(await statusWrite(fresh, f.k1, "after-recovery")).toMatchObject({ status: 403, body: { code: "knowledge_forbidden" } });
      expect(await legacyMemberships(f.store).knowledge.list({ principalId: f.h1 })).toEqual(prior);
      expect((await new BrowserClient(f.a.socketPath).login(HUMAN_PASSWORD, email(1))).status).toBe(401);
    } finally { await f.close(); }
  });

  it("denies a human cookie at the actual separate MCP listener even in open boot", async () => {
    const f = await setup({ mode: "open" });
    const mcp = createMcpControllerServer({ service: { admission: f.store.admission } as unknown as ControlService,
      identity: f.identity, authentication: f.authentication, accessToken: "fixture", port: 0 });
    try {
      const socket = join(f.root, "human-mcp.sock");
      await new Promise<void>(resolve => mcp.server.listen(socket, resolve));
      const client = new BrowserClient(socket); client.cookie = f.a.cookie;
      expect((await client.call("/mcp", { omitOrigin: true, body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } })).status).toBe(401);
      expect((await mcp.diagnosticsSnapshot()).sessions).toEqual([]);
    } finally { await mcp.close(); await f.close(); }
  });

  it.each(["totp", "passkey"] as const)("preserves selected optional %s protection without adding authority", async method => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-02T12:00:05Z"));
    const f = await setup({ factors: factorOptions() });
    try {
      await set(f, membership(f.h1, f.k1, 0, "reader"));
      if (method === "totp") {
        const authenticator = await enrollTotp(f.a);
        vi.setSystemTime(Date.now() + STEP * 2);
        expect(await f.a.login(HUMAN_PASSWORD, email(1))).toMatchObject({ status: 200, body: { authenticated: false, outcome: "challenge" } });
        expect(await content(f.a, "tasks", { projectId: f.k1 })).toMatchObject({ status: 401 });
        expect(await f.a.call("/api/auth/two-factor/verify-totp", { body: { code: authenticator.code() } })).toMatchObject({ status: 200, body: { authenticated: true } });
      } else {
        const authenticator = await enrollPasskey(f.a);
        expect(await f.a.login(HUMAN_PASSWORD, email(1))).toMatchObject({ status: 401 });
        expect(await passkeyLogin(f.a, authenticator, { counter: 1 })).toMatchObject({ status: 200, body: { authenticated: true } });
      }
      expect(await content(f.a, "tasks", { projectId: f.k1 })).toMatchObject({ status: 400, body: { code: "invalid_request" } });
      const actor = await f.actor(f.a);
      await expect(f.runCore(() => f.identity.authorizeKnowledge(actor, f.k1, "knowledge:read"))).resolves.toBeUndefined();
      expect(await statusWrite(f.a, f.k1, "factor")).toMatchObject({ status: 403, body: { code: "knowledge_forbidden" } });
      await expect(f.runCore(() => f.identity.requireOwnerSession(actor))).rejects.toMatchObject({ code: "owner_authentication_required" });
    } finally { await f.close(); }
  });

  it("refuses enrollment after disable before the actual borrow and at transaction entry after hashing", async () => {
    const wait = gate(); const first = await onlineCliFixture({ beforeLoad: () => wait.opened });
    try {
      const id = await create(first);
      // The preflight saw an active human; the provider's own borrow finds it disabled before the commit point.
      const pending = refusal(first.account(["enroll", id, ...first.input(enroll(1))])).catch((error: unknown) => error);
      await vi.waitFor(() => expect(first.loads()).toBe(1));
      await disable(first, id); wait.open();
      expect(await pending).toMatchObject({ category: "conflict", reason: "account_disabled", effect: "not_started" });
      for (const table of ["authentication_ba_user", "authentication_ba_account", "authentication_provider_subjects"]) expect(count(first.paths.databasePath, table)).toBe(0);
      expect(providerEvents(first.paths.databasePath, "authentication.provider.account_provisioned")).toEqual([]);
    } finally { wait.open(); await first.close(); }
    let disableLate: (() => void) | undefined, calls = 0;
    const provisioned = vi.fn(async () => undefined);
    const late = await onlineCliFixture({ faults: { afterProvisionedUser: provisioned }, beforeProviderTransaction: () => { if (disableLate) { const op = disableLate; disableLate = undefined; calls++; op(); } } });
    try {
      const id = await create(late);
      disableLate = () => { disableSeededAccount(late.store, id); };
      // Disabled after hashing and the commit point, just before the provider's transaction: its SQL-entry recheck
      // refuses before the first write. Past the declared commit point the outcome is reported as unknown.
      expect(await refusal(late.account(["enroll", id, ...late.input(enroll(1))]))).toMatchObject({ reason: "account_disabled", effect: "unknown" });
      expect(calls).toBe(1); expect(provisioned).not.toHaveBeenCalled();
      expect(await late.runCore(() => late.store.getPrincipal(id))).toMatchObject({ status: "revoked" });
      for (const table of ["authentication_ba_user", "authentication_ba_account", "authentication_provider_subjects"]) expect(count(late.paths.databasePath, table)).toBe(0);
      expect(providerEvents(late.paths.databasePath, "authentication.provider.account_provisioned")).toEqual([]);
    } finally { await late.close(); }
  });

  it("refuses retired human, owner and access actions at the socket at once, even while provider storage is held", async () => {
    const f = await onlineCliFixture(), entered = gate(), release = gate();
    let holding: Promise<unknown> | undefined;
    try {
      const storage = f.store.authenticationProviderStorage();
      const principals = () => readCommitted(f.paths.databasePath, db => db.prepare("SELECT id,kind,status FROM remote_principals ORDER BY id").all());
      const before = principals();
      holding = storage.borrow(async () => { entered.open(); await release.opened; });
      await entered.opened;
      const refusal = new ProviderAdminError("invalid_input").message;
      for (const action of ["human-create", "owner-create", "human-list", "human-disable", ...RETIRED_ACCESS_ACTIONS]) {
        // The trusted wire reply is exactly code and message: it asserts neither a commit nor unconfirmed cleanup.
        expect(await rawAdmin(f.paths.adminSocketPath, { command: "auth-provider", action }, 1_000))
          .toEqual({ status: 400, body: { code: "invalid_input", error: refusal } });
        // The client error always declares both fields; a refusal leaves them undefined.
        const result = await requestAdminSocket(f.paths.adminSocketPath, { command: "auth-provider", action }, 1_000, 16 * 1024).catch(error => error);
        expect(result).toBeInstanceOf(AdminRequestError);
        if (!(result instanceof AdminRequestError)) throw new Error(`expected AdminRequestError for ${action}`);
        expect(result).toMatchObject({ code: "invalid_input", message: refusal });
        expect(result.committed).toBeUndefined(); expect(result.cleanupConfirmed).toBeUndefined();
      }
      release.open(); await holding;
      expect(principals()).toEqual(before);
      expect(readCommitted(f.paths.databasePath, db => db.prepare("SELECT count(*) n FROM remote_principals WHERE kind='owner'").get())).toEqual({ n: 0 });
      expect(readCommitted(f.paths.databasePath, db => db.prepare("SELECT count(*) n FROM controller_audit_events WHERE event_type IN ('identity.human_created','identity.owner_created')").get())).toEqual({ n: 0 });
      expect(f.loads()).toBe(0);
    } finally { release.open(); await holding; await f.close(); }
  });

  it("keeps committed denial after a failed native invalidation notification", async () => {
    let fail = false;
    const f = await setup({ onInvalidation: () => { if (fail) throw Error("private notification failure"); } });
    try {
      await set(f, membership(f.h1, f.k1)); const actor = await f.actor(f.a); fail = true;
      await expect(f.runtime().revokeSubject({ principalId: f.h1, actor: "fixture" })).rejects.toMatchObject({ code: "invalidation_failed", committed: true });
      await expect(f.providerKnowledge.describeIdentity(actor)).rejects.toMatchObject({ code: "invalid_credential" });
      await disable(f, f.h1);
      expect(await f.runCore(() => f.store.getPrincipal(f.h1))).toMatchObject({ status: "revoked" });
      expect(readCommitted(f.paths.databasePath, db => db.prepare("SELECT status FROM authentication_provider_subjects WHERE principal_id=?").get(f.h1))).toEqual({ status: "revoked" });
    } finally { await f.close(); }
  });
});

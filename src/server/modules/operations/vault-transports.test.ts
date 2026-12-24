// test-tier: heavy (network listeners, durable SQLite stores)
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runVaultCommand } from "@/cli/vault-commands";
import { listenAdminSocket } from "@/server/admin-socket";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { createDevVault, vaultPorts } from "@/server/bootstrap/vault";
import { ControlService } from "@/server/control-service";
import { acquireControllerLock } from "@/server/controller-lock";
import { DevVaultCipher } from "@/server/modules/dev-vault";
import { ProjectLifecycle } from "@/server/modules/lifecycle";
import { ProcessManager } from "@/server/process-manager";
import { projectRegistrationFixture } from "@/server/project-registration-fixture";
import { SESSION_COOKIE } from "@/server/transports/authentication-http-boundary";
import { createOperationsHttp, type OperationsHttpRuntime } from "@/server/transports/operations-http";
import { createOperationsMcp, OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES } from "@/server/transports/operations-mcp";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { VAULT_BODY_BYTES, vaultMutationIds, vaultOperationIds, type VaultOperationId } from "@/shared/contracts/vault-operations";
import type { VaultResult } from "@/shared/contracts/vault-results";
import type { VerifiedProviderSession } from "../authentication";
import { iso, NOW } from "./adapters/credential-verifier-fixture";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";

/**
 * The six Vault operations (D3-9) as a caller sees them: the API listener
 * (bearer and provider cookie), `/mcp/operations`, the admin socket, the CLI
 * and the worker listener, through the real composition, ports, Vault, store
 * and retention, with keys in temporary files. Every value is synthetic.
 *
 * Covered elsewhere: every decision (`vault.test.ts`), the encrypted state and
 * its limits (`dev-vault.test.ts`) and the key files' own rules
 * (`external-key.test.ts`).
 */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, iso(NOW)),
  remove: (database, account) => { database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account); },
};
const fixtures: KnowledgeFixture[] = [];
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  for (const f of fixtures.splice(0)) f.cleanup();
  vi.restoreAllMocks();
});

const ORIGIN = "https://controller.test";
/** One registration in each of the fixture's two projects. */
const ALPHA = "11111111-1111-4111-8111-111111111111", BETA = "22222222-2222-4222-8222-222222222222";
const NAME = "FAKE_VARIABLE_NAME", VALUE = "FAKE_DEV_ONLY_VALUE_987654321", OTHER_VALUE = "FAKE_DEV_ONLY_VALUE_2 $literal \"x\"";
const TOOLS = ["vault_audit", "vault_import", "vault_list", "vault_read", "vault_recover_key", "vault_update"];

type Listener = "api" | "worker" | "mcp" | "unix";
interface Answer { status: number; body: unknown }
interface Credentials { secret?: string; cookie?: string; key?: string }
const refusal = (category: string, status: number, reason: string, effect: string | null, retry = "none"): Answer =>
  ({ status, body: { error: answer(category, status, reason, retry, effect) } });
const effectOf = (operation: string) => vaultMutationIds.some(id => id === operation) ? "not_started" : null;

async function world(mode: Mode) {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", grants }); fixtures.push(f);
  mkdirSync(f.paths.stateDirectory, { recursive: true, mode: 0o700 });
  const keys = join(f.root, "vault-keys"); mkdirSync(keys);
  const secrets: string[] = [keys];
  /** A new synthetic key file outside the data and state directories. */
  const keyFile = (name: string) => {
    const path = join(keys, name), key = randomBytes(32);
    writeFileSync(path, key, { mode: 0o600 });
    secrets.push(key.toString("base64"), key.toString("hex"));
    return { path, key };
  };
  await f.admitted(() => {
    for (const [projectId, id, name, port] of [["project-a", ALPHA, "alpha", 4100], ["project-b", BETA, "beta", 4101]] as const) {
      const path = join(f.root, name);
      f.store.projectCreationWriter().attach(projectId, { id, name, repositoryPath: path, selectedWorktreePath: path, port,
        launchPreset: "node", godotWeb: null, executable: "node", args: ["server.js"] }, "fixture", iso(NOW));
    }
  });

  const sessions = new Map<string, VerifiedProviderSession>();
  const changes: object[] = [];
  const printed: unknown[] = [];
  const consoles = (["log", "info", "warn", "error", "debug"] as const).map(method => vi.spyOn(console, method).mockImplementation((...args) => { printed.push(...args.map(String)); }));
  cleanups.push(() => { for (const spy of consoles) spy.mockRestore(); });
  /** One controller lifetime: the Vault pins its key files at their first use. */
  const start = async (current?: string, recovery?: string) => {
    const vault = createDevVault(f.store.devVault, f.paths,
      { WORKTREE_CONTROL_DEV_VAULT_KEY_FILE: current, WORKTREE_CONTROL_DEV_VAULT_RECOVERY_KEY_FILE: recovery });
    const composed = buildOperationsRuntime({ ...f.runtimeOptions(), vault: vaultPorts(f.store, vault, change => { changes.push(change); }) });
    if (!composed.supported) throw new Error("expected a supported mode");
    const runtime: OperationsHttpRuntime = {
      ...composed,
      resolveSession: headers => {
        const session = sessions.get((headers.get("cookie") ?? "").slice(`${SESSION_COOKIE}=`.length));
        return { result: Promise.resolve(session ? { session } : null), settled: Promise.resolve() } as unknown as ReturnType<typeof composed.resolveSession>;
      },
    };
    const servers = {} as Record<Exclude<Listener, "unix">, HttpServer>, closers: (() => Promise<void>)[] = [];
    for (const listener of ["api", "worker", "mcp"] as const) {
      const adapter = listener === "mcp" ? createOperationsMcp({ runtime })
        : createOperationsHttp({ runtime, listener, ...(listener === "api" ? { cookieBoundary: { origin: ORIGIN, cookieBytes: 8192 } } : {}) });
      const server = servers[listener] = createServer((request: IncomingMessage, response: ServerResponse) => { void adapter.handle(request, response); });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      closers.push(async () => { adapter.stop(); await adapter.drain(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    }
    const lock = acquireControllerLock(f.paths.controllerLockPath);
    const socket = await listenAdminSocket(f.paths.adminSocketPath, vi.fn(), runtime);
    return { servers, async close() { for (const close of closers) await close(); await socket.close(); lock.release(); } };
  };
  let controller: Awaited<ReturnType<typeof start>> | undefined;
  cleanups.push(() => controller?.close());
  const boot = async (current?: string, recovery?: string) => {
    if (controller) { await controller.close(); controller = undefined; await f.reopen(); }
    controller = await start(current, recovery);
  };

  /** Everything any listener ever answered, except the values of a successful `vault.read`. */
  const answered: string[] = [];
  const send = (listener: Listener, path: string, body: unknown, { secret, cookie, key }: Credentials, headers: Record<string, string> = {}, reads = false) =>
    new Promise<Answer>((resolve, reject) => {
      const target = listener === "unix" ? { socketPath: f.paths.adminSocketPath }
        : { host: "127.0.0.1", port: (controller!.servers[listener].address() as AddressInfo).port };
      const call = httpRequest({ ...target, agent: false, path, method: "POST", headers: {
        "Content-Type": "application/json", ...headers,
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
        ...(cookie ? { Host: "controller.test", Cookie: `${SESSION_COOKIE}=${cookie}`, Origin: ORIGIN } : {}),
        ...(key === undefined ? {} : { "Idempotency-Key": key }),
      } }, response => {
        const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => {
          try {
            const text = Buffer.concat(chunks).toString("utf8"), parsed = JSON.parse(text || "null") as unknown;
            expect(response.headers["cache-control"], `${listener} ${path}`).toBe("no-store");
            if (!(reads && text.includes("\"values\""))) answered.push(text);
            resolve({ status: response.statusCode!, body: parsed });
          } catch (cause) { reject(cause); }
        });
      });
      call.on("error", reject); call.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  const rpc = (method: string, params: object, credentials: Credentials = {}, reads = false) =>
    send("mcp", "/mcp/operations", { jsonrpc: "2.0", id: 9, method, params }, credentials, { Accept: "application/json, text/event-stream" }, reads);
  /** One operation on a listener; a tool reply is mapped to the status and body the API gives for the same outcome. */
  const call = async (listener: Listener, operation: VaultOperationId, input: object, credentials: Credentials = {}): Promise<Answer> => {
    const reads = operation === "vault.read";
    if (listener !== "mcp") return send(listener, `/api/operations/${operation}`, input, credentials, {}, reads);
    const { key, ...caller } = credentials;
    const reply = await rpc("tools/call", { name: operation.replace(".", "_"), arguments: { ...input, ...(key === undefined ? {} : { idempotencyKey: key }) } }, caller, reads);
    if (reply.status !== 200) return reply;
    const { error, result } = reply.body as { error?: { data: PublicOperationError }; result?: { isError?: boolean; structuredContent: { error?: PublicOperationError } } };
    if (error) return { status: error.data.status, body: { error: error.data } };
    return { status: result!.isError ? result!.structuredContent.error!.status : 200, body: result!.structuredContent };
  };
  const ok = async <N extends VaultOperationId>(listener: Listener, operation: N, input: object, credentials: Credentials = {}) => {
    const reply = await call(listener, operation, input, credentials);
    expect(reply, `${listener} ${operation}`).toMatchObject({ status: 200 });
    return reply.body as VaultResult<N>;
  };

  const agent = async (id: string, ...roles: string[]) => {
    await f.agent(id, roles.map((role): [string, string] => [role, "project-a"]));
    return { secret: f.agents.get(id)! };
  };
  /** A human with an installation admin grant behind a provider cookie. */
  const admin = async () => {
    const { session } = await f.human("ada");
    await f.admitted(() => { f.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('ada','admin','installation',NULL,?)").run(iso(NOW)); });
    sessions.set("c-ada", session);
    return { cookie: "c-ada" };
  };
  const cli = async (operation: VaultOperationId, input: object, ...flags: string[]) => {
    const lines: string[] = [];
    await runVaultCommand([operation, "--input-stdin", ...flags, "--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory],
      { write: line => { lines.push(line); }, reportError: line => { throw new Error(line); } }, (async function* () { yield JSON.stringify(input); })());
    return JSON.parse(lines.join("\n")) as unknown;
  };
  const row = (registrationId = ALPHA) => f.admitted(() => f.store.devVault.load(registrationId));
  /** No answer, log line or change event may hold a value, the stored ciphertext, a key or where a key lives. */
  const nothingLeaked = async () => {
    const text = JSON.stringify([answered, f.logs.lines, printed, changes]), stored = await row();
    for (const secret of [VALUE, "FAKE_DEV_ONLY_VALUE_2", ...secrets, ...(stored ? [stored.ciphertext] : [])]) expect(text).not.toContain(secret);
  };
  /** Every file of the controller, the write-ahead log included, as one text. */
  const files = () => [f.paths.dataDirectory, f.paths.stateDirectory].flatMap(directory => readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => readFileSync(join(entry.parentPath, entry.name)).toString("latin1"))).join("\n");
  return { f, keyFile, boot, call, ok, rpc, send, agent, admin, cli, row, changes, nothingLeaked, files };
}
type World = Awaited<ReturnType<typeof world>>;

describe("Vault operations on the mounted transports (D3-9)", () => {
  it("lists six tools to full authority and five to an account, and answers a direct call of the sixth as an unknown tool", async () => {
    const tools = async (w: World, credentials: Credentials) => ((await w.rpc("tools/list", {}, credentials)).body as {
      result: { tools: { name: string; inputSchema: { additionalProperties: boolean; properties: object } }[] };
    }).result.tools;
    const open = await world("open"); await open.boot();
    const listed = (await tools(open, {})).filter(tool => tool.name.startsWith("vault"));
    expect(listed.map(tool => tool.name)).toEqual(TOOLS);
    expect(listed.filter(tool => "idempotencyKey" in tool.inputSchema.properties).map(tool => tool.name)).toEqual(["vault_import", "vault_recover_key", "vault_update"]);
    expect(listed.every(tool => tool.inputSchema.additionalProperties === false)).toBe(true);
    expect((await tools(open, {})).map(tool => tool.name)).not.toContain("dev_vault");

    const w = await world("better-auth"); await w.boot();
    const agent = await w.agent("vera", "secrets");
    expect((await tools(w, agent)).map(tool => tool.name).filter(name => name.startsWith("vault"))).toEqual(TOOLS.filter(name => name !== "vault_recover_key"));
    const direct = (name: string) => w.rpc("tools/call", { name, arguments: {} }, agent), unknown = await direct("vault_no_such_tool");
    expect(JSON.stringify(unknown.body)).toContain("operation_not_found");
    expect(await direct("vault_recover_key")).toEqual(unknown);
    expect(await w.call("api", "vault.recover_key", {}, agent)).toEqual(refusal("forbidden", 403, "human_only", "not_started"));
  });

  it("better-auth: a secrets account imports, lists, reads, updates and renames, alike on the API and MCP, and a manager reads who did it", async () => {
    const w = await world("better-auth"); await w.boot(w.keyFile("current").path);
    const writer = await w.agent("vera", "secrets"), admin = await w.admin();
    for (const [listener, name] of [["api", "web"], ["mcp", "tools"]] as const) {
      const other: Listener = listener === "api" ? "mcp" : "api";
      const imported = await w.ok(listener, "vault.import", { registrationId: ALPHA, name, dotenv: `# local\n${NAME}=${VALUE}\nexport FAKE_OLD='x y'\n` }, { ...writer, key: `import-${name}` });
      expect(imported).toEqual({ registrationId: ALPHA, entryId: expect.any(String), name, revision: 1 });
      const { entryId } = imported, entry = { registrationId: ALPHA, entryId };
      // The other listener replays the receipt.
      expect(await w.ok(other, "vault.import", { registrationId: ALPHA, name, dotenv: `# local\n${NAME}=${VALUE}\nexport FAKE_OLD='x y'\n` }, { ...writer, key: `import-${name}` })).toEqual(imported);
      const listed = await w.ok(listener, "vault.list", { registrationId: ALPHA }, writer);
      expect(listed.entries.find(each => each.entryId === entryId)).toEqual({ entryId, name, revision: 1, createdAt: expect.any(String), updatedAt: expect.any(String), variableNames: ["FAKE_OLD", NAME] });
      expect(await w.ok(listener, "vault.read", entry, writer)).toMatchObject({ ...entry, revision: 1, values: { [NAME]: VALUE, FAKE_OLD: "x y" } });
      expect(await w.ok(listener, "vault.update", { ...entry, expectedRevision: 1, values: { FAKE_OLD: null, FAKE_NEW: OTHER_VALUE } }, writer)).toEqual({ ...entry, name, revision: 2 });
      expect(await w.call(listener, "vault.update", { ...entry, expectedRevision: 1, values: { [NAME]: OTHER_VALUE } }, writer)).toEqual(refusal("conflict", 409, "vault_revision_conflict", "not_started"));
      expect(await w.ok(listener, "vault.update", { ...entry, expectedRevision: 2, name: `${name}-2` }, writer)).toEqual({ ...entry, name: `${name}-2`, revision: 3 });
      expect(await w.ok(other, "vault.read", entry, writer)).toMatchObject({ name: `${name}-2`, revision: 3, values: { [NAME]: VALUE, FAKE_NEW: OTHER_VALUE } });
      expect((await w.ok("api", "vault.audit", { registrationId: ALPHA }, admin)).events.slice(0, 3)).toEqual(["vault.update", "vault.update", "vault.import"]
        .map(operation => ({ at: expect.any(String), operation, actor: { kind: "account", accountId: "vera" }, entryId })));
    }
    const { entries } = await w.ok("api", "vault.list", { registrationId: ALPHA }, writer);
    expect(entries.map(entry => entry.name)).toEqual(["web-2", "tools-2"]);
    expect(await w.call("api", "vault.update", { registrationId: ALPHA, entryId: entries[0].entryId, expectedRevision: 3, name: "tools-2" }, writer)).toEqual(refusal("conflict", 409, "vault_name_taken", "not_started"));
    expect(await w.call("api", "vault.import", { registrationId: ALPHA, name: "tools-2", values: { [NAME]: VALUE } }, writer)).toEqual(refusal("conflict", 409, "vault_name_taken", "not_started"));
    expect(await w.call("api", "vault.read", { registrationId: ALPHA, entryId: randomUUID() }, writer)).toEqual(refusal("not_found", 404, "vault_entry_not_found", null));
    // Six writes, each announced once and without what it wrote.
    expect(w.changes).toEqual(Array.from({ length: 6 }, () => ({ kinds: ["metadata"], registrationIds: [ALPHA] })));
    await w.nothingLeaked();
  }, 30_000);

  it("better-auth: refuses everyone without the role alike on the API and MCP, and changes nothing", async () => {
    const w = await world("better-auth"); await w.boot(w.keyFile("current").path);
    const writer = await w.agent("vera", "secrets"), admin = await w.admin();
    const { entryId } = await w.ok("api", "vault.import", { registrationId: ALPHA, name: "app", values: { [NAME]: VALUE } }, writer), before = await w.row();
    const inputs = {
      "vault.import": { registrationId: ALPHA, name: "other", values: { [NAME]: VALUE } }, "vault.update": { registrationId: ALPHA, entryId, expectedRevision: 1, name: "other" },
      "vault.list": { registrationId: ALPHA }, "vault.read": { registrationId: ALPHA, entryId }, "vault.audit": { registrationId: ALPHA },
    };
    const callers = { reader: await w.agent("reader", "reader"), operator: await w.agent("runner", "operator"), stranger: await w.agent("stranger") };
    for (const operation of Object.keys(inputs) as (keyof typeof inputs)[]) {
      const denied = refusal("forbidden", 403, "permission_denied", effectOf(operation)), masked = refusal("not_found", 404, "resource_not_found", effectOf(operation));
      for (const listener of ["api", "mcp"] as const) {
        expect(await w.call(listener, operation, inputs[operation]), `${listener} ${operation}`).toEqual(refusal("unauthenticated", 401, "credential_required", null, "reauthenticate"));
        for (const [name, caller] of Object.entries(callers)) expect(await w.call(listener, operation, inputs[operation], caller), `${listener} ${name} ${operation}`).toEqual(name === "stranger" ? masked : denied);
        // The entry exists, but not for a registration of another project.
        expect(await w.call(listener, operation, { ...inputs[operation], registrationId: BETA }, writer), `${listener} ${operation}`).toEqual(masked);
      }
      if (operation !== "vault.audit") expect(await w.call("api", operation, inputs[operation], admin), operation).toEqual(denied);
    }
    expect(await w.call("api", "vault.audit", inputs["vault.audit"], writer)).toEqual(refusal("forbidden", 403, "permission_denied", null));
    // A role that ends takes the replayed receipt with it.
    const again = () => w.call("api", "vault.update", { registrationId: ALPHA, entryId, expectedRevision: 1, name: "app-2" }, { ...writer, key: "k-1" });
    expect(await w.row()).toEqual(before);
    expect(await again()).toMatchObject({ status: 200, body: { revision: 2 } });
    await w.f.revoke("vera");
    expect(await again()).toEqual(refusal("not_found", 404, "resource_not_found", "not_started"));
    await w.nothingLeaked();
  }, 30_000);

  it("an archived project keeps its entries readable and refuses writes", async () => {
    const w = await world("open"); await w.boot(w.keyFile("current").path);
    const { entryId } = await w.ok("mcp", "vault.import", { registrationId: ALPHA, name: "app", values: { [NAME]: VALUE } }), before = await w.row();
    await w.f.setProjectStatus("project-a", "archived");
    for (const [operation, input] of [["vault.import", { name: "b", values: { [NAME]: VALUE } }], ["vault.update", { entryId, expectedRevision: 1, name: "b" }]] as const) {
      expect(await w.call("api", operation, { registrationId: ALPHA, ...input }), operation).toEqual(refusal("conflict", 409, "project_archived", "not_started"));
    }
    expect(await w.ok("api", "vault.read", { registrationId: ALPHA, entryId })).toMatchObject({ values: { [NAME]: VALUE } });
    expect(await w.row()).toEqual(before);
  });

  it("answers nothing without the right key, and names neither the file nor the cause", async () => {
    const w = await world("open"), current = w.keyFile("current");
    await w.boot(current.path);
    const { entryId } = await w.ok("api", "vault.import", { registrationId: ALPHA, name: "app", values: { [NAME]: VALUE } }), before = await w.row();
    const inputs = {
      "vault.import": { registrationId: ALPHA, name: "b", values: { [NAME]: VALUE } }, "vault.update": { registrationId: ALPHA, entryId, expectedRevision: 1, name: "b" },
      "vault.list": { registrationId: ALPHA }, "vault.read": { registrationId: ALPHA, entryId }, "vault.audit": { registrationId: ALPHA },
    };
    const refused = async (label: string, reason: string) => {
      for (const operation of Object.keys(inputs) as (keyof typeof inputs)[]) {
        for (const listener of ["api", "mcp", "unix"] as const) {
          expect(await w.call(listener, operation, inputs[operation]), `${label} ${listener} ${operation}`).toEqual(refusal("unavailable", 503, reason, effectOf(operation)));
        }
      }
    };
    // The file disappears under the running controller, then was never configured, then is another key.
    renameSync(current.path, `${current.path}.moved`);
    await refused("missing", "vault_unavailable");
    await w.boot();
    await refused("not configured", "vault_unavailable");
    await w.boot(w.keyFile("foreign").path);
    await refused("foreign", "vault_unreadable");
    expect(await w.row()).toEqual(before);
    await w.boot(`${current.path}.moved`);
    expect(await w.ok("api", "vault.read", { registrationId: ALPHA, entryId })).toMatchObject({ values: { [NAME]: VALUE } });
    await w.nothingLeaked();
  }, 30_000);

  it("recovers every vault under the next key after a restart with both key files, and counts what neither opens", async () => {
    const w = await world("better-auth"), previous = w.keyFile("previous"), next = w.keyFile("next");
    await w.boot(previous.path);
    const writer = await w.agent("vera", "secrets"), admin = await w.admin();
    const { entryId } = await w.ok("mcp", "vault.import", { registrationId: ALPHA, name: "app", values: { [NAME]: VALUE } }, writer);
    const recover = (key?: string) => w.call("api", "vault.recover_key", {}, { ...admin, key });
    // One key alone recovers nothing.
    expect(await recover()).toEqual(refusal("unavailable", 503, "vault_recovery_key_unavailable", "not_started"));
    await w.boot(previous.path, previous.path);
    expect(await recover()).toEqual(refusal("conflict", 409, "vault_recovery_key_unchanged", "not_started"));

    await w.f.admitted(() => { expect(w.f.store.devVault.commit(BETA, 0, "FAKE_CIPHERTEXT_OF_ANOTHER_KEY".repeat(4))).toBe(true); });
    const unreadable = await w.row(BETA);
    await w.boot(next.path, previous.path);
    expect(await w.call("api", "vault.read", { registrationId: ALPHA, entryId }, writer)).toEqual(refusal("unavailable", 503, "vault_unreadable", null));
    const counts = { recovered: 1, current: 0, unreadable: 1 };
    expect(await recover("k-1")).toEqual({ status: 200, body: counts });
    expect(await recover("k-1")).toEqual({ status: 200, body: counts });
    expect(await recover()).toEqual({ status: 200, body: { recovered: 0, current: 1, unreadable: 1 } });
    expect(await w.row(BETA)).toEqual(unreadable);

    // The previous key is no longer needed, and no longer opens anything.
    await w.boot(next.path);
    expect(await w.ok("api", "vault.read", { registrationId: ALPHA, entryId }, writer)).toMatchObject({ name: "app", revision: 1, values: { [NAME]: VALUE } });
    expect((await w.ok("api", "vault.audit", { registrationId: ALPHA }, admin)).events[0]).toMatchObject({ operation: "vault.recover_key", actor: { kind: "account", accountId: "ada" }, entryId: null });
    expect(await w.cli("vault.update", { registrationId: ALPHA, entryId, expectedRevision: 1, name: "renamed" })).toEqual({ registrationId: ALPHA, entryId, name: "renamed", revision: 2 });
    expect((await w.ok("api", "vault.audit", { registrationId: ALPHA }, admin)).events[0]).toMatchObject({ operation: "vault.update", actor: { kind: "operator" }, entryId });
    await w.boot(previous.path);
    expect(await w.call("api", "vault.read", { registrationId: ALPHA, entryId }, writer)).toEqual(refusal("unavailable", 503, "vault_unreadable", null));
    await w.nothingLeaked();
  }, 30_000);

  it("keeps neither the dotenv text, a value nor a variable name in any file of the controller", async () => {
    const w = await world("token"); await w.boot(w.keyFile("current").path);
    const caller = { secret: w.f.installationSecret }, dotenv = `# FAKE_COMMENT\n${NAME}=${VALUE}`;
    const { entryId } = await w.ok("api", "vault.import", { registrationId: ALPHA, name: "app", dotenv }, { ...caller, key: "k-1" });
    await w.ok("mcp", "vault.update", { registrationId: ALPHA, entryId, expectedRevision: 1, values: { [NAME]: OTHER_VALUE } }, { ...caller, key: "k-2" });
    await w.ok("api", "vault.read", { registrationId: ALPHA, entryId }, caller);
    const retained = await w.f.admitted(() => w.f.database.prepare("SELECT * FROM operation_idempotency WHERE operation_id LIKE 'vault.%' ORDER BY idempotency_key").all() as Record<string, unknown>[]);
    expect(retained.map(record => record.state)).toEqual(["completed", "completed"]);
    expect(JSON.stringify(retained)).toContain(entryId);
    const files = w.files();
    // The files are the ones that hold the receipts.
    expect(files).toContain(entryId);
    for (const text of ["FAKE_", NAME, VALUE, Buffer.from(VALUE).toString("base64").slice(0, 24)]) {
      expect(JSON.stringify(retained)).not.toContain(text);
      expect(files).not.toContain(text);
    }
    await w.nothingLeaked();
  });

  it("accepts a full import with escaped text on the API, the socket and MCP, and refuses a longer body before it is read", async () => {
    const w = await world("open"); await w.boot(w.keyFile("current").path);
    const dotenv = Array.from({ length: 4 }, (_, index) => `FAKE_LONG_${index}=${"x".repeat(7600)}`).join("\n");
    /** The same input with every character of the text escaped: six bytes for one. */
    const body = (name: string) => `{"registrationId":"${ALPHA}","name":"${name}","dotenv":"${[...dotenv].map(char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"}`;
    const message = (name: string) => `{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"vault_import","arguments":${body(name)}}}`;
    const path = "/api/operations/vault.import", mcp = { Accept: "application/json, text/event-stream" };
    for (const listener of ["api", "unix"] as const) {
      expect(await w.send(listener, path, body(listener).padEnd(VAULT_BODY_BYTES), {}), listener).toMatchObject({ status: 200, body: { name: listener, revision: 1 } });
      expect(await w.send(listener, path, body("long").padEnd(VAULT_BODY_BYTES + 1), {}), listener).toMatchObject({ status: 413, body: { error: { reason: "request_too_large" } } });
    }
    const limit = VAULT_BODY_BYTES + OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES;
    expect(await w.send("mcp", "/mcp/operations", message("mcp").padEnd(limit), {}, mcp)).toMatchObject({ status: 200, body: { result: { structuredContent: { name: "mcp", revision: 1 } } } });
    expect(await w.send("mcp", "/mcp/operations", message("long").padEnd(limit + 1), {}, mcp)).toMatchObject({ status: 413 });
    expect((await w.ok("api", "vault.list", { registrationId: ALPHA })).entries.map(entry => entry.name)).toEqual(["api", "unix", "mcp"]);
  });

  it("a vault from before D3-9: an agent with an until-revoked grant inside it gets nothing, and its entry stays for the project's secrets role", async () => {
    const w = await world("better-auth"), current = w.keyFile("current"), entryId = randomUUID(), at = "2026-10-27T12:00:00.000Z";
    const cipher = new DevVaultCipher({ key: () => current.key });
    const old = {
      profiles: [{ id: entryId, revision: 3, payload: cipher.seal({ [NAME]: VALUE }, ALPHA, entryId, 3), createdAt: at, updatedAt: at }],
      requests: [{ id: "request", agentId: "olaf", credentialId: "credential", profileId: entryId, revision: 3, permission: "read", status: "approved", createdAt: at, expiresAt: at }],
      grants: [{ id: "grant", requestId: "request", lifetime: "until-revoked", createdAt: at, expiresAt: null, revokedAt: null, consumedBy: null }],
      receipts: [], audit: [{ operation: "import", actorId: "33333333-3333-4333-8333-333333333333", at, profileId: entryId }, { operation: "read", actorId: "operator", at, profileId: entryId }],
    };
    await w.f.admitted(() => { expect(w.f.store.devVault.commit(ALPHA, 0, cipher.seal(old, ALPHA, "state", 1))).toBe(true); });
    await w.boot(current.path);
    const granted = await w.agent("olaf"), writer = await w.agent("vera", "secrets"), admin = await w.admin(), entry = { registrationId: ALPHA, entryId };
    for (const listener of ["api", "mcp"] as const) {
      expect(await w.call(listener, "vault.read", entry, granted), listener).toEqual(refusal("not_found", 404, "resource_not_found", null));
      expect(await w.call(listener, "vault.read", { ...entry, grantId: "grant" }, granted), listener).toEqual(refusal("invalid_request", 400, "invalid_vault_input", null));
    }
    await w.f.grant("olaf", "reader", "project-a");
    expect(await w.call("api", "vault.read", entry, granted)).toEqual(refusal("forbidden", 403, "permission_denied", null));
    expect(await w.ok("api", "vault.read", entry, writer)).toMatchObject({ name: entryId, revision: 3, values: { [NAME]: VALUE } });
    expect(await w.ok("api", "vault.audit", { registrationId: ALPHA }, admin)).toEqual({ registrationId: ALPHA,
      // Any bare ID is an account's, also one that reads like the local operator.
      events: [{ at, operation: "read", actor: { kind: "account", accountId: "operator" }, entryId }, { at, operation: "import", actor: { kind: "account", accountId: old.audit[0].actorId }, entryId }] });
    await w.nothingLeaked();
  });

  it("open: the CLI does over the admin socket what the API does, and reports a refusal without a value", async () => {
    const w = await world("open"); await w.boot(w.keyFile("current").path);
    const imported = await w.cli("vault.import", { registrationId: ALPHA, name: "app", dotenv: `${NAME}=${VALUE}` }, "--idempotency-key", "cli-1") as VaultResult<"vault.import">;
    expect(await w.cli("vault.import", { registrationId: ALPHA, name: "app", dotenv: `${NAME}=${VALUE}` }, "--idempotency-key", "cli-1")).toEqual(imported);
    const entry = { registrationId: ALPHA, entryId: imported.entryId };
    expect(await w.cli("vault.update", { ...entry, expectedRevision: 1, values: { FAKE_NEW: "x" } })).toEqual({ ...entry, name: "app", revision: 2 });
    for (const [operation, input] of [["vault.list", { registrationId: ALPHA }], ["vault.read", entry], ["vault.audit", { registrationId: ALPHA }]] as const) {
      expect(await w.cli(operation, input), operation).toEqual((await w.call("api", operation, input)).body);
    }
    await w.ok("api", "vault.update", { ...entry, expectedRevision: 2, values: { FAKE_NEW: null } });
    // Outside better-auth mode the local operator and the installation are one principal.
    expect((await w.ok("api", "vault.audit", { registrationId: ALPHA })).events.map(event => event.actor)).toEqual(Array(3).fill({ kind: "installation" }));
    const stale = await w.cli("vault.update", { ...entry, expectedRevision: 1, values: { [NAME]: OTHER_VALUE } }).then(() => null, (error: unknown) => error as Error & { error?: unknown });
    expect(stale).toMatchObject({ error: { category: "conflict", reason: "vault_revision_conflict", effect: "not_started" } });
    expect(`${stale!.message}${stale!.stack}${JSON.stringify(stale)}`).not.toContain("FAKE_DEV_ONLY");
    await expect(w.cli("vault.recover_key", {})).rejects.toMatchObject({ error: { category: "unavailable", reason: "vault_recovery_key_unavailable" } });
    await w.nothingLeaked();
  });

  it("a registration with a vault cannot be detached, running or stopped, and its server is not stopped", async () => {
    const w = await world("open"), processes = new ProcessManager(), lifecycle = new ProjectLifecycle(w.f.store, processes);
    await w.f.admitted(() => { expect(w.f.store.devVault.commit(ALPHA, 0, "FAKE_CIPHERTEXT".repeat(4))).toBe(true); });
    const stop = vi.spyOn(processes, "stop"), stored = await w.row();
    const service = new ControlService(w.f.store, {} as never, processes, undefined, undefined, undefined, undefined, undefined, undefined, lifecycle);
    const registrations = projectRegistrationFixture({ build: buildOperationsRuntime, store: w.f.store, service, git: {} as never });
    const running = vi.spyOn(processes, "statusSummary").mockReturnValue({ phase: "running", worktreePath: join(w.f.root, "alpha"), startedAt: null, failureCode: null, ownsProcess: true });
    expect(await registrations.detach(ALPHA)).toEqual({ ok: false, error: { category: "conflict", reason: "registration_busy" } });
    running.mockRestore();
    expect(await registrations.detach(ALPHA)).toEqual({ ok: false, error: { category: "conflict", reason: "vault_present" } });
    expect(stop).not.toHaveBeenCalled();
    await w.f.admitted(() => { expect(() => w.f.store.removeProject(ALPHA, "fixture")).toThrow("encrypted DEV Vault"); });
    expect(await w.row()).toEqual(stored);
  });

  it("the worker listener serves none of the six, and the retired names are no operation", async () => {
    const w = await world("open"); await w.boot(w.keyFile("current").path);
    for (const operation of vaultOperationIds) expect(await w.call("worker", operation, { registrationId: ALPHA }), operation).toEqual(refusal("not_found", 404, "operation_not_found", null));
    for (const name of ["vault.approve", "vault.request", "vault.delete", "vault"]) expect(await w.send("api", `/api/operations/${name}`, {}, {}), name).toMatchObject({ status: 404 });
    const { body } = await w.rpc("tools/call", { name: "dev_vault", arguments: { command: { operation: "list" } } }) as { body: { error?: object; result?: { isError?: boolean } } };
    expect(body.error ?? body.result?.isError).toBeTruthy();
  });
});

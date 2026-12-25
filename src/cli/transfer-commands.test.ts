import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import packageJson from "../../package.json";
import * as adminSocket from "../server/admin-socket";
import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { SqliteStateStore } from "../server/sqlite-store";
import { PROJECT_TRANSFER_EXTENSION_MS } from "../server/transports/runtime-limits";
import { parseTransferCommand, runTransferCommand } from "./transfer-commands";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cli-transfer-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const lines: string[] = [], errors: string[] = [];
  const output = { write(line: string) { lines.push(line); }, reportError(line: string) { errors.push(line); } };
  const paths = (name: string) => resolveAppPaths(join(root, name), join(root, `${name}-state`));
  const run = (name: string, ...args: string[]) => runTransferCommand([...args, "--data-dir", paths(name).dataDirectory, "--state-dir", paths(name).stateDirectory], output);
  return { root, lines, errors, output, paths, run };
}
type Fixture = ReturnType<typeof fixture>;
/** The public error of a refusal: thrown, or written once as the command's one line on standard error. It never names a directory. */
async function refusal(f: Fixture, promise: Promise<unknown>) {
  const thrown = await promise.then(() => null, (cause: unknown) => cause as Error & { error?: unknown }), lines = f.errors.splice(0);
  expect(lines).toHaveLength(thrown ? 0 : 1); expect(`${String(thrown)}${lines.join()}`).not.toContain(f.root);
  const error = thrown ? thrown.error : (JSON.parse(lines[0]!) as { error: unknown }).error;
  expect(JSON.stringify(error)).not.toContain(f.root);
  return error;
}
const counts = { threads: 0, replies: 0, tasks: 0, memories: 0, relations: 0, attachments: 0, importSources: 0, history: 0 };
const answer = { projectId: "portable", format: 1, counts, bytes: 10 };
const { history: _history, ...records } = counts; void _history;

/** A controller's private socket that gives one answer. */
async function controller(f: Fixture, name: string, reply: () => { status?: number; body: unknown } | null) {
  const paths = f.paths(name), seen: Array<{ path: string; key: unknown; body: unknown }> = [];
  const lock = acquireControllerLock(paths.controllerLockPath); cleanup.push(() => lock.release());
  mkdirSync(paths.stateDirectory, { recursive: true, mode: 0o700 }); chmodSync(paths.stateDirectory, 0o700);
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    request.on("end", () => {
      seen.push({ path: request.url!, key: request.headers["idempotency-key"], body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      const result = reply();
      if (!result) { request.socket.destroy(); return; }
      response.writeHead(result.status ?? 200, { "Content-Type": "application/json; charset=utf-8" }); response.end(JSON.stringify(result.body));
    });
  });
  await new Promise<void>(done => server.listen(paths.adminSocketPath, done)); chmodSync(paths.adminSocketPath, 0o600);
  cleanup.push(() => { server.closeAllConnections(); return new Promise<void>(done => server.close(() => done())); });
  return seen;
}

describe("transfer arguments", () => {
  it("takes the three verbs and resolves a relative directory against the caller's", () => {
    expect(parseTransferCommand(["export", "portable", "bundle"])).toMatchObject({ operation: "knowledge.project_export", input: { projectId: "portable", directory: resolve("bundle") } });
    expect(parseTransferCommand(["import", "portable", "/srv/../bundle", "--idempotency-key", "k"])).toMatchObject({ operation: "knowledge.project_import", input: { projectId: "portable", directory: "/bundle" }, key: "k" });
    expect(parseTransferCommand(["create", "--data-dir", "/data", "./bundle"])).toEqual({ operation: "project.create_from_import", input: { directory: resolve("bundle") }, key: undefined, dataDir: "/data", stateDir: undefined });
  });

  it("refuses anything else before a lock, a database or a socket", async () => {
    const f = fixture(), request = vi.spyOn(adminSocket, "requestAdminSocket");
    for (const args of [[], ["export"], ["export", "portable"], ["export", "portable", "a", "b"], ["import", "/bundle"], ["create"], ["create", "portable", "/bundle"], ["constructor", "/bundle"],
      ["export", "not an id", "/bundle"], ["create", "/bun\0dle"], ["create", `/${"x".repeat(4096)}`], ["create", "/bundle", "--token", "x"], ["create", "/bundle", "--idempotency-key", "a b"],
      ["create", "/bundle", "--idempotency-key", "a", "--idempotency-key", "b"]]) {
      expect(await refusal(f, f.run("controller", ...args)), args.join(" ").slice(0, 60)).toMatchObject({ category: "invalid_request", reason: "invalid_project_transfer_input", effect: "not_started" });
    }
    expect(request).not.toHaveBeenCalled(); expect(readdirSync(f.root)).toEqual([]); expect(f.lines).toEqual([]);
  });
});

describe("transfer on the private operator socket", () => {
  it("sends each verb to its operation with the key, waits as long as the controller may take, and prints the answer", async () => {
    const f = fixture(), request = vi.spyOn(adminSocket, "requestAdminSocket"), directory = join(f.root, "bundle");
    let body: object = answer;
    const seen = await controller(f, "controller", () => ({ body }));
    await f.run("controller", "export", "portable", relative(process.cwd(), directory), "--idempotency-key", "k1");
    await f.run("controller", "create", directory);
    body = { ...answer, added: records, present: records };
    await f.run("controller", "import", "portable", directory);
    expect(seen).toEqual([
      { path: "/api/operations/knowledge.project_export", key: "k1", body: { projectId: "portable", directory } },
      { path: "/api/operations/project.create_from_import", key: undefined, body: { directory } },
      { path: "/api/operations/knowledge.project_import", key: undefined, body: { projectId: "portable", directory } },
    ]);
    expect(f.lines.map(line => JSON.parse(line))).toEqual([answer, answer, body]);
    for (const call of request.mock.calls) expect(call[2]).toBe(15_000 + PROJECT_TRANSFER_EXTENSION_MS);
    // The controller read and wrote the files, not this process.
    expect(existsSync(directory)).toBe(false);
  });

  it("passes a refusal through, and reports an answer for another project or a lost one as unknown", async () => {
    const f = fixture(), error = { category: "conflict", status: 409, reason: "bundle_record_conflict", retry: "none", effect: "not_started" };
    const answers: Array<{ status?: number; body: unknown } | null> = [{ status: 409, body: { error } }, { body: { ...answer, projectId: "other" } }, null];
    const seen = await controller(f, "controller", () => answers.shift()!);
    expect(await refusal(f, f.run("controller", "import", "portable", "/bundle"))).toEqual(error);
    for (let index = 0; index < 2; index++) {
      expect(await refusal(f, f.run("controller", "export", "portable", "/bundle"))).toMatchObject({ category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" });
    }
    expect(seen).toHaveLength(3); expect(f.lines).toEqual([]);
  });
});

describe("transfer without a controller", () => {
  const withProject = (f: Fixture, name: string) => {
    const store = new SqliteStateStore(f.paths(name).databasePath);
    try { store.saveKnowledgeProject({ id: "portable", name: "Portable", status: "active", revision: 1, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" }, "fixture"); }
    finally { store.close(); }
  };

  it("exports, creates and imports again under the lock, reading no credential variable", async () => {
    const f = fixture(), directory = join(f.root, "bundle"); withProject(f, "source");
    vi.stubEnv("WORKTREE_CONTROL_TOKEN", "not-a-token"); vi.stubEnv("WORKTREE_CONTROL_OWNER_SESSION", "not-a-session");
    try {
      await f.run("source", "export", "portable", relative(process.cwd(), directory));
      await f.run("target", "create", directory);
      await f.run("target", "import", "portable", directory);
    } finally { vi.unstubAllEnvs(); }
    const [exported, created, imported] = f.lines.map(line => JSON.parse(line));
    expect(exported).toMatchObject({ projectId: "portable", format: 1, counts }); expect(created).toEqual(exported);
    expect(imported).toEqual({ ...exported, added: records, present: records });
    expect(JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"))).toMatchObject({ applicationVersion: packageJson.version });
    expect(f.lines.join()).not.toContain(f.root); expect(f.errors).toEqual([]);
    const store = new SqliteStateStore(f.paths("target").databasePath);
    // The offline operator is the author of the import's entry.
    try { expect(store.exportKnowledgeProject("portable")!.history.map(row => [row.record_kind, row.principal_id, row.authentication_method])).toEqual([["project", "operator", "local_lock"]]); }
    finally { store.close(); }
    expect(existsSync(f.paths("target").controllerLockPath)).toBe(false);
  });

  it("refuses a key, which nothing could keep, and reports a refused bundle by its code", async () => {
    const f = fixture(), directory = join(f.root, "bundle"); withProject(f, "source");
    expect(await refusal(f, f.run("source", "export", "portable", directory, "--idempotency-key", "k")))
      .toEqual({ category: "unavailable", status: 503, reason: "idempotency_unavailable", retry: "none", effect: "not_started" });
    expect(existsSync(directory)).toBe(false);
    await f.run("source", "export", "portable", directory);
    f.lines.length = 0;
    writeFileSync(join(directory, "extra"), "x");
    expect(await refusal(f, f.run("target", "create", directory))).toMatchObject({ category: "invalid_request", reason: "bundle_unexpected_entry", effect: "not_started" });
    expect(await refusal(f, f.run("source", "export", "portable", directory))).toMatchObject({ category: "conflict", reason: "export_destination_exists", effect: "not_started" });
    expect(f.lines).toEqual([]);
  });
});

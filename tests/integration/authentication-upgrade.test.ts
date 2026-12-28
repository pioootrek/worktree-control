// test-tier: heavy (child processes)
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { openStoreAt49 } from "../../src/server/infrastructure/sqlite/fixtures/released-schema";
import { SUPPORTED_SCHEMA_VERSION } from "../../src/server/infrastructure/sqlite/migration-registry";
import { securityFenceRoot } from "../../src/server/infrastructure/sqlite/security-fence";
import { upgradePlanPath } from "../../src/server/infrastructure/sqlite/upgrade-plan";
import { AuthenticationService } from "../../src/server/modules/authentication";
import { ownedFixtureDatabase } from "../../src/server/unmanaged-sqlite-fixture";
import { closeFixtureChild, freePort, waitFor } from "../support/controller-fixture";

const exec = promisify(execFile);
const cli = resolve("dist/cli/index.js");
const TOKEN = /wsi_[0-9a-f-]{36}_[0-9a-f]{64}/;
const DECISION = { convertLegacyTo: "token" };
const roots: string[] = [], children: ChildProcess[] = [];
afterEach(async () => {
  try { for (const child of children.splice(0)) await closeFixtureChild(child); }
  finally { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); }
});

const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

/** Synthetic directories only. Every path a command could otherwise take from this host is inside them. */
function installation() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "authentication-upgrade-"))); roots.push(root);
  const data = join(root, "data"), state = join(root, "state"), bin = join(root, "bin"), backups = join(root, "maintenance");
  for (const directory of [data, state, bin]) mkdirSync(directory, { mode: 0o700 });
  // A refused service install must never reach the service manager of this host, not even with a broken CLI.
  const managerCalled = join(root, "service-manager-called");
  writeFileSync(join(bin, "systemctl"), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(managerCalled)}, 'called\\n'); process.exit(90);\n`, { mode: 0o700 });
  const env = { NODE_ENV: "test" as const, HOME: root, PATH: `${bin}:${process.env.PATH}`, LANG: "C.UTF-8", SHELL: "/bin/sh",
    XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "xdg-data"), XDG_STATE_HOME: join(root, "xdg-state") };
  return { root, data, state, backups, managerCalled, env, database: join(data, "state.sqlite3"), paths: ["--data-dir", data, "--state-dir", state] };
}
type Installation = ReturnType<typeof installation>;

/** One finite CLI command, whatever its exit code. */
async function run(f: Installation, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try { return { code: 0, ...await exec(process.execPath, [cli, ...args, ...f.paths], { env: f.env, timeout: 20_000 }) }; }
  catch (error) {
    const { code, stdout, stderr } = error as { code?: unknown; stdout: string; stderr: string };
    if (typeof code !== "number") throw error;
    return { code, stdout, stderr };
  }
}
/**
 * The same command on a pseudo-terminal, as an operator's shell runs it. `-e` passes the command's exit code on.
 * `timeout` is the command's own parent: it ends one that keeps running, so no process ID is ever looked up.
 */
async function runOnTerminal(f: Installation, args: string[]): Promise<{ code: number | null; output: string }> {
  const limited = ["timeout", "--foreground", "--kill-after=5", "20", process.execPath, cli, ...args, ...f.paths];
  const command = `exec ${limited.map(value => `'${value.replaceAll("'", "'\\''")}'`).join(" ")}`;
  const terminal = spawn("script", ["-qefc", command, "/dev/null"], { env: f.env, stdio: ["pipe", "pipe", "pipe"] });
  let output = "", closed = false, failure: Error | undefined;
  terminal.once("error", error => { failure = error; }); terminal.once("close", () => { closed = true; });
  for (const stream of [terminal.stdout, terminal.stderr]) stream.on("data", (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16_384); });
  try {
    await waitFor(() => { if (failure) throw failure; return closed ? true : null; }, 30_000, () => "The pseudo-terminal outlived its command's time limit.");
  } catch (error) {
    // Ends only this owned child. Its terminal closes with it, which hangs up whatever still runs there.
    terminal.kill("SIGKILL");
    throw error;
  }
  // The exit codes of `timeout` for a command it had to end: by SIGTERM, or by SIGKILL after it.
  if (terminal.exitCode === 124 || terminal.exitCode === 137) throw new Error("The command kept running on a terminal instead of refusing.");
  return { code: terminal.exitCode, output };
}
const startArguments = (port: number) => ["start", "--no-open", "--no-mcp", "--host", "127.0.0.1", "--port", String(port)];

async function start(f: Installation) {
  const port = await freePort();
  const child = spawn(process.execPath, [cli, ...startArguments(port), "--service-mode", ...f.paths], { env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let output = "";
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16_384); });
  const access = await waitFor(() => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("The upgraded controller stopped before it was ready.");
    try {
      const record = JSON.parse(readFileSync(join(f.state, "service-access.json"), "utf8")) as { pid: number; accessUrl: string; authenticationMode: string };
      return record.pid === child.pid ? record : null;
    } catch { return null; }
  }, 15_000, () => "The upgraded controller did not publish its access record.");
  const describeStatus = async (token: string) => (await fetch(`http://127.0.0.1:${port}/api/operations/session.describe`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: "{}", signal: AbortSignal.timeout(10_000),
  })).status;
  return { access, describeStatus, output: () => output };
}

/** The stored policy, read on a connection of its own. */
function storedPolicy(f: Installation): Record<string, unknown> {
  const database = new Database(f.database, { readonly: true, fileMustExist: true });
  try { return JSON.parse((database.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").get() as { value_json: string }).value_json); }
  finally { database.close(); }
}
/** What a refused inspection leaves alone: the database, its witness and the absence of a plan and a backup. */
const untouched = (f: Installation) => ({ database: sha(readFileSync(f.database)), witness: readFileSync(join(securityFenceRoot(f.database), "witness.json"), "utf8"),
  plan: existsSync(upgradePlanPath(f.database)), backups: existsSync(f.backups) });

const syntheticToken = () => {
  const id = randomUUID(), secret = randomBytes(32).toString("hex"), token = `wsi_${id}_${secret}`;
  return { token, secret, record: { id, prefix: `wsi_${id}`, verifierHash: sha(token), createdAt: "2026-11-09T12:00:00.000Z" } };
};

/**
 * A fenced schema-49 installation in `legacy` mode, as the released version keeps one that predates authentication
 * modes. No current writer stores that mode, so the row is written directly, but on the store's own guarded handle:
 * the real fence owns the transaction and confirms its witness over the result.
 */
function legacyAt49(f: Installation, policy: { token: unknown; generation: number }): void {
  const store = openStoreAt49(f.database);
  try { ownedFixtureDatabase(store).prepare("UPDATE controller_settings SET value_json=? WHERE key='authentication'").run(JSON.stringify({ mode: "legacy", ...policy })); }
  finally { store.close(); }
}
/** The operator's decisions file. */
function decisions(f: Installation, value: unknown): string[] {
  const file = join(f.root, "decisions.json");
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  return ["--decisions", file];
}

describe("the explicit upgrade of a schema-49 installation and its authentication policy", () => {
  it("converts legacy mode only on the operator's decision, clears a dormant token and never issues one itself", async () => {
    const f = installation(), dormant = syntheticToken(), outputs: string[] = [];
    legacyAt49(f, { token: dormant.record, generation: 3 });
    const credentialFile = join(f.data, "mcp-token"), oldCredential = `${randomBytes(32).toString("hex")}\n`;
    writeFileSync(credentialFile, oldCredential, { mode: 0o600 });
    const { ino } = lstatSync(credentialFile);
    const observed = async (args: string[]) => { const result = await run(f, args); outputs.push(result.stdout, result.stderr); return result; };

    const before = untouched(f);
    expect(before).toMatchObject({ plan: false, backups: false });
    expect(JSON.parse(before.witness)).toMatchObject({ payload: { state: "confirmed", policy: { mode: "legacy", generation: 3 } } });
    const early = await observed([...startArguments(await freePort()), "--service-mode"]);
    expect(early).toMatchObject({ code: 1, stderr: expect.stringContaining("upgrade_required") });
    // Without the decision there is no plan to apply, and the refusal names the decision to give. Another mode is none.
    expect(await observed(["upgrade", "inspect"])).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("convertLegacyTo") });
    expect(untouched(f)).toEqual(before);
    for (const mode of ["open", "better-auth", "legacy"]) {
      expect(await observed(["upgrade", "inspect", ...decisions(f, { convertLegacyTo: mode })]), mode).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining('"code":"upgrade_') });
      expect(untouched(f)).toEqual(before);
    }

    const inspected = await observed(["upgrade", "inspect", ...decisions(f, DECISION)]);
    expect(inspected.code, inspected.stderr).toBe(0);
    const inspection = JSON.parse(inspected.stdout) as { state: string; planHash: string };
    expect(inspection).toMatchObject({ state: "upgrade_needed", schemaVersion: 49, planHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(storedPolicy(f)).toMatchObject({ mode: "legacy", generation: 3 });
    const applied = await observed(["upgrade", "apply", "--expect", inspection.planHash, "--backup-dir", f.backups]);
    expect(applied.code, applied.stderr).toBe(0);
    expect(JSON.parse(applied.stdout)).toMatchObject({ state: "current", schemaVersion: SUPPORTED_SCHEMA_VERSION, planHash: inspection.planHash });
    expect(readdirSync(f.backups)).toEqual([expect.stringMatching(/^pre-upgrade-v49-/)]);
    const converted = { mode: "token", generation: 4, token: null, requiresTokenGeneration: true };
    expect(storedPolicy(f)).toEqual(converted);

    // Nothing starts, and nothing issues a token on the way: not in a service log and not on the operator's own terminal.
    const port = await freePort(), service = ["service", "install", "--host", "127.0.0.1", "--port", String(port), "--no-mcp", "--browse-root", f.root];
    const unattended = await observed([...startArguments(port), "--service-mode"]);
    expect(unattended).toMatchObject({ code: 1, stderr: expect.stringContaining("auth token generate") });
    if (process.platform === "linux") for (const command of [startArguments(port), service]) {
      const interactive = await runOnTerminal(f, command); outputs.push(interactive.output);
      expect(interactive, command[0]).toMatchObject({ code: 1, output: expect.stringContaining("auth token generate") });
    }
    expect(storedPolicy(f)).toEqual(converted);
    expect(existsSync(f.managerCalled)).toBe(false); expect(existsSync(join(f.root, "config"))).toBe(false);
    for (const left of ["service-access.json", "controller.lock"]) expect(existsSync(join(f.state, left)), left).toBe(false);
    // Choosing another mode is no way around the missing token.
    expect((await observed(["auth", "mode", "set", "open"])).code).toBe(1);
    expect(storedPolicy(f)).toEqual(converted);
    // With no token issued yet, the client configuration names no command that the installation would refuse.
    const configured = await observed(["config", "mcp"]);
    expect(configured.code, configured.stderr).toBe(0);
    expect(JSON.parse(configured.stdout)).toMatchObject({ headers: { Authorization: "Bearer <installation token>" } });
    expect(storedPolicy(f)).toEqual(converted);

    const generated = await run(f, ["auth", "token", "generate"]);
    expect(generated.code, generated.stderr).toBe(0);
    const { token } = JSON.parse(generated.stdout) as { token: string };
    expect(token).toMatch(TOKEN); expect(token).not.toBe(dormant.token);
    expect(storedPolicy(f)).toEqual({ mode: "token", generation: 5, token: expect.objectContaining({ verifierHash: sha(token) }) });

    const controller = await start(f);
    expect(controller.access.authenticationMode).toBe("token"); expect(new URL(controller.access.accessUrl).hash).toBe("");
    expect(await controller.describeStatus(token)).toBe(200);
    expect(await controller.describeStatus(dormant.token)).toBe(401);
    // The credential file of the old MCP address is the operator's to remove.
    expect(lstatSync(credentialFile).ino).toBe(ino); expect(readFileSync(credentialFile, "utf8")).toBe(oldCredential);
    outputs.push(controller.output());
    const text = outputs.join("\n");
    for (const [name, secret] of Object.entries({ dormant: dormant.secret, verifier: dormant.record.verifierHash, credential: oldCredential.trim(), issued: token })) {
      expect(text.includes(secret), `An output carries the ${name} value.`).toBe(false);
    }
    expect(TOKEN.test(text), "An output carries an installation token.").toBe(false);
  }, 120_000);

  it("keeps an active installation token, takes no conversion decision for it and starts without a new one", async () => {
    const f = installation(), store = openStoreAt49(f.database);
    let token: string;
    try { token = new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline").generateToken("integration-fixture").token; }
    finally { store.close(); }
    // An old credential path that is a link: neither the link nor what it points to is this program's to change.
    const outside = join(f.root, "operator-file"), link = join(f.data, "mcp-token");
    writeFileSync(outside, "operator content", { mode: 0o600 }); symlinkSync(outside, link);
    const policy = storedPolicy(f), before = untouched(f);
    expect(policy).toMatchObject({ mode: "token", generation: 1, token: { verifierHash: sha(token) } });

    expect(await run(f, ["upgrade", "inspect", ...decisions(f, DECISION)])).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining('"code":"upgrade_') });
    expect(untouched(f)).toEqual(before);
    const inspected = await run(f, ["upgrade", "inspect"]);
    expect(inspected.code, inspected.stderr).toBe(0);
    const { planHash } = JSON.parse(inspected.stdout) as { planHash: string };
    const applied = await run(f, ["upgrade", "apply", "--expect", planHash, "--backup-dir", f.backups]);
    expect(applied.code, applied.stderr).toBe(0);
    expect(storedPolicy(f)).toEqual(policy);
    const controller = await start(f);
    expect(await controller.describeStatus(token)).toBe(200);
    expect(storedPolicy(f)).toEqual(policy);
    expect(readlinkSync(link)).toBe(outside); expect(readFileSync(outside, "utf8")).toBe("operator content");
    const text = [inspected, applied].flatMap(({ stdout, stderr }) => [stdout, stderr]).concat(controller.output()).join("\n");
    expect(TOKEN.test(text), "An output carries an installation token.").toBe(false);
    expect(text.includes(sha(token)), "An output carries the token verifier.").toBe(false);
  }, 120_000);
});

#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { productionInstallEnvironment, installProductionPrefix, installedSqlite, proveRemovedMcpAddress, UNKNOWN_API_PATH, verifyInstalledDriver } from "./package-install.mjs";

const exec = promisify(execFile);
const STEP_TIMEOUT = 45_000;
const SENTINEL = "portable-smoke-secret-must-not-leak";
const authorizationGuides = ["upgrade", "mcp-migration", "http-migration", "cli-migration"].map((name) => `authorization-${name}.md`);
const INSTALLATION_TOKEN = /wsi_[0-9a-f-]{36}_[0-9a-f]{64}/g;
/**
 * The Knowledge tools of /mcp/operations in catalogue order (by operation ID), written out by hand: the 26 content
 * operations of dispositions 3.8 and knowledge_create_thread (D3-2b), and the five attachment operations of rows 7.33
 * to 7.37 (D3-2c), each in its sorted place.
 */
const KNOWLEDGE_OPERATIONS_TOOLS = Object.freeze([
  "knowledge_approve_memory", "knowledge_archive_memory", "knowledge_attachment", "knowledge_attachment_policy", "knowledge_attachments",
  "knowledge_check_attachment_batch", "knowledge_check_context_export", "knowledge_create_attachment", "knowledge_create_memory",
  "knowledge_create_reply", "knowledge_create_task", "knowledge_create_thread", "knowledge_export_context", "knowledge_history",
  "knowledge_memories", "knowledge_memory", "knowledge_relations", "knowledge_replies", "knowledge_reply", "knowledge_restore_memory",
  "knowledge_search", "knowledge_supersede_memory", "knowledge_task", "knowledge_task_context", "knowledge_task_from_thread",
  "knowledge_task_state", "knowledge_tasks", "knowledge_thread", "knowledge_threads", "knowledge_update_memory", "knowledge_update_task",
  "knowledge_update_task_state",
]);
/** D3-2c: the five attachment tools by hand, in operation-ID order; each must stand in its place in the list above. */
const KNOWLEDGE_ATTACHMENT_TOOLS = Object.freeze(["knowledge_attachment", "knowledge_attachment_policy", "knowledge_attachments",
  "knowledge_check_attachment_batch", "knowledge_create_attachment"]);
if (KNOWLEDGE_OPERATIONS_TOOLS.length !== 32 || new Set(KNOWLEDGE_OPERATIONS_TOOLS).size !== 32
  || KNOWLEDGE_OPERATIONS_TOOLS.some((name, index) => index > 0 && !(KNOWLEDGE_OPERATIONS_TOOLS[index - 1] < name))
  || KNOWLEDGE_OPERATIONS_TOOLS.filter(name => name.includes("attachment")).join(",") !== KNOWLEDGE_ATTACHMENT_TOOLS.join(",")) {
  throw new Error("The expected Knowledge tool list is malformed.");
}
/**
 * D3-3c, written out by hand from the authorization contract (Waits): the advertised input of project_wait, a strict
 * object without a reserved key, default, `$schema` or `$defs`; the controller epoch (a version-4 UUID) and an issued
 * cursor (a SHA-256 digest as unpadded base64url); the pacing advice after a change and after an unchanged answer.
 */
const PROJECT_WAIT_INPUT_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    projectId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$" },
    cursor: { type: "string", minLength: 1, maxLength: 128, pattern: String.raw`^(?:[^\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])+$` },
    timeoutMs: { type: "integer", minimum: 1, maximum: 20000 },
  },
  required: ["projectId", "cursor"],
  additionalProperties: false,
});
const WAIT_EPOCH = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const WAIT_CURSOR = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const WAIT_RETRY_CHANGED_MS = 1_000;
const WAIT_RETRY_UNCHANGED_MS = 2_000;
/** JSON with every object's keys sorted, for order-insensitive equality of DTOs and schemas. */
const canonicalJson = value => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item);
const startedAt = Date.now();
const steps = [];
let root;
let controller;
let forcedCleanup = false;
let failureMessage;

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

function check(value, message) {
  if (!value) throw new Error(message);
  return value;
}

export function packedTextContainsSecret(text) {
  // PEM markers also occur in parsers/documentation. Require payload after a
  // line break, including JSON/JS escaped newlines and legacy encryption headers.
  // No footer is required, so a truncated key still fails the audit.
  const pemText = text.replace(/\\r\\n|\\n|\\r/g, "\n");
  const privateKey = /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----[ \t]*\r?\n(?:[A-Za-z-]+:[^\r\n]*\r?\n)*[ \t\r\n]*[A-Za-z0-9+/=]{16,}/.test(pemText);
  // Recognize npm/GitHub credentials as whole tokens, not identifier substrings
  // such as pnpm_config_engine_strict. Keep key and sentinel checks independent.
  return privateKey || text.includes(SENTINEL) || /(?<![A-Za-z0-9_$])(?:ghp|github_pat|npm)_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_$])|AKIA[A-Z0-9]{16}/.test(text);
}

async function step(name, task) {
  const start = Date.now();
  try {
    const result = await task();
    steps.push({ name, ok: true, durationMs: Date.now() - start });
    return result;
  } catch (error) {
    steps.push({ name, ok: false, durationMs: Date.now() - start, error: redact(error instanceof Error ? error.message : String(error)) });
    throw error;
  }
}

function redact(value) {
  return value
    .replaceAll(SENTINEL, "[REDACTED]")
    .replace(/wsi_[A-Za-z0-9_-]+/g, "wsi_[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, "Bearer [REDACTED]")
    .replace(/(https?:\/\/)[^@\s/]+@/gi, "$1[REDACTED]@")
    .replace(/(_authToken\s*=\s*)\S+/gi, "$1[REDACTED]");
}

async function run(file, args, options = {}) {
  const env = options.env ?? process.env;
  try {
    return await exec(file, args, { cwd: options.cwd, env, encoding: "utf8", timeout: options.timeout ?? STEP_TIMEOUT, maxBuffer: 2_000_000 });
  } catch (error) {
    throw new Error(`${basename(file)} ${args[0] ?? ""} failed: ${redact(error.stderr || error.message)}`);
  }
}

/** A bounded CLI run with a JSON body on stdin; it never rejects for an exit code, and keeps at most 16 KiB of output. */
async function runWithInput(file, args, input, options = {}) {
  return await new Promise((accept, reject) => {
    const child = spawn(file, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    const output = { stdout: "", stderr: "" };
    let size = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeout ?? STEP_TIMEOUT);
    for (const name of ["stdout", "stderr"]) child[name].on("data", (chunk) => { size += chunk.length; if (size <= 16 * 1024) output[name] += chunk.toString("utf8"); });
    // A command refused before it reads its input may close stdin first.
    child.stdin.on("error", () => {});
    child.once("error", (error) => { clearTimeout(timer); reject(new Error(`${basename(file)} ${args[0] ?? ""} failed to start: ${redact(error.message)}`)); });
    child.once("close", (code, signal) => { clearTimeout(timer); accept({ code, signal, truncated: size > 16 * 1024, ...output }); });
    child.stdin.end(JSON.stringify(input));
  });
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

async function freePort() {
  return await new Promise((accept, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => error ? reject(error) : accept(address.port));
    });
  });
}

/**
 * A fetch for an MCP transport that follows the documented initialize rate limit: it waits out `Retry-After` on
 * exactly the `coordination_initialize_rate` refusal, at most three times. Every other answer passes through as is.
 */
async function rateLimitedFetch(url, init) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, init);
    if (response.status !== 503 || attempt === 3) return response;
    const refusal = await response.clone().json().catch(() => null);
    const seconds = Number(response.headers.get("retry-after"));
    if (refusal?.error?.reason !== "coordination_initialize_rate" || !(seconds >= 1 && seconds <= 15)) return response;
    await new Promise((accept) => setTimeout(accept, seconds * 1_000));
  }
}

async function waitFor(task, description, timeout = STEP_TIMEOUT) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { return await task(); } catch (error) { last = error; }
    await new Promise((accept) => setTimeout(accept, 100));
  }
  throw new Error(`${description}: ${last instanceof Error ? last.message : "timed out"}`);
}

async function sha256(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function filesUnder(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? await filesUnder(path) : [path];
  }))).flat();
}

async function verifyReadmeLinks(packageRoot) {
  const readme = await readFile(join(packageRoot, "README.md"), "utf8");
  const links = [...readme.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)].map((match) => match[1]);
  for (const link of links) {
    if (/^(?:https?:|mailto:|#)/.test(link)) continue;
    const localPath = decodeURIComponent(link.split(/[?#]/, 1)[0]);
    const target = resolve(packageRoot, localPath);
    check(localPath && target.startsWith(`${packageRoot}${sep}`) && existsSync(target), `Packaged README has a broken or escaping local link: ${link}`);
  }
}

function resolvedDependencies(tree) {
  const resolved = [];
  const visit = (dependencies = {}, parents = []) => {
    for (const [name, value] of Object.entries(dependencies).sort(([left], [right]) => left.localeCompare(right))) {
      const version = value?.version ?? null;
      const segment = `${name}@${version ?? "unknown"}`;
      if (version) resolved.push({ path: [...parents, segment].join(" > "), name, version });
      visit(value?.dependencies, [...parents, segment]);
    }
  };
  visit(tree.dependencies);
  return resolved;
}

/** One complete copy of the installation behind `paths`, through the installed CLI and its running controller. */
async function installedCopy(cli, paths, options, key) {
  const accepted = JSON.parse((await run(cli, ["backup", "create", "--idempotency-key", key, ...paths], options)).stdout);
  const terminal = await waitFor(async () => {
    const status = JSON.parse((await run(cli, ["backup", "status", "--idempotency-key", key, "--request", "create", ...paths], options)).stdout);
    if (status.state === "queued" || status.state === "running") throw new Error("Backup is still executing.");
    return status;
  }, "Installed backup did not reach a terminal state");
  check(terminal.kind === "create" && terminal.state === "succeeded" && terminal.operationId === accepted.operationId, "Installed backup failed.");
  return terminal;
}

async function stopController() {
  if (!controller || controller.exitCode !== null) return;
  controller.kill("SIGTERM");
  const exited = await Promise.race([
    new Promise((accept) => controller.once("exit", (code, signal) => accept({ code, signal }))),
    new Promise((accept) => setTimeout(() => accept(null), 15_000)),
  ]);
  if (!exited) {
    forcedCleanup = true;
    controller.kill("SIGKILL");
    await new Promise((accept) => controller.once("exit", accept));
  }
  controller = undefined;
}

async function main() {
  root = await mkdtemp(join(tmpdir(), "worktree-control-package-smoke-"));
  const artifacts = join(root, "artifacts");
  const prefix = join(root, "user prefix");
  const fixture = join(root, "fixture");
  const data = join(root, "data");
  const state = join(root, "state");
  await Promise.all([mkdir(artifacts), mkdir(prefix), mkdir(fixture), mkdir(data, { mode: 0o700 }), mkdir(state, { mode: 0o700 })]);

  let tarball = argument("--tarball");
  if (!tarball) {
    check(existsSync(resolve("dist/cli/index.js")) && existsSync(resolve("out/index.html")), "Build artifacts are missing; run pnpm build first.");
    tarball = await step("pack", async () => {
      const result = await run("npm", ["pack", "--json", "--pack-destination", artifacts], { cwd: process.cwd() });
      const packed = JSON.parse(result.stdout);
      check(Array.isArray(packed) && packed.length === 1 && packed[0].filename, "npm pack did not return exactly one artifact.");
      return join(artifacts, packed[0].filename);
    });
  }
  tarball = resolve(tarball);
  check(existsSync(tarball), `Tarball does not exist: ${tarball}`);
  const checksum = await sha256(tarball);
  const expectedChecksum = argument("--sha256");
  check(!expectedChecksum || expectedChecksum === checksum, "Tarball checksum mismatch.");

  const archiveFiles = await step("archive-manifest", async () => {
    const { stdout } = await run("tar", ["-tzf", tarball]);
    const files = stdout.trim().split("\n");
    for (const required of [
      "package/dist/cli/index.js",
      "package/dist/cli/backup-verifier.js",
      "package/dist/cli/godot-web-server.js",
      "package/out/index.html",
      "package/skills/worktree-control/SKILL.md",
      "package/docs/authentication.md",
      ...authorizationGuides.map((guide) => `package/docs/${guide}`),
      "package/docs/package-trial.md",
      "package/docs/user-service.md",
      "package/docs/test-sandbox.md",
      "package/CHANGELOG.md",
      "package/LICENSE",
      "package/README.md",
      "package/THIRD_PARTY_NOTICES.md",
    ]) {
      check(files.includes(required), `Packed artifact is missing ${required}.`);
    }
    const forbidden = /(^|\/)(?:\.git|node_modules|\.env(?:\.[^/]*)?|\.npmrc|id_(?:rsa|ed25519)|state\.sqlite3(?:-(?:wal|shm))?|mcp-token|service-access\.json|controller\.lock)(?:\/|$)/;
    check(!files.some((file) => file.startsWith("/") || file.split("/").includes("..") || forbidden.test(file)), "Packed artifact contains forbidden or escaping paths.");
    return files;
  });

  await step("archive-content-audit", async () => {
    const extracted = join(artifacts, "extracted");
    await mkdir(extracted);
    await run("tar", ["-xzf", tarball, "-C", extracted]);
    const extractedPackage = join(extracted, "package");
    for (const path of await filesUnder(extractedPackage)) {
      const info = await lstat(path);
      if (info.isSymbolicLink()) {
        const target = await realpath(path);
        check(target === extractedPackage || target.startsWith(`${extractedPackage}${sep}`), `Packed symlink escapes the package: ${relative(extractedPackage, path)}`);
      }
      if (!/\.(?:css|html|js|json|md|ya?ml)$/i.test(path)) continue;
      const text = await readFile(path, "utf8");
      check(!packedTextContainsSecret(text), `Packed text contains secret material: ${relative(extractedPackage, path)}`);
      if (/^(?:dist|out)(?:\/|$)/.test(relative(extractedPackage, path))) {
        check(!/(?:\/home\/runner\/work\/|\/home\/pioootrek\/|\/Users\/[^/]+\/)/.test(text), `Packed runtime contains a builder-specific path: ${relative(extractedPackage, path)}`);
      }
    }
    await verifyReadmeLinks(extractedPackage);
  });

  const installEnv = await productionInstallEnvironment(root);
  const packageRoot = await step("production-install", () => installProductionPrefix(tarball, prefix, root, installEnv, run));
  const cli = join(prefix, "bin", "worktree-control");
  check((await stat(cli)).isFile(), "Installed CLI is missing.");
  check((await realpath(cli)).startsWith(`${packageRoot}${sep}`), "Installed CLI does not resolve into the trial prefix.");
  check(await realpath(join(prefix, "bin", "wtc")) === await realpath(cli), "Installed wtc alias does not resolve to the worktree-control CLI.");
  check(!existsSync(join(prefix, "bin", "worktree-switcher")), "The package must not install a worktree-switcher command.");
  check((await stat(join(packageRoot, "docs", "controller-https.md"))).isFile(), "Installed HTTPS guide is missing.");
  for (const guide of authorizationGuides) {
    check((await stat(join(packageRoot, "docs", guide))).isFile(), `Installed authorization guide ${guide} is missing.`);
  }
  check((await stat(join(packageRoot, "skills", "worktree-control", "SKILL.md"))).isFile(), "Installed agent skill is missing.");
  const metadata = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  check(metadata.name === "worktree-control" && /^0\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(metadata.version), "Package lost its worktree-control pre-1.0 identity.");
  const runtimeEnv = { PATH: `${join(prefix, "bin")}:${process.env.PATH}`, LANG: "C.UTF-8" };
  const cliCommand = "worktree-control";
  let nativeAddon;
  let nativeProvisioning;
  await step("native-sqlite", async () => {
    const native = await installedSqlite(packageRoot);
    nativeAddon = native.binary; nativeProvisioning = native.provisioning;
  });

  await step("damaged-asset-rejected", async () => {
    const index = join(packageRoot, "out", "index.html");
    const damaged = `${index}.damaged`;
    const negativeData = join(root, "negative-data");
    const negativeState = join(root, "negative-state");
    await Promise.all([mkdir(negativeData, { mode: 0o700 }), mkdir(negativeState, { mode: 0o700 }), rename(index, damaged)]);
    // New installations refuse to start without an installation token.
    await run(cliCommand, ["auth", "token", "generate", "--data-dir", negativeData, "--state-dir", negativeState], { cwd: root, env: runtimeEnv });
    const port = await freePort();
    const mcp = await freePort();
    const child = spawn(cliCommand, ["start", "--service-mode", "--no-open", "--host", "127.0.0.1", "--port", String(port), "--mcp-port", String(mcp), "--data-dir", negativeData, "--state-dir", negativeState], {
      cwd: root, env: runtimeEnv, stdio: "ignore",
    });
    try {
      await waitFor(async () => {
        check(child.exitCode === null, "Damaged controller exited before its HTTP behavior could be checked.");
        const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) });
        check(response.status >= 400, "Damaged package served an index from outside the installed artifact.");
        return true;
      }, "Damaged asset scenario did not become observable");
    } finally {
      if (child.exitCode === null) child.kill("SIGTERM");
      await Promise.race([new Promise((accept) => child.once("exit", accept)), new Promise((accept) => setTimeout(accept, 15_000))]);
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        forcedCleanup = true;
      }
      await rename(damaged, index);
    }
  });

  // A new installation needs no separate token command: an interactive first start issues it once.
  const firstRunTerminal = await step("first-run-token", async () => {
    const firstData = join(root, "first-run-data");
    const firstState = join(root, "first-run-state");
    await Promise.all([mkdir(firstData, { mode: 0o700 }), mkdir(firstState, { mode: 0o700 })]);
    const firstCommon = ["--data-dir", firstData, "--state-dir", firstState];
    const port = await freePort();
    const mcp = await freePort();
    const startArgs = ["start", "--no-open", "--host", "127.0.0.1", "--port", String(port), "--mcp-port", String(mcp), ...firstCommon];
    const status = async () => JSON.parse((await run(cliCommand, ["auth", "status", ...firstCommon], { cwd: root, env: runtimeEnv })).stdout);

    // Captured output is not a terminal: the controller refuses rather than write a token into it.
    let refused;
    try { await exec(cliCommand, startArgs, { cwd: root, env: runtimeEnv, encoding: "utf8", timeout: STEP_TIMEOUT, maxBuffer: 64 * 1024 }); }
    catch (error) { refused = error; }
    check(refused?.code === 1 && /auth token generate/.test(refused.stderr), "Non-interactive first start did not refuse with the auth token generate guidance.");
    check(!/wsi_/.test(`${refused.stdout}${refused.stderr}`), "Non-interactive first start printed an installation token.");
    const missing = await status();
    check(missing.mode === "token" && missing.token === null && missing.generation === 0, "Non-interactive first start changed the authentication policy.");

    if (process.platform !== "linux") return "not-exercised";
    // util-linux script supplies the pseudo-terminal an operator's shell would.
    const command = `exec ${[cliCommand, ...startArgs].map(shellQuote).join(" ")}`;
    const terminal = spawn("script", ["-qefc", command, "/dev/null"], { cwd: root, env: { ...runtimeEnv, SHELL: "/bin/sh" }, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    terminal.stdout.on("data", (chunk) => { output += chunk.toString(); });
    terminal.stderr.on("data", (chunk) => { output += chunk.toString(); });
    const exited = new Promise((accept) => terminal.once("exit", (code, signal) => accept({ code, signal })));
    let token;
    try {
      token = await waitFor(async () => {
        check(terminal.exitCode === null, `Interactive first start exited early: ${redact(output)}`);
        const [printed] = output.match(INSTALLATION_TOKEN) ?? [];
        check(printed, "The installation token has not been printed yet.");
        const response = await fetch(`http://127.0.0.1:${port}/api/operations/session.describe`, { method: "POST", headers: { "Content-Type": "application/json", "X-Worktree-Control-Token": printed },
          body: "{}", signal: AbortSignal.timeout(1_000) });
        check(response.ok, `The operations API returned ${response.status} for the printed token.`);
        return printed;
      }, "Interactive first start did not issue a working installation token");
      check(output.includes("it is not shown again") && output.includes("auth token rotate"), "Interactive first start omitted the save-once warning.");
      const issued = await status();
      check(issued.mode === "token" && issued.generation === 1 && token.startsWith(`${issued.token?.prefix}_`), "Running controller does not report the issued token.");
    } finally {
      if (terminal.exitCode === null) terminal.stdin.write("\x03");
      const result = await Promise.race([exited, new Promise((accept) => setTimeout(() => accept(null), 15_000))]);
      if (!result) {
        forcedCleanup = true;
        try { process.kill(JSON.parse(await readFile(join(firstState, "controller.lock"), "utf8")).pid, "SIGKILL"); } catch {}
        terminal.kill("SIGKILL");
        await exited;
      }
    }
    check((await exited).code === 0 && !existsSync(join(firstState, "controller.lock")), "Interactive first start did not stop gracefully.");
    check((output.match(INSTALLATION_TOKEN) ?? []).length === 1, "The installation token was printed more than once.");
    const secret = token.split("_").at(-1);
    for (const path of [...await filesUnder(firstData), ...await filesUnder(firstState)]) {
      if (!(await lstat(path)).isFile()) continue;
      check(!(await readFile(path)).includes(secret), `The installation token was persisted in ${relative(root, path)}.`);
    }
    return "pseudo-terminal";
  });

  const fixturePort = await freePort();
  const dashboardPort = await freePort();
  const mcpPort = await freePort();
  const marker = `portable-${randomUUID()}`;
  await writeFile(join(fixture, "package.json"), JSON.stringify({ name: "portable-fixture", private: true, scripts: { dev: "node server.mjs", test: "node test.mjs" } }, null, 2));
  await writeFile(join(fixture, "test.mjs"), `console.log(${JSON.stringify(`test ${marker}`)});\n`);
  await writeFile(join(fixture, "server.mjs"), `import {createServer} from "node:http";\nconst marker=${JSON.stringify(marker)};\ncreateServer((_,r)=>{r.setHeader("content-type","application/json");r.end(JSON.stringify({marker,pid:process.pid,cwd:process.cwd()}))}).listen(Number(process.env.PORT),"127.0.0.1");\n`);
  await run("git", ["init", "-q"], { cwd: fixture });
  await run("git", ["-c", "user.name=Portable Smoke", "-c", "user.email=smoke@example.invalid", "-c", "commit.gpgsign=false", "add", "."], { cwd: fixture });
  await run("git", ["-c", "user.name=Portable Smoke", "-c", "user.email=smoke@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"], { cwd: fixture });
  const alternate = join(root, "fixture-alternate");
  await run("git", ["worktree", "add", "--detach", alternate, "HEAD"], { cwd: fixture });
  const common = ["--data-dir", data, "--state-dir", state];
  // The registered projects come from the `projects list` read (project.list, D3-1e): lock-first, the private socket
  // while a controller runs, otherwise the offline store. Its registrations carry no repository path; the fixture
  // repository is discovered live through test_preset_list below.
  const projectsList = async () => JSON.parse((await run(cliCommand, ["projects", "list", ...common], { cwd: root, env: runtimeEnv })).stdout);
  // A removed command is refused without an alias, before any lock or store: its message on stderr, exit 1, no output.
  const refuseRemoved = async (args, env, prefix, label) => {
    let refused;
    try { await exec(cliCommand, [...args, ...common], { cwd: root, env, encoding: "utf8", timeout: STEP_TIMEOUT, maxBuffer: 16 * 1024 }); }
    catch (error) { refused = error; }
    check(refused?.code === 1 && refused.stdout === "" && refused.stderr.trim().startsWith(prefix), `The removed ${label} command was not refused.`);
  };
  const refuseRemovedProjectList = env => refuseRemoved(["project", "list", "--json"], env, "project list was removed. Use: projects list", "project list");
  // D3-3b: `project add`, `project remove` and `identity` (with its last action, create-knowledge-project) are removed;
  // each refusal names its replacement. The arguments are well formed, so nothing but the removal can refuse them.
  const refuseRemovedRegistrationCommands = async (env, registrationId) => {
    await refuseRemoved(["project", "add", fixture, "--name", "Portable fixture", "--port", String(fixturePort), "--preset", "node"], env, "project add was removed. Use: projects create", "project add");
    await refuseRemoved(["project", "remove", registrationId], env, "project remove was removed. Use: projects detach", "project remove");
    // D3-8a: `project godot-web`, `project rebuild-web` and `mcp diagnostics` moved to `system OPERATION`.
    await refuseRemoved(["project", "godot-web", registrationId, "--disable"], env, "project godot-web was removed. Use: system godot_web.configure", "project godot-web");
    await refuseRemoved(["project", "rebuild-web", registrationId], env, "project rebuild-web was removed. Use: system godot_web.rebuild", "project rebuild-web");
    await refuseRemoved(["mcp", "diagnostics"], env, "mcp diagnostics was removed. Use: system diagnostics.mcp", "mcp diagnostics");
    await refuseRemoved(["identity", "create-knowledge-project", "--name", "Portable fixture"], env, "The identity command was removed.", "identity");
  };
  await step("doctor", () => run(cliCommand, ["doctor", ...common], { cwd: root, env: runtimeEnv }));
  // D3-3b: `projects create` with a repository creates a project and its first registration in one write (project.create),
  // offline here under the held lock. The two IDs are distinct: the project owns Knowledge and grants, the registration
  // identifies the repository on this machine and is what the legacy runtime tools still call a project.
  const created = await step("offline-cli", async () => {
    const answer = JSON.parse((await run(cliCommand, ["projects", "create", "--name", "Portable fixture", "--repository", fixture, "--port", String(fixturePort), "--preset", "node", ...common],
      { cwd: root, env: runtimeEnv })).stdout);
    const { project: createdProject, registration: createdRegistration } = answer ?? {};
    check(JSON.stringify(Object.keys(answer ?? {}).sort()) === JSON.stringify(["project", "registration"]) && createdProject?.name === "Portable fixture"
      && createdProject.status === "active" && Number.isSafeInteger(createdProject.revision) && createdProject.revision > 0
      && createdRegistration?.projectId === createdProject.projectId && createdRegistration.name === "Portable fixture" && createdRegistration.port === fixturePort
      && Number.isSafeInteger(createdRegistration.mappingVersion) && createdRegistration.mappingVersion > 0
      && typeof createdRegistration.registrationId === "string" && createdRegistration.registrationId !== createdProject.projectId,
    "Offline projects create did not answer one project with its first, distinct registration.");
    check(!JSON.stringify(answer).includes(fixture), "Offline projects create released the repository path.");
    const listed = await projectsList();
    const [item] = listed.items;
    check(listed.items.length === 1 && listed.nextCursor === null && item.projectId === createdProject.projectId && item.name === "Portable fixture" && item.status === "active"
      && item.registrations.length === 1 && !item.registrationsTruncated && item.registrations[0].registrationId === createdRegistration.registrationId
      && item.registrations[0].name === "Portable fixture" && item.registrations[0].port === fixturePort && item.registrations[0].phase === "stopped"
      && item.registrations[0].mappingVersion === createdRegistration.mappingVersion,
    "Offline CLI registration mismatch.");
    await refuseRemovedProjectList(runtimeEnv);
    await refuseRemovedRegistrationCommands(runtimeEnv, createdRegistration.registrationId);
    return { project: createdProject, registration: createdRegistration };
  });
  // A fresh installation is created at schema 64 with a complete upgrade marker and no plan hash: nothing to upgrade.
  await step("fresh-schema-64-marker-complete", async () => {
    const inspection = JSON.parse((await run(cliCommand, ["upgrade", "inspect", ...common], { cwd: root, env: runtimeEnv })).stdout);
    check(inspection.state === "current" && inspection.nextStep === "none" && inspection.schemaVersion === 64 && inspection.marker === "complete"
      && inspection.appliedPlan === null && inspection.planHash === undefined, "A fresh installation is not current at schema 64 with a complete marker and no plan hash.");
  });
  // The runtime and claim operations address the fixture by its registration ID; the operations project reads and resources
  // by its project ID. Neither ID resolves as the other.
  const project = { id: created.registration.registrationId };
  const parent = { id: created.project.projectId };
  // New installations run in token mode; the installation token authorizes every transport.
  const token = await step("installation-token", async () => {
    const generated = JSON.parse((await run(cliCommand, ["auth", "token", "generate", ...common], { cwd: root, env: runtimeEnv })).stdout);
    check(typeof generated.token === "string" && generated.token.startsWith("wsi_"), "Installation token was not generated.");
    return generated.token;
  });

  let stdout = "";
  let stderr = "";
  const publicOrigin = "https://switcher.example.test";
  controller = spawn(cliCommand, ["start", "--service-mode", "--no-open", "--host", "127.0.0.1", "--port", String(dashboardPort), "--public-url", publicOrigin, "--mcp-port", String(mcpPort), "--browse-root", fixture, "--backup-dir", join(root, "backups"), "--backup-ui-actions", "create,restore", ...common], {
    cwd: root, env: runtimeEnv, stdio: ["ignore", "pipe", "pipe"],
  });
  controller.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  controller.stderr.on("data", (chunk) => { stderr += chunk.toString(); });

  const access = await step("controller-readiness", () => waitFor(async () => {
    check(controller.exitCode === null, `Controller exited early: ${redact(stderr)}`);
    const value = JSON.parse(await readFile(join(state, "service-access.json"), "utf8"));
    const response = await fetch(`http://127.0.0.1:${dashboardPort}/`, { signal: AbortSignal.timeout(1_000) });
    check(response.ok, `Dashboard returned ${response.status}.`);
    return value;
  }, "Controller did not become ready"));
  check(!stdout.includes("#token=") && !stdout.includes(token) && !stdout.includes(SENTINEL), "Controller output exposed a secret.");

  const accessUrl = new URL(access.accessUrl);
  check(access.version === metadata.version, "Controller access record version does not match the installed package.");
  await step("remote-backup-default-off", async () => {
    const status = JSON.parse((await run(cliCommand, ["backup", "remote", "status", ...common], { cwd: root, env: runtimeEnv })).stdout);
    check(status.enabled === false && status.pending === 0 && status.error === null && status.lastConfirmed === null && status.recovery === "not-measured", "Installed package unexpectedly enables remote backups.");
  });
  await step("operations-installed-token-and-local", async () => {
    const response = await fetch(`http://127.0.0.1:${dashboardPort}/api/operations/session.describe`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: "{}" });
    const apiDto = await response.json();
    check(response.status === 200 && apiDto.actor.kind === "installation" && apiDto.mode === "token" && apiDto.listener === "api", "Installed operations token path failed.");
    const body = await new Promise((accept, reject) => {
      const call = httpRequest({ socketPath: join(state, "admin.sock"), path: "/api/operations/session.describe", method: "POST", headers: { "Content-Type": "application/json" } }, response => {
        const chunks = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => { try { check(response.statusCode === 200, "Installed local operation failed."); accept(JSON.parse(Buffer.concat(chunks))); } catch (error) { reject(error); } });
      });
      call.setTimeout(10_000, () => call.destroy(new Error("Installed operation deadline"))); call.on("error", reject); call.end("{}");
    });
    check(body.actor.kind === "operator" && body.listener === "unix" && body.mode === "token", "Installed local operation actor failed.");
    const described = JSON.parse((await run(cliCommand, ["session", "describe", ...common], { cwd: root, env: runtimeEnv })).stdout);
    check(JSON.stringify(described) === JSON.stringify(body), "Installed CLI differs from the released unix DTO.");
  });
  await step("backup-monitor-live", async () => {
    const disabled = JSON.parse((await run(cliCommand, ["backup", "monitor", ...common], { cwd: root, env: runtimeEnv })).stdout);
    check(disabled.severity === "disabled" && disabled.controller === "not-checked" && disabled.alerts.length === 0, "Monitor did not default off.");
    const live = JSON.parse((await run(cliCommand, ["backup", "monitor", "--enabled", ...common], { cwd: root, env: runtimeEnv })).stdout);
    check(live.controller === "available" && live.severity === "disabled" && live.metadata.scheduleEnabled === false && live.metadata.remote.enabled === false && live.alerts.length === 0, "Monitor did not respect disabled service scheduling.");
  });
  await step("backup-monitor-invalid-options", async () => {
    for (const options of [["--enabled", "--timeout-ms", SENTINEL], ["--backup-remote-enabled"]]) {
      let invalid;
      try { await exec(cliCommand, ["backup", "monitor", ...options, ...common], { cwd: root, env: runtimeEnv, encoding: "utf8", timeout: STEP_TIMEOUT, maxBuffer: 16 * 1024 }); }
      catch (error) { check(error.code === 3 && error.stderr === "", "Invalid monitor invocation returned a warning or raw error."); invalid = JSON.parse(error.stdout); }
      check(invalid?.severity === "unknown" && invalid.controller === "not-checked" && invalid.alerts[0] === "invalid_options" && invalid.metadata === null && !JSON.stringify(invalid).includes(SENTINEL), "Invalid monitor options leaked or failed to return safe JSON.");
    }
  });
  check(accessUrl.origin === publicOrigin, "Packaged controller did not advertise the configured public origin.");
  check(access.publicDashboardEndpoint === publicOrigin, "Packaged controller did not record its public endpoint.");
  check(access.localDashboardEndpoint === `http://127.0.0.1:${dashboardPort}`, "Packaged controller did not record its local CLI endpoint.");
  check(access.authenticationMode === "token" && accessUrl.hash === "", "Token-mode access record exposed a secret or the wrong mode.");
  await step("packaged-assets", async () => {
    const htmlResponse = await fetch(`http://127.0.0.1:${dashboardPort}/`);
    const html = await htmlResponse.text();
    check(htmlResponse.ok && html.length > 100, "Packaged index was not served.");
    const paths = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map((match) => match[1]);
    check(paths.length > 0, "No packaged JS/CSS assets found in index.");
    for (const path of paths) {
      const response = await fetch(new URL(path, `http://127.0.0.1:${dashboardPort}/`));
      const body = await response.text();
      check(response.ok && body.length > 0 && !response.headers.get("content-type")?.includes("text/html"), `Invalid packaged asset: ${path}`);
    }
    const projectList = headers => fetch(`http://127.0.0.1:${dashboardPort}/api/operations/project.list`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" });
    const denied = await projectList({});
    check(denied.status === 401, "The operations API accepted a missing token.");
    const allowed = await projectList({ "X-Worktree-Control-Token": token });
    check(allowed.ok && (await allowed.json()).items.flatMap(item => item.registrations).length === 1, "The authenticated project list failed.");
  });

  await step("live-cli-forwarding", async () => {
    // The controller holds the lock, so the read goes to its private socket; it needs no token.
    const listed = await projectsList();
    const registration = listed.items.flatMap(item => item.registrations).find(entry => entry.registrationId === project.id);
    check(listed.items.length === 1 && registration?.name === "Portable fixture" && registration.port === fixturePort, "Live CLI did not forward to the singleton controller.");
    // The legacy project, claim, runtime, Knowledge and identity administration routes are a terminal 404 for every method,
    // even with the installation token, and change nothing.
    for (const [method, path, body] of [["POST", "/api/projects", { repositoryPath: fixture, name: "Portable fixture", port: fixturePort, launchPreset: "node" }],
      ["DELETE", `/api/projects/${project.id}`, undefined], ["POST", "/api/knowledge", { operation: "archive_project", input: { projectId: parent.id } }],
      ["POST", "/api/identity/admin", { action: "create-knowledge-project", name: "Portable fixture" }],
      ["POST", `/api/projects/${project.id}/operation`, { operation: "start", worktreePath: fixture }],
      ["POST", `/api/projects/${project.id}/reservation`, { operation: "claim" }],
      ["POST", "/api/runtime/mutate", { operation: "claim", projectId: project.id }], ["GET", "/api/metrics", undefined],
      ["POST", "/api/runtime/tests", { operation: "run", projectId: project.id, worktreePath: fixture, presetId: "node:test" }],
      ["POST", "/api/settings/test-queue", { limit: 2 }], ["GET", `/api/projects/${project.id}/tests`, undefined],
      ["POST", `/api/projects/${project.id}/test-runs`, { worktreePath: fixture, presetId: "node:test" }],
      ["GET", `/api/projects/${project.id}/test-metrics`, undefined], ["GET", `/api/projects/${project.id}/test-run-comparison`, undefined],
      ["GET", `/api/test-runs/${randomUUID()}`, undefined], ["POST", `/api/test-runs/${randomUUID()}/cancel`, {}],
      ["GET", "/api/dashboard", undefined], ["GET", "/api/dashboard/live", undefined], ["GET", "/api/events", undefined],
      ["GET", "/api/backups", undefined], ["POST", "/api/backups", { action: "create", idempotencyKey: "retired" }],
      ["POST", `/api/projects/${project.id}/metadata/refresh`, {}]]) {
      const retired = await fetch(`http://127.0.0.1:${dashboardPort}${path}`, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
      check(retired.status === 404 && JSON.stringify(await retired.json()) === JSON.stringify(UNKNOWN_API_PATH), `Retired route ${method} ${path} is not a terminal 404.`);
    }
    const afterRetired = await projectsList();
    check(afterRetired.items.length === 1 && afterRetired.items[0].projectId === parent.id && afterRetired.items[0].status === "active"
      && JSON.stringify(afterRetired.items[0].registrations.map(entry => entry.registrationId)) === JSON.stringify([project.id]), "A retired route changed the registered projects.");
    // With a token that would reach the HTTP API, the removed commands are still refused before any gateway.
    await refuseRemovedProjectList({ ...runtimeEnv, WORKTREE_CONTROL_TOKEN: token });
    await refuseRemovedRegistrationCommands({ ...runtimeEnv, WORKTREE_CONTROL_TOKEN: token }, project.id);
    // doctor and config mcp are local: they need no token, and a supplied one, even a wrong one, is neither used nor repeated.
    const foreign = `wsi_${randomUUID()}_${"0".repeat(64)}`;
    for (const credential of [{}, { WORKTREE_CONTROL_TOKEN: token }, { WORKTREE_CONTROL_TOKEN: foreign }, { WORKTREE_SWITCHER_TOKEN: foreign }]) {
      const options = { cwd: root, env: { ...runtimeEnv, ...credential } };
      const doctor = await run(cliCommand, ["doctor", ...common], options);
      const doctorLines = doctor.stdout.split("\n").map(line => line.trimEnd());
      check(doctorLines.includes("OK  Application state (controller); registered projects: 1") && doctorLines.includes("Worktree Control is ready."),
        `Installed doctor did not read one registered project from the running controller: ${redact(doctor.stdout)}`);
      const configured = await run(cliCommand, ["config", "mcp", "--mcp-port", String(mcpPort), ...common], options);
      const configuration = JSON.parse(configured.stdout);
      check(configuration.url === `http://127.0.0.1:${mcpPort}/mcp/operations` && /^Bearer <[^<>]+>$/.test(configuration.headers?.Authorization),
        "Installed config mcp did not print the MCP address with a token placeholder.");
      check(!/wsi_/.test([doctor, configured].map(({ stdout, stderr }) => `${stdout}${stderr}`).join("")), "Installed local diagnostics exposed an installation token.");
    }
  });

  await step("installation-backup-verifier", async () => {
    const copy = await installedCopy(cliCommand, common, { cwd: root, env: runtimeEnv }, "package-copy");
    const operation = async (id, input) => {
      const response = await fetch(`http://127.0.0.1:${dashboardPort}/api/operations/${id}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: publicOrigin, "X-Worktree-Control-Token": token }, body: JSON.stringify(input), signal: AbortSignal.timeout(STEP_TIMEOUT) });
      return { status: response.status, body: await response.json() };
    };
    const local = async (...args) => JSON.parse((await run(cliCommand, ["backup", ...args, ...common], { cwd: root, env: runtimeEnv })).stdout);
    const preview = await operation("backup.preview", { backupId: copy.backupId });
    check(preview.status === 200 && preview.body.scope === "entire-installation" && preview.body.backup?.id === copy.backupId && preview.body.backup.verification === "verified"
      && preview.body.applicationVersion === metadata.version && preview.body.invalidatesCredentials === true && preview.body.needsOperatorOnHost === true, "Installed verifier could not validate its backup clone.");
    const overview = await operation("backup.overview", {});
    check(overview.status === 200 && overview.body.copies.some(entry => entry.id === copy.backupId) && JSON.stringify(overview.body.policy.destinations) === JSON.stringify([{ id: "default" }])
      && JSON.stringify(overview.body.policy.networkActions) === JSON.stringify(["create", "restore"]), "Installed overview does not list the copy and its destination.");
    const cli = { overview: await local("overview"), preview: await local("preview", copy.backupId), status: await local("status", copy.operationId) };
    check(JSON.stringify(cli.overview) === JSON.stringify(overview.body) && JSON.stringify(cli.preview) === JSON.stringify(preview.body), "The installed CLI differs from the backup operations.");
    check(cli.status.kind === "create" && cli.status.backupId === copy.backupId && cli.status.state === "succeeded", "Installed status by operation ID failed.");
    // No answer names a path of this host.
    check(!JSON.stringify([copy, preview.body, overview.body, cli]).includes(root), "An installed backup answer carries a host path.");
    for (const [verb, successor] of [["now", "create"], ["list", "overview"]]) {
      const removed = await runWithInput(cliCommand, ["backup", verb, ...common], {}, { cwd: root, env: runtimeEnv });
      check(removed.code === 1 && removed.stdout === "" && removed.stderr.includes(`backup ${verb} was removed. Use: backup ${successor}`), `The removed backup ${verb} command was not refused.`);
    }
  });

  const { Client } = await import(pathToFileURL(join(packageRoot, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", "client", "index.js")));
  const { StreamableHTTPClientTransport } = await import(pathToFileURL(join(packageRoot, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", "client", "streamableHttp.js")));
  // The removed address answers every method and credential alike; the credentials are decided on /mcp/operations.
  await step("mcp-removed-address", async () => {
    const listener = `http://127.0.0.1:${mcpPort}`, wrong = `wsi_${randomUUID()}_${"0".repeat(64)}`;
    const requests = await proveRemovedMcpAddress(listener, [null, token, wrong]);
    const list = async secret => {
      const response = await fetch(`${listener}/mcp/operations`, { method: "POST", signal: AbortSignal.timeout(10_000), headers: { "Content-Type": "application/json",
        Accept: "application/json, text/event-stream", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      return { status: response.status, body: await response.json() };
    };
    for (const [secret, reason] of [[null, "credential_required"], [wrong, "invalid_credential"]]) {
      const refused = await list(secret);
      check(refused.status === 401 && refused.body.error?.reason === reason, `Installed /mcp/operations did not refuse a request as ${reason}.`);
    }
    const accepted = await list(token);
    check(accepted.status === 200 && accepted.body.result?.tools?.length > 0, "Installed /mcp/operations refused the installation token.");
    const response = await fetch(`http://127.0.0.1:${dashboardPort}/api/operations/diagnostics.mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: "{}" });
    check(response.status === 200 && (await response.json()).mcp?.removedAddressRequests === requests, "Installed diagnostics do not count the requests to the removed address.");
  });
  await step("operations-installed-mcp-token", async () => {
    const operations = new Client({ name: "portable-operations", version: "1" });
    try {
      await operations.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp/operations`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      // The installation is a full-authority caller: it also lists the four account tools (D3-1a), the five role
      // tools (D3-1b), the two token tools (D3-1c) and the enrollment and recovery tools (D3-1d), which answer
      // accounts_not_enabled outside better-auth mode, the 26 Knowledge content tools beside knowledge_create_thread
      // (D3-2b), knowledge_approve_memory among them for full authority only, and the five Knowledge attachment tools
      // (D3-2c), the six project and registration mutations (D3-3b) and project_wait right after project_status
      // (D3-3c), plus the eight ordinary claim and runtime tools (D3-4/5), 19 configuration tools (D3-6), 14 test-run and queue
      // tools (D3-7), 12 system tools (D3-8a), seven export schedule tools (D3-10), nine installation backup tools (D3-11; the offline-only
      // rebind has none), six Vault tools (D3-9), and the five remote verification tools and the worker registration (D3-12), for 137 in all. The order is that of the operation IDs.
      check((await operations.listTools()).tools.map(tool => tool.name).join(",") === ["account_create", "account_disable", "account_enroll", "account_get", "account_list",
        "account_recover", "account_token_issue", "account_token_revoke", "admin_role_grant", "admin_role_revoke",
        "backup_create", "backup_monitor", "backup_overview", "backup_preview", "backup_remote_retry", "backup_remote_reupload", "backup_remote_status", "backup_restore", "backup_status",
        "capacity_detail_read", "capacity_read", "capacity_set", "claim_acquire", "claim_release", "claim_renew",
        "config_environment_structure_set", "config_environment_values_read", "config_environment_values_set", "config_read", "config_tls_set",
        "diagnostics_mcp", "directory_browse", "godot_web_configure", "godot_web_rebuild", "godot_web_status",
        ...KNOWLEDGE_OPERATIONS_TOOLS, "preset_timeout_set", "profile_delete", "profile_list", "profile_select", "profile_structure_save", "profile_values_read", "profile_values_set",
        "project_archive", "project_create", "project_list", "project_restore", "project_status", "project_wait", "project_worktrees",
        "registration_attach", "registration_detach", "registration_move",
        "remote_verification_cancel", "remote_verification_get", "remote_verification_get_logs", "remote_verification_list", "remote_verification_submit", "role_grant", "role_list", "role_revoke",
        "runtime_metrics", "runtime_restart", "runtime_start", "runtime_stop", "runtime_switch", "runtime_logs_read", "session_describe",
        "storage_cache_delete", "storage_read", "storage_refresh",
        "test_preset_assign_profile", "test_preset_list", "test_profile_delete", "test_profile_list", "test_profile_structure_save", "test_profile_values_read", "test_profile_values_set",
        "test_queue_read", "test_queue_set", "test_run_admin_inspect", "test_run_admin_stop", "test_run_cancel", "test_run_compare", "test_run_enqueue", "test_run_history_list",
        "test_run_logs", "test_run_lookup_intent", "test_run_metrics", "test_run_read", "test_run_summary", "test_run_wait",
        "user_backup_artifact", "user_backup_overview", "user_backup_save", "user_backup_status", "user_export_recovery_cleanup", "user_export_recovery_list", "user_export_recovery_preview",
        "vault_audit", "vault_import", "vault_list", "vault_read", "vault_recover_key", "vault_update", "worker_register"].join(","), "Installed operations descriptors differ.");
      const notEnabled = effect => JSON.stringify({ error: { category: "unavailable", status: 503, reason: "accounts_not_enabled", retry: "none", effect } });
      const accounts = await operations.callTool({ name: "account_list", arguments: {} });
      check(accounts.isError === true && JSON.stringify(accounts.structuredContent) === notEnabled(null),
        "Installed account operations are not gated outside better-auth mode.");
      // A valid role read and mutation on a missing project and account: no refusal can be mistaken for an effect.
      const roles = await operations.callTool({ name: "role_list", arguments: { projectId: "missing-project" } });
      check(roles.isError === true && JSON.stringify(roles.structuredContent) === notEnabled(null), "Installed role reads are not gated outside better-auth mode.");
      // A mutation refusal is a JSON-RPC error (-32000, data = the public error), not an isError result: the SDK rejects.
      const { McpError } = await import(pathToFileURL(join(packageRoot, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", "types.js")));
      const grant = await operations.callTool({ name: "role_grant", arguments: { projectId: "missing-project", accountId: "missing-account", role: "reader", expectedRevision: "0" } })
        .then(value => ({ value }), error => ({ error }));
      check(!("value" in grant), "Installed role mutation resolved instead of rejecting outside better-auth mode.");
      check(grant.error instanceof McpError && grant.error.code === -32000
        && JSON.stringify({ error: grant.error.data }) === notEnabled("not_started"),
      `Installed role mutations are not gated outside better-auth mode: ${grant.error instanceof Error ? grant.error.message : String(grant.error)}`);
      // Both token mutations, and enrollment and recovery (D3-1d), with valid input on a missing account and token, are
      // refused the same way in token mode, before any effect; no refusal carries a token or the password it was given.
      const password = `smoke-${randomUUID()}`;
      for (const [name, args] of [
        ["account_token_issue", { accountId: "missing-account", label: "smoke" }],
        ["account_token_revoke", { accountId: "missing-account", tokenId: "00000000-0000-4000-8000-000000000000" }],
        ["account_enroll", { accountId: "missing-account", email: "smoke@fixture.invalid", name: "Smoke human", password }],
        ["account_recover", { accountId: "missing-account", newPassword: password }],
      ]) {
        const refused = await operations.callTool({ name, arguments: args }).then(value => ({ value }), error => ({ error }));
        check(!("value" in refused), `Installed ${name} resolved instead of rejecting outside better-auth mode.`);
        check(refused.error instanceof McpError && refused.error.code === -32000
          && JSON.stringify({ error: refused.error.data }) === notEnabled("not_started"),
        `Installed ${name} is not gated outside better-auth mode: ${refused.error instanceof Error ? redact(refused.error.message) : "not an error"}`);
        check(!/wts_|wsi_|"token"/.test(`${refused.error.message} ${JSON.stringify(refused.error.data)}`), `Installed ${name} refusal carries a token.`);
        check(!`${refused.error.message} ${JSON.stringify(refused.error.data)}`.includes(password), `Installed ${name} refusal carries its password.`);
      }
      const result = await operations.callTool({ name: "session_describe", arguments: {} });
      check(!result.isError && result.structuredContent.actor.kind === "installation" && result.structuredContent.listener === "mcp" && result.structuredContent.mode === "token", "Installed MCP operations actor differs.");
      const projects = await operations.callTool({ name: "project_list", arguments: {} });
      check(!projects.isError && Array.isArray(projects.structuredContent.items) && "nextCursor" in projects.structuredContent, "Installed MCP project list differs.");
    } finally { await operations.close(); }
  });
  // D3-1e (row 1.R): the three project resources are views of project.list, project.status and project.worktrees on
  // /mcp/operations. D3-3b: the fixture's one registration belongs to the project `projects create` made with it, so
  // the full-authority installation sees one project.list item with that project ID, which contributes its status and
  // worktrees URIs. The registration ID is never a project ID. Every unknown or non-canonical URI is refused like a
  // missing project; nothing is normalized.
  await step("operations-installed-mcp-project-resources", async () => {
    const { McpError } = await import(pathToFileURL(join(packageRoot, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", "types.js")));
    const operations = new Client({ name: "portable-operations-resources", version: "1" });
    try {
      await operations.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp/operations`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      const rootUri = "worktree-switcher://projects", queueUri = "worktree-switcher://tests/queue", capacityUri = "worktree-switcher://capacity";
      const listedTool = await operations.callTool({ name: "project_list", arguments: {} });
      check(!listedTool.isError, "Installed project_list failed.");
      const [owner] = listedTool.structuredContent.items;
      check(listedTool.structuredContent.items.length === 1 && owner.projectId === parent.id && owner.status === "active" && owner.registrations.length === 1
        && owner.registrations[0].registrationId === project.id && listedTool.structuredContent.nextCursor === null,
      "The installation does not see the fixture registration under its one project.list project.");
      const listed = await operations.listResources();
      check(JSON.stringify(listed.resources.map(resource => resource.uri)) === JSON.stringify([rootUri, queueUri, capacityUri, `${rootUri}/${parent.id}/status`, `${rootUri}/${parent.id}/worktrees`])
        && listed.nextCursor === undefined, "resources/list must hold the root, the test queue, the capacity and the fixture project's two views, without a cursor.");
      const templates = (await operations.listResourceTemplates()).resourceTemplates.map(template => template.uriTemplate).sort();
      check(JSON.stringify(templates) === JSON.stringify([`${rootUri}/{projectId}/status`, `${rootUri}/{projectId}/worktrees`]), "resources/templates/list differs.");
      const read = await operations.readResource({ uri: rootUri });
      check(read.contents.length === 1 && read.contents[0].uri === rootUri && read.contents[0].mimeType === "application/json"
        && read.contents[0].text === listedTool.content[0].text, "The root resource is not the first page of project.list.");
      // D3-7: the queue resource is the text of test_queue.read.
      const queueTool = await operations.callTool({ name: "test_queue_read", arguments: {} });
      const queueRead = await operations.readResource({ uri: queueUri });
      check(!queueTool.isError && queueRead.contents.length === 1 && queueRead.contents[0].uri === queueUri && queueRead.contents[0].mimeType === "application/json"
        && queueRead.contents[0].text === queueTool.content[0].text, "The queue resource is not test_queue.read.");
      // D3-8a: the capacity resource is the text of capacity.read.
      const capacityTool = await operations.callTool({ name: "capacity_read", arguments: {} });
      const capacityRead = await operations.readResource({ uri: capacityUri });
      check(!capacityTool.isError && Array.isArray(capacityTool.structuredContent.holders) && capacityRead.contents.length === 1 && capacityRead.contents[0].uri === capacityUri
        && capacityRead.contents[0].mimeType === "application/json" && capacityRead.contents[0].text === capacityTool.content[0].text, "The capacity resource is not capacity.read.");
      // The project's views resolve by its project ID and release its one registration.
      const statusRead = await operations.readResource({ uri: `${rootUri}/${parent.id}/status` });
      const status = JSON.parse(statusRead.contents[0].text);
      check(statusRead.contents.length === 1 && statusRead.contents[0].mimeType === "application/json" && status.projectId === parent.id && status.compact === false
        && status.registrations.length === 1 && status.registrations[0].registrationId === project.id && status.registrationsTruncated === false,
      "The project status resource does not release the fixture project and its registration.");
      const worktreesRead = await operations.readResource({ uri: `${rootUri}/${parent.id}/worktrees` });
      const worktrees = JSON.parse(worktreesRead.contents[0].text);
      check(worktreesRead.contents.length === 1 && worktrees.projectId === parent.id && worktrees.registrations.length === 1
        && worktrees.registrations[0].registrationId === project.id && worktrees.registrations[0].worktrees.some(tree => tree.path === fixture),
      "The project worktrees resource does not discover the fixture registration's worktree.");
      const missing = { error: { category: "not_found", status: 404, reason: "resource_not_found", retry: "none", effect: null } };
      const refusedRead = async uri => {
        const outcome = await operations.readResource({ uri }).then(value => ({ value }), error => ({ error }));
        check(!("value" in outcome), `Installed resource read of ${uri} resolved instead of rejecting.`);
        return outcome.error;
      };
      for (const uri of [`${rootUri}/missing-project/status`, `${rootUri}/missing-project/worktrees`, `${rootUri}/${project.id}/status`, `${rootUri}/${project.id}/worktrees`,
        `${rootUri}?limit=1`, `${rootUri}/`, `${rootUri}/missing-project`, `${rootUri}/missing-project/status/`, `${rootUri}/missing-project/status?compact=true`,
        "WORKTREE-SWITCHER://projects", `${queueUri}/`, `${capacityUri}/`]) {
        const error = await refusedRead(uri);
        check(error instanceof McpError && error.code === -32000 && error.message === "MCP error -32000: resource_not_found"
          && JSON.stringify({ error: error.data }) === JSON.stringify(missing), `Installed resource read of ${uri} is not refused like a missing project.`);
      }
    } finally { await operations.close(); }
  });
  // D3-3c: project_wait on /mcp/operations, addressed by the fixture's project ID. A never-issued cursor answers at
  // once with a fresh cursor and the first compact project.status page; within the same coordination session that
  // cursor then times out with no change, carrying itself back and no status. A cursor is bound to its session, so
  // another session's use of it answers a change at once. A refused wait releases no cursor, epoch or status. The
  // fixture's one registration is stopped and unclaimed here, so nothing changes during these short waits. No cursor
  // or epoch reaches a message or the report.
  const mcpWaitCursor = await step("operations-installed-mcp-project_wait", async () => {
    const { McpError } = await import(pathToFileURL(join(packageRoot, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", "types.js")));
    const sessions = [];
    const connect = async name => {
      const session = new Client({ name, version: "1" });
      sessions.push(session);
      await session.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp/operations`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      return session;
    };
    const waitOn = async (session, args) => {
      const began = Date.now();
      const outcome = await session.callTool({ name: "project_wait", arguments: args }).then(value => ({ value }), error => ({ error }));
      return { ...outcome, elapsedMs: Date.now() - began };
    };
    const answerOf = (outcome, label) => {
      check("value" in outcome && !outcome.value.isError, `${label}: project_wait did not answer.`);
      const { structuredContent: answer, content } = outcome.value;
      check(Array.isArray(content) && content.length === 1 && content[0].type === "text" && canonicalJson(JSON.parse(content[0].text)) === canonicalJson(answer),
        `${label}: the project_wait text differs from its structured answer.`);
      check(answer?.projectId === parent.id && WAIT_EPOCH.test(answer.epoch) && WAIT_CURSOR.test(answer.cursor),
        `${label}: the project_wait answer does not name the fixture project, a controller epoch and an issued cursor.`);
      return answer;
    };
    const changedOf = (outcome, sent, page, label) => {
      const answer = answerOf(outcome, label);
      check(JSON.stringify(Object.keys(answer).sort()) === JSON.stringify(["changed", "cursor", "epoch", "projectId", "retryAfterMs", "status"])
        && answer.changed === true && answer.retryAfterMs === WAIT_RETRY_CHANGED_MS && answer.cursor !== sent,
      `${label}: project_wait did not answer a change with a fresh cursor.`);
      check(canonicalJson(answer.status) === canonicalJson(page), `${label}: the change does not carry the first compact project.status page.`);
      check(outcome.elapsedMs < 4_000, `${label}: the change was not answered at once.`);
      return answer;
    };
    const refusedAs = (outcome, category, reason, label) => {
      check(!("value" in outcome), `${label}: project_wait resolved instead of rejecting.`);
      const { error } = outcome;
      check(error instanceof McpError && error.code === -32000 && error.data?.category === category && error.data.reason === reason,
        `${label}: project_wait was not refused as ${category}/${reason}.`);
      check(!["cursor", "epoch", "changed", "registrations", "projectId"].some(key => key in error.data), `${label}: the project_wait refusal released wait fields.`);
    };
    try {
      const first = await connect("portable-operations-wait");
      const listed = (await first.listTools()).tools.filter(tool => tool.name === "project_wait");
      check(listed.length === 1 && canonicalJson(listed[0].inputSchema) === canonicalJson(PROJECT_WAIT_INPUT_SCHEMA), "Installed project_wait does not advertise the contract's strict input.");
      const read = await first.callTool({ name: "project_status", arguments: { projectId: parent.id, compact: true } });
      const page = read.structuredContent;
      check(!read.isError && page?.projectId === parent.id && page.compact === true && page.registrations.length === 1
        && page.registrations[0].registrationId === project.id && page.registrations[0].phase === "stopped" && page.registrationsTruncated === false,
      "The fixture project's first compact project.status page differs.");
      const seeded = changedOf(await waitOn(first, { projectId: parent.id, cursor: "unobserved", timeoutMs: 5_000 }), "unobserved", page, "Never-issued cursor");
      const timedOut = await waitOn(first, { projectId: parent.id, cursor: seeded.cursor, timeoutMs: 250 });
      const unchanged = answerOf(timedOut, "Same-session cursor");
      check(JSON.stringify(Object.keys(unchanged).sort()) === JSON.stringify(["changed", "cursor", "epoch", "projectId", "retryAfterMs"])
        && unchanged.changed === false && unchanged.retryAfterMs === WAIT_RETRY_UNCHANGED_MS && unchanged.cursor === seeded.cursor && unchanged.epoch === seeded.epoch,
      "The same session's cursor did not time out unchanged, with that cursor and no status.");
      check(timedOut.elapsedMs >= 200, "The same session's wait answered before its timeout.");
      const other = changedOf(await waitOn(await connect("portable-operations-wait-other"), { projectId: parent.id, cursor: seeded.cursor, timeoutMs: 5_000 }),
        seeded.cursor, page, "Another session's cursor");
      check(other.epoch === seeded.epoch, "Another session observed a different controller epoch.");
      // The registration ID is not a project ID; a missing project is refused alike, and an input outside the contract
      // before any wait. None of them waits for its timeout.
      for (const [args, category, reason, label] of [
        [{ projectId: project.id, cursor: seeded.cursor, timeoutMs: 5_000 }, "not_found", "resource_not_found", "Registration ID"],
        [{ projectId: "missing-project", cursor: "unobserved", timeoutMs: 5_000 }, "not_found", "resource_not_found", "Missing project"],
        [{ projectId: parent.id, cursor: seeded.cursor, timeoutMs: 20_001 }, "invalid_request", "invalid_project_wait", "Timeout over 20 s"],
        [{ projectId: parent.id, cursor: "", timeoutMs: 250 }, "invalid_request", "invalid_project_wait", "Empty cursor"],
      ]) {
        const outcome = await waitOn(first, args);
        refusedAs(outcome, category, reason, label);
        check(outcome.elapsedMs < 4_000, `${label}: the refusal waited.`);
      }
      return seeded.cursor;
    } finally { for (const session of sessions) { try { await session.close(); } catch {} } }
  });
  // D3-3c: `projects wait` through the running controller's private socket. Without a saved operator session the
  // cursor is bound to the operator, so the MCP session's cursor is a change here and the CLI's own cursor times out.
  await step("projects-wait-cli-online", async () => {
    const waitCli = async (cursor, timeoutMs) => {
      const began = Date.now();
      const answer = JSON.parse((await run(cliCommand, ["projects", "wait", parent.id, "--cursor", cursor, "--timeout-ms", String(timeoutMs), ...common], { cwd: root, env: runtimeEnv })).stdout);
      return { answer, elapsedMs: Date.now() - began };
    };
    const changes = [];
    for (const sent of ["unobserved", mcpWaitCursor]) {
      const { answer, elapsedMs } = await waitCli(sent, 5_000);
      check(answer.projectId === parent.id && answer.changed === true && answer.retryAfterMs === WAIT_RETRY_CHANGED_MS && WAIT_EPOCH.test(answer.epoch)
        && WAIT_CURSOR.test(answer.cursor) && answer.cursor !== sent && answer.cursor !== mcpWaitCursor && answer.status?.projectId === parent.id && answer.status.compact === true
        && answer.status.registrations.length === 1 && answer.status.registrations[0].registrationId === project.id && answer.status.registrationsTruncated === false
        && elapsedMs < STEP_TIMEOUT / 2, "Installed projects wait did not answer a change with the operator's own cursor and the first compact page.");
      changes.push(answer);
    }
    // Both changes describe the same unchanged project to the same operator: one cursor, one epoch.
    const [seeded] = changes;
    check(changes[1].cursor === seeded.cursor && changes[1].epoch === seeded.epoch, "Installed projects wait issued the operator two cursors for one state.");
    const { answer: unchanged, elapsedMs } = await waitCli(seeded.cursor, 250);
    check(canonicalJson(unchanged) === canonicalJson({ projectId: parent.id, epoch: seeded.epoch, cursor: seeded.cursor, retryAfterMs: WAIT_RETRY_UNCHANGED_MS, changed: false })
      && elapsedMs >= 200, "Installed projects wait did not time out unchanged with the operator's cursor.");
    // An input outside the contract is refused before any lock or socket.
    let refused;
    try { await exec(cliCommand, ["projects", "wait", parent.id, "--cursor", "unobserved", "--timeout-ms", "20001", ...common], { cwd: root, env: runtimeEnv, encoding: "utf8", timeout: STEP_TIMEOUT, maxBuffer: 16 * 1024 }); }
    catch (error) { refused = error; }
    check(refused?.code === 1 && refused.stdout === "", "Installed projects wait accepted a timeout over 20 s.");
    const error = JSON.parse(refused.stderr.trim().split("\n").at(-1)).error;
    check(error?.category === "invalid_request" && error.reason === "invalid_project_wait", "Installed projects wait did not refuse a timeout over 20 s as invalid_project_wait.");
  });
  // The tool names of the removed address have no alias on /mcp/operations: each is an unknown tool. Its exact tool list
  // is compared in operations-installed-mcp-token, its resources in operations-installed-mcp-project-resources.
  await step("mcp-former-tool-names-unknown", async () => {
    const removed = ["get_identity", "list_projects", "get_project_status", "get_project_status_compact", "list_worktrees",
      "claim_project", "renew_project_claim", "release_project_claim", "start_project", "restart_project", "stop_project",
      "claim_force_release", "runtime_force_stop", "get_project_configuration", "list_test_presets", "set_project_environment",
      "list_environment_profiles", "save_environment_profile", "select_environment_profile", "delete_environment_profile",
      "list_test_environment_profiles", "save_test_environment_profile", "delete_test_environment_profile", "assign_test_preset_profile", "set_test_preset_timeout",
      "run_test", "get_test_run", "get_test_run_status", "get_test_run_summary", "get_test_run_logs", "cancel_test_run", "list_test_runs", "get_test_metrics",
      "compare_test_runs", "get_test_queue", "wait_for_status_change",
      "get_runtime_logs", "get_project_storage", "get_server_capacity", "configure_godot_web", "get_web_export_status", "rebuild_web_export", "dev_vault",
      "submit_remote_verification", "get_remote_verification", "get_remote_verification_logs", "cancel_remote_verification"];
    const operations = new Client({ name: "portable-former-names", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp/operations`), { fetch: rateLimitedFetch, requestInit: { headers: { Authorization: `Bearer ${token}` } } });
    const unknown = JSON.stringify({ error: { category: "not_found", status: 404, reason: "operation_not_found", retry: "none", effect: null } });
    try {
      await operations.connect(transport);
      for (const name of removed) {
        const result = await operations.callTool({ name, arguments: name === "get_identity" || name === "list_projects" ? {} : { projectId: project.id } });
        check(result.isError === true && JSON.stringify(result.structuredContent) === unknown, `The former MCP tool ${name} is not unknown on /mcp/operations.`);
      }
    } finally {
      if (transport.sessionId) await transport.terminateSession().catch(() => {});
      await operations.close();
    }
  });
  await step("mcp-runtime", async () => {
    const registrationId = project.id;
    const { McpError } = await import(pathToFileURL(join(packageRoot, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", "types.js")));
    const session = name => ({
      sdk: new Client({ name, version: "1" }),
      transport: new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp/operations`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
    });
    const holder = session("portable-holder"), other = session("portable-other");
    const call = async (caller, name, args) => {
      const result = await caller.sdk.callTool({ name, arguments: args });
      check(!result.isError && result.structuredContent, `Installed ${name} failed.`);
      return result.structuredContent;
    };
    const status = async caller => {
      const result = await call(caller, "project_status", { projectId: parent.id });
      return check(result.registrations.find(entry => entry.registrationId === registrationId), "Missing fixture registration.");
    };
    const listedClaim = async caller => {
      const result = await call(caller, "project_list", {});
      const row = check(result.items.flatMap(item => item.registrations).find(entry => entry.registrationId === registrationId),
        "The fixture registration is not listed.");
      check(!("ownClaim" in row) && !("forceReleaseClaimId" in row), "The registration summary disclosed a claim handle.");
      return row.claim;
    };
    const runtime = async (action, idempotencyKey, worktreePath, outcome = "completed") => {
      const args = { registrationId, idempotencyKey, ...(worktreePath ? { worktreePath } : {}) };
      const receipt = await call(holder, `runtime_${action}`, args);
      check(receipt.registrationId === registrationId && receipt.action === action && receipt.outcome === outcome && receipt.error === null
        && receipt.runtime.phase === (action === "stop" ? "stopped" : "running") && (!worktreePath || receipt.runtime.worktreePath === worktreePath)
        && receipt.occupiesCapacity === (action !== "stop"), `Unexpected runtime_${action} receipt for ${idempotencyKey}.`);
      return receipt;
    };
    const health = async path => {
      const response = await fetch(`http://127.0.0.1:${fixturePort}/`, { signal: AbortSignal.timeout(1_000) });
      const value = await response.json();
      check(value.marker === marker && value.cwd === path && Number.isSafeInteger(value.pid), "Wrong fixture health identity.");
      return value.pid;
    };
    const stopped = async () => {
      const error = await health(fixture).then(() => null, failure => failure);
      check(error?.cause?.code === "ECONNREFUSED", "Fixture port is still accepting connections.");
    };
    try {
      await holder.sdk.connect(holder.transport);
      await other.sdk.connect(other.transport);
      check(holder.transport.sessionId && other.transport.sessionId && holder.transport.sessionId !== other.transport.sessionId, "Expected two MCP sessions.");
      const trees = await call(holder, "project_worktrees", { projectId: parent.id });
      const paths = trees.registrations.find(row => row.registrationId === registrationId).worktrees.map(tree => tree.path);
      check(paths.includes(fixture) && paths.includes(alternate), "Missing runtime worktrees.");
      const discovery = await call(holder, "test_preset_list", { registrationId });
      check(discovery.worktrees.some(tree => tree.worktreePath === fixture)
        && discovery.worktrees.every(tree => tree.presets.every(preset => typeof preset.enqueueable === "boolean" && !("command" in preset))),
      "Installed preset discovery returned an unexpected projection.");
      const name = "portable", variableNames = ["PORTABLE_VALUE"], literal = randomUUID();
      const cli = await runWithInput(cliCommand, ["configuration", "profile.structure_save", "--input-stdin", ...common],
        { registrationId, name, variableNames }, { cwd: root, env: runtimeEnv });
      check(cli.code === 0 && !cli.truncated && JSON.parse(cli.stdout).name === name, "Could not create a profile through the installed CLI.");
      const patch = { registrationId, name, values: { PORTABLE_VALUE: literal }, idempotencyKey: "portable-values-1" };
      const receipt = await call(holder, "profile_values_set", patch);
      check(receipt.name === name && receipt.variableNames.join() === variableNames.join() && !JSON.stringify(receipt).includes(literal)
        && JSON.stringify(receipt) === JSON.stringify(await call(holder, "profile_values_set", patch)), "Unexpected value receipt or replay.");
      for (const read of ["config_read", "profile_list"]) {
        const structure = await call(holder, read, { registrationId });
        check(!JSON.stringify(structure).includes(literal) && structure.environmentProfiles.some(profile =>
          profile.name === name && profile.variableNames.includes("PORTABLE_VALUE")), "Unexpected profile structure.");
      }
      check((await call(holder, "profile_values_read", { registrationId, name })).values.PORTABLE_VALUE === literal,
        "An explicit value read did not return the saved literal.");
      const before = await status(holder);
      check(before.claim === "none" && before.phase === "stopped", "Unexpected initial runtime state.");
      const acquired = await call(holder, "claim_acquire", { registrationId, worktreePath: fixture, reason: "Portable package verification",
        ttlSeconds: 300, idempotencyKey: "claim-1" });
      const { claimId } = acquired;
      check(acquired.registrationId === registrationId && acquired.worktreePath === fixture && typeof claimId === "string"
        && Date.parse(acquired.expiresAt) > Date.now(), "Invalid claim acquisition receipt.");
      const held = async (phase, path = fixture) => {
        const row = await status(holder);
        check(row.phase === phase && row.claim === "own" && row.claimWorktreePath === path && row.ownClaim?.claimId === claimId
          && row.ownClaim.worktreePath === path, `Expected an own claim while ${phase}.`);
        return row;
      };
      check((await held("stopped")).selectedWorktreePath === before.selectedWorktreePath, "Acquisition changed the selected worktree.");
      await stopped();
      check(await listedClaim(holder) === "own" && await listedClaim(other) === "other", "project_list did not distinguish the holder from another session.");
      const foreign = await status(other);
      check(foreign.claim === "other" && foreign.claimWorktreePath === fixture && !("ownClaim" in foreign) && !("forceReleaseClaimId" in foreign)
        && !JSON.stringify(foreign).includes(claimId), "Another session received the holder's claim details.");
      for (const [name, args] of [["runtime_start", { worktreePath: fixture }], ["claim_release", { claimId }], ["profile_delete", { name: "portable" }]]) {
        const refusal = await other.sdk.callTool({ name, arguments: { registrationId, ...args } }).then(() => null, error => error);
        check(refusal instanceof McpError && refusal.code === -32000 && refusal.data?.category === "claim_held"
          && refusal.data.reason === "claim_held_by_another_session" && refusal.data.effect === "not_started", `Unexpected second-session ${name} answer.`);
      }
      await call(holder, "profile_delete", { registrationId, name });
      await runtime("start", "start-1", fixture);
      const first = await waitFor(() => health(fixture), "Fixture did not start");
      await held("running");
      await runtime("stop", "stop-1");
      await waitFor(stopped, "Fixture did not stop");
      await held("stopped");
      await runtime("start", "start-2", fixture);
      const second = await waitFor(() => health(fixture), "Fixture did not start again");
      await runtime("start", "start-noop", fixture, "noop");
      check(second !== first && await health(fixture) === second, "Repeated start changed the process or stop retained it.");
      const restart = await runtime("restart", "restart-1");
      const third = await waitFor(() => health(fixture), "Fixture did not restart");
      const replay = await runtime("restart", "restart-1");
      check(third !== second && canonicalJson(replay) === canonicalJson(restart) && await health(fixture) === third,
        "Restart failed to replace the process exactly once.");
      await held("running");
      const metrics = await call(holder, "runtime_metrics", {});
      check(metrics.items.length === 1 && metrics.items[0].registrationId === registrationId && Array.isArray(metrics.items[0].resources.history)
        && metrics.nextCursor === null, "Missing runtime metrics.");
      await runtime("switch", "switch-1", alternate);
      const switched = await waitFor(() => health(alternate), "Fixture did not switch worktree");
      check(switched !== third && (await held("running", alternate)).selectedWorktreePath === alternate, "Switch did not move the selection and process.");
      const renewed = await call(holder, "claim_renew", { registrationId, claimId, ttlSeconds: 600, idempotencyKey: "renew-1" });
      check(renewed.claimId === claimId && renewed.registrationId === registrationId && renewed.worktreePath === alternate
        && Date.parse(renewed.expiresAt) > Date.parse(acquired.expiresAt), "Renewal did not extend the moved claim.");
      const released = await call(holder, "claim_release", { registrationId, claimId, idempotencyKey: "release-1" });
      check(canonicalJson(released) === canonicalJson({ registrationId, claimId, released: true }) && await listedClaim(other) === "none"
        && await health(alternate) === switched, "Release retained the claim or disturbed the server.");
      await runtime("switch", "switch-unclaimed", fixture);
      check((await status(holder)).claim === "none" && await waitFor(() => health(fixture), "Fixture did not switch back") !== switched, "An unclaimed switch created a claim or retained the process.");
      await runtime("stop", "stop-2");
      await waitFor(stopped, "Fixture did not stop after release");
    } finally {
      for (const { sdk, transport } of [other, holder]) {
        if (transport.sessionId) await transport.terminateSession().catch(() => {});
        await sdk.close();
      }
    }
  });

  // D3-7: one finite test run through the installed MCP and CLI, on the claimed fixture worktree while its server is
  // stopped. Only the claim's session may enqueue there and only the enqueuing session may cancel; another session of
  // the same installation reads the run, waits for it and finds it by its key.
  await step("mcp-test-runs", async () => {
    const registrationId = project.id, evidence = `test ${marker}`;
    const { McpError } = await import(pathToFileURL(join(packageRoot, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", "types.js")));
    const session = name => ({
      sdk: new Client({ name, version: "1" }),
      transport: new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp/operations`), { fetch: rateLimitedFetch, requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
    });
    const holder = session("portable-tester"), other = session("portable-observer");
    const call = async (caller, name, args) => {
      const result = await caller.sdk.callTool({ name, arguments: args });
      check(!result.isError && result.structuredContent, `Installed ${name} failed.`);
      return result.structuredContent;
    };
    const refused = async (caller, name, args, reason) => {
      const error = await caller.sdk.callTool({ name, arguments: args }).then(() => null, failure => failure);
      check(error instanceof McpError && error.code === -32000 && error.data?.reason === reason && error.data.effect === "not_started",
        `Installed ${name} was not refused as ${reason}.`);
    };
    const cli = async (operation, input) => {
      const answer = await runWithInput(cliCommand, ["test-run", operation, "--input-stdin", ...common], input, { cwd: root, env: runtimeEnv });
      check(answer.code === 0 && !answer.truncated, `Installed CLI ${operation} failed.`);
      return JSON.parse(answer.stdout);
    };
    try {
      await holder.sdk.connect(holder.transport);
      await other.sdk.connect(other.transport);
      const queue = await call(other, "test_queue_read", {});
      check(queue.running === 0 && queue.queued === 0 && canonicalJson(await cli("test_queue.read", {})) === canonicalJson(queue), "The installed test queue is not idle or differs on the CLI.");
      const { claimId } = await call(holder, "claim_acquire", { registrationId, worktreePath: fixture, reason: "Portable test verification", ttlSeconds: 300 });
      const target = { registrationId, worktreePath: fixture, presetId: "node:test" };
      const enqueue = { ...target, reservationId: claimId, idempotencyKey: "portable-test-1" };
      await refused(other, "test_run_enqueue", { ...target, reservationId: claimId }, "claim_held_by_another_session");
      await refused(holder, "test_run_enqueue", target, "reservation_mismatch");
      const queued = await call(holder, "test_run_enqueue", enqueue);
      const { runId } = queued;
      check(queued.view === "full" && queued.registrationId === registrationId && queued.worktreePath === fixture && queued.presetId === "node:test" && queued.releaseSafe === false,
        "Unexpected installed enqueue receipt.");
      check(canonicalJson(await call(holder, "test_run_enqueue", enqueue)) === canonicalJson(queued), "A repeated enqueue key did not return its first receipt.");
      let status = queued;
      const deadline = Date.now() + STEP_TIMEOUT;
      while (!status.releaseSafe && Date.now() < deadline) {
        const answer = await call(other, "test_run_wait", { runId, cursor: status.cursor, timeoutMs: 5_000 });
        check(answer.changed === (answer.status.cursor !== status.cursor) && answer.status.view === "compact", "Unexpected installed test-run wait answer.");
        status = answer.status;
      }
      check(status.releaseSafe && status.phase === "passed" && status.exitCode === 0, `The installed test run did not pass: ${status.phase}.`);
      const read = await call(other, "test_run_read", { runId });
      check(read.phase === "passed" && !JSON.stringify(read).includes(evidence), "The installed run status differs or carries output.");
      check((await call(other, "test_run_logs", { runId })).lines.some(line => line.includes(evidence)), "The installed run logs miss the fixture output.");
      const found = await call(other, "test_run_lookup_intent", { ...target, originalKey: enqueue.idempotencyKey });
      check(found.outcome === "found" && found.status.runId === runId && found.status.releaseSafe === true, "The installed run was not found by its key.");
      await refused(other, "test_run_cancel", { runId }, "not_originating_session");
      await refused(holder, "test_run_cancel", { runId }, "run_terminal");
      const now = Date.now(), window = { from: new Date(now - 60 * 60_000).toISOString(), to: new Date(now + 60_000).toISOString() };
      const history = await call(other, "test_run_history_list", { registrationId, ...window });
      check(history.items.length === 1 && history.items[0].summary.runId === runId, "The installed history does not hold exactly the one run.");
      check(canonicalJson(await cli("test_run.read", { runId })) === canonicalJson(read), "The installed CLI reads another run status.");
      // The operator holds full authority, so the inspection releases every gated group.
      const inspected = await cli("test_run.admin_inspect", { runId });
      check(inspected.runId === runId && inspected.found === true && Array.isArray(inspected.audit) && inspected.audit.length === 0, "The installed inspection differs.");
      // D3-7 removed the inspect and stop verbs; no alias remains.
      for (const verb of ["inspect", "stop"]) {
        const removed = await runWithInput(cliCommand, ["test-run", verb, runId, ...common], {}, { cwd: root, env: runtimeEnv });
        check(removed.code === 1 && removed.stdout === ""
          && JSON.parse(removed.stderr.trim().split("\n").at(-1)).error?.reason === "invalid_test_run_input", `The removed test-run ${verb} command was not refused.`);
      }
      await call(holder, "claim_release", { registrationId, claimId });
    } finally {
      for (const { sdk, transport } of [other, holder]) {
        if (transport.sessionId) await transport.terminateSession().catch(() => {});
        await sdk.close();
      }
    }
  });

  await stopController();
  await step("operations-installed-offline-token", async () => {
    const dto = JSON.parse((await run(cliCommand, ["session", "describe", ...common], { cwd: root, env: runtimeEnv })).stdout);
    check(dto.actor.kind === "operator" && dto.listener === "offline" && dto.mode === "token", "Installed offline CLI differs.");
    // D3-1a: the offline operator's account commands answer accounts_not_enabled in token mode, on stderr with exit 1.
    let refused;
    try { await exec(cliCommand, ["account", "list", ...common], { cwd: root, env: runtimeEnv, encoding: "utf8", timeout: STEP_TIMEOUT, maxBuffer: 16 * 1024 }); }
    catch (error) { check(error.code === 1 && error.stdout === "", "Installed offline account list returned the wrong exit code."); refused = JSON.parse(error.stderr.trim().split("\n").at(-1)); }
    check(refused?.error?.reason === "accounts_not_enabled" && refused.error.status === 503, "Installed offline account commands are not gated outside better-auth mode.");
    // D3-1d: enrollment and recovery read their input from stdin, never from arguments. In token mode both answer
    // accounts_not_enabled before any effect and echo nothing of the input; the removed `auth provider enroll` and
    // `auth provider recover` are invalid input.
    const password = `smoke-${randomUUID()}`, lastLine = (result) => JSON.parse(result.stderr.trim().split("\n").at(-1));
    const enrollment = { email: "smoke@fixture.invalid", name: "Smoke human", password };
    for (const [args, body] of [[["account", "enroll", "missing-account", "--input-stdin"], enrollment], [["account", "recover", "missing-account", "--input-stdin"], { newPassword: password }]]) {
      const result = await runWithInput(cliCommand, [...args, ...common], body, { cwd: root, env: runtimeEnv });
      check(result.code === 1 && result.stdout === "" && !result.truncated, `Installed offline account ${args[1]} returned the wrong exit code.`);
      check(!result.stderr.includes(password), `Installed offline account ${args[1]} echoed its password.`);
      const error = lastLine(result).error;
      check(error?.reason === "accounts_not_enabled" && error.status === 503 && error.effect === "not_started", `Installed offline account ${args[1]} is not gated outside better-auth mode.`);
    }
    for (const [name, body] of [["enroll", enrollment], ["recover", { newPassword: password }]]) {
      const result = await runWithInput(cliCommand, ["auth", "provider", name, "--principal-id", "missing-account", "--input-stdin", ...common], body, { cwd: root, env: runtimeEnv });
      check(result.code === 1 && result.stdout === "" && !result.truncated && !result.stderr.includes(password), `Installed auth provider ${name} returned the wrong exit code.`);
      check(lastLine(result).code === "invalid_input", `Installed auth provider ${name} is not removed.`);
    }
  });
  await step("backup-monitor-controller-absent", async () => {
    let stopped;
    // The normal run helper deliberately redacts and discards failure payloads.
    // This expected nonzero probe needs its structured stdout and exact exit code.
    try { await exec(cliCommand, ["backup", "monitor", "--enabled", ...common], { cwd: root, env: runtimeEnv, encoding: "utf8", timeout: STEP_TIMEOUT, maxBuffer: 16 * 1024 }); }
    catch (error) { check(error.code === 3, "Stopped monitor returned the wrong exit code."); stopped = JSON.parse(error.stdout); }
    check(stopped?.severity === "unknown" && stopped.controller === "unavailable" && stopped.alerts[0] === "controller_unavailable", "Monitor certified an absent controller.");
  });
  // D3-3c: `projects wait` has no offline path. With no controller it takes the lock, releases it at once and is
  // refused as controller_unavailable; the lock check below shows that it released the lock.
  await step("projects-wait-offline-refused", async () => {
    let refused;
    try { await exec(cliCommand, ["projects", "wait", parent.id, "--cursor", "unobserved", "--timeout-ms", "1", ...common], { cwd: root, env: runtimeEnv, encoding: "utf8", timeout: STEP_TIMEOUT, maxBuffer: 16 * 1024 }); }
    catch (error) { refused = error; }
    check(refused?.code === 1 && refused.stdout === "", "Installed offline projects wait did not fail with exit 1 and no output.");
    const error = JSON.parse(refused.stderr.trim().split("\n").at(-1)).error;
    check(error?.category === "unavailable" && error.status === 503 && error.reason === "controller_unavailable" && error.effect === null,
      "Installed offline projects wait was not refused as controller_unavailable.");
  });
  check(!existsSync(join(state, "service-access.json")), "Service access record survived graceful shutdown.");
  check(!existsSync(join(state, "controller.lock")), "Controller lock survived graceful shutdown.");
  check(!forcedCleanup, "Forced cleanup was required.");
  // D3-3b: `projects detach` (registration.detach) removes only the machine registration, with the mapping version the
  // operator last observed. The project, its revision and its Knowledge status survive with no registration.
  await step("registration-detach", async () => {
    const before = await projectsList();
    const observed = before.items.flatMap(item => item.registrations).find(entry => entry.registrationId === project.id);
    check(before.items.length === 1 && before.items[0].projectId === parent.id && Number.isSafeInteger(observed?.mappingVersion) && observed.mappingVersion > 0,
      "The fixture registration has no observed mapping version.");
    const statusBefore = JSON.parse((await run(cliCommand, ["projects", "status", parent.id, ...common], { cwd: root, env: runtimeEnv })).stdout);
    const detached = JSON.parse((await run(cliCommand, ["projects", "detach", project.id, "--expected-mapping-version", String(observed.mappingVersion), ...common],
      { cwd: root, env: runtimeEnv })).stdout);
    check(JSON.stringify(detached) === JSON.stringify({ registrationId: project.id, projectId: parent.id, detached: true }), "Installed CLI did not detach the fixture registration.");
    const listed = await projectsList();
    const [survivor] = listed.items;
    check(listed.items.length === 1 && listed.nextCursor === null && survivor.projectId === parent.id && survivor.name === "Portable fixture" && survivor.status === "active"
      && survivor.registrations.length === 0 && !survivor.registrationsTruncated, "The fixture project did not survive the detach without registrations.");
    const statusAfter = JSON.parse((await run(cliCommand, ["projects", "status", parent.id, ...common], { cwd: root, env: runtimeEnv })).stdout);
    check(statusAfter.projectId === parent.id && statusAfter.status === "active" && statusAfter.revision === statusBefore.revision && statusAfter.registrations.length === 0,
      "The detach changed the fixture project's revision or kept its registration.");
  });

  // D3-11: a whole restore with the installed CLI, in an installation of its own, and the operator's way back.
  await step("installation-restore-and-recovery", async () => {
    const own = join(root, "restore-installation"), directory = name => join(own, name), options = { cwd: root, env: runtimeEnv };
    const paths = ["--data-dir", directory("data"), "--state-dir", directory("state")];
    await mkdir(own, { mode: 0o700 }); await mkdir(directory("data"), { mode: 0o700 }); await mkdir(directory("state"), { mode: 0o700 });
    const local = async (...args) => JSON.parse((await run(cliCommand, [...args, ...paths], options)).stdout);
    const names = async () => (await local("projects", "list")).items.map(item => item.name);
    const start = async () => {
      const port = await freePort(), output = { text: "" };
      controller = spawn(cliCommand, ["start", "--service-mode", "--no-open", "--no-mcp", "--host", "127.0.0.1", "--port", String(port), "--backup-dir", directory("backups"), "--backup-ui-actions", "create,restore", ...paths], { ...options, stdio: ["ignore", "pipe", "pipe"] });
      const child = controller;
      for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output.text = (output.text + chunk.toString()).slice(-16 * 1024); });
      await waitFor(async () => {
        check(child.exitCode === null, `The restore controller exited early: ${redact(output.text)}`);
        check(JSON.parse(await readFile(join(directory("state"), "service-access.json"), "utf8")).pid === child.pid, "The restore controller has not published its access.");
      }, "The restore controller did not become ready");
      const describe = async secret => (await fetch(`http://127.0.0.1:${port}/api/operations/session.describe`, { method: "POST", headers: { "Content-Type": "application/json", "X-Worktree-Control-Token": secret }, body: "{}", signal: AbortSignal.timeout(10_000) })).status;
      return { child, output, describe };
    };
    const { token: oldToken } = await local("auth", "token", "generate");
    const running = await start();
    await local("projects", "create", "--name", "Before the copy");
    const copy = await installedCopy(cliCommand, paths, options, "restore-copy");
    await local("projects", "create", "--name", "After the copy");
    const restore = ["backup", "restore", copy.backupId, "--idempotency-key", "installed-restore"];
    const unconfirmed = await runWithInput(cliCommand, [...restore, ...paths], {}, options);
    check(unconfirmed.code === 1 && unconfirmed.stdout === "" && JSON.parse(unconfirmed.stderr.trim().split("\n").at(-1)).error?.reason === "invalid_backup_input", "An unconfirmed restore was not refused.");
    check(await running.describe(oldToken) === 200, "The refused restore changed the installation token.");
    const accepted = await local(...restore, "--confirm", "replace-entire-installation");
    check(accepted.state === "requested" && accepted.backupId === copy.backupId && !JSON.stringify(accepted).includes(root), "The installed restore was not accepted.");
    // The controller drains, replaces the installation and refuses to serve it: exit 1 at the fence.
    await waitFor(async () => check(running.child.exitCode !== null, "The restoring controller still runs."), "The restoring controller did not stop");
    check(running.child.exitCode === 1 && running.output.text.includes("security_fence_recovery_required"), "The restored controller did not stop at its security fence.");
    controller = undefined;
    const refusedStart = await runWithInput(cliCommand, ["start", "--service-mode", "--no-open", "--no-mcp", "--host", "127.0.0.1", "--port", String(await freePort()), "--backup-dir", directory("backups"), ...paths], {}, options);
    check(refusedStart.code === 1 && refusedStart.stderr.includes("security_fence_recovery_required"), "A restored installation started before its recovery.");
    const fence = await local("auth", "fence", "inspect");
    check(fence.trusted === false, "The restored installation is trusted before its recovery.");
    const resumed = await local("auth", "fence", "resume", "--expect", fence.preflight, "--mode", "token");
    check(resumed.trusted === true && resumed.quarantined === true, "The protected recovery did not complete.");
    const upgrade = await local("upgrade", "inspect");
    check(upgrade.state === "upgrade_needed", "The resumed installation does not ask for the upgrade.");
    await local("upgrade", "apply", "--expect", upgrade.planHash, "--backup-dir", directory("maintenance"));
    const { token: newToken } = await local("auth", "token", "generate");
    const recovered = await start();
    check(await recovered.describe(oldToken) === 401 && await recovered.describe(newToken) === 200, "The recovered installation does not serve exactly its new token.");
    check(JSON.stringify(await names()) === JSON.stringify(["Before the copy"]), "The restored projects are not those of the copy.");
    for (const request of [[accepted.operationId], ["--idempotency-key", "installed-restore", "--request", "restore"]]) {
      const status = await local("backup", "status", ...request);
      check(status.kind === "restore" && status.operationId === accepted.operationId && status.state === "verified", "The outcome of the restore is not readable afterwards.");
    }
    await stopController();
    check(!forcedCleanup, "Forced cleanup of the recovered controller was required.");
    // Offline, by a path of the operator: a copy, then its restore, which is fenced again.
    const offline = await local("backup", "create", directory("offline-copy"), "--idempotency-key", "offline-copy");
    check(offline.state === "succeeded" && existsSync(join(directory("offline-copy"), "manifest.json")) && !JSON.stringify(offline).includes(root), "The installed offline copy failed.");
    const replaced = await local("backup", "restore", directory("offline-copy"), "--confirm", "replace-entire-installation", "--idempotency-key", "offline-restore");
    check(replaced.state === "verified" && replaced.backupId === null && !JSON.stringify(replaced).includes(root), "The installed offline restore failed.");
    check((await local("auth", "fence", "inspect")).trusted === false, "An offline restore left the installation trusted.");
  });

  const oldArtifact = argument("--verification-old-artifact"), oldProvenance = argument("--verification-old-provenance");
  check((!oldArtifact && !oldProvenance) || (oldArtifact && oldProvenance && argument("--verification-script")), "Historical inputs require an explicit driver and both artifact/provenance arguments.");
  const additionalVerification = argument("--verification-script") ? await step("explicit-installed-verification", () => verifyInstalledDriver(argument("--verification-script"), packageRoot, oldArtifact ? [resolve(oldArtifact), resolve(oldProvenance)] : [], root)) : null;

  const dependencyTree = JSON.parse((await run("npm", ["ls", "--global", "--prefix", prefix, "--omit=dev", "--json", "--all"], { cwd: root, env: installEnv })).stdout);
  const dependencies = resolvedDependencies(dependencyTree);
  const report = {
    ok: true, package: `${metadata.name}@${metadata.version}`, tarball: basename(tarball), sha256: checksum,
    bytes: (await stat(tarball)).size, archiveEntries: archiveFiles.length, node: process.version,
    npm: (await run("npm", ["--version"])).stdout.trim(), platform: `${process.platform}-${process.arch}`,
    install: { mode: "global-prefix", prefixContainsSpaces: prefix.includes(" ") },
    firstRunToken: { nonInteractive: "refused", interactive: firstRunTerminal },
    nativeSqlite: { load: "success", binary: nativeAddon, provisioning: nativeProvisioning },
    dependencies, additionalVerification,
    steps, cleanup: "graceful", durationMs: Date.now() - startedAt,
  };
  const reportPath = argument("--report");
  if (reportPath) await writeFile(resolve(reportPath), `${JSON.stringify(report, null, 2)}\n`);
  const summary = {
    ...report,
    dependencies: {
      copies: dependencies.length,
      uniquePackageVersions: new Set(dependencies.map(({ name, version }) => `${name}@${version}`)).size,
      report: reportPath ? resolve(reportPath) : null,
    },
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

// Importing the scanner must not install a package or start its controller.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    failureMessage = redact(error instanceof Error ? error.message : String(error));
    process.stderr.write(`Portable package smoke failed: ${failureMessage}\n`);
    process.exitCode = 1;
  } finally {
    try { await stopController(); } catch { forcedCleanup = true; }
    if (root) await rm(root, { recursive: true, force: true });
    const reportPath = argument("--report");
    if (failureMessage && reportPath) {
      try {
        await writeFile(resolve(reportPath), `${JSON.stringify({
          ok: false,
          error: failureMessage,
          node: process.version,
          platform: `${process.platform}-${process.arch}`,
          steps,
          cleanup: forcedCleanup ? "forced" : "graceful",
          durationMs: Date.now() - startedAt,
        }, null, 2)}\n`);
      } catch (reportError) {
        process.stderr.write(`Could not write failure report: ${redact(reportError instanceof Error ? reportError.message : String(reportError))}\n`);
      }
    }
    if (forcedCleanup) process.exitCode = 1;
  }
}

// test-tier: heavy (child processes)
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";

// `projects wait` (D3-3c) through the real entry point (`src/cli/index.ts`):
// a cursor that looks like an option (`--data-dir`, `--state-dir`,
// `--remote-verification-config`) reaches the controller verbatim, the path
// options choose the socket before or after the verb, and a duplicate path
// option is a usage error before any request.

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const repository = fileURLToPath(new URL("../../", import.meta.url));
const EPOCH = "0f8fad5b-d9cb-469f-a165-70867728950e";
const NEXT = createHash("sha256").update("second").digest("base64url");
const answer = { projectId: "project-a", epoch: EPOCH, cursor: NEXT, retryAfterMs: 1000, changed: true,
  status: { projectId: "project-a", name: "Alpha", status: "active", revision: 1, writable: true, compact: true, registrations: [], registrationsTruncated: false } };

/** A running controller's side for these paths: the lock held by this process and a fake socket recording every request body. */
async function controller() {
  const root = mkdtempSync(join(tmpdir(), "cli-project-wait-entry-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  const lock = acquireControllerLock(paths.controllerLockPath);
  cleanup.push(() => lock.release());
  const bodies: unknown[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      bodies.push({ path: request.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); response.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>(resolve => server.listen(paths.adminSocketPath, resolve));
  cleanup.push(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  return { root, data: paths.dataDirectory, state: paths.stateDirectory, bodies };
}

function cli(root: string, args: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", join(repository, "src/cli/index.ts"), "projects", ...args], {
      cwd: repository, env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 20_000);
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    child.once("error", reject); child.once("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

describe("projects wait through the entry point (D3-3c)", () => {
  // Spawns the real CLI four times, including TypeScript loader startup.
  it("sends a flag-like cursor verbatim to the socket its path options name, and refuses a duplicate path option", async () => {
    const f = await controller();
    const printed = `${JSON.stringify(answer, null, 2)}\n`;
    const cases: Array<[string[], string, number?]> = [
      // Paths before the verb; the cursor is the global remote verification option's name, with no value after it.
      [["--data-dir", f.data, "--state-dir", f.state, "wait", "project-a", "--cursor", "--remote-verification-config"], "--remote-verification-config"],
      // The cursor is `--data-dir`, followed by the real path options, both after it.
      [["wait", "project-a", "--cursor", "--data-dir", "--state-dir", f.state, "--data-dir", f.data, "--timeout-ms", "5"], "--data-dir", 5],
      // The cursor is `--state-dir`, after a path option between the verb and the project ID.
      [["wait", "--data-dir", f.data, "project-a", "--cursor", "--state-dir", "--state-dir", f.state], "--state-dir"],
    ];
    for (const [args, cursor, timeoutMs = 10_000] of cases) {
      const before = f.bodies.length;
      const result = await cli(f.root, args);
      expect(result, args.join(" ")).toEqual({ code: 0, stdout: printed, stderr: "" });
      expect(f.bodies.slice(before), args.join(" ")).toEqual([{ path: "/api/operations/project.wait", body: { projectId: "project-a", cursor, timeoutMs } }]);
    }
    const duplicate = await cli(f.root, ["--state-dir", f.state, "wait", "project-a", "--cursor", "c", "--state-dir", f.state, "--data-dir", f.data]);
    expect(duplicate.code).toBe(1); expect(duplicate.stdout).toBe("");
    expect(duplicate.stderr).toMatch(/^Usage: projects .*projects wait PROJECT_ID --cursor CURSOR \[--timeout-ms N\]/);
    expect(f.bodies).toHaveLength(cases.length);
  }, 120_000);
});

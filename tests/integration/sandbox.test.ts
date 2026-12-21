import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";

import type { SandboxDescriptor } from "../../src/cli/sandbox";

const repositoryRoot = resolve(import.meta.dirname, "../..");
const cli = join(repositoryRoot, "dist/cli/index.js");
const running: ChildProcess[] = [];
const parents: string[] = [];

afterEach(async () => {
  for (const child of running.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise(resolveExit => child.once("exit", resolveExit));
    }
  }
  // A failed test must not leave a controller behind for the next one.
  for (const parent of parents.splice(0)) {
    for (const pid of processesMentioning(parent)) process.kill(pid, "SIGKILL");
    rmSync(parent, { recursive: true, force: true });
  }
});

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Processes whose command line contains `text`; every sandbox controller names its directory there. */
function processesMentioning(text: string): number[] {
  if (!existsSync("/proc/self/cmdline")) return [];
  return readdirSync("/proc").filter(entry => /^\d+$/.test(entry) && Number(entry) !== process.pid).filter(entry => {
    try { return readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(text); } catch { return false; }
  }).map(Number);
}

/** No controller runs from the sandbox parent directory and nothing is left inside it. */
function expectNoLeftovers(parent: string) {
  expect(processesMentioning(parent)).toEqual([]);
  expect(readdirSync(parent)).toEqual([]);
}

/** Starts the built CLI the way an external suite does: stdin is a pipe it holds open. `options` follow the project name. */
function spawnSandbox(environment: Record<string, string> = {}, options: string[] = []) {
  // Each sandbox gets its own temporary parent, so a test sees exactly what that sandbox leaves.
  // The prefix stays short: the controller's admin socket lives at
  // <parent>/worktree-control-sandbox-XXXXXX/state/admin.sock, and a Unix socket path
  // longer than 107 bytes fails to listen (EINVAL) when tmpdir() is itself nested,
  // as it is under the managed test queue.
  const parent = mkdtempSync(join(tmpdir(), "sb-"));
  parents.push(parent);
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LANG: "C.UTF-8", NODE_ENV: "production", TMPDIR: parent, ...environment } as NodeJS.ProcessEnv;
  const child: ChildProcess = spawn(process.execPath, [cli, "sandbox", "--project-name", "Integration", ...options], {
    cwd: repositoryRoot, env, stdio: ["pipe", "pipe", "pipe"],
  });
  running.push(child);
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const exit = new Promise<number | null>(resolveExit => child.once("exit", (code: number | null) => resolveExit(code)));
  return { child, exit, parent, stderr: () => stderr };
}

async function startSandbox(environment: Record<string, string> = {}, options: string[] = []) {
  const sandbox = spawnSandbox(environment, options);
  const lines = createInterface({ input: sandbox.child.stdout! });
  const first = await Promise.race([
    new Promise<string>(resolveLine => lines.once("line", resolveLine)),
    sandbox.exit.then(code => { throw new Error(`sandbox exited (${code}) before its descriptor:\n${sandbox.stderr()}`); }),
  ]);
  return { ...sandbox, descriptor: JSON.parse(first) as SandboxDescriptor };
}

describe("worktree-control sandbox", () => {
  it("serves Knowledge content and attachments to the installation token over HTTP and MCP, keeps the agent on the remaining legacy operations, then removes everything when its input closes", async () => {
    // The agent also gets attachments:read, so the refusals below show that an attachment grant no longer reaches
    // the moved operations (D3-2c) on any route an agent token opens in token mode.
    const sandbox = await startSandbox({ WORKTREE_CONTROL_DATA_DIR: "/nonexistent/must-not-be-used" }, ["--permissions", "knowledge:read,knowledge:write,attachments:read"]);
    const { descriptor } = sandbox;
    expect(descriptor.format).toBe("worktree-control-sandbox/1");
    expect(new URL(descriptor.url).hostname).toBe("127.0.0.1");
    expect(existsSync(descriptor.dataDirectory)).toBe(true);
    expect(alive(descriptor.pid)).toBe(true);
    expect([...descriptor.agent.permissions].sort()).toEqual(["attachments:read", "knowledge:read", "knowledge:write"]);
    const projectId = descriptor.project.id;

    // Content (D3-2b): the input object goes directly to /api/operations/knowledge.<name>, an optional key in its header.
    const content = async (token: string, name: string, input: Record<string, unknown>, key?: string) => fetch(`${descriptor.url}/api/operations/knowledge.${name}`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(key !== undefined ? { "Idempotency-Key": key } : {}) }, body: JSON.stringify(input),
    });
    const legacy = async (token: string, operation: string, input: Record<string, unknown>) => fetch(`${descriptor.url}/api/knowledge`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ operation, input }),
    });
    // A remaining legacy write that cannot take effect: `restore_project` authorizes `knowledge:write` first, then
    // its update stops at a revision the project never reaches and rolls back inside its transaction.
    const staleRestore = { projectId, expectedRevision: 1_000_000, idempotencyKey: "stale-restore" };
    const created = await content(descriptor.installationToken, "create_task", { projectId, title: "Sandbox task", description: "From the integration test" }, "sandbox");
    expect(created.status).toBe(200);
    const task = (await created.json() as { value: { id: string; revision: number } }).value;
    // The installation token reads every Knowledge project in token mode.
    const read = await content(descriptor.installationToken, "task", { projectId, taskId: task.id });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ id: task.id, title: "Sandbox task" });
    expect(await content("wrong", "task", { projectId, taskId: task.id })).toHaveProperty("status", 401);
    // Attachments (D3-2c) take the same route: the upload's key in its header, never in the input.
    const bytes = Buffer.from("sandbox attachment bytes"), sha256 = createHash("sha256").update(bytes).digest("hex");
    const target = { projectId, recordKind: "task", recordId: task.id };
    const upload = { ...target, filename: "proof.txt", mediaType: "text/plain", dataBase64: bytes.toString("base64"), sha256 };
    const uploaded = await content(descriptor.installationToken, "create_attachment", upload, "sandbox-attachment");
    expect(uploaded.status).toBe(200);
    const attachment = (await uploaded.json() as { value: { id: string; projectId: string; recordId: string; filename: string; size: number; sha256: string } }).value;
    expect(attachment).toMatchObject({ projectId, recordId: task.id, filename: "proof.txt", size: bytes.length, sha256 });
    // The same key and input replay the retained result instead of charging the quota again.
    const replayed = await content(descriptor.installationToken, "create_attachment", upload, "sandbox-attachment");
    expect(replayed.status).toBe(200);
    expect((await replayed.json() as { value: { id: string } }).value.id).toBe(attachment.id);
    const downloaded = await content(descriptor.installationToken, "attachment", { projectId, attachmentId: attachment.id });
    expect(downloaded.status).toBe(200);
    const download = await downloaded.json() as { attachment: { id: string }; dataBase64: string; disposition: string };
    expect(download).toMatchObject({ attachment: { id: attachment.id }, disposition: "attachment" });
    expect(Buffer.from(download.dataBase64, "base64").equals(bytes)).toBe(true);
    // The agent token does not authenticate on the operations surface in token mode, whatever its grant. A suite treats
    // that refusal as final and never retries it with the installation token.
    const refusals: Array<{ name: string; input: Record<string, unknown>; key?: string }> = [
      { name: "task", input: { projectId, taskId: task.id } },
      { name: "create_task", input: { projectId, title: "Escalation", description: "Refused" }, key: "escalation" },
      { name: "attachment_policy", input: { projectId } },
      { name: "attachments", input: target },
      { name: "attachment", input: { projectId, attachmentId: attachment.id } },
      { name: "check_attachment_batch", input: { ...target, files: [{ filename: "proof.txt", size: bytes.length, sha256 }] } },
      { name: "create_attachment", input: { ...upload, filename: "escalation.txt" }, key: "escalation-attachment" },
    ];
    for (const { name, input, key } of refusals) {
      const refused = await content(descriptor.agent.token, name, input, key);
      expect(refused.status, name).toBe(401);
      expect(await refused.json(), name).toMatchObject({ error: { category: "unauthenticated", reason: "credential_not_accepted_here" } });
    }
    // The older route refuses every retired name after authentication, the five attachment names included, for both
    // tokens alike; a remaining one still serves the agent under its grant.
    const retiredLegacy: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["task", { projectId, taskId: task.id }], ["create_task", { projectId, title: "Retired", description: "Refused", idempotencyKey: "retired" }], ["project", { projectId }], ["projects", {}],
      ["attachment_policy", { projectId }], ["attachments", target], ["attachment", { projectId, attachmentId: attachment.id }],
      ["check_attachment_batch", { ...target, files: [{ filename: "proof.txt", size: bytes.length, sha256 }] }],
      ["create_attachment", { ...upload, filename: "retired.txt", idempotencyKey: "retired-attachment" }],
    ];
    for (const token of [descriptor.agent.token, descriptor.installationToken]) {
      for (const [operation, input] of retiredLegacy) {
        const response = await legacy(token, operation, input);
        expect(response.status, operation).toBe(400);
        expect(await response.json(), operation).toEqual({ code: "invalid_request", error: "Invalid knowledge operation." });
      }
    }
    // Past the agent's grant check, the stale revision is the only refusal; a repeat shows the project kept its revision.
    const restore = await legacy(descriptor.agent.token, "restore_project", staleRestore);
    expect(restore.status).toBe(409);
    const conflict = await restore.json() as { code: string; currentRevision: number };
    expect(conflict).toMatchObject({ code: "revision_conflict", currentRevision: expect.any(Number) });
    expect(await (await legacy(descriptor.agent.token, "restore_project", staleRestore)).json()).toEqual(conflict);
    // None of the refused requests wrote: the project holds the one task and the one attachment the replay did not repeat.
    const tasks = await content(descriptor.installationToken, "tasks", { projectId });
    expect((await tasks.json() as { items: Array<{ id: string }> }).items.map(item => item.id)).toEqual([task.id]);
    const listed = await content(descriptor.installationToken, "attachments", target);
    expect(listed.status).toBe(200);
    expect((await listed.json() as { items: Array<{ id: string }> }).items.map(item => item.id)).toEqual([attachment.id]);
    const policy = await content(descriptor.installationToken, "attachment_policy", { projectId });
    expect(policy.status).toBe(200);
    expect(await policy.json()).toMatchObject({ projectId, used: { bytes: bytes.length, files: 1 } });

    // The sandbox agent stays a scoped agent: it is not the installation and administers nothing.
    expect(descriptor.agent.principalId).not.toBe("installation");
    const administer = async (token: string, input: Record<string, unknown>) => fetch(`${descriptor.url}/api/identity/admin`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(input),
    });
    expect(await administer(descriptor.agent.token, { action: "create-knowledge-project", name: "Escalation" })).toHaveProperty("status", 403);
    // The sandbox's private agent and token steps are not reachable over the network: every retired
    // action, the token and runtime credential ones of D3-1c included, is unknown after authentication,
    // to the agent and to the installation alike, and nothing reaches it without a valid credential.
    const retired: Record<string, unknown>[] = [
      { action: "create-agent" },
      { action: "issue-agent-token", principalId: descriptor.agent.principalId, label: "self" },
      { action: "revoke-token", credentialId: "00000000-0000-4000-8000-000000000001" },
      { action: "issue-runtime-credential", principalId: descriptor.agent.principalId, label: "self", projects: [] },
      { action: "rotate-runtime-credential", credentialId: "00000000-0000-4000-8000-000000000001" },
    ];
    for (const body of retired) {
      for (const token of [descriptor.agent.token, descriptor.installationToken]) {
        const response = await administer(token, body);
        expect(response.status, `${String(body.action)} after authentication`).toBe(400);
        expect(await response.text(), String(body.action)).not.toMatch(/wts_|wsi_/);
      }
      expect((await administer("wrong", body)).status, `${String(body.action)} without a valid credential`).toBe(401);
    }

    // Content tools are served at /mcp/operations; the descriptor's mcpUrl still names the older listener.
    const operationsUrl = new URL("/mcp/operations", descriptor.mcpUrl);
    const client = new Client({ name: "sandbox-integration", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(operationsUrl, { requestInit: { headers: { Authorization: `Bearer ${descriptor.installationToken}` } } }));
    try {
      const result = await client.callTool({ name: "knowledge_task", arguments: { projectId, taskId: task.id } });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ id: task.id, title: "Sandbox task" });
      const attachments = await client.callTool({ name: "knowledge_attachments", arguments: target });
      expect(attachments.isError).toBeFalsy();
      expect(attachments.structuredContent).toMatchObject({ items: [{ id: attachment.id, sha256 }] });
      const mcpPolicy = await client.callTool({ name: "knowledge_attachment_policy", arguments: { projectId } });
      expect(mcpPolicy.isError).toBeFalsy();
      expect(mcpPolicy.structuredContent).toMatchObject({ projectId, used: { bytes: bytes.length, files: 1 } });
    } finally {
      await client.close();
    }
    // The agent keeps the older listener for the remaining operations only, and cannot open the operations one.
    const scoped = new Client({ name: "sandbox-integration-agent", version: "1.0.0" });
    await scoped.connect(new StreamableHTTPClientTransport(new URL(descriptor.mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${descriptor.agent.token}` } } }));
    try {
      const names = (await scoped.listTools()).tools.map(tool => tool.name);
      expect(names).toContain("knowledge_restore_project");
      expect(names.filter(name => name.includes("attachment"))).toEqual([]);
      const moved: Array<[string, Record<string, unknown>]> = [
        ["knowledge_task", { projectId, taskId: task.id }],
        ["knowledge_attachment_policy", { projectId }],
        ["knowledge_attachments", target],
        ["knowledge_attachment", { projectId, attachmentId: attachment.id }],
        ["knowledge_check_attachment_batch", { ...target, files: [{ filename: "proof.txt", size: bytes.length, sha256 }] }],
        ["knowledge_create_attachment", { ...upload, filename: "legacy-mcp.txt", idempotencyKey: "legacy-mcp" }],
      ];
      for (const [name, args] of moved) {
        expect(await scoped.callTool({ name, arguments: args }), name)
          .toMatchObject({ isError: true, content: [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }] });
      }
      const remaining = await scoped.callTool({ name: "knowledge_restore_project", arguments: staleRestore });
      expect(remaining.isError).toBe(true);
      expect(JSON.parse((remaining.content as unknown as Array<{ text: string }>)[0]!.text)).toEqual(conflict);
    } finally {
      await scoped.close();
    }
    const refusedClient = new Client({ name: "sandbox-integration-refused", version: "1.0.0" });
    await expect(refusedClient.connect(new StreamableHTTPClientTransport(operationsUrl, { requestInit: { headers: { Authorization: `Bearer ${descriptor.agent.token}` } } })))
      .rejects.toThrow("credential_not_accepted_here");
    await refusedClient.close();

    sandbox.child.stdin!.end();
    expect(await sandbox.exit).toBe(0);
    expect(alive(descriptor.pid)).toBe(false);
    expect(existsSync(join(descriptor.dataDirectory, ".."))).toBe(false);
    expectNoLeftovers(sandbox.parent);
  });

  it("stops on SIGTERM and gives each sandbox its own installation", async () => {
    const [first, second] = [await startSandbox(), await startSandbox()];
    expect(first.descriptor.url).not.toBe(second.descriptor.url);
    expect(first.descriptor.project.id).not.toBe(second.descriptor.project.id);
    const crossed = await fetch(`${second.descriptor.url}/api/knowledge`, {
      method: "POST", headers: { Authorization: `Bearer ${first.descriptor.agent.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "restore_project", input: { projectId: second.descriptor.project.id, expectedRevision: 1_000_000, idempotencyKey: "crossed" } }),
    });
    expect(crossed.status).toBe(401);
    const crossedInstallation = await fetch(`${second.descriptor.url}/api/operations/knowledge.tasks`, {
      method: "POST", headers: { Authorization: `Bearer ${first.descriptor.installationToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: second.descriptor.project.id }),
    });
    expect(crossedInstallation.status).toBe(401);
    for (const sandbox of [first, second]) {
      sandbox.child.kill("SIGTERM");
      expect(await sandbox.exit).toBe(0);
      expect(alive(sandbox.descriptor.pid)).toBe(false);
      expect(existsSync(join(sandbox.descriptor.dataDirectory, ".."))).toBe(false);
      expectNoLeftovers(sandbox.parent);
    }
  });

  it("finishes stopping when signals repeat", async () => {
    const sandbox = await startSandbox();
    sandbox.child.kill("SIGTERM");
    // Keep interrupting, like a repeated Ctrl-C, for as long as the sandbox is stopping.
    let sent = 0;
    const repeat = setInterval(() => sandbox.child.kill(sent++ % 2 ? "SIGHUP" : "SIGINT"), 25);
    try {
      expect(await sandbox.exit).toBe(0);
    } finally {
      clearInterval(repeat);
    }
    expect(alive(sandbox.descriptor.pid)).toBe(false);
    expectNoLeftovers(sandbox.parent);
  });

  it("stops and removes everything when its standard output is closed before the descriptor", async () => {
    const sandbox = spawnSandbox();
    sandbox.child.stdout!.destroy();
    expect(await sandbox.exit).toBe(1);
    expect(sandbox.stderr()).toContain("standard output was closed");
    expectNoLeftovers(sandbox.parent);
  });
});

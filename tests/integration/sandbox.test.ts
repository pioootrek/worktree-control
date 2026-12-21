import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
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
  it("serves Knowledge content, attachments and the project lifecycle to the installation token over HTTP and MCP, leaves the agent no Knowledge route, then removes everything when its input closes", async () => {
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
    // The retired legacy Knowledge route (D3-3b), which answers every name and caller with one 404 before authentication.
    const legacy = async (token: string, operation: string, input: Record<string, unknown>) => fetch(`${descriptor.url}/api/knowledge`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ operation, input }),
    });
    // The project lifecycle moved to the mounted project mutations (D3-3b), the key in the header as for content.
    const mutation = async (token: string, name: string, input: Record<string, unknown>, key?: string) => fetch(`${descriptor.url}/api/operations/${name}`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(key !== undefined ? { "Idempotency-Key": key } : {}) }, body: JSON.stringify(input),
    });
    // A lifecycle write that cannot take effect: it stops at a revision the project never reaches.
    const staleRestore = { projectId, expectedRevision: 1_000_000 };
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
    // The older route was retired with its last names (D3-3b): every name, the content, attachment and lifecycle ones
    // included, is one 404 before authentication, for both tokens and an invalid one alike, and nothing reads the grant.
    const retiredLegacy: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["task", { projectId, taskId: task.id }], ["create_task", { projectId, title: "Retired", description: "Refused", idempotencyKey: "retired" }], ["project", { projectId }], ["projects", {}],
      ["attachment_policy", { projectId }], ["attachments", target], ["attachment", { projectId, attachmentId: attachment.id }],
      ["check_attachment_batch", { ...target, files: [{ filename: "proof.txt", size: bytes.length, sha256 }] }],
      ["create_attachment", { ...upload, filename: "retired.txt", idempotencyKey: "retired-attachment" }],
      ["archive_project", { ...staleRestore, idempotencyKey: "retired-archive" }], ["restore_project", { ...staleRestore, idempotencyKey: "retired-restore" }],
      ["link_runtime", { projectId, runtimeProjectId: "retired", idempotencyKey: "retired-link" }],
    ];
    for (const token of [descriptor.agent.token, descriptor.installationToken, "wrong"]) {
      for (const [operation, input] of retiredLegacy) {
        const response = await legacy(token, operation, input);
        expect(response.status, operation).toBe(404);
        expect(await response.json(), operation).toEqual({ code: "not_found" });
      }
    }
    // The replacement serves the installation only: past authorization the stale revision is its one refusal, and a
    // repeat finds the project at the same revision. The agent's token is refused as a credential whatever its grant.
    const restore = await mutation(descriptor.installationToken, "project.restore", staleRestore, "stale-restore");
    expect(restore.status).toBe(409);
    const conflict = await restore.json() as { error: { category: string; reason: string } };
    expect(conflict).toMatchObject({ error: { category: "conflict", reason: "revision_conflict" } });
    expect(await (await mutation(descriptor.installationToken, "project.restore", staleRestore, "stale-restore-again")).json()).toEqual(conflict);
    for (const [name, input, key] of [["project.restore", staleRestore, "agent-restore"], ["project.archive", staleRestore, "agent-archive"], ["project.create", { name: "Escalation" }, undefined]] as const) {
      const refused = await mutation(descriptor.agent.token, name, input, key);
      expect(refused.status, name).toBe(401);
      expect(await refused.json(), name).toMatchObject({ error: { category: "unauthenticated", reason: "credential_not_accepted_here" } });
    }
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
    // The sandbox's private agent and token steps are not reachable over the network: the administration route
    // left with its last action, create-knowledge-project (D3-3b), so every action is one 404 before authentication,
    // to the agent, the installation and an invalid credential alike.
    const retired: Record<string, unknown>[] = [
      { action: "create-knowledge-project", name: "Escalation" },
      { action: "create-agent" },
      { action: "issue-agent-token", principalId: descriptor.agent.principalId, label: "self" },
      { action: "revoke-token", credentialId: "00000000-0000-4000-8000-000000000001" },
      { action: "issue-runtime-credential", principalId: descriptor.agent.principalId, label: "self", projects: [] },
      { action: "rotate-runtime-credential", credentialId: "00000000-0000-4000-8000-000000000001" },
    ];
    for (const body of retired) {
      for (const token of [descriptor.agent.token, descriptor.installationToken, "wrong"]) {
        const response = await administer(token, body);
        expect(response.status, String(body.action)).toBe(404);
        const text = await response.text();
        expect(JSON.parse(text), String(body.action)).toEqual({ code: "not_found" });
        expect(text, String(body.action)).not.toMatch(/wts_|wsi_/);
      }
    }

    // Content tools are served at /mcp/operations; the descriptor's mcpUrl still names the older listener.
    const operationsUrl = new URL("/mcp/operations", descriptor.mcpUrl);
    const client = new Client({ name: "sandbox-integration", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(operationsUrl, { requestInit: { headers: { Authorization: `Bearer ${descriptor.installationToken}` } } }));
    try {
      // The lifecycle tool of the operations catalogue answers the same stale revision; its key is its own argument.
      // A mutation refusal is a JSON-RPC error (-32000, the reason as message, data = the public error), not an isError
      // result: the SDK client rejects with an McpError (SDK 1.30.0) whose data is the HTTP refusal's error. A result
      // instead of the rejection leaves `lifecycle` undefined and fails the first assertion.
      const lifecycle = await client.callTool({ name: "project_restore", arguments: { ...staleRestore, idempotencyKey: "mcp-stale-restore" } })
        .then(() => undefined, (error: unknown) => error);
      expect(lifecycle).toBeInstanceOf(McpError);
      expect(lifecycle).toMatchObject({ code: -32000, message: "MCP error -32000: revision_conflict" });
      expect({ error: (lifecycle as McpError).data }).toEqual(conflict);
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
    // The agent still opens the older listener, which lists no Knowledge tool any more: the lifecycle writes left it
    // with D3-3b, after the content and attachment tools. It cannot open the operations listener.
    const scoped = new Client({ name: "sandbox-integration-agent", version: "1.0.0" });
    await scoped.connect(new StreamableHTTPClientTransport(new URL(descriptor.mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${descriptor.agent.token}` } } }));
    try {
      const names = (await scoped.listTools()).tools.map(tool => tool.name);
      expect(names.filter(name => name.startsWith("knowledge_"))).toEqual([]);
      const moved: Array<[string, Record<string, unknown>]> = [
        ["knowledge_task", { projectId, taskId: task.id }],
        ["knowledge_attachment_policy", { projectId }],
        ["knowledge_attachments", target],
        ["knowledge_attachment", { projectId, attachmentId: attachment.id }],
        ["knowledge_check_attachment_batch", { ...target, files: [{ filename: "proof.txt", size: bytes.length, sha256 }] }],
        ["knowledge_create_attachment", { ...upload, filename: "legacy-mcp.txt", idempotencyKey: "legacy-mcp" }],
        ["knowledge_archive_project", { ...staleRestore, idempotencyKey: "legacy-mcp-archive" }],
        ["knowledge_restore_project", { ...staleRestore, idempotencyKey: "legacy-mcp-restore" }],
        ["knowledge_link_runtime", { projectId, runtimeProjectId: "retired", idempotencyKey: "legacy-mcp-link" }],
      ];
      for (const [name, args] of moved) {
        expect(await scoped.callTool({ name, arguments: args }), name)
          .toMatchObject({ isError: true, content: [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }] });
      }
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
    // Another sandbox's agent token is no credential here: the legacy listener refuses it before any session (the
    // retired Knowledge route would answer its 404 to any caller).
    const crossedAgent = new Client({ name: "sandbox-crossed-agent", version: "1.0.0" });
    await expect(crossedAgent.connect(new StreamableHTTPClientTransport(new URL(second.descriptor.mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${first.descriptor.agent.token}` } } })))
      .rejects.toMatchObject({ code: 401 });
    await crossedAgent.close();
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

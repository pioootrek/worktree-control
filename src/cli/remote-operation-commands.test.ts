import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { REMOTE_INVALID_INPUT, remoteOperationIds, workerProtocolIds } from "../shared/contracts/remote-operations";
import { decodeRemoteResult } from "../shared/contracts/remote-results";
import { isRemoteOperationCommand, parseRemoteOperationCommand, REMOTE_VERIFICATION_USAGE, remoteOperationWrite, remoteResultText, runRemoteOperationCommand, WORKER_USAGE } from "./remote-operation-commands";

const AT = "2026-12-26T10:00:00.000Z", SHA = "a".repeat(40), KEY = "retry-1";
const request = { requestId: "request-1", projectId: "project-1", workerId: "worker-1", commitSha: SHA, presetId: "node:test", phase: "pending", createdAt: AT };
const status = { ...request, phase: "assigned", updatedAt: AT, own: true, cancellationRequested: false, executionUncertain: false, workerLastContactAt: AT,
  attempt: { attemptId: "attempt-1", phase: "failed", executedCommitSha: SHA, failureKind: "execution", errorCode: "test_failed", acceptedAt: AT, lastReportedAt: AT, finishedAt: AT },
  report: { attemptId: "attempt-1", sequence: 3, phase: "failed", localRunId: "run-1", exitCode: 1, signal: null } };
const logs = { requestId: "request-1", attemptId: "attempt-1", sequence: 3, logs: ["ok 1", "\u001b[31mnot ok 2\u001b[0m\r\u202eabc", "tab\there"] };
const cancel = { requestId: "request-1", phase: "assigned", cancellationRequested: true };
const { report: _report, workerLastContactAt: _contact, ...summary } = status;
void _report; void _contact;
const listed = { ...summary, phase: "completed", attempt: { ...status.attempt, phase: "succeeded", failureKind: null, errorCode: null } };
const page = (...items: object[]) => ({ items, nextCursor: null });
const registered = { workerId: "worker-1", name: "Build machine", projectId: "project-1", presetIds: ["node:build", "node:test"], accountId: null, generation: 1 };

interface Case { args: string[]; operation: (typeof remoteOperationIds)[number]; write: boolean; input: object; answer: object; wrong: object[] }
const cases: Case[] = [
  { args: ["remote-verification", "submit", "project-1", "--worker", "worker-1", "--commit", SHA, "--preset", "node:test"], operation: "remote_verification.submit", write: true,
    input: { projectId: "project-1", workerId: "worker-1", commitSha: SHA, presetId: "node:test" }, answer: request,
    wrong: [{ projectId: "other" }, { workerId: "other" }, { commitSha: "b".repeat(40) }, { presetId: "node:build" }].map(change => ({ ...request, ...change })) },
  { args: ["remote-verification", "status", "request-1"], operation: "remote_verification.get", write: false, input: { requestId: "request-1" }, answer: status, wrong: [{ ...status, requestId: "other" }] },
  { args: ["remote-verification", "logs", "request-1"], operation: "remote_verification.get_logs", write: false, input: { requestId: "request-1" }, answer: logs, wrong: [{ ...logs, requestId: "other" }] },
  { args: ["remote-verification", "cancel", "request-1"], operation: "remote_verification.cancel", write: true, input: { requestId: "request-1" }, answer: cancel, wrong: [{ ...cancel, requestId: "other" }] },
  { args: ["worker", "register", "project-1", "--worker", "worker-1", "--name", "Build machine", "--preset", "node:test", "--preset", "node:build"], operation: "worker.register", write: true,
    input: { projectId: "project-1", workerId: "worker-1", name: "Build machine", presetIds: ["node:test", "node:build"] }, answer: registered,
    // An account nobody asked for is as wrong as another worker.
    wrong: [{ workerId: "other" }, { projectId: "other" }, { name: "Other" }, { presetIds: ["node:test"] }, { presetIds: ["node:test", "node:lint"] }, { accountId: "agent-1" }].map(change => ({ ...registered, ...change })) },
  { args: ["remote-verification", "list", "project-1", "--mine", "--worker", "worker-1", "--succeeded", "--cursor", "request-9"], operation: "remote_verification.list", write: false,
    input: { projectId: "project-1", mine: true, workerId: "worker-1", succeeded: true, cursor: "request-9" }, answer: page(listed),
    // A request outside a filter would be taken for the one that was looked for.
    wrong: [{ projectId: "other" }, { workerId: "other" }, { own: false }, { attempt: status.attempt }, { phase: "assigned", attempt: null }].map(change => page({ ...listed, ...change })) },
];

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function fixture(online = true) {
  const root = mkdtempSync(join(tmpdir(), "cli-remote-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  if (online) {
    const lock = acquireControllerLock(paths.controllerLockPath);
    cleanup.push(() => lock.release());
    mkdirSync(paths.stateDirectory, { recursive: true, mode: 0o700 }); chmodSync(paths.stateDirectory, 0o700);
  }
  const lines: string[] = [], errors: string[] = [];
  const run = (...args: string[]) => runRemoteOperationCommand([...args, "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory],
    { write(line: string) { lines.push(line); }, reportError(line: string) { errors.push(line); } });
  return { paths, lines, errors, run };
}
interface Seen { path: string; key: string | string[] | undefined; authorization: string | undefined; body: unknown }
/** A fake controller on the private socket. `null` drops the connection after the request was received. */
async function controller(f: ReturnType<typeof fixture>, reply: (seen: Seen) => { status?: number; body: unknown } | null) {
  const seen: Seen[] = [];
  const server = createServer((incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    incoming.on("end", () => {
      const entry = { path: incoming.url!, key: incoming.headers["idempotency-key"], authorization: incoming.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
      seen.push(entry);
      const answer = reply(entry);
      if (!answer) { incoming.socket.destroy(); return; }
      response.writeHead(answer.status ?? 200, { "Content-Type": "application/json; charset=utf-8" }); response.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>(resolve => server.listen(f.paths.adminSocketPath, resolve));
  chmodSync(f.paths.adminSocketPath, 0o600);
  cleanup.push(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  return seen;
}
const answerAll = (f: ReturnType<typeof fixture>) => controller(f, ({ path }) => ({ body: cases.find(({ operation }) => path === `/api/operations/${operation}`)!.answer }));
const refusal = (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a refusal"); }, (cause: unknown) => cause as Error & { error?: unknown });
const parseError = (args: string[]) => { try { parseRemoteOperationCommand(args); } catch (cause) { return cause as Error & { error?: unknown }; } throw new Error(`accepted: ${args.join(" ")}`); };

describe("remote verification and worker arguments", () => {
  it("covers every remote operation but the machine protocol, and leaves crash recovery to its own command", () => {
    expect(cases.map(({ operation }) => operation).sort()).toEqual(remoteOperationIds.filter(id => !workerProtocolIds.some(protocol => protocol === id)).sort());
    for (const { args, operation, write, input } of cases) {
      expect(isRemoteOperationCommand(args)).toBe(true);
      expect(remoteOperationWrite(args)).toBe(write);
      expect(parseRemoteOperationCommand(args)).toMatchObject({ operation, input, key: undefined, text: false });
    }
    for (const args of [["remote-verification", "inspect"], ["remote-verification", "reconcile", "--attempt-id", "a"], ["test-run", "submit"], ["start"]]) expect(isRemoteOperationCommand(args)).toBe(false);
  });

  it("takes the path options of remote-verification before the verb as well as after it", () => {
    for (const { args: [command, ...rest], write } of cases.filter(({ args }) => args[0] === "remote-verification")) {
      const before = [command!, "--state-dir", "/s", "--data-dir", "/d", ...rest];
      expect(isRemoteOperationCommand(before)).toBe(true);
      expect(remoteOperationWrite(before)).toBe(write);
      const { success, ...parsed } = parseRemoteOperationCommand(before), { success: _same, ...expected } = parseRemoteOperationCommand([command!, ...rest, "--state-dir", "/s", "--data-dir", "/d"]);
      expect(success).toBeTypeOf("function");
      expect(parsed).toEqual(expected);
      expect(parsed).toMatchObject({ stateDir: "/s", dataDir: "/d" });
      expect(parseError([...before, "--data-dir", "/e"]).message).toBe(REMOTE_VERIFICATION_USAGE);
    }
    for (const verb of ["inspect", "reconcile"]) expect(isRemoteOperationCommand(["remote-verification", "--state-dir", "/s", verb])).toBe(false);
    // A missing value takes the verb, so nothing is left to run.
    for (const args of [["--state-dir", "status"], ["--state-dir"], ["--data-dir", "status", "request-1"], ["--text", "status", "request-1"]]) {
      expect(parseError(["remote-verification", ...args]).message, args.join(" ")).toBe(REMOTE_VERIFICATION_USAGE);
    }
  });

  it("answers any other form with the usage of its command", () => {
    const submit = cases[0]!.args, register = cases[4]!.args;
    for (const args of [["remote-verification"], ["remote-verification", "submit"], ["remote-verification", "unknown", "x"], ["remote-verification", "status"], ["remote-verification", "status", "a", "b"],
      ["remote-verification", "status", "a", "--idempotency-key", KEY], ["remote-verification", "logs", "a", "--worker", "w"],
      ["remote-verification", "list"], ["remote-verification", "list", "a", "b"], ["remote-verification", "list", "a", "--mine", "--mine"], ["remote-verification", "list", "a", "--cursor"],
      ["remote-verification", "list", "a", "--commit", SHA], ["remote-verification", "list", "a", "--idempotency-key", KEY], ["remote-verification", "status", "a", "--mine"], submit.slice(0, -1), submit.slice(0, -2), [...submit, "--preset", "node:build"],
      [...submit, "--text", "--text"], [...submit, "--account", "a"], [...submit, "--idempotency-key"], [...submit, "--idempotency-key", KEY, "--idempotency-key", KEY], [...submit, "--constructor", "x"]]) {
      expect(parseError(args).message, args.join(" ")).toBe(REMOTE_VERIFICATION_USAGE);
    }
    for (const args of [["worker"], ["worker", "poll"], ["worker", "constructor"], register.slice(0, 7), [...register, "--no-presets"], [...register, "--name", "Other"], [...register, "--replace-executor", "--replace-executor"]]) {
      expect(parseError(args).message, args.join(" ")).toBe(WORKER_USAGE);
    }
  });

  it("refuses a value outside the contract before any effect, without repeating it", () => {
    for (const [args, reason] of [
      [["remote-verification", "submit", "project-1", "--worker", "worker-1", "--commit", "main", "--preset", "node:test"], REMOTE_INVALID_INPUT],
      [["remote-verification", "submit", "bad project", "--worker", "worker-1", "--commit", SHA, "--preset", "node:test"], REMOTE_INVALID_INPUT],
      [["worker", "register", "project-1", "--worker", "worker-1", "--name", " padded", "--no-presets"], REMOTE_INVALID_INPUT],
      [["worker", "register", "project-1", "--worker", "worker-1", "--name", "n", "--preset", "node:test", "--preset", "node:test"], REMOTE_INVALID_INPUT],
      [["remote-verification", "cancel", "request-1", "--idempotency-key", "with space"], "invalid_idempotency_key"],
    ] as const) expect(parseError([...args]).error, args.join(" ")).toMatchObject({ category: "invalid_request", reason, effect: "not_started" });
    for (const args of [["status", "bad request"], ["list", "project-1", "--cursor", "bad request"], ["list", "project-1", "--worker", "bad request"]]) {
      const read = parseError(["remote-verification", ...args]);
      expect(read.error, args.join(" ")).toMatchObject({ category: "invalid_request", reason: REMOTE_INVALID_INPUT, effect: null });
      expect(`${read.message}${JSON.stringify(read.error)}`).not.toContain("bad request");
    }
  });

  it("lists everything of a project unless a filter was asked for", () => {
    const { input, success } = parseRemoteOperationCommand(["remote-verification", "list", "project-1"]);
    expect(input).toEqual({ projectId: "project-1" });
    expect(success(page())).toBe(true);
    expect(success(page({ ...listed, workerId: "other", own: false, attempt: status.attempt }))).toBe(true);
    expect(success(page({ ...listed, projectId: "other" }))).toBe(false);
  });

  it("withdraws a project only on request and passes the account and the executor change on", () => {
    const base = ["worker", "register", "project-1", "--worker", "worker-1", "--name", "Build machine"];
    expect(parseError(base).message).toBe(WORKER_USAGE);
    expect(parseRemoteOperationCommand([...base, "--no-presets"]).input).toEqual({ projectId: "project-1", workerId: "worker-1", name: "Build machine", presetIds: [] });
    const command = parseRemoteOperationCommand([...base, "--preset", "node:test", "--account", "agent-1", "--replace-executor", "--idempotency-key", KEY]);
    expect(command).toMatchObject({ key: KEY, input: { presetIds: ["node:test"], accountId: "agent-1", replaceExecutor: true } });
    const answer = { ...registered, presetIds: ["node:test"], accountId: "agent-1", generation: 2 };
    expect(command.success(answer)).toBe(true);
    expect(command.success({ ...answer, accountId: null })).toBe(false);
  });
});

describe("remote verification and worker commands on the private socket", () => {
  it("sends each operation once with the exact input and the key, and no credential, and prints the DTO", async () => {
    const f = fixture(), seen = await answerAll(f);
    for (const { args, write, answer } of cases) {
      await f.run(...args, ...(write ? ["--idempotency-key", KEY] : []));
      expect(JSON.parse(f.lines.at(-1)!), args.join(" ")).toEqual(answer);
    }
    expect(seen).toEqual(cases.map(({ operation, input, write }) => ({ path: `/api/operations/${operation}`, body: input, key: write ? KEY : undefined, authorization: undefined })));
  });

  it("refuses a valid answer about something else", async () => {
    let body: object = {};
    const f = fixture(); await controller(f, () => ({ body }));
    for (const { args, operation, write, wrong } of cases) for (body of wrong) {
      // The contract accepts it, so the comparison with the request is what refuses it.
      expect(() => decodeRemoteResult(operation, body)).not.toThrow();
      expect((await refusal(f.run(...args))).error, JSON.stringify(body)).toMatchObject(write
        ? { category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" } : { reason: "admin_invalid_response", effect: null });
    }
    expect(f.lines).toEqual([]);
  });

  it("passes a typed refusal through and reports a lost write as unknown, never repeating either", async () => {
    const f = fixture(), error = { category: "conflict", status: 409, reason: "worker_executor_conflict", retry: "none", effect: "not_started" };
    const seen = await controller(f, ({ path }) => path.endsWith("worker.register") ? { status: 409, body: { error } } : null);
    expect((await refusal(f.run(...cases[4]!.args))).error).toEqual(error);
    expect((await refusal(f.run(...cases[0]!.args))).error).toMatchObject({ category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" });
    expect(seen).toHaveLength(2); expect(f.lines).toEqual([]);
  });

  it("finds the request of a submission whose answer was lost, without submitting again", async () => {
    const f = fixture(), mine = { ...listed, requestId: "request-7", phase: "pending", attempt: null };
    const seen = await controller(f, ({ path }) => path.endsWith("submit") ? null : { body: path.endsWith("list") ? page(mine) : { ...status, requestId: "request-7" } });
    expect((await refusal(f.run(...cases[0]!.args, "--idempotency-key", KEY))).error).toMatchObject({ reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" });
    await f.run("remote-verification", "list", "project-1", "--mine");
    const [found] = (JSON.parse(f.lines[0]!) as { items: { requestId: string; commitSha: string }[] }).items;
    expect(found).toMatchObject({ requestId: "request-7", commitSha: SHA });
    await f.run("remote-verification", "status", found!.requestId);
    expect(seen.map(({ path }) => path.replace("/api/operations/remote_verification.", ""))).toEqual(["submit", "list", "get"]);
  });

  it("passes the refusal of a cursor through as it came", async () => {
    const f = fixture(), error = { category: "invalid_request", status: 400, reason: "invalid_cursor", retry: "none", effect: null };
    await controller(f, () => ({ status: 400, body: { error } }));
    expect((await refusal(f.run("remote-verification", "list", "project-1", "--cursor", "request-9"))).error).toEqual(error);
  });

  it("reads the full output of a run, which exceeds an ordinary response", async () => {
    const body = { ...logs, logs: Array.from({ length: 200 }, () => "x".repeat(2000)) }, f = fixture();
    await controller(f, () => ({ body }));
    await f.run("remote-verification", "logs", "request-1");
    expect(JSON.parse(f.lines[0]!)).toEqual(body);
  });

  it("without a controller refuses every command, and opens no database and leaves no lock", async () => {
    const f = fixture(false);
    for (const { args, write } of cases) {
      expect((await refusal(f.run(...args))).error, args.join(" ")).toMatchObject({ category: "unavailable", reason: "controller_unavailable", effect: write ? "not_started" : null });
      expect(existsSync(f.paths.databasePath)).toBe(false);
      expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    }
  });
});

describe("readable output", () => {
  it("adds the sentence of a known failure code, and shows a code of another version as it came", () => {
    const text = (errorCode: string) => remoteResultText("remote_verification.get", { ...status, attempt: { ...status.attempt, failureKind: "setup", errorCode } });
    vi.stubEnv("LC_ALL", "pl_PL.UTF-8");
    expect(text("dependency_lockfile_outdated")).toContain("Error:        setup: dependency_lockfile_outdated\nReason:       pnpm-lock.yaml nie zgadza się");
    vi.stubEnv("LC_ALL", "C");
    expect(text("dependency_lockfile_outdated")).toContain("Reason:       pnpm-lock.yaml does not match package.json.");
    expect(text("a_newer_code")).toContain("Error:        setup: a_newer_code");
    expect(text("a_newer_code")).not.toContain("Reason:");
    vi.unstubAllEnvs();
  });

  it("prints a summary instead of JSON with --text", async () => {
    const f = fixture(); await answerAll(f);
    for (const { args } of cases) await f.run(...args, "--text");
    expect(f.lines[0]).toBe(["Request:      request-1", "State:        pending", "Project:      project-1", "Worker:       worker-1", `Commit:       ${SHA}`, "Preset:       node:test"].join("\n"));
    for (const text of ["Attempt:      failed (attempt-1)", "Exit code:    1", "Error:        execution: test_failed", `Finished:     ${AT}`]) expect(f.lines[1]).toContain(text);
    expect(f.lines[1]).toMatch(/^Reason: {7}(The test ran and failed|Test ruszył)/m);
    expect(f.lines[1]).not.toMatch(/Warning|Cancellation|Signal/);
    expect(f.lines[3]).toContain("Cancellation: requested");
    expect(f.lines[4]).toContain("Presets:      node:build, node:test");
    expect(f.lines[4]).toContain("Acts as:      the installation");
  });

  it("lists one block for each request and the cursor of the next page", () => {
    vi.stubEnv("LC_ALL", "C");
    try {
      const text = (raw: object) => remoteResultText("remote_verification.list", raw);
      expect(text(page(listed))).toBe(["Request:      request-1", "State:        completed", "Yours:        yes", "Worker:       worker-1", `Commit:       ${SHA}`, "Preset:       node:test",
        `Submitted:    ${AT}`, "Attempt:      succeeded", `Finished:     ${AT}`].join("\n"));
      const uncertain = text(page({ ...listed, phase: "assigned", own: false, attempt: { ...status.attempt, phase: "running", failureKind: null, errorCode: null, finishedAt: null }, cancellationRequested: true, executionUncertain: true }));
      expect(uncertain).toMatch(/^Yours: +no$[^]*^Attempt: +running\nCancellation: requested\nWarning: +the end of this execution is not confirmed/m);
      expect(text(page({ ...listed, attempt: { ...status.attempt, failureKind: "setup", errorCode: "dependency_lockfile_outdated" } })))
        .toContain("Error:        setup: dependency_lockfile_outdated\nReason:       pnpm-lock.yaml does not match package.json.");
      const ids = Array.from({ length: 20 }, (_, index) => `request-${String(40 - index)}`);
      const blocks = text({ items: ids.map(requestId => ({ ...listed, requestId })), nextCursor: ids[19] }).split("\n\n");
      expect(blocks.slice(0, 20).map(block => block.split("\n")[0])).toEqual(ids.map(requestId => `Request:      ${requestId}`));
      expect(blocks.slice(20)).toEqual(["Next page:    --cursor request-21"]);
      expect(text(page())).toBe("No matching request. A submission that is still running may appear later.");
    } finally { vi.unstubAllEnvs(); }
  });

  it("does not present a requested cancellation as an end", () => {
    const text = (change: object) => remoteResultText("remote_verification.cancel", { ...cancel, ...change });
    expect(text({})).toMatch(/^Cancellation: requested, the end is not confirmed yet$/m);
    expect(text({ phase: "cancelled" })).toMatch(/^Cancellation: requested$/m);
    expect(text({ phase: "completed", cancellationRequested: false })).toMatch(/^Cancellation: not requested$/m);
  });

  it("escapes control and direction characters of remote output, one line for each", () => {
    expect(remoteResultText("remote_verification.get_logs", logs)).toBe("ok 1\nnot ok 2\\u000d\\u202eabc\ntab\there");
    expect(remoteResultText("remote_verification.get_logs", { ...logs, logs: [] })).toBe("No output was reported.");
  });

  it("drops the colours of a line, and shows every other control sequence as its code", () => {
    expect(remoteResultText("remote_verification.get_logs", { ...logs, logs: ["\u001b[1;38;5;9mred\u001b[39m \u001b[2Kgone \u001b]0;title\u0007"] })).toBe("red \\u001b[2Kgone \\u001b]0;title\\u0007");
  });

  it("says that a pending request waits for a worker that is not connected", () => {
    const waiting = (phase: "pending" | "assigned", workerLastContactAt: string | null) => remoteResultText("remote_verification.get", { ...status, phase, attempt: null, report: null, workerLastContactAt });
    vi.stubEnv("LC_ALL", "C");
    try {
      for (const seen of [null, new Date(Date.now() - 60_000).toISOString()]) expect(waiting("pending", seen)).toMatch(/^Waiting: +the worker is not connected now/m);
      expect(waiting("pending", new Date().toISOString())).not.toContain("Waiting:");
      expect(waiting("assigned", null)).not.toContain("Waiting:");
    } finally { vi.unstubAllEnvs(); }
  });

  it("names an unconfirmed end and a withdrawn project", () => {
    vi.stubEnv("LC_ALL", "pl_PL.UTF-8");
    expect(remoteResultText("remote_verification.get", { ...status, executionUncertain: true })).toContain("Warning:      koniec tego testu nie jest potwierdzony");
    vi.stubEnv("LC_ALL", "C");
    expect(remoteResultText("remote_verification.get", { ...status, attempt: null, report: null, executionUncertain: true, cancellationRequested: true, workerLastContactAt: null }))
      .toMatch(/Worker seen: +never\nCancellation: requested\nWarning: +the end of this execution is not confirmed/);
    expect(remoteResultText("worker.register", { ...registered, presetIds: [], accountId: "agent-1" })).toMatch(/none, the project was withdrawn\nActs as: +agent-1$/);
    vi.unstubAllEnvs();
  });
});

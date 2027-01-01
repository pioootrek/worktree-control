// One synthetic 0.1.x installation with finished test runs and Knowledge records, written by the installed release alone:
// its CLI while stopped, its loopback API while it serves. Its projects are private Git repositories below the
// instance's home; their scripts start Node only and nothing is installed into them. Failures name a fixed step.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";

const git = promisify(execFile);
const GIT_MS = 20_000, REQUEST_MS = 20_000, POLL_MS = 200;
/** Longer than any script but the waiting one takes, shorter than the release's own limit for a run. */
const RUN_MS = 90_000;
/** The most bytes of one answer that are kept, counted as they arrive. */
const RESPONSE_BYTES = 4 * 1024 * 1024;
const GRANTS = "knowledge:read,knowledge:write,knowledge:export,attachments:read,attachments:write";
const OWNER_GRANTS = `${GRANTS},knowledge:approve,knowledge:import`;
const TERMINAL = new Set(["passed", "failed", "cancelled", "timed_out", "interrupted"]);
const digest = data => createHash("sha256").update(data).digest("hex");

/** What each run of the seed must come to, in the order the runs are made. */
export const RUNS = Object.freeze([
  ["alpha", "test", "passed", 0], ["alpha", "lint", "passed", 0], ["alpha", "test:fail", "failed", 3],
  ["alpha", "test:wait", "cancelled", null], ["alpha", "test", "cancelled", null],
  ["beta", "test", "passed", 0], ["beta", "check", "passed", 0], ["beta", "test:fail", "failed", 3],
  // The script succeeds but changes its source, and the next run starts from the changed source: neither passes.
  ["beta", "test:change", "failed", 0], ["beta", "test", "failed", 0],
].map(([repository, script, phase, exitCode]) => Object.freeze({ repository, script, phase, exitCode })));

const manifest = dev => `${JSON.stringify({ name: "wtc-synthetic", version: "1.0.0", private: true, scripts: {
  dev, test: "node ok.mjs", lint: "node ok.mjs", check: "node ok.mjs",
  "test:fail": "node fail.mjs", "test:wait": "node wait.mjs", "test:change": "node change.mjs",
} }, null, 2)}\n`;
/** The files of a repository. Its `.npmrc` keeps npm offline and without notices or log files. */
const FILES = Object.freeze({
  "package.json": manifest("node wait.mjs"),
  "package-lock.json": `${JSON.stringify({ name: "wtc-synthetic", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "wtc-synthetic", version: "1.0.0" } } }, null, 2)}\n`,
  ".npmrc": "offline=true\naudit=false\nfund=false\nupdate-notifier=false\nlogs-max=0\n",
  "ok.mjs": "console.log(\"synthetic ok\");\n",
  "fail.mjs": "console.error(\"synthetic failure\");\nprocess.exitCode = 3;\n",
  // Ends by itself, so an unanswered cancellation leaves nothing behind for long.
  "wait.mjs": "console.log(\"synthetic wait\");\nsetTimeout(() => {}, 60_000);\n",
  "change.mjs": "import { writeFileSync } from \"node:fs\";\nwriteFileSync(\"changed.txt\", \"changed\\n\");\n",
});

/**
 * A repository with one commit. No configuration, template or hook of the host takes part. With `devExits` its `dev`
 * script ends at once instead of waiting; neither ever listens.
 */
export async function createRepository(home, name, { devExits = false } = {}) {
  const directory = join(home, "repos", name), files = devExits ? { ...FILES, "package.json": manifest("node ok.mjs") } : FILES;
  const run = args => git("git", ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false",
    "-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.test", ...args], {
    cwd: directory, timeout: GIT_MS, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
    env: { PATH: process.env.PATH, LANG: "C.UTF-8", HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  });
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    for (const [file, text] of Object.entries(files)) await writeFile(join(directory, file), text, { mode: 0o600, flag: "wx" });
    await run(["init", "-q", "-b", "main", "--template="]);
    await run(["add", "--", ...Object.keys(files)]);
    await run(["commit", "-q", "-m", "Synthetic project"]);
  } catch { throw new Error("archive: synthetic repository could not be created"); }
  return directory;
}

/** The released CLI. The owner session and the agent token travel in the environment only. */
export function released(ctx, baseline, instance) {
  const run = async (step, args, env = {}) => {
    const { status, stdout } = await ctx.run(baseline, instance, args, env);
    check(status === 0, `hop seed ${step} failed`);
    return stdout;
  };
  const json = async (step, args, env) => parse(await run(step, args, env), `hop seed ${step} returned no JSON`);
  const knowledge = (operation, projectId, input, token) => json(operation.replaceAll("_", " "),
    ["knowledge", operation, "--json", JSON.stringify({ projectId, ...input })], { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: token });
  /** A content write. Its value is the record, or for a task derived from a thread, that task. */
  const write = async (operation, projectId, input, token) => {
    const answer = await knowledge(operation, projectId, { ...input, idempotencyKey: randomUUID() }, token), record = answer?.value?.task ?? answer?.value;
    check(record && typeof record === "object" && answer.replayed === false, `hop seed ${operation.replaceAll("_", " ")} was not stored`);
    return record;
  };
  return { run, json, knowledge, write };
}

/** The text of an answer, or null as soon as it exceeds the limit, whatever length it declares. The rest is cancelled. */
export async function boundedText(response) {
  if (!response.body) return "";
  const reader = response.body.getReader(), chunks = [];
  for (let bytes = 0;;) {
    const { done, value } = await reader.read();
    // Decoded as a whole, because a chunk may end within a character.
    if (done) return new TextDecoder().decode(Buffer.concat(chunks));
    bytes += value.byteLength;
    if (bytes > RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}

/** The API of the served instance, on loopback only. An answer with another status is a failure without its text. */
export function client(url, token) {
  return async (step, method, path, expected, body) => {
    let status, text;
    try {
      const response = await fetch(`${url}${path}`, {
        method, redirect: "error", signal: AbortSignal.timeout(REQUEST_MS),
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      status = response.status;
      text = await boundedText(response);
    } catch { throw new Error(`archive: hop seed ${step} got no answer`); }
    check(status === expected, `hop seed ${step} was refused`);
    check(text !== null, `hop seed ${step} answered too much`);
    return parse(text, `hop seed ${step} returned no JSON`);
  };
}

/** Reads a run until `settled(run)`, within a fixed time. */
export async function until(api, id, settled, { milliseconds = RUN_MS, interval = POLL_MS } = {}) {
  const deadline = performance.now() + milliseconds;
  for (;;) {
    const { run } = await api("run state", "GET", `/api/test-runs/${encodeURIComponent(id)}`, 200);
    check(run?.id === id, "hop seed run state is another run");
    if (settled(run)) return run;
    check(performance.now() < deadline, "hop seed run did not settle in time");
    await pause(interval);
  }
}
/** The store shows the phase before the evidence of the source is final, and only the final row is worth a comparison. */
const finished = run => TERMINAL.has(run.phase) && run.finishedAt !== null && run.source?.attribution !== "pending";

async function runTests(api, registrations) {
  const start = async ({ repository, script }) => {
    const { id, directory } = registrations[repository];
    const { run } = await api("test start", "POST", `/api/projects/${encodeURIComponent(id)}/tests`, 202, { worktreePath: directory, presetId: `node:${script}` });
    check(typeof run?.id === "string", "hop seed test start has no run");
    return run.id;
  };
  const cancel = id => api("test cancellation", "POST", `/api/test-runs/${encodeURIComponent(id)}/cancel`, 200, {});
  const ids = [];
  for (const [index, expected] of RUNS.entries()) {
    if (expected.phase !== "cancelled") {
      const id = await start(expected), run = await until(api, id, finished);
      check(run.phase === expected.phase && run.exitCode === expected.exitCode, "hop seed run ended with another outcome");
      ids.push(id);
    } else if (expected.script === "test:wait") {
      const running = await start(expected);
      await until(api, running, run => run.phase === "running");
      // One run at a time, so this one waits, and it is cancelled before the one it waits for.
      const queued = await start(RUNS[index + 1]);
      await until(api, queued, run => run.phase === "queued");
      await cancel(queued);
      // It never ran, so the evidence of its source stays pending for good.
      await until(api, queued, run => run.phase === "cancelled" && run.finishedAt !== null);
      await cancel(running);
      check((await until(api, running, finished)).phase === "cancelled", "hop seed run ended with another outcome");
      ids.push(running, queued);
    }
  }
  check(ids.length === RUNS.length && new Set(ids).size === RUNS.length, "hop seed made another number of runs");
  return ids;
}

/** Threads, a reply, tasks with a relation, approved and archived memory, and attachments with real bytes. */
async function writeRecords(cli, projectId, agent, owner) {
  const write = async (operation, input, token = agent) => {
    const record = await cli.write(operation, projectId, input, token);
    check(typeof record.id === "string", "hop seed record has no identifier");
    return record;
  };
  const thread = await write("create_thread", { title: "W\u0105tek \u202eRTL\u202c", body: "control \u0000\u0001\u007f\t\r\n separators \u2028\ufeff end" });
  const other = await write("create_thread", { title: "Second", body: "syntax \"}],\"project_id\":\"x\" \\u0000 <b>&amp;</b> \u{1f468}\u200d\u{1f469}" });
  const reply = await write("create_reply", { threadId: thread.id, body: "odpowied\u017a e\u0301" });
  const opened = await write("create_task", { title: "Task", description: "description" });
  const task = await write("update_task", { taskId: opened.id, expectedRevision: opened.revision, title: "Changed task", description: "changed", priority: "now", status: "in_progress" });
  await write("task_from_thread", { threadId: other.id, title: "Derived", description: "related" });
  const decision = await write("create_memory", { title: "Decision", body: "decided", category: "decision", tags: ["constructor", "\u017c"], legacyId: null,
    sources: [{ kind: "task", id: task.id, revision: task.revision }, { kind: "reply", id: reply.id, revision: reply.revision }] });
  const approved = await write("approve_memory", { memoryId: decision.id, expectedRevision: decision.revision }, owner);
  check(approved.approval?.revision === approved.revision, "hop seed memory was not approved");
  const note = await write("create_memory", { title: "Note", body: "to archive", category: "note", tags: [], legacyId: "OLD-1",
    sources: [{ kind: "external", label: "x", url: "https://example.test/?a=1" }] });
  check((await write("archive_memory", { memoryId: note.id, expectedRevision: note.revision })).status === "archived", "hop seed memory was not archived");
  for (const [recordKind, recordId, filename, data] of [
    ["task", task.id, "za\u017c\u00f3\u0142\u0107.bin", Buffer.from(Array.from({ length: 1024 }, (_, index) => index % 256))],
    ["thread", thread.id, "\u8cc7\u6599.bin", Buffer.from([0, 255, 13, 10])],
  ]) {
    await write("create_attachment", { recordKind, recordId, filename, mediaType: "application/octet-stream", dataBase64: data.toString("base64"), sha256: digest(data) });
  }
}

/**
 * Fills the new `instance` with the installed `baseline` and leaves it stopped: an owner and an agent with credentials
 * and grants, three Knowledge projects, two registrations and the ten runs of `RUNS`. Only `alpha` is linked to a
 * Knowledge project, so the upgrade has one link to accept and one project to create. A reservation on `beta` is
 * still active and one on `alpha` was released. Returns identifiers only, the runs in the order of `RUNS`.
 */
export async function seedInstallation(ctx, baseline, instance) {
  const directories = { alpha: await createRepository(instance.home, "alpha"), beta: await createRepository(instance.home, "beta") };
  const cli = released(ctx, baseline, instance);
  const session = await cli.json("owner bootstrap", ["identity", "bootstrap-owner"]);
  check(typeof session?.token === "string" && typeof session.principalId === "string", "hop seed has no owner");
  const owner = { WORKTREE_CONTROL_OWNER_TOKEN: session.token };
  const agent = (await cli.json("agent creation", ["identity", "create-agent"], owner))?.principal?.id;
  check(typeof agent === "string", "hop seed has no agent");
  const projects = {};
  for (const name of ["rich", "gone", "empty"]) {
    const id = (await cli.json("project creation", ["identity", "create-knowledge-project", "--name", `Synthetic ${name}`], owner))?.project?.id;
    check(typeof id === "string", "hop seed has no Knowledge project");
    for (const [principal, permissions] of [[agent, GRANTS], [session.principalId, OWNER_GRANTS]]) {
      await cli.run("project grant", ["identity", "grant-knowledge", "--principal-id", principal, "--project-id", id, "--permissions", permissions], owner);
    }
    projects[name] = id;
  }
  const agentToken = (await cli.json("agent token", ["identity", "issue-agent-token", "--principal-id", agent, "--label", "hop"], owner))?.token;
  check(typeof agentToken === "string", "hop seed has no agent token");
  // The service start refuses to issue a first token, so the installation gets one while it is stopped.
  const installation = (await cli.json("installation token", ["auth", "token", "generate"]))?.token;
  check(typeof installation === "string", "hop seed has no installation token");

  const { registrations, runs } = await ctx.serve(baseline, instance, [], async ({ url }) => {
    const api = client(url, installation), registered = {};
    // The ports are only configured: no server of these projects is ever started. They are outside the range of the controller.
    for (const [name, port] of [["alpha", 21_871], ["beta", 21_872]]) {
      const { project } = await api("project registration", "POST", "/api/projects", 201, { name: `synthetic-${name}`, repositoryPath: directories[name], port, launchPreset: "node" });
      check(typeof project?.id === "string", "hop seed has no registration");
      registered[name] = { id: project.id, directory: directories[name] };
    }
    await writeRecords(cli, projects.rich, agentToken, session.token);
    await cli.write("create_thread", projects.gone, { title: "Only", body: "x" }, agentToken);
    check((await cli.write("archive_project", projects.gone, { expectedRevision: 1 }, session.token)).status === "archived", "hop seed project was not archived");
    const linked = await cli.knowledge("project", projects.rich, {}, agentToken), revision = (linked?.value ?? linked)?.revision;
    check(Number.isSafeInteger(revision), "hop seed project has no revision");
    await cli.write("link_runtime", projects.rich, { runtimeProjectId: registered.alpha.id, expectedRevision: revision }, agentToken);

    const ids = await runTests(api, registered);
    const reserve = (name, action) => api("reservation", "POST", `/api/projects/${encodeURIComponent(registered[name].id)}/reservation`, 200,
      { action, worktreePath: registered[name].directory, reason: "synthetic" });
    await reserve("alpha", "acquire");
    await reserve("alpha", "release");
    await reserve("beta", "acquire");
    return { registrations: { alpha: registered.alpha.id, beta: registered.beta.id }, runs: ids };
  });
  return { projects, registrations, runs };
}

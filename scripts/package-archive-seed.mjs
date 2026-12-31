// Synthetic archives written by the installed old release itself (0.1.1 or 0.2.0), through its own CLI only.
// Every step must succeed. Failures name a fixed step: no output, path, record or credential reaches a message.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const GRANTS = "knowledge:read,knowledge:write,knowledge:export,attachments:read,attachments:write";
const OWNER_GRANTS = `${GRANTS},knowledge:approve,knowledge:import`;
const digest = data => createHash("sha256").update(data).digest("hex");

/** `step` is always a literal of this file. */
function check(condition, step) {
  if (!condition) throw new Error(`archive: seed ${step} failed`);
}

function parse(text, step) {
  try { return JSON.parse(text); }
  catch { throw new Error(`archive: seed ${step} returned no JSON`); }
}

/** The released CLI of one instance; the owner session and the agent token travel in the environment only. */
function released(ctx, instance) {
  const run = async (step, args, env) => {
    const result = await ctx.legacy(instance, args, env);
    check(result.status === 0, step);
    return result.stdout;
  };
  const json = async (step, args, env) => parse(await run(step, args, env), step);
  const knowledge = async (operation, projectId, input, token) => json(operation, ["knowledge", operation, "--json",
    JSON.stringify({ projectId, ...input })], { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: token });
  /** A content write. Its value is the record, or for a task derived or given a state, that task. */
  const write = async (operation, projectId, input, token) => {
    const { value, replayed } = await knowledge(operation, projectId, { ...input, idempotencyKey: randomUUID() }, token);
    const record = value?.task ?? value;
    check(typeof record?.id === "string" && replayed === false, operation);
    return record;
  };
  return { run, json, knowledge, write };
}

/** Text the old release stores as is: control, bidirectional, separator and combining characters, and JSON and HTML syntax. */
const BODIES = [
  "control \u0000\u0001\u001f\u007f\t\r\n end",
  "separators \u2028\u2029\ufeff\u200b \u202eRTL\u202c end",
  "combining e\u0301 \ufffd \u{1d4b3} \u{1f468}\u200d\u{1f469}\u200d\u{1f467} za\u017c\u00f3\u0142\u0107",
  "syntax \"}],\"project_id\":\"x\" \\u0000 \\ud83d <b>&amp;</b> __proto__",
  "x".repeat(60_000),
];

/** The rich project: threads, replies, tasks, a relation, approved and archived memory, and two attachments with real bytes. */
async function seedRich(cli, projectId, version, agent, owner) {
  const write = (operation, input, token = agent) => cli.write(operation, projectId, input, token);
  const threads = [];
  for (const [index, body] of BODIES.entries()) threads.push(await write("create_thread", { title: `W\u0105tek ${index} __proto__`, body }));
  const replies = [];
  for (const thread of threads.slice(0, 3)) replies.push(await write("create_reply", { threadId: thread.id, body: `odpowied\u017a ${thread.title}` }));

  const created = await write("create_task", { title: "Zadanie", description: "opis" });
  const task = await write("update_task", { taskId: created.id, expectedRevision: created.revision, title: "Zadanie po zmianie",
    description: "opis po zmianie", priority: "now", status: "in_progress" });
  const derived = await write("task_from_thread", { threadId: threads[1].id, title: "Z w\u0105tku", description: "powi\u0105zane" });

  const decision = await write("create_memory", { title: "Decyzja", body: "tre\u015b\u0107 decyzji", category: "decision", tags: ["constructor", "\u017c"],
    legacyId: null, sources: [{ kind: "task", id: task.id, revision: task.revision }, { kind: "reply", id: replies[0].id, revision: replies[0].revision }] });
  const approved = await write("approve_memory", { memoryId: decision.id, expectedRevision: decision.revision }, owner);
  check(approved.approval?.revision === approved.revision, "memory approval");
  const note = await write("create_memory", { title: "Notatka", body: "do archiwum", category: "note", tags: [], legacyId: "OLD-1",
    sources: [{ kind: "external", label: "x", url: "https://example.test/?a=1" }] });
  const archived = await write("archive_memory", { memoryId: note.id, expectedRevision: note.revision });
  check(archived.status === "archived", "memory archival");

  const attach = async (recordKind, recordId, filename, data) => {
    const attachment = await write("create_attachment", { recordKind, recordId, filename, mediaType: "application/octet-stream",
      dataBase64: data.toString("base64"), sha256: digest(data) });
    const stored = await cli.knowledge("attachment", projectId, { attachmentId: attachment.id }, agent);
    check(attachment.filename === filename && Buffer.from(stored.dataBase64, "base64").equals(data), "attachment bytes");
    return attachment;
  };
  // Every byte value, so no text decoding on the way can go unnoticed.
  const evidence = await attach("task", task.id, "za\u017c\u00f3\u0142\u0107 g\u0119\u015bl\u0105.bin", Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 256)));
  await attach("thread", threads[0].id, "\u8cc7\u6599 \u{1f4ce}.bin", Buffer.concat([Buffer.from([0, 255, 13, 10]), Buffer.from("za\u0142\u0105cznik")]));

  // Task state is stored from 0.2.0 on; 0.1.1 has neither the command nor the column.
  if (version === "0.1.1") return null;
  const observedAt = "2026-01-02T03:04:05.000Z";
  const source = { kind: "thread", id: threads[2].id, revision: threads[2].revision };
  const changeNote = "Stan zapisany przez wydanie 0.2.0";
  const stated = await write("update_task_state", { taskId: task.id, expectedRevision: task.revision, status: "blocked", state: {
    declaredBy: "Agent \u017c\u00f3\u0142ty", changeNote,
    outcome: { known: true, text: "Wynik cz\u0119\u015bciowy", sources: [source, { kind: "attachment", id: evidence.id }] },
    blockers: [
      { key: "review", text: "Czeka na decyzj\u0119", unblockedBy: "owner", condition: "Decyzja zapisana", since: observedAt, state: "open",
        sources: [{ kind: "task", id: derived.id, revision: derived.revision }] },
      { key: "runner", text: "Brak miejsca", unblockedBy: "operator", condition: "Miejsce zwolnione", since: observedAt, state: "resolved",
        resolvedAt: "2026-01-02T04:00:00.000Z", resolution: "Zwolnione", sources: [] },
    ],
    nextStep: { known: true, action: "Zapisa\u0107 decyzj\u0119", actor: "owner", sources: [{ kind: "reply", id: replies[1].id, revision: replies[1].revision }] },
    ownerDecision: { state: "recorded", decisionRef: { id: approved.id, revision: approved.revision } },
    delivery: {
      merge: { applies: true, state: "pr_open", commit: "a".repeat(40), observedAt, sources: [{ kind: "external", label: "PR", url: "https://example.test/pr/1" }] },
      ci: { known: false, reason: "Nie sprawdzono" },
      review: { applies: true, state: "findings_open", openFindings: 2, observedAt, sources: [source] },
      evidence: { applies: true, state: "stored", attachments: [evidence.id], observedAt, sources: [] },
      deploy: { applies: false },
    },
  } });
  check(stated.revision === task.revision + 1 && stated.status === "blocked", "task state write");
  return { taskId: task.id, revision: stated.revision, changeNote };
}

/**
 * Fills `ctx.source` with the old release, restores `ctx.twin` from its backup taken while only the shared project and
 * its task existed, and exports five bundles. Both installations end stopped and not upgraded.
 */
export async function seedArchives(ctx) {
  check(ctx.version === "0.1.1" || ctx.version === "0.2.0", "release selection");
  const bundles = join(ctx.root, "bundles"), backup = join(ctx.root, "seed-backup");
  mkdirSync(bundles, { mode: 0o700 });
  const cli = released(ctx, ctx.source);

  const session = await cli.json("owner bootstrap", ["identity", "bootstrap-owner"]);
  check(typeof session.token === "string" && typeof session.principalId === "string", "owner bootstrap");
  const owner = { WORKTREE_CONTROL_OWNER_TOKEN: session.token };
  const { principal } = await cli.json("agent creation", ["identity", "create-agent"], owner);
  check(typeof principal?.id === "string", "agent creation");
  const project = async name => {
    const { project: created } = await cli.json("project creation", ["identity", "create-knowledge-project", "--name", name], owner);
    check(typeof created?.id === "string", "project creation");
    for (const [principalId, permissions] of [[principal.id, GRANTS], [session.principalId, OWNER_GRANTS]]) {
      await cli.run("project grant", ["identity", "grant-knowledge", "--principal-id", principalId, "--project-id", created.id, "--permissions", permissions], owner);
    }
    return created.id;
  };
  const shared = await project("Wsp\u00f3lny");
  const { token: agent } = await cli.json("agent token", ["identity", "issue-agent-token", "--principal-id", principal.id, "--label", "archive"], owner);
  check(typeof agent === "string", "agent token");
  // The service start refuses to issue a first token, so the installation gets one offline.
  await cli.run("installation token", ["auth", "token", "generate"]);

  let common;
  await ctx.serveLegacy(ctx.source, async () => {
    common = await cli.write("create_task", shared, { title: "Zadanie wsp\u00f3lne", description: "przed rozdzieleniem" }, agent);
  });
  await cli.run("backup", ["backup", "create", backup]);
  await released(ctx, ctx.twin).run("twin restore", ["backup", "restore", backup]);

  const rich = await project("Bogaty \u202eRTL\u202c \u{1f469}\u200d\u{1f467} <b>\"\\");
  const gone = await project("Do archiwum");
  const empty = await project("Pusty");
  let state;
  await ctx.serveLegacy(ctx.source, async () => {
    state = await seedRich(cli, rich, ctx.version, agent, session.token);
    await cli.write("create_thread", gone, { title: "Jeden", body: "x" }, agent);
    const archived = await cli.write("archive_project", gone, { expectedRevision: 1 }, session.token);
    check(archived.status === "archived", "project archival");
    await cli.write("create_thread", shared, { title: "Dopisany p\u00f3\u017aniej", body: "tylko w \u017ar\u00f3dle" }, agent);
  });

  const exportProject = async (projectId, name) => {
    const directory = join(bundles, name);
    const manifest = await cli.json("project export", ["backup", "export-project", projectId, directory], owner);
    check(manifest.formatVersion === 1 && manifest.applicationVersion === ctx.version && manifest.projectId === projectId, "project export");
    return directory;
  };
  const bRich = await exportProject(rich, "rich");
  const bEmpty = await exportProject(empty, "empty");
  const bGone = await exportProject(gone, "gone");
  const bShared = await exportProject(shared, "shared");

  await ctx.serveLegacy(ctx.source, async () => {
    if (state) {
      // A new controller process reads the state back, so it was stored and not only answered.
      const view = await cli.knowledge("task_state", rich, { taskId: state.taskId }, agent);
      check(view.stateUnreadable === false && view.state?.changeNote === state.changeNote && view.state.taskRevision === state.revision, "task state persistence");
    }
    await cli.write("update_task", shared, { taskId: common.id, expectedRevision: common.revision, title: "Zmienione w \u017ar\u00f3dle",
      description: common.description, priority: common.priority, status: "done" }, agent);
  });
  const bEdited = await exportProject(shared, "edited");
  return { rich, empty, gone, shared, bRich, bEmpty, bGone, bShared, bEdited };
}

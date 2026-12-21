// test-tier: heavy (durable SQLite stores)
import { afterEach, describe, expect, it } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { projectMutationPorts, type ProjectMutationOptions } from "@/server/bootstrap/project-mutations";
import type { NewRegistration } from "@/server/infrastructure/sqlite/project-creation-queries";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { NOW } from "./adapters/credential-verifier-fixture";
import type { AuthenticationContext } from "./authentication-context";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture } from "./knowledge-writes-fixture";
import { createProjectMutations } from "./project-mutations";

/**
 * D3-3a: a registration row the store cannot map. `getProject` parses the
 * row's stored JSON configuration (`mapProject`), and the detach writer's
 * removal reads the row that way inside its transaction. A stored
 * configuration no SQL constraint guards (`godot_web_json`, `args_json`) can
 * therefore be unreadable; the ports read the row the same way before the
 * commit point, so `registration.detach` and `registration.move` refuse it
 * as `internal`/`invalid_stored_registration` with nothing begun: no removal
 * or move, audit, notice or idempotency record, and the same key runs fresh
 * once the row is repaired. Real SQLite store, resolver, grants, verifiers
 * and retention through `mutationRelease`; synthetic rows stamped by the
 * real mapping clock; the registration hold and the change notification are
 * recording fakes of the two bootstrap options. No Git, launch resolution or
 * project process runs.
 */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, new Date(NOW).toISOString()),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};
const fixtures: KnowledgeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.cleanup(); });

type Composition = Extract<ReturnType<typeof buildOperationsRuntime>, { supported: true }>;
interface Mapping { parent: string | null; incarnation: number; version: number; port: number }

const iso = (time: number) => new Date(time).toISOString();
const committed = { status: "committed" };
const UNREADABLE: PublicOperationError = answer("internal", 500, "invalid_stored_registration", "none", "not_started");
const refused = (value: PublicOperationError) => [{ kind: "refuse", value, admitted: 1 }];
/** The released DTO itself: the fixture records the value `commit` received. */
const released = (value: unknown) => [{ kind: "commit", value, admitted: 1 }];
const name = (registrationId: string) => `Registration ${registrationId}`;

const NO_GIT = {
  canonicalRepositoryPath: () => { throw new Error("no Git discovery in this suite"); },
  list: () => { throw new Error("no Git discovery in this suite"); },
} as unknown as ProjectMutationOptions["git"];
const NO_COMMANDS: ProjectMutationOptions["commands"] = { resolve: () => { throw new Error("no launch resolution in this suite"); } };

async function world() {
  const f = await knowledgeFixture("better-auth", { humans: true, grants }); fixtures.push(f);
  const built = buildOperationsRuntime(f.runtimeOptions());
  if (!built.supported) throw new Error("expected a supported mode");
  const c: Composition = built;

  const holds = { acquired: [] as string[], released: [] as string[] };
  const notified: string[] = [];
  const operations = createProjectMutations(projectMutationPorts(f.store, {
    git: NO_GIT, commands: NO_COMMANDS,
    id: () => { throw new Error("move and detach generate no IDs"); },
    async acquireRegistration(registrationId) {
      holds.acquired.push(registrationId);
      return { release: () => { holds.released.push(registrationId); } };
    },
    changed: (projectId, registrationId, operationId) => { notified.push(`${operationId} ${String(projectId)} ${String(registrationId)}`); },
  }));
  const call = (id: "registration.detach" | "registration.move", context: AuthenticationContext, raw: unknown, key: string) =>
    f.release(c.runner, operations[id], context, raw, { idempotencyKey: key });

  const person = async (id: string, roles: Array<[role: string, projectId: string]>) => {
    const h = await f.human(id, roles);
    const minted = await c.mint("api", h.presented, h.session, {});
    if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  const mapping = (id: string) => f.admitted((): Mapping | null =>
    (f.database.prepare("SELECT parent_project_id AS parent,incarnation,mapping_version AS version,port FROM projects WHERE id=?").get(id) as Mapping | undefined) ?? null);
  let nextPort = 42_000;
  /** A synthetic registration under `parent`, stamped by the mapping clock; returns its mapping version. */
  const register = (id: string, parent: string) => f.admitted((): number => {
    const port = nextPort++;
    const row: NewRegistration = {
      id, name: name(id), repositoryPath: `/synthetic/${id}`, selectedWorktreePath: `/synthetic/${id}-worktree`, port,
      launchPreset: "node", godotWeb: null, executable: "/usr/bin/node", args: ["server.js", "--port", String(port)],
    };
    return f.store.projectCreationWriter().attach(parent, row, "fixture", iso(NOW));
  });
  /** Overwrites one stored configuration column of a registration with raw text, as a damaged or foreign write would. */
  const store = (id: string, column: "godot_web_json" | "args_json", value: string | null) => f.admitted(() => {
    f.database.prepare(`UPDATE projects SET ${column}=? WHERE id=?`).run(value, id);
  });
  /** Whether the store's own mapping of the row succeeds. */
  const readable = (id: string) => f.admitted(() => { try { f.store.getProject(id); return true; } catch { return false; } });
  /** Everything a move or detach could write, and the operations records. */
  const snapshot = () => f.admitted(() => ({
    registrations: f.database.prepare("SELECT * FROM projects ORDER BY id").all(),
    projects: f.database.prepare("SELECT * FROM knowledge_projects ORDER BY id").all(),
    grants: f.database.prepare("SELECT * FROM account_grants ORDER BY account_id,role,project_id").all(),
    links: f.database.prepare("SELECT * FROM knowledge_project_runtime_links ORDER BY knowledge_project_id").all(),
    clock: (f.database.prepare("SELECT value FROM project_mapping_clock WHERE singleton=1").get() as { value: number }).value,
    audits: f.database.prepare("SELECT * FROM controller_audit_events WHERE event_type IN ('registration.moved','project.removed') ORDER BY id").all(),
    records: f.database.prepare("SELECT * FROM operation_idempotency ORDER BY operation_id,principal,idempotency_key").all(),
  }));
  const audits = () => f.admitted(() => (f.database.prepare(
    "SELECT event_type,actor FROM controller_audit_events WHERE event_type IN ('registration.moved','project.removed') ORDER BY id").all() as
    Array<{ event_type: string; actor: string }>).map(row => `${row.event_type} ${row.actor}`));
  return { f, holds, notified, call, person, mapping, register, store, readable, snapshot, audits };
}

describe("a stored registration row the store cannot map", () => {
  it("detach refuses it before the commit point: nothing removed, audited, notified or recorded; after the repair the same key detaches once", async () => {
    const w = await world();
    const v = await w.register("reg-1", "project-a");
    const ada = await w.person("ada", [["maintainer", "project-a"]]);
    // Valid JSON the Godot Web schema refuses: no SQL constraint guards the column.
    await w.store("reg-1", "godot_web_json", JSON.stringify({ synthetic: "not a Godot Web configuration" }));
    expect(await w.readable("reg-1")).toBe(false);
    const stamped = await w.mapping("reg-1");
    expect(stamped).toMatchObject({ parent: "project-a", version: v });
    const before = await w.snapshot();

    const first = await w.call("registration.detach", ada, { registrationId: "reg-1", expectedMappingVersion: v }, "k");
    expect(first).toEqual({ result: committed, writes: refused(UNREADABLE) });
    expect(await w.snapshot()).toEqual(before);
    expect(await w.mapping("reg-1")).toEqual(stamped);
    expect(w.notified).toEqual([]);
    expect(await w.f.records()).toEqual([]);
    expect(w.holds).toEqual({ acquired: ["reg-1"], released: ["reg-1"] });

    // Unreadable as malformed JSON too.
    await w.store("reg-1", "godot_web_json", "{");
    expect(await w.readable("reg-1")).toBe(false);
    expect(await w.call("registration.detach", ada, { registrationId: "reg-1", expectedMappingVersion: v }, "k")).toEqual(first);
    expect(await w.f.records()).toEqual([]);
    expect(await w.audits()).toEqual([]);

    // Repaired: the key never recorded a commitment, so it runs fresh and detaches once.
    await w.store("reg-1", "godot_web_json", null);
    expect(await w.readable("reg-1")).toBe(true);
    expect(await w.mapping("reg-1")).toEqual(stamped);
    const repaired = await w.call("registration.detach", ada, { registrationId: "reg-1", expectedMappingVersion: v }, "k");
    expect(repaired).toEqual({ result: committed, writes: released({ registrationId: "reg-1", projectId: "project-a", detached: true }) });
    expect(await w.mapping("reg-1")).toBeNull();
    expect(await w.audits()).toEqual(["project.removed ada"]);
    expect(w.notified).toEqual(["registration.detach project-a reg-1"]);
    expect(await w.f.records()).toEqual(["k account:ada completed"]);
    // The replay answers from the record.
    expect(await w.call("registration.detach", ada, { registrationId: "reg-1", expectedMappingVersion: v }, "k")).toEqual(repaired);
    expect(w.notified).toHaveLength(1);
    expect(w.holds).toEqual({ acquired: ["reg-1", "reg-1", "reg-1"], released: ["reg-1", "reg-1", "reg-1"] });
  });

  it("move refuses it the same way before the commit point, and the same key moves once after the repair", async () => {
    const w = await world();
    const v = await w.register("reg-2", "project-a");
    const ada = await w.person("ada", [["maintainer", "project-a"], ["maintainer", "project-b"]]);
    const args = await w.f.admitted(() => (w.f.database.prepare("SELECT args_json FROM projects WHERE id=?").get("reg-2") as { args_json: string }).args_json);
    await w.store("reg-2", "args_json", "not JSON");
    expect(await w.readable("reg-2")).toBe(false);
    const before = await w.snapshot();
    const input = { registrationId: "reg-2", expectedMappingVersion: v, destinationProjectId: "project-b" };

    expect(await w.call("registration.move", ada, input, "k")).toEqual({ result: committed, writes: refused(UNREADABLE) });
    expect(await w.snapshot()).toEqual(before);
    expect(w.notified).toEqual([]);
    expect(await w.f.records()).toEqual([]);

    await w.store("reg-2", "args_json", args);
    const moved = await w.call("registration.move", ada, input, "k");
    const after = await w.mapping("reg-2");
    expect(after).toMatchObject({ parent: "project-b", incarnation: v });
    expect(moved).toEqual({ result: committed, writes: released({ registration: {
      registrationId: "reg-2", projectId: "project-b", name: name("reg-2"), port: 42_000, mappingVersion: after!.version,
    } }) });
    expect(await w.audits()).toEqual(["registration.moved ada"]);
    expect(w.notified).toEqual(["registration.move project-a reg-2", "registration.move project-b reg-2"]);
    expect(await w.f.records()).toEqual(["k account:ada completed"]);
    expect(w.holds).toEqual({ acquired: ["reg-2", "reg-2"], released: ["reg-2", "reg-2"] });
  });
});

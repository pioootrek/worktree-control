import { isAbsolute, resolve } from "node:path";
import type Database from "better-sqlite3";
import type { LaunchPreset } from "@/shared/contracts";
import type { KnowledgeProject } from "@/shared/contracts/knowledge";
import { godotWebConfigSchema, type GodotWebConfig } from "@/shared/contracts/godot-web";
import { schemaTarget } from "./migration-registry";

/**
 * The storage side of project creation (D3-3a, `project.create` and
 * `registration.attach`), exposed by the store as a structural port on its
 * owned core connection. It opens no connection, runs no authorization,
 * imports no operations code and keeps no idempotency record. It writes a new
 * Knowledge project (revision 1, active; never an upsert), optionally with a
 * new machine registration parented to it, or a new registration parented to
 * an existing active project. It writes no grant, role binding, runtime link,
 * delegation, membership or mapping journal row.
 *
 * Every refusal is one of {@link ProjectCreationRefusal}. The operation calls
 * the synchronous preflight before its commit point; each write repeats the
 * same check inside its own immediate transaction and throws
 * {@link ProjectCreationConflict} with the same code, writing nothing. Call
 * within an admitted core phase.
 *
 * It reads the step-51 mapping columns and clock, so construction passes the
 * schema gate at that step. The step module itself is not imported: the
 * entry-point guard confines its importers. The tests pin the constants below,
 * and the clock bound by behaviour, to the step's and the readers' own.
 */
export const PROJECT_CREATION_MAPPING_VERSION = 51;
/** As `PROJECT_LIST_LIMIT`: the listing of every project refuses more. */
export const PROJECT_CREATION_PROJECT_LIMIT = 1000;
/** As `PROJECT_DIRECTORY_LIMIT`: one project's registration listing refuses more. */
export const PROJECT_CREATION_PARENT_REGISTRATION_LIMIT = 1000;
/** As `PROJECT_CATALOG_REGISTRATION_LIMIT`: the registration catalog refuses more. */
export const PROJECT_CREATION_REGISTRATION_LIMIT = 5000;

/** A new machine registration, every value validated and resolved by the operation. */
export interface NewRegistration {
  readonly id: string;
  readonly name: string;
  /** The canonical repository path the boundary resolved. */
  readonly repositoryPath: string;
  /** The discovered worktree the registration starts with. */
  readonly selectedWorktreePath: string;
  readonly port: number;
  /** The final preset, as command resolution chose it; `auto` is resolved and never stored. */
  readonly launchPreset: Exclude<LaunchPreset, "auto">;
  /** Present exactly when the preset is `godot-web`. */
  readonly godotWeb: GodotWebConfig | null;
  /**
   * The final launch command, resolved for this registration's ID. The `none`
   * preset has no managed server: its executable is the empty string and its
   * arguments are empty, as the launch resolver returns them. Every other
   * preset has a nonempty executable.
   */
  readonly executable: string;
  readonly args: readonly string[];
}

/** One stored registration's port and repository path, for port selection. */
export interface RegistrationPlacement { readonly port: number; readonly repositoryPath: string }

/**
 * The fixed refusals of creation and attachment.
 * - `project_exists`: the project ID names a stored project, registration or
 *   remote identity (the three namespaces never share an ID).
 * - `registration_exists`: the same for the registration ID, or it equals the
 *   project ID created with it.
 * - `project_not_found`, `project_archived`: the attach parent.
 * - `project_limit`: {@link PROJECT_CREATION_PROJECT_LIMIT} projects exist,
 *   archived ones included.
 * - `project_registration_limit`: the parent has
 *   {@link PROJECT_CREATION_PARENT_REGISTRATION_LIMIT} registrations.
 * - `registration_limit`: {@link PROJECT_CREATION_REGISTRATION_LIMIT}
 *   registrations exist, parentless ones included.
 * - `repository_registered`: a registration stores this exact repository path.
 * - `port_registered`: a registration stores this port. Says nothing about
 *   whether a process listens on it.
 * - `mapping_clock_exhausted`: the step-51 mapping clock has issued its last
 *   stamp (`Number.MAX_SAFE_INTEGER`), so no registration can be stamped
 *   again. Checked only when a registration is written: after the ID, parent
 *   and project-count checks, before the registration count, repository and
 *   port. Creating a project alone stays allowed. A clock row that is
 *   missing or not a safe integer from 0 to that bound is a fault: the check
 *   throws a plain `Error`, never a refusal.
 */
export type ProjectCreationRefusal =
  | "project_exists" | "registration_exists" | "project_not_found" | "project_archived"
  | "project_limit" | "project_registration_limit" | "registration_limit"
  | "repository_registered" | "port_registered" | "mapping_clock_exhausted";

/** Thrown by a write whose check fails inside its transaction; nothing was written. */
export class ProjectCreationConflict extends Error {
  constructor(readonly code: ProjectCreationRefusal) {
    super(`Project creation refused: ${code}.`);
    this.name = "ProjectCreationConflict";
  }
}

/** As the operations contract's ID grammar and `KNOWLEDGE_PROJECT_ID_GRAMMAR`. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Project names as `PROJECT_NAME_MAX_LENGTH`, registration names as `REGISTRATION_NAME_MAX_LENGTH`. */
const PROJECT_NAME_LIMIT = 120, REGISTRATION_NAME_LIMIT = 80;
const PATH_LIMIT = 4096, TEXT_LIMIT = 4096, ARGS_LIMIT = 256;
/** The stored presets: `auto` names no command and is resolved before any write. */
const PRESETS: ReadonlySet<string> = new Set<LaunchPreset>(["node", "django", "none", "godot-web"]);
/** As step 51's `MAPPING_CLOCK_MAX`: its stamp trigger refuses once the clock holds this value. */
const MAPPING_CLOCK_LIMIT = Number.MAX_SAFE_INTEGER;

const fail = (what: string): never => { throw new TypeError(`Expected ${what}.`); };
const id = (value: unknown, what: string): string => typeof value === "string" && ID.test(value) ? value : fail(what);
const instant = (value: unknown): string => {
  if (typeof value !== "string" || !INSTANT.test(value)) return fail("a canonical ISO instant");
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? value : fail("a canonical ISO instant");
};
const trimmedName = (value: unknown, limit: number): string =>
  typeof value === "string" && value.length >= 1 && value.length <= limit && value.trim() === value ? value : fail("a trimmed name");
const text = (value: unknown, what: string): string =>
  typeof value === "string" && value.length >= 1 && value.length <= TEXT_LIMIT && !value.includes("\0") ? value : fail(what);
/** Absolute and lexically normal: no trailing separator, `.` or `..` segment. Symlinks are the boundary's. */
const canonicalPath = (value: unknown, what: string): string =>
  typeof value === "string" && value.length <= PATH_LIMIT && !value.includes("\0") && isAbsolute(value) && resolve(value) === value ? value : fail(what);
const actorId = (value: unknown): string => text(value, "an actor principal ID");

function project(input: KnowledgeProject): KnowledgeProject {
  if (input.status !== "active" || input.revision !== 1) fail("a new active project at revision 1");
  const createdAt = instant(input.createdAt);
  if (instant(input.updatedAt) !== createdAt) fail("a project created and updated at one instant");
  return { id: id(input.id, "a project ID"), name: trimmedName(input.name, PROJECT_NAME_LIMIT), status: "active", revision: 1, createdAt, updatedAt: createdAt };
}

function registration(input: NewRegistration): NewRegistration {
  const port = input.port;
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) fail("a port from 1024 to 65535");
  if (typeof input.launchPreset !== "string" || !PRESETS.has(input.launchPreset)) fail("a launch preset");
  if ((input.launchPreset === "godot-web") !== (input.godotWeb !== null)) fail("Godot Web configuration exactly with the godot-web preset");
  // The stored configuration must read back through the schema the project mapping parses it with.
  const godotWeb = input.godotWeb === null ? null : godotWebConfigSchema.parse(input.godotWeb);
  if (!Array.isArray(input.args) || input.args.length > ARGS_LIMIT) fail("bounded launch arguments");
  const args = input.args.map(argument => typeof argument === "string" && argument.length <= TEXT_LIMIT && !argument.includes("\0") ? argument : fail("a launch argument"));
  // As the launch resolver: `none` runs nothing, every managed preset runs a named executable.
  const executable = input.launchPreset === "none"
    ? (input.executable === "" && args.length === 0 ? "" : fail("no launch command with the none preset"))
    : text(input.executable, "an executable");
  return {
    id: id(input.id, "a registration ID"), name: trimmedName(input.name, REGISTRATION_NAME_LIMIT),
    repositoryPath: canonicalPath(input.repositoryPath, "a canonical repository path"),
    selectedWorktreePath: canonicalPath(input.selectedWorktreePath, "a canonical worktree path"),
    port, launchPreset: input.launchPreset, godotWeb, executable, args,
  };
}

const safeCount = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error("Malformed stored count.");
  return value as number;
};

/** What an audit row records of a registration: IDs, path, port, preset and stamp. */
function placement(input: NewRegistration, mappingVersion: number) {
  return { registrationId: input.id, repositoryPath: input.repositoryPath, port: input.port, launchPreset: input.launchPreset, mappingVersion };
}

export class ProjectCreationQueries {
  constructor(private readonly database: Database.Database) {
    schemaTarget(PROJECT_CREATION_MAPPING_VERSION);
  }

  /**
   * Every registration's port and repository path, parentless ones included,
   * by port. Throws above {@link PROJECT_CREATION_REGISTRATION_LIMIT}, never
   * truncates. Port selection may rely on it being complete.
   */
  inventory(): readonly RegistrationPlacement[] {
    const rows = this.database.prepare("SELECT port,repository_path FROM projects ORDER BY port LIMIT ?")
      .all(PROJECT_CREATION_REGISTRATION_LIMIT + 1) as Array<{ port: unknown; repository_path: unknown }>;
    if (rows.length > PROJECT_CREATION_REGISTRATION_LIMIT) throw new Error("Registration inventory exceeds its limit.");
    return Object.freeze(rows.map(row => {
      if (!Number.isSafeInteger(row.port) || typeof row.repository_path !== "string") throw new Error("Malformed stored registration placement.");
      return Object.freeze({ port: row.port as number, repositoryPath: row.repository_path });
    }));
  }

  /** The first refusal of creating this project (and registration), or null. Writes nothing. */
  preflightCreate(input: KnowledgeProject, newRegistration: NewRegistration | null): ProjectCreationRefusal | null {
    return this.createRefusal(project(input), newRegistration === null ? null : registration(newRegistration));
  }

  /** The first refusal of attaching this registration to the project, or null. Writes nothing. */
  preflightAttach(projectId: string, newRegistration: NewRegistration): ProjectCreationRefusal | null {
    return this.attachRefusal(id(projectId, "a project ID"), registration(newRegistration));
  }

  /**
   * Creates the project, and the registration when one is given, in one
   * immediate transaction: the check of {@link preflightCreate}, the
   * `knowledge_projects` row, the registration with its parent set in its
   * INSERT (the step-51 trigger stamps it from the mapping clock), and one
   * controller audit row attributed to `actor`, at the project's creation
   * instant. Returns the registration's mapping version, or null without a
   * registration. A refusal throws {@link ProjectCreationConflict}; any
   * failure rolls back every row, the audit and the clock.
   */
  create(input: KnowledgeProject, newRegistration: NewRegistration | null, actor: string): number | null {
    const created = project(input), attached = newRegistration === null ? null : registration(newRegistration), by = actorId(actor);
    return this.database.transaction((): number | null => {
      const refusal = this.createRefusal(created, attached);
      if (refusal) throw new ProjectCreationConflict(refusal);
      this.database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,?,'active',1,?,?)")
        .run(created.id, created.name, created.createdAt, created.updatedAt);
      const mappingVersion = attached === null ? null : this.insertRegistration(created.id, attached, created.createdAt);
      this.audit("project.created", by, created.createdAt, {
        projectId: created.id, revision: 1, status: "active",
        registration: attached === null ? null : placement(attached, mappingVersion!),
      });
      return mappingVersion;
    }).immediate();
  }

  /**
   * Attaches a new registration to an existing active project in one
   * immediate transaction: the check of {@link preflightAttach}, the
   * registration with its parent set in its INSERT, and one controller audit
   * row attributed to `actor` at `now`. Returns the mapping version. A refusal
   * throws {@link ProjectCreationConflict}; any failure rolls back everything.
   */
  attach(projectId: string, newRegistration: NewRegistration, actor: string, now: string): number {
    const parent = id(projectId, "a project ID"), attached = registration(newRegistration), by = actorId(actor), at = instant(now);
    return this.database.transaction((): number => {
      const refusal = this.attachRefusal(parent, attached);
      if (refusal) throw new ProjectCreationConflict(refusal);
      const mappingVersion = this.insertRegistration(parent, attached, at);
      this.audit("registration.attached", by, at, { projectId: parent, registration: placement(attached, mappingVersion) });
      return mappingVersion;
    }).immediate();
  }

  private createRefusal(created: KnowledgeProject, attached: NewRegistration | null): ProjectCreationRefusal | null {
    if (this.idTaken(created.id)) return "project_exists";
    if (attached !== null && (attached.id === created.id || this.idTaken(attached.id))) return "registration_exists";
    if (this.bounded("SELECT 1 FROM knowledge_projects", [], PROJECT_CREATION_PROJECT_LIMIT) >= PROJECT_CREATION_PROJECT_LIMIT) return "project_limit";
    // A new project has no registrations yet, so its own limit cannot be reached.
    return attached === null ? null : this.placementRefusal(attached);
  }

  private attachRefusal(parent: string, attached: NewRegistration): ProjectCreationRefusal | null {
    if (attached.id === parent || this.idTaken(attached.id)) return "registration_exists";
    const status = (this.database.prepare("SELECT status FROM knowledge_projects WHERE id=?").get(parent) as { status: unknown } | undefined)?.status;
    if (status === undefined) return "project_not_found";
    if (status === "archived") return "project_archived";
    if (status !== "active") throw new Error("Malformed stored project status.");
    if (this.bounded("SELECT 1 FROM projects WHERE parent_project_id=?", [parent], PROJECT_CREATION_PARENT_REGISTRATION_LIMIT)
      >= PROJECT_CREATION_PARENT_REGISTRATION_LIMIT) return "project_registration_limit";
    return this.placementRefusal(attached);
  }

  private placementRefusal(attached: NewRegistration): ProjectCreationRefusal | null {
    if (this.clockExhausted()) return "mapping_clock_exhausted";
    if (this.bounded("SELECT 1 FROM projects", [], PROJECT_CREATION_REGISTRATION_LIMIT) >= PROJECT_CREATION_REGISTRATION_LIMIT) return "registration_limit";
    if (this.database.prepare("SELECT 1 FROM projects WHERE repository_path=? LIMIT 1").get(attached.repositoryPath)) return "repository_registered";
    if (this.database.prepare("SELECT 1 FROM projects WHERE port=? LIMIT 1").get(attached.port)) return "port_registered";
    return null;
  }

  /**
   * Whether the mapping clock has issued its last stamp, so the step-51 stamp
   * trigger would refuse the next registration. A missing or malformed clock
   * row throws: it is a fault, not a refusal.
   */
  private clockExhausted(): boolean {
    const rows = this.database.prepare("SELECT value,typeof(value) AS type FROM project_mapping_clock WHERE singleton=1").all() as
      Array<{ value: unknown; type: unknown }>;
    const value = rows.length === 1 && rows[0].type === "integer" ? rows[0].value : undefined;
    if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error("Malformed stored mapping clock.");
    return value === MAPPING_CLOCK_LIMIT;
  }

  /** Whether a project, registration or remote identity holds the ID. */
  private idTaken(value: string): boolean {
    return this.database.prepare(`SELECT 1 FROM knowledge_projects WHERE id=? UNION ALL SELECT 1 FROM projects WHERE id=?
      UNION ALL SELECT 1 FROM remote_project_identities WHERE id=? LIMIT 1`).get(value, value, value) !== undefined;
  }

  /** The rows of a fixed statement, counted up to `limit`: a bounded read. */
  private bounded(source: string, parameters: unknown[], limit: number): number {
    return safeCount((this.database.prepare(`SELECT count(*) AS n FROM (${source} LIMIT ?)`).get(...parameters, limit) as { n: unknown }).n);
  }

  /**
   * Inserts the registration with its parent, its selected worktree and its
   * final launch settings, then checks that the clock stamped it: parent as
   * given, incarnation and mapping version equal to the clock's current
   * value. A failed check throws, which rolls back the transaction.
   */
  private insertRegistration(parent: string, input: NewRegistration, at: string): number {
    this.database.prepare(`INSERT INTO projects(id,name,repository_path,port,launch_preset,executable,args_json,healthcheck_path,startup_timeout_ms,
        selected_worktree_path,created_at,updated_at,godot_web_json,parent_project_id)
      VALUES(?,?,?,?,?,?,?,'/',45000,?,?,?,?,?)`)
      .run(input.id, input.name, input.repositoryPath, input.port, input.launchPreset, input.executable, JSON.stringify(input.args),
        input.selectedWorktreePath, at, at, input.godotWeb === null ? null : JSON.stringify(input.godotWeb), parent);
    const row = this.database.prepare(`SELECT parent_project_id AS parent,incarnation,mapping_version AS version,
        (SELECT value FROM project_mapping_clock WHERE singleton=1) AS clock FROM projects WHERE id=?`).get(input.id) as
      { parent: unknown; incarnation: unknown; version: unknown; clock: unknown } | undefined;
    if (!row || row.parent !== parent || !Number.isSafeInteger(row.version) || (row.version as number) < 1
      || row.incarnation !== row.version || row.clock !== row.version) throw new Error("Registration mapping stamp failed.");
    return row.version as number;
  }

  /** One controller audit row: IDs, path, port and preset; never launch arguments, environment or any secret. */
  private audit(eventType: string, actor: string, at: string, details: Record<string, unknown>): void {
    this.database.prepare("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES(?,?,?,?)")
      .run(eventType, actor, JSON.stringify(details), at);
  }
}

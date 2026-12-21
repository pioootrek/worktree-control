import { randomUUID } from "node:crypto";
import { admissionOf, databaseAdmissionFailure } from "../database-admission";
import { OperationError, type ProjectMutationPorts, type ProjectMutationScope, type ResolvedResources } from "../modules/operations";
import {
  prepareProjectRegistration, RegistrationPreparationError,
  type ConfiguredRegistration, type PreparedRegistration, type RegistrationPreparationOptions, type RegistrationPreparationReason,
} from "../prepare-project-registration";
import type { SqliteStateStore } from "../sqlite-store";
import type { KnowledgeProject } from "../../shared/contracts/knowledge";
import { KNOWLEDGE_PROVENANCE_METHODS, operatorProvenanceConsistent, type KnowledgeProvenanceMethod } from "../../shared/contracts/operator-provenance";
import type {
  ProjectMutationId, ProjectMutationInput, ProjectMutationRequest, ProjectMutationResults, ProjectMutationSummary, ProjectRegistrationInput,
  RegistrationMutationSummary,
} from "../../shared/contracts/project-mutations";

/** The store's new registration row, derived from its creation writer port (no deep import of the SQLite module). */
type NewRegistration = NonNullable<Parameters<ReturnType<SqliteStateStore["projectCreationWriter"]>["preflightCreate"]>[1]>;
type ErrorCategory = ConstructorParameters<typeof OperationError>[0];

/**
 * The ports of the six project and registration mutations (D3-3a; dispositions
 * section 3.2, rows 2.1 and 2.2 of section 5.2) over the store owner's
 * connection. Mounted by `operations-runtime.ts` (D3-3b) with the
 * controller's options; without them the runtime uses
 * `unavailableProjectMutationPorts` below.
 *
 * The operations in `modules/operations` verify the author, the requirement,
 * the resolution and the expected transitions, and call these ports in this
 * order for one fresh attempt, with the same parsed input object throughout:
 *
 * 1. `prepare` (create, attach, move, detach only), outside admission, after
 *    authorization and key reservation. It keeps what it prepared in a
 *    `WeakMap` keyed by that input object and returns the lease; releasing
 *    the lease forgets it and frees any registration hold, calling the
 *    hold's `release` exactly once. When that call throws or returns a
 *    thenable (decision W; a rejection is absorbed), the lease's `release`
 *    throws the fixed `internal`/`registration_release_failed`, without a
 *    cause, after forgetting the preparation, so the runner records the
 *    cleanup as unconfirmed (`finalization_unconfirmed` /
 *    `cleanup_unconfirmed` after the effect began). A repeated release gives
 *    the first answer again without calling the hold. A failed preparation
 *    releases its own hold before refusing and never reports that release:
 *    its refusal stands, as the runner never received a lease.
 *    - `project.create`, `registration.attach`: new IDs from `id` (default
 *      `randomUUID`), then, with a registration, the registration inventory
 *      in one admitted phase (`admissionOf(store).run`; attach also refuses a
 *      missing or archived parent there), then Git discovery, launch
 *      resolution and port selection through `prepareProjectRegistration`
 *      with no admission held.
 *    - `registration.move`, `registration.detach`: the registration's hold
 *      through `acquireRegistration`; `null` is `conflict`/`registration_busy`.
 *      The hold lasts until the lease is released, so it covers the admitted
 *      effect, finalization and the transition confirmation. A hold obtained
 *      after the signal aborted is released here at once.
 * 2. `execute`, synchronous, in the admitted phase: every check, the DTO
 *    read and the store preflight before `scope.commit()`, which is called
 *    exactly once, then one store write. Only the shared typed DTOs leave it.
 *    Move and detach read the registration row as the store maps it after
 *    the transition preflight, so the removal behind a detach cannot fail on
 *    an unreadable row past the commit point. Then, last before the commit
 *    point and under the hold, the `registrationSettled` option (D3-3b), once
 *    and synchronously: `false` is `conflict`/`tests_pending`; a throw, a
 *    thenable or any other answer is `internal`/`registration_settlement_failed`,
 *    never an allowance. A detach keeps the row's repository path in its
 *    preparation for step 3 only; no result, refusal or log carries it.
 * 3. `changed`, after a successful fresh finalize only: for a detach still
 *    under its hold, first the `registrationDetached` option once with the
 *    registration ID and the kept path (the path is forgotten either way),
 *    then one call of the `changed` option per affected parent (both on a
 *    move; `null` for a parentless registration). Total: a throw or a
 *    rejection stays here.
 *
 * Refusals are fixed `OperationError`s without causes; no repository path,
 * Git output or stored text reaches a reason.
 *
 * | Source | Category / reason |
 * | --- | --- |
 * | preparation `invalid_registration`, `repository_unavailable`, `launch_unresolved`, `godot_web_unavailable`, `godot_web_invalid` | `invalid_request` / same |
 * | preparation `repository_registered`, `port_assigned`, `port_unavailable`, `no_available_port` | `conflict` / same |
 * | preparation `registration_cancelled` | `unavailable` / `request_cancelled`, retry |
 * | creation `port_registered` | `conflict` / `port_assigned` |
 * | creation `project_not_found`; transition `registration_not_found`, `project_not_found` | `not_found` / `resource_not_found` |
 * | creation `project_exists`, `registration_exists`, `project_archived`, the three limits, `repository_registered`, `mapping_clock_exhausted` | `conflict` / same |
 * | transition `same_project` | `invalid_request` / `same_project` |
 * | transition `registration_unstamped`, `mapping_version_conflict`, `project_archived`, `project_registration_limit`, `registration_claimed`, `tests_pending`, `vault_present`, `membership_active`, `delegation_active`, `credential_scope_active`, `worker_grant_active`, `remote_work_pending`, `mapping_clock_exhausted` | `conflict` / same |
 * | any other creation or transition refusal or answer | `internal` / `unexpected_refusal` |
 * | archive, restore: another revision | `conflict` / `revision_conflict` |
 * | archive of an archived, restore of an active project | `conflict` / `project_already_archived`, `project_already_active` |
 * | archive, restore at the largest safe revision | `conflict` / `revision_exhausted` |
 * | move: a stored registration name too long for a result | `payload_too_large` / `result_too_large` |
 * | move, detach: a stored registration row the store cannot map (its JSON configuration), an unreadable parent, name or port; detach with `registrationDetached`: no repository path in the row | `internal` / `invalid_stored_registration` |
 * | move, detach: `registrationSettled` answers false | `conflict` / `tests_pending` |
 * | move, detach: `registrationSettled` throws or answers anything but a boolean | `internal` / `registration_settlement_failed` |
 *
 * Construction touches no store method. Throws `TypeError` when
 * `acquireRegistration` or `changed` is not a function, or when
 * `registrationSettled` or `registrationDetached` is given and is not one.
 */
export interface ProjectMutationOptions {
  git: RegistrationPreparationOptions["git"];
  commands: RegistrationPreparationOptions["commands"];
  godotWeb?: RegistrationPreparationOptions["godotWeb"];
  isPortAvailable?: RegistrationPreparationOptions["isPortAvailable"];
  /** New project and registration IDs; `randomUUID` by default. */
  id?: () => string;
  /** The registration's exclusive hold (bootstrap adapts `ProjectLifecycle.tryAcquireRegistration`), or null when busy. */
  acquireRegistration(id: string): Promise<{ release(): void } | null>;
  /** Change notification per affected parent; may throw or return a promise, neither reaches the caller. */
  changed(projectId: string | null, registrationId: string | null, operationId: string): unknown;
  /**
   * Whether the registration's in-memory runtime work outside the store has
   * settled (D3-3b; bootstrap adapts the service's `registrationSettled`).
   * Called synchronously in the admitted phase of a move or detach, under the
   * hold, last before the commit point. Optional only for synthetic fixtures:
   * the operations runtime requires it on configured mutations.
   */
  registrationSettled?(id: string): boolean;
  /**
   * The service's cleanup after a committed detach (D3-3b; bootstrap adapts
   * `registrationDetached`), called once from a successful fresh finalize
   * while the hold is still held. May throw or return a promise; neither
   * reaches the caller. Optional only for synthetic fixtures, as above.
   */
  registrationDetached?(id: string, repositoryPath: string): unknown;
}

/** As the operations contract's ID grammar. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
/** The registration IDs `prepareProjectRegistration` accepts (the Godot Web directory grammar). */
const REGISTRATION_ID = /^[A-Za-z0-9_-]{1,80}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** A lone surrogate: text that does not survive UTF-8 storage. */
const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const ACTOR_LIMIT = 4096;
/** A stored project name: 1 to 120 UTF-16 code units, untrimmed (a project import does not trim). */
const STORED_PROJECT_NAME_MAX_LENGTH = 120;
/** As `STORED_REGISTRATION_NAME_MAX_LENGTH` of the projection: one argument of a Linux command line. */
export const STORED_REGISTRATION_NAME_MAX_LENGTH = 131_072;
/**
 * UTF-8 bytes of `JSON.stringify(name)` for a released stored registration
 * name: leaves more than 32 KiB of the 256 KiB record for every summary key
 * and the bounded resource and transition evidence.
 */
export const STORED_REGISTRATION_NAME_JSON_BYTES = 224 * 1024;

const PREPARED: ReadonlySet<string> = new Set<ProjectMutationId>(["project.create", "registration.attach", "registration.move", "registration.detach"]);
const OPERATIONS: ReadonlySet<string> = new Set<ProjectMutationId>([
  "project.create", "project.archive", "project.restore", "registration.attach", "registration.detach", "registration.move",
]);

const error = (category: ErrorCategory, reason: string) => new OperationError(category, reason);
const internal = (reason: string) => error("internal", reason);
/** A settlement answer that is no boolean: fixed, detail-free, never an allowance. */
const settlementFailed = () => internal("registration_settlement_failed");
const notFound = () => error("not_found", "resource_not_found");
const cancelled = () => new OperationError("unavailable", "request_cancelled", { retry: "retry" });
/** A registration hold whose release threw or answered asynchronously: fixed, detail-free. */
const releaseFailed = () => internal("registration_release_failed");

const PREPARATION_REFUSALS: Readonly<Record<RegistrationPreparationReason, () => OperationError>> = Object.freeze({
  invalid_registration: () => error("invalid_request", "invalid_registration"),
  repository_unavailable: () => error("invalid_request", "repository_unavailable"),
  repository_registered: () => error("conflict", "repository_registered"),
  port_assigned: () => error("conflict", "port_assigned"),
  port_unavailable: () => error("conflict", "port_unavailable"),
  no_available_port: () => error("conflict", "no_available_port"),
  launch_unresolved: () => error("invalid_request", "launch_unresolved"),
  godot_web_unavailable: () => error("invalid_request", "godot_web_unavailable"),
  godot_web_invalid: () => error("invalid_request", "godot_web_invalid"),
  registration_cancelled: cancelled,
});

/** Every creation refusal the writer names; anything else is `internal`. */
const CREATION_REFUSALS: Readonly<Record<string, readonly [ErrorCategory, string]>> = Object.freeze(Object.assign(Object.create(null) as Record<string, readonly [ErrorCategory, string]>, {
  project_exists: ["conflict", "project_exists"],
  registration_exists: ["conflict", "registration_exists"],
  project_not_found: ["not_found", "resource_not_found"],
  project_archived: ["conflict", "project_archived"],
  project_limit: ["conflict", "project_limit"],
  project_registration_limit: ["conflict", "project_registration_limit"],
  registration_limit: ["conflict", "registration_limit"],
  repository_registered: ["conflict", "repository_registered"],
  port_registered: ["conflict", "port_assigned"],
  mapping_clock_exhausted: ["conflict", "mapping_clock_exhausted"],
} as const));

/** A validated registration hold; `release` is true only when the hold's own release returned synchronously and normally. */
type Hold = { release(): boolean };
type Preparation =
  | { kind: "create"; projectId: string; registration: { id: string; prepared: PreparedRegistration } | null }
  | { kind: "attach"; registrationId: string; prepared: PreparedRegistration }
  | { kind: "transition"; registrationId: string };
interface Slot {
  operation: ProjectMutationId;
  value: Preparation | null;
  hold: Hold | null;
  released: boolean;
  executed: boolean;
  /** A move's source parent as `execute` read it before the commit point. */
  priorParent?: string | null;
  /** A detach's repository path, read before the commit point, kept for `registrationDetached` alone. */
  detachedPath?: string;
}
interface Author { principalId: string; authenticationMethod: KnowledgeProvenanceMethod }

const own = (source: unknown, key: string): unknown => {
  if (typeof source !== "object" || source === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
};
/** Never throws: a value whose `then` cannot be read counts as a thenable (decision W). */
const isThenable = (value: unknown): value is PromiseLike<unknown> => {
  try {
    return (typeof value === "object" || typeof value === "function") && value !== null && typeof (value as { then?: unknown }).then === "function";
  } catch { return true; }
};
const absorb = (value: PromiseLike<unknown>) => { try { Promise.resolve(value).catch(() => undefined); } catch { /* best effort */ } };

/**
 * A hold's `release`, read once and called at most once with the hold as
 * receiver. Never throws: it answers whether that call was confirmed, false
 * when it threw or returned a thenable (whose rejection is absorbed). A
 * repeated call answers the first result again without calling the hold.
 */
function holdOf(value: unknown): Hold | null {
  let release: unknown;
  try {
    if (typeof value !== "object" || value === null) return null;
    release = (value as { release?: unknown }).release;
  } catch { return null; }
  if (typeof release !== "function") return null;
  let confirmed: boolean | null = null;
  return {
    release: () => {
      if (confirmed !== null) return confirmed;
      confirmed = false;
      try {
        const returned: unknown = Reflect.apply(release as () => unknown, value, []);
        if (isThenable(returned)) { absorb(returned); return false; }
      } catch { return false; }
      confirmed = true;
      return true;
    },
  };
}

/** A preparation failure as a fixed refusal: no message, cause or path survives. */
function preparationRefusal(failure: unknown): unknown {
  if (failure instanceof OperationError) return failure;
  if (failure instanceof RegistrationPreparationError) {
    const refusal = Object.prototype.hasOwnProperty.call(PREPARATION_REFUSALS, failure.reason) ? PREPARATION_REFUSALS[failure.reason] : undefined;
    return refusal ? refusal() : internal("registration_preparation_failed");
  }
  // A connection-gate refusal keeps its own classification (busy, unavailable) in the runner.
  if (databaseAdmissionFailure(failure)) return failure;
  return internal("registration_preparation_failed");
}

function creationRefusal(code: unknown): void {
  if (code === null) return;
  const mapped = typeof code === "string" ? CREATION_REFUSALS[code] : undefined;
  if (!mapped) throw internal("unexpected_refusal");
  throw error(mapped[0], mapped[1]);
}

/** The other refusals of the transition writer (`registrationTransitionWriter().preflight`), each `conflict` with the same reason. */
const TRANSITION_CONFLICTS: ReadonlySet<string> = new Set([
  "registration_unstamped", "mapping_version_conflict", "project_archived", "project_registration_limit", "registration_claimed", "tests_pending",
  "vault_present", "membership_active", "delegation_active", "credential_scope_active", "worker_grant_active", "remote_work_pending",
  "mapping_clock_exhausted",
]);

function transitionRefusal(code: unknown): void {
  if (code === null) return;
  if (code === "registration_not_found" || code === "project_not_found") throw notFound();
  if (code === "same_project") throw error("invalid_request", "same_project");
  if (typeof code === "string" && TRANSITION_CONFLICTS.has(code)) throw error("conflict", code);
  throw internal("unexpected_refusal");
}

function instantOf(value: unknown): string {
  if (typeof value !== "string" || !INSTANT.test(value)) throw internal("invalid_clock");
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) throw internal("invalid_clock");
  return value;
}

/** Only the author's principal and method, checked as Knowledge provenance and as the writers' actor text. */
function authorOf(value: unknown): Author {
  const principalId = own(value, "principalId"), authenticationMethod = own(value, "authenticationMethod");
  if (typeof principalId !== "string" || principalId.length === 0 || principalId.length > ACTOR_LIMIT || principalId.includes("\0")
    || !(KNOWLEDGE_PROVENANCE_METHODS as readonly unknown[]).includes(authenticationMethod)
    || !operatorProvenanceConsistent(principalId, authenticationMethod)) throw internal("author_unavailable");
  return Object.freeze({ principalId, authenticationMethod: authenticationMethod as KnowledgeProvenanceMethod });
}

/** A stored registration name a result can carry: non-empty, well-formed and bounded in length and JSON size. */
function storedRegistrationName(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || ILL_FORMED.test(value)) throw internal("invalid_stored_registration");
  if (value.length > STORED_REGISTRATION_NAME_MAX_LENGTH || Buffer.byteLength(JSON.stringify(value), "utf8") > STORED_REGISTRATION_NAME_JSON_BYTES) {
    throw error("payload_too_large", "result_too_large");
  }
  return value;
}

function storedPort(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 65535) throw internal("invalid_stored_registration");
  return value as number;
}

function storedParent(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !ID.test(value)) throw internal("invalid_stored_registration");
  return value;
}

function storedProject(value: unknown): KnowledgeProject {
  const id = own(value, "id"), name = own(value, "name"), status = own(value, "status"), revision = own(value, "revision");
  const createdAt = own(value, "createdAt"), updatedAt = own(value, "updatedAt");
  if (typeof id !== "string" || !ID.test(id) || typeof name !== "string" || name.length === 0 || name.length > STORED_PROJECT_NAME_MAX_LENGTH
    || ILL_FORMED.test(name) || (status !== "active" && status !== "archived") || !Number.isSafeInteger(revision) || (revision as number) < 1
    || typeof createdAt !== "string" || typeof updatedAt !== "string") throw internal("invalid_stored_project");
  return { id: id as string, name: name as string, status: status as KnowledgeProject["status"], revision: revision as number, createdAt: createdAt as string, updatedAt: updatedAt as string };
}

/** The registration's parent as recorded at the commit point, `undefined` when unreadable. */
function slotParent(resources: unknown, name: string): string | null | undefined {
  try {
    const parent = own(own(resources, name), "projectId");
    return parent === null || (typeof parent === "string" && ID.test(parent)) ? parent : undefined;
  } catch {
    return undefined;
  }
}

function registrationInput(input: ProjectMutationInput<"registration.attach">): ProjectRegistrationInput {
  const result: ProjectRegistrationInput = { repositoryPath: input.repositoryPath, launchPreset: input.launchPreset };
  if (input.port !== undefined) result.port = input.port;
  if (input.godotWeb !== undefined) result.godotWeb = input.godotWeb;
  return result;
}

function newRegistration(id: string, name: string, prepared: PreparedRegistration): NewRegistration {
  return {
    id, name, repositoryPath: prepared.repositoryPath, selectedWorktreePath: prepared.selectedWorktreePath, port: prepared.port,
    launchPreset: prepared.launchPreset, godotWeb: prepared.godotWeb, executable: prepared.executable, args: [...prepared.args],
  };
}

export function projectMutationPorts(store: SqliteStateStore, options: ProjectMutationOptions): ProjectMutationPorts {
  const { acquireRegistration, changed, registrationSettled, registrationDetached } = options;
  if (typeof acquireRegistration !== "function" || typeof changed !== "function") throw new TypeError("Project mutation ports need acquireRegistration and changed.");
  if ((registrationSettled !== undefined && typeof registrationSettled !== "function")
    || (registrationDetached !== undefined && typeof registrationDetached !== "function")) {
    throw new TypeError("Project mutation ports need registrationSettled and registrationDetached to be functions when given.");
  }
  const generate = options.id ?? randomUUID;
  if (typeof generate !== "function") throw new TypeError("Project mutation ports need an ID generator.");
  const slots = new WeakMap<object, Slot>();
  let principals: ReturnType<SqliteStateStore["knowledgeThreadWriter"]> | null = null;

  const newId = (grammar: RegExp): string => {
    let value: unknown;
    try { value = generate(); } catch { throw internal("invalid_generated_id"); }
    if (typeof value !== "string" || !ID.test(value) || !grammar.test(value)) throw internal("invalid_generated_id");
    return value;
  };

  const preparation = (registrations: readonly ConfiguredRegistration[], signal: AbortSignal | undefined): RegistrationPreparationOptions => {
    const result: { -readonly [K in keyof RegistrationPreparationOptions]: RegistrationPreparationOptions[K] } = { registrations, git: options.git, commands: options.commands };
    if (options.godotWeb !== undefined) result.godotWeb = options.godotWeb;
    if (options.isPortAvailable !== undefined) result.isPortAvailable = options.isPortAvailable;
    if (signal !== undefined) result.signal = signal;
    return result;
  };

  const prepareRegistration = async (input: ProjectRegistrationInput, registrationId: string, parent: string | null, signal: AbortSignal | undefined) => {
    const inventory = await admissionOf(store).run(() => {
      if (parent !== null) {
        // The runner resolved the parent; an archived one would only be refused after the Git work.
        const status = store.projectDirectoryReader().project(parent)?.status;
        if (status === undefined) throw notFound();
        if (status !== "active") throw error("conflict", "project_archived");
      }
      return store.projectCreationWriter().inventory();
    }, signal ? { signal } : undefined);
    return prepareProjectRegistration(input, registrationId, preparation(inventory, signal));
  };

  const prepareSlot = async (request: ProjectMutationRequest, slot: Slot, signal: AbortSignal | undefined): Promise<Preparation> => {
    switch (request.operation) {
      case "project.create": {
        const projectId = newId(ID);
        const registration = request.input.registration;
        if (registration === undefined) return { kind: "create", projectId, registration: null };
        const registrationId = newId(REGISTRATION_ID);
        if (registrationId === projectId) throw internal("invalid_generated_id");
        return { kind: "create", projectId, registration: { id: registrationId, prepared: await prepareRegistration(registration, registrationId, null, signal) } };
      }
      case "registration.attach": {
        const registrationId = newId(REGISTRATION_ID);
        if (registrationId === request.input.projectId) throw internal("invalid_generated_id");
        return { kind: "attach", registrationId, prepared: await prepareRegistration(registrationInput(request.input), registrationId, request.input.projectId, signal) };
      }
      case "registration.move":
      case "registration.detach": {
        const registrationId = request.input.registrationId;
        let answer: unknown;
        try { answer = await acquireRegistration(registrationId); } catch { throw internal("registration_hold_failed"); }
        if (answer === null) throw error("conflict", "registration_busy");
        const hold = holdOf(answer);
        if (!hold) throw internal("registration_hold_failed");
        slot.hold = hold;
        // Cancelled while waiting: the runner stopped waiting, so this hold is released here, before the refusal.
        if (signal?.aborted) throw cancelled();
        return { kind: "transition", registrationId };
      }
      default:
        throw internal("invalid_operation");
    }
  };

  /** The live preparation of `input` for `operation`, consumed once by `execute`. */
  const prepared = <K extends Preparation["kind"]>(input: object, operation: ProjectMutationId, kind: K): Slot & { value: Extract<Preparation, { kind: K }> } => {
    const slot = slots.get(input);
    if (!slot || slot.released || slot.operation !== operation || slot.value?.kind !== kind) throw internal("preparation_missing");
    if (slot.executed) throw internal("preparation_reused");
    slot.executed = true;
    return slot as Slot & { value: Extract<Preparation, { kind: K }> };
  };

  const create = (input: ProjectMutationInput<"project.create">, scope: ProjectMutationScope, now: string, author: Author): ProjectMutationResults["project.create"] => {
    const { projectId, registration } = prepared(input, "project.create", "create").value;
    const project: KnowledgeProject = { id: projectId, name: input.name, status: "active", revision: 1, createdAt: now, updatedAt: now };
    const row = registration === null ? null : newRegistration(registration.id, input.name, registration.prepared);
    const writer = store.projectCreationWriter();
    creationRefusal(writer.preflightCreate(project, row));
    const summary: ProjectMutationSummary = { projectId, name: input.name, status: "active", revision: 1 };
    scope.commit();
    const mappingVersion = writer.create(project, row, author.principalId);
    return {
      project: summary,
      registration: row === null ? null : { registrationId: row.id, projectId, name: row.name, port: row.port, mappingVersion: mappingVersion as number },
    };
  };

  const attach = (input: ProjectMutationInput<"registration.attach">, scope: ProjectMutationScope, now: string, author: Author): ProjectMutationResults["registration.attach"] => {
    const { registrationId, prepared: ready } = prepared(input, "registration.attach", "attach").value;
    const row = newRegistration(registrationId, input.name, ready);
    const writer = store.projectCreationWriter();
    creationRefusal(writer.preflightAttach(input.projectId, row));
    scope.commit();
    const mappingVersion = writer.attach(input.projectId, row, author.principalId, now);
    const registration: RegistrationMutationSummary = { registrationId, projectId: input.projectId, name: row.name, port: row.port, mappingVersion };
    return { registration };
  };

  /**
   * The registration row as `getProject` maps it, stored JSON configuration
   * included, read before the commit point. The detach writer's removal reads
   * the row the same way after it, so a row that does not map is refused
   * here, with nothing written, rather than after the commit point. Fixed and
   * detail-free: the parser's message never leaves.
   */
  const storedRow = (registrationId: string): object => {
    let row: unknown;
    try { row = store.getProject(registrationId); } catch { throw internal("invalid_stored_registration"); }
    if (typeof row !== "object" || row === null) throw notFound();
    return row;
  };

  /** The registration's current parent, read before the commit point. */
  const currentParent = (registrationId: string): string | null => {
    const mapping = store.projectDirectoryReader().registration(registrationId);
    if (!mapping) throw notFound();
    return storedParent(own(mapping, "projectId"));
  };

  /** The registration's current parent, name and port, read before the commit point for the result. */
  const current = (registrationId: string) => {
    const parent = currentParent(registrationId);
    const row = storedRow(registrationId);
    return { parent, name: storedRegistrationName(own(row, "name")), port: storedPort(own(row, "port")) };
  };

  /**
   * The runtime's own settlement of the held registration, last before the
   * commit point: only a synchronous `true` lets the change go on.
   */
  const settled = (registrationId: string): void => {
    if (registrationSettled === undefined) return;
    let answer: unknown;
    try { answer = Reflect.apply(registrationSettled, options, [registrationId]); } catch { throw settlementFailed(); }
    if (isThenable(answer)) { absorb(answer); throw settlementFailed(); }
    if (answer === false) throw error("conflict", "tests_pending");
    if (answer !== true) throw settlementFailed();
  };

  const move = (input: ProjectMutationInput<"registration.move">, scope: ProjectMutationScope, now: string, author: Author): ProjectMutationResults["registration.move"] => {
    const slot = prepared(input, "registration.move", "transition");
    if (slot.value.registrationId !== input.registrationId) throw internal("preparation_missing");
    const writer = store.registrationTransitionWriter();
    transitionRefusal(writer.preflight(input.registrationId, input.expectedMappingVersion, input.destinationProjectId, now));
    const { parent, name, port } = current(input.registrationId);
    settled(input.registrationId);
    slot.priorParent = parent;
    scope.commit();
    const mappingVersion = writer.move(input.registrationId, input.expectedMappingVersion, input.destinationProjectId, author.principalId, now);
    return { registration: { registrationId: input.registrationId, projectId: input.destinationProjectId, name, port, mappingVersion } };
  };

  const detach = (input: ProjectMutationInput<"registration.detach">, scope: ProjectMutationScope, now: string, author: Author): ProjectMutationResults["registration.detach"] => {
    const slot = prepared(input, "registration.detach", "transition");
    if (slot.value.registrationId !== input.registrationId) throw internal("preparation_missing");
    const writer = store.registrationTransitionWriter();
    transitionRefusal(writer.preflight(input.registrationId, input.expectedMappingVersion, null, now));
    const parent = currentParent(input.registrationId);
    // The removal's own read of the row, done first. No name is checked: a detach result carries none.
    const row = storedRow(input.registrationId);
    let path: unknown;
    if (registrationDetached !== undefined) {
      try { path = own(row, "repositoryPath"); } catch { path = undefined; }
      if (typeof path !== "string" || path.length === 0) throw internal("invalid_stored_registration");
    }
    settled(input.registrationId);
    if (typeof path === "string") slot.detachedPath = path;
    scope.commit();
    writer.detach(input.registrationId, input.expectedMappingVersion, author.principalId, now);
    return { registrationId: input.registrationId, projectId: parent, detached: true };
  };

  const setStatus = (input: ProjectMutationInput<"project.archive">, status: KnowledgeProject["status"], scope: ProjectMutationScope, now: string,
    author: Author): { project: ProjectMutationSummary } => {
    const found = store.getKnowledgeProject(input.projectId);
    if (!found) throw notFound();
    const stored = storedProject(found);
    if (stored.id !== input.projectId) throw internal("invalid_stored_project");
    if (stored.revision !== input.expectedRevision) throw error("conflict", "revision_conflict");
    if (stored.status === status) throw error("conflict", status === "archived" ? "project_already_archived" : "project_already_active");
    if (stored.revision >= Number.MAX_SAFE_INTEGER) throw error("conflict", "revision_exhausted");
    const revision = stored.revision + 1;
    const updated: KnowledgeProject = { ...stored, status, revision, updatedAt: now };
    const context = Object.freeze({
      via: "operations" as const, projectId: stored.id,
      actor: Object.freeze({ principalId: author.principalId, authenticationMethod: author.authenticationMethod }),
    });
    const project: ProjectMutationSummary = { projectId: stored.id, name: stored.name, status, revision };
    scope.commit();
    store.updateKnowledgeProject(updated, input.expectedRevision, context);
    return { project };
  };

  const notify = (projectId: string | null, registrationId: string | null, operationId: string): void => {
    try {
      const returned: unknown = Reflect.apply(changed, options, [projectId, registrationId, operationId]);
      if (isThenable(returned)) absorb(returned);
    } catch { /* A missed refresh never changes the outcome. */ }
  };

  /**
   * The service's cleanup of a committed detach, once, only while the
   * attempt's hold is held. The kept path is forgotten before the call and
   * never leaves except as its argument.
   */
  const detached = (input: unknown): void => {
    const slot = typeof input === "object" && input !== null ? slots.get(input) : undefined;
    if (!slot) return;
    const path = slot.detachedPath;
    slot.detachedPath = undefined;
    if (registrationDetached === undefined || typeof path !== "string" || slot.operation !== "registration.detach" || !slot.executed
      || slot.released || slot.hold === null || slot.value?.kind !== "transition") return;
    try {
      const returned: unknown = Reflect.apply(registrationDetached, options, [slot.value.registrationId, path]);
      if (isThenable(returned)) absorb(returned);
    } catch { /* A failed cleanup never changes the durable outcome. */ }
  };

  return Object.freeze({
    principal(id: string): unknown {
      principals ??= store.knowledgeThreadWriter();
      return principals.principal(id);
    },

    async prepare(request: ProjectMutationRequest, signal: AbortSignal | undefined): Promise<{ release(): void }> {
      const operation: unknown = request?.operation, input: unknown = request?.input;
      if (typeof operation !== "string" || !PREPARED.has(operation) || typeof input !== "object" || input === null) throw internal("invalid_operation");
      if (slots.has(input)) throw internal("preparation_reused");
      if (signal?.aborted) throw cancelled();
      const slot: Slot = { operation: operation as ProjectMutationId, value: null, hold: null, released: false, executed: false };
      slots.set(input, slot);
      /** Whether the one release of this slot's hold was confirmed; null until released. */
      let confirmed: boolean | null = null;
      /** Forgets the preparation, then releases the hold once; never throws. */
      const forget = (): boolean => {
        if (confirmed !== null) return confirmed;
        slot.released = true;
        if (slots.get(input) === slot) slots.delete(input);
        slot.value = null;
        slot.detachedPath = undefined;
        const hold = slot.hold;
        slot.hold = null;
        // A failure is latched before the call, so a release that throws past `holdOf` still counts as failed.
        confirmed = false;
        let done = true;
        try { if (hold) done = hold.release() === true; } catch { done = false; }
        confirmed = done;
        return done;
      };
      try {
        slot.value = await prepareSlot(request, slot, signal);
      } catch (failure) {
        // Before the runner holds a lease: the release is not reported and the preparation's refusal stands.
        forget();
        throw preparationRefusal(failure);
      }
      /** The runner's lease: a release the hold did not confirm is a fixed refusal, on every call. */
      const release = (): void => { if (!forget()) throw releaseFailed(); };
      return Object.freeze({ release });
    },

    execute(request: ProjectMutationRequest, scope: ProjectMutationScope): ProjectMutationResults[ProjectMutationId] {
      if (typeof request?.operation !== "string" || !OPERATIONS.has(request.operation) || typeof request.input !== "object" || request.input === null) {
        throw internal("invalid_operation");
      }
      const now = instantOf(own(scope, "now"));
      const author = authorOf(own(scope, "author"));
      switch (request.operation) {
        case "project.create": return create(request.input, scope, now, author);
        case "project.archive": return setStatus(request.input, "archived", scope, now, author);
        case "project.restore": return setStatus(request.input, "active", scope, now, author);
        case "registration.attach": return attach(request.input, scope, now, author);
        case "registration.move": return move(request.input, scope, now, author);
        case "registration.detach": return detach(request.input, scope, now, author);
        default: throw internal("invalid_operation");
      }
    },

    changed(request: ProjectMutationRequest, result: ProjectMutationResults[ProjectMutationId], resources: ResolvedResources): void {
      try {
        const operation = request.operation;
        const targets: Array<readonly [string | null, string | null]> = [];
        switch (operation) {
          case "project.create": {
            const value = result as ProjectMutationResults["project.create"];
            targets.push([value.project.projectId, value.registration?.registrationId ?? null]);
            break;
          }
          case "project.archive":
          case "project.restore":
            targets.push([(result as ProjectMutationResults["project.archive"]).project.projectId, null]);
            break;
          case "registration.attach": {
            const { registration } = result as ProjectMutationResults["registration.attach"];
            targets.push([registration.projectId, registration.registrationId]);
            break;
          }
          case "registration.move": {
            const { registration } = result as ProjectMutationResults["registration.move"];
            let source = slotParent(resources, "source");
            if (source === undefined) source = slots.get(request.input)?.priorParent;
            if (source !== undefined && source !== registration.projectId) targets.push([source, registration.registrationId]);
            targets.push([registration.projectId, registration.registrationId]);
            break;
          }
          case "registration.detach": {
            detached(request.input);
            const value = result as ProjectMutationResults["registration.detach"];
            targets.push([value.projectId, value.registrationId]);
            break;
          }
          default:
            return;
        }
        for (const [projectId, registrationId] of targets) notify(projectId, registrationId, operation);
      } catch { /* Total: a malformed result notifies nothing more. */ }
    },
  } satisfies ProjectMutationPorts);
}

/** The fixed answer of every project mutation on a runtime without project mutation options. */
const mutationsUnavailable = () => error("unavailable", "project_mutations_unavailable");

/**
 * The ports of a runtime composed without project mutation options (D3-3b):
 * tests and offline callers that are no project client. The six definitions
 * stay registered over them and fail closed with the fixed
 * `unavailable`/`project_mutations_unavailable`, before the commit point and
 * with no effect: `prepare` refuses before any Git, port, hold or admission
 * work, and `execute` (archive and restore, which prepare nothing) refuses
 * before `scope.commit()`. `principal` reads the store's thread writer lazily,
 * as the configured ports do, so the author check keeps its own answers;
 * `changed` is never reached and does nothing. Construction touches no store
 * method.
 */
export function unavailableProjectMutationPorts(store: SqliteStateStore): ProjectMutationPorts {
  let principals: ReturnType<SqliteStateStore["knowledgeThreadWriter"]> | null = null;
  return Object.freeze({
    principal(id: string): unknown {
      principals ??= store.knowledgeThreadWriter();
      return principals.principal(id);
    },
    async prepare(): Promise<{ release(): void }> { throw mutationsUnavailable(); },
    execute(): never { throw mutationsUnavailable(); },
    changed(): void { /* Nothing was written. */ },
  } satisfies ProjectMutationPorts);
}

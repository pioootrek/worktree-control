import type { LaunchPreset } from "@/shared/contracts";
import {
  PROJECT_NAME_MAX_LENGTH, REGISTRATION_NAME_MAX_LENGTH, REGISTRATION_PORT_MAX, REGISTRATION_PORT_MIN, REPOSITORY_PATH_MAX_LENGTH,
} from "@/shared/contracts/project-mutations";
import type { TranslationKey } from "@/i18n/messages";
import { projectId as parseProjectId, registrationId as parseRegistrationId } from "@/shared/contracts/operations";
import {
  ProjectReadError,
  type ProjectId, type ProjectListItem, type ProjectMutationId, type ProjectStatusResult, type RegistrationId, type RegistrationSummary,
  type SessionDescription,
} from "@/features/projects/project-reads-client";

/**
 * The pure part of the project management dialog: authority hints, form
 * validation, the inputs it sends, the observed state a confirmation is
 * bound to, and what a failed mutation means to the dialog. Nothing here
 * reads, sends or stores anything.
 *
 * Hints come from `session.describe` and are never an authorization
 * decision: the controller decides each mutation. A project beyond the
 * description's truncated prefix is `unknown`, which still lets the user
 * try. A parentless registration is manageable only with full authority.
 *
 * A confirmation (archive, restore, move, detach) is bound to the state the
 * user reviewed (`observed`). `reconcileView` compares it with every fresh
 * read; a difference marks the view `changed` and the confirmation stays
 * blocked until the user takes the current state as a new decision. The
 * input sent is always built from `observed`, never from a later read.
 */

export type Hint = "allowed" | "denied" | "unknown";

/** Everything the dialog has read, in one generation. */
export interface ManagementSnapshot {
  description: SessionDescription;
  items: ProjectListItem[];
  /** The project whose registrations were read in this generation, if any. */
  detailFor: ProjectId | null;
  /** Every registration of `detailFor`, compact; null when none was read or its read failed. */
  detail: ProjectStatusResult | null;
  /** Why the read of `detailFor` failed; null when it succeeded or none was made. */
  detailFailure: ReadFailure | null;
}

export function createHint(description: SessionDescription): Hint {
  return description.fullAuthority || description.installationPermissions.includes("projects:create") ? "allowed" : "denied";
}

/** `project:manage` on `projectId`, or full authority for a parentless registration (`null`). */
export function manageHint(description: SessionDescription, projectId: string | null): Hint {
  if (description.fullAuthority) return "allowed";
  if (projectId === null) return "denied";
  const entry = description.projects.find(project => project.projectId === projectId);
  if (entry) return entry.permissions.includes("project:manage") ? "allowed" : "denied";
  return description.projectsTruncated ? "unknown" : "denied";
}

/** Every hint must allow; one denial denies, otherwise one unknown leaves it unknown. */
export function combineHints(...hints: Hint[]): Hint {
  if (hints.includes("denied")) return "denied";
  return hints.includes("unknown") ? "unknown" : "allowed";
}

// Forms -----------------------------------------------------------------------

export interface RegistrationDraft {
  repositoryPath: string;
  /** Empty: the controller selects a port from 3000 through 3999. */
  port: string;
  launchPreset: LaunchPreset;
}
export const EMPTY_REGISTRATION: RegistrationDraft = Object.freeze({ repositoryPath: "", port: "", launchPreset: "auto" });

export type FieldError =
  | "nameRequired" | "nameTooLong" | "pathRequired" | "pathAbsolute" | "pathTooLong" | "pathControl" | "portInvalid";
export type FormField = "name" | "repositoryPath" | "port";
export type FieldErrors = Partial<Record<FormField, FieldError>>;

export const FIELD_ERROR_KEYS: Readonly<Record<FieldError, TranslationKey>> = Object.freeze({
  nameRequired: "projectManage.field.nameRequired",
  nameTooLong: "projectManage.field.nameTooLong",
  pathRequired: "projectManage.field.pathRequired",
  pathAbsolute: "projectManage.field.pathAbsolute",
  pathTooLong: "projectManage.field.pathTooLong",
  pathControl: "projectManage.field.pathControl",
  portInvalid: "projectManage.field.portInvalid",
});

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const DIGITS = /^\d{1,5}$/;

function nameError(name: string, maximum: number): FieldError | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return "nameRequired";
  return trimmed.length > maximum ? "nameTooLong" : null;
}

/** The exact path, never trimmed: the contract compares it as sent. */
function pathError(path: string): FieldError | null {
  if (path.length === 0) return "pathRequired";
  if (path.length > REPOSITORY_PATH_MAX_LENGTH) return "pathTooLong";
  if (!path.startsWith("/")) return "pathAbsolute";
  return CONTROL.test(path) ? "pathControl" : null;
}

/** `undefined` for an empty field, the port when valid, otherwise null. */
export function parsePort(value: string): number | undefined | null {
  const text = value.trim();
  if (text === "") return undefined;
  if (!DIGITS.test(text)) return null;
  const port = Number(text);
  return port >= REGISTRATION_PORT_MIN && port <= REGISTRATION_PORT_MAX ? port : null;
}

interface RegistrationFields { repositoryPath: string; launchPreset: LaunchPreset; port?: number }

function registrationFields(draft: RegistrationDraft, errors: FieldErrors): RegistrationFields | null {
  const path = pathError(draft.repositoryPath);
  if (path) errors.repositoryPath = path;
  const port = parsePort(draft.port);
  if (port === null) errors.port = "portInvalid";
  if (path || port === null) return null;
  // A Godot Web preset without its own settings uses the controller's default export configuration.
  return { repositoryPath: draft.repositoryPath, launchPreset: draft.launchPreset, ...(port === undefined ? {} : { port }) };
}

export type Validated<T> = { ok: true; input: T } | { ok: false; errors: FieldErrors };

export interface CreateInput { name: string; registration?: RegistrationFields }
export interface AttachInput extends RegistrationFields { projectId: string; name: string }

/** `project.create`, bare or with its first registration, which takes the project's name and the stricter bound. */
export function validateCreate(name: string, draft: RegistrationDraft | null): Validated<CreateInput> {
  const errors: FieldErrors = {};
  const nameFault = nameError(name, draft === null ? PROJECT_NAME_MAX_LENGTH : REGISTRATION_NAME_MAX_LENGTH);
  if (nameFault) errors.name = nameFault;
  const registration = draft === null ? undefined : registrationFields(draft, errors);
  if (Object.keys(errors).length > 0 || registration === null) return { ok: false, errors };
  return { ok: true, input: { name: name.trim(), ...(registration === undefined ? {} : { registration }) } };
}

export function validateAttach(projectId: string, name: string, draft: RegistrationDraft): Validated<AttachInput> {
  const errors: FieldErrors = {};
  const nameFault = nameError(name, REGISTRATION_NAME_MAX_LENGTH);
  if (nameFault) errors.name = nameFault;
  const registration = registrationFields(draft, errors);
  if (Object.keys(errors).length > 0 || registration === null) return { ok: false, errors };
  return { ok: true, input: { projectId, name: name.trim(), ...registration } };
}

// Observed state and views ------------------------------------------------------

export interface ObservedProject { projectId: ProjectId; name: string; status: "active" | "archived"; revision: number }
export interface ObservedRegistration {
  registrationId: RegistrationId;
  /** The parent the read showed; null for a parentless registration. */
  projectId: ProjectId | null;
  /** The parent's name, or null without one. */
  projectName: string | null;
  name: string;
  port: number;
  phase: RegistrationSummary["phase"];
  claim: RegistrationSummary["claim"];
  mappingVersion: number | null;
}

/** Fields of a confirmation bound to what the user reviewed. */
interface Confirmation<T> {
  /** What the user reviewed; null until a read showed the target. */
  observed: T | null;
  /** A later read differs from `observed`. */
  changed: boolean;
  /** A later read no longer shows the target. */
  gone: boolean;
}

export type View =
  | { kind: "list" }
  | { kind: "create" }
  | { kind: "project"; projectId: ProjectId }
  | { kind: "attach"; projectId: ProjectId }
  | ({ kind: "archive" | "restore"; projectId: ProjectId } & Confirmation<ObservedProject>)
  | ({ kind: "detach"; registrationId: RegistrationId; projectId: ProjectId | null } & Confirmation<ObservedRegistration>)
  | ({ kind: "move"; registrationId: RegistrationId; projectId: ProjectId | null; destinationId: ProjectId | null } & Confirmation<ObservedRegistration>)
  /** A registration named without its parent: resolved against the list once it is read. */
  | { kind: "resolve"; registrationId: RegistrationId; action: "manage" | "detach" };

export type ConfirmView = Extract<View, { kind: "archive" | "restore" | "detach" | "move" }>;

/** Archive or restore: a confirmation bound to a project revision. */
export type ProjectConfirmView = Extract<ConfirmView, { kind: "archive" | "restore" }>;
/** Move or detach: a confirmation bound to a registration's mapping version. */
export type RegistrationConfirmView = Extract<ConfirmView, { kind: "detach" | "move" }>;

export function isProjectConfirmation(view: ConfirmView): view is ProjectConfirmView {
  return view.kind === "archive" || view.kind === "restore";
}

export function isConfirmView(view: View): view is ConfirmView {
  return view.kind === "archive" || view.kind === "restore" || view.kind === "detach" || view.kind === "move";
}

/** The project whose registrations a view needs read, if any. */
export function detailTarget(view: View): ProjectId | null {
  return "projectId" in view ? view.projectId : null;
}

/** The project the snapshot shows, from its full read when it is that project's, otherwise from the list. */
export function observeProject(snapshot: ManagementSnapshot, projectId: string): ObservedProject | null {
  const detail = snapshot.detail;
  if (detail === null || detail.projectId !== projectId) return null;
  return { projectId: detail.projectId, name: detail.name, status: detail.status, revision: detail.revision };
}

/**
 * The registration as the snapshot shows it: under its parent's full read
 * when `projectId` names the read project, as a parentless list item when
 * `projectId` is null. Nothing else counts: a list entry of a project is
 * capped at 16 and carries no revision of the read the user reviewed.
 */
export function observeRegistration(snapshot: ManagementSnapshot, registrationId: string, projectId: string | null): ObservedRegistration | null {
  if (projectId === null) {
    for (const item of snapshot.items) {
      if (item.projectId !== null) continue;
      const entry = item.registrations.find(registration => registration.registrationId === registrationId);
      if (entry) return observed(entry, null, null);
    }
    return null;
  }
  const detail = snapshot.detail;
  if (detail === null || detail.projectId !== projectId) return null;
  const entry = detail.registrations.find(registration => registration.registrationId === registrationId);
  return entry ? observed(entry, detail.projectId, detail.name) : null;
}

function observed(entry: RegistrationSummary, projectId: ProjectId | null, projectName: string | null): ObservedRegistration {
  return {
    registrationId: entry.registrationId, projectId, projectName, name: entry.name, port: entry.port, phase: entry.phase,
    claim: entry.claim, mappingVersion: entry.mappingVersion,
  };
}

export function sameProject(a: ObservedProject, b: ObservedProject): boolean {
  return a.projectId === b.projectId && a.name === b.name && a.status === b.status && a.revision === b.revision;
}

/** The mapping and what the user was shown about the server. */
export function sameRegistration(a: ObservedRegistration, b: ObservedRegistration): boolean {
  return a.registrationId === b.registrationId && a.projectId === b.projectId && a.mappingVersion === b.mappingVersion
    && a.name === b.name && a.projectName === b.projectName && a.phase === b.phase && a.claim === b.claim && a.port === b.port;
}

/**
 * Where a registration named without its parent is: the parent from the
 * list (up to 16 entries per project) or a parentless item. `undefined`
 * when the list does not show it.
 */
export function locateRegistration(items: readonly ProjectListItem[], registrationId: string): ProjectId | null | undefined {
  for (const item of items) {
    if (item.registrations.some(registration => registration.registrationId === registrationId)) return item.projectId;
  }
  return undefined;
}

/**
 * The view after a fresh read. Only a successful read of the confirmation's
 * own project (or the list, for a parentless registration) counts; after a
 * failed one the view stays as it was. A confirmation without an
 * observation takes the first one that shows its target; one with an
 * observation is marked `changed` when the read differs, and keeps its
 * observation. A read that does not show the target marks it `gone`. A move
 * whose destination is no longer a valid active project loses it.
 */
export function reconcileView(view: View, snapshot: ManagementSnapshot): View {
  switch (view.kind) {
    case "archive": case "restore": {
      if (snapshot.detailFor !== view.projectId || snapshot.detailFailure !== null) return view;
      const current = observeProject(snapshot, view.projectId);
      return settle(view, current, sameProject);
    }
    case "detach": {
      if (view.projectId !== null && (snapshot.detailFor !== view.projectId || snapshot.detailFailure !== null)) return view;
      return settle(view, observeRegistration(snapshot, view.registrationId, view.projectId), sameRegistration);
    }
    case "move": {
      if (view.projectId !== null && (snapshot.detailFor !== view.projectId || snapshot.detailFailure !== null)) return view;
      const next = settle(view, observeRegistration(snapshot, view.registrationId, view.projectId), sameRegistration);
      const destination = next.destinationId;
      const valid = destination !== null && moveDestinations(snapshot.items, view.projectId).some(item => item.projectId === destination);
      return valid || destination === null ? next : { ...next, destinationId: null };
    }
    default:
      return view;
  }
}

function settle<T, V extends Confirmation<T>>(view: V, current: T | null, same: (a: T, b: T) => boolean): V {
  if (current === null) return view.gone ? view : { ...view, gone: true };
  if (view.observed === null) return { ...view, observed: current, changed: false, gone: false };
  const changed = !same(view.observed, current);
  return changed === view.changed && !view.gone ? view : { ...view, changed, gone: false };
}

/** The user takes the current state as a new decision; null when the snapshot no longer shows the target. */
export function reviewAgain(view: ConfirmView, snapshot: ManagementSnapshot): ConfirmView | null {
  if (isProjectConfirmation(view)) {
    const current = observeProject(snapshot, view.projectId);
    return current ? { ...view, observed: current, changed: false, gone: false } : null;
  }
  const registration: RegistrationConfirmView = view;
  const current = observeRegistration(snapshot, registration.registrationId, registration.projectId);
  return current ? { ...registration, observed: current, changed: false, gone: false } : null;
}

/** Active projects other than the source, in list order. */
export function moveDestinations(items: readonly ProjectListItem[], source: string | null): (ProjectListItem & { projectId: ProjectId })[] {
  return items.filter((item): item is ProjectListItem & { projectId: ProjectId } =>
    item.projectId !== null && item.projectId !== source && item.status === "active");
}

/** What prevents confirming now, in display order; empty when the confirmation may be sent. */
export type Blocker = "unread" | "gone" | "changed" | "unstamped" | "alreadyArchived" | "alreadyActive" | "noDestination" | "denied";

export function confirmBlockers(view: ConfirmView, hint: Hint): Blocker[] {
  const blockers: Blocker[] = [];
  if (view.observed === null) return view.gone ? ["gone"] : ["unread"];
  if (view.gone) blockers.push("gone");
  if (view.changed) blockers.push("changed");
  if (view.kind === "archive" && view.observed.status === "archived") blockers.push("alreadyArchived");
  if (view.kind === "restore" && view.observed.status === "active") blockers.push("alreadyActive");
  if ((view.kind === "detach" || view.kind === "move") && view.observed.mappingVersion === null) blockers.push("unstamped");
  if (view.kind === "move" && view.destinationId === null) blockers.push("noDestination");
  if (hint === "denied") blockers.push("denied");
  return blockers;
}

export const BLOCKER_KEYS: Readonly<Record<Blocker, TranslationKey>> = Object.freeze({
  unread: "projectManage.blocker.unread",
  gone: "projectManage.blocker.gone",
  changed: "projectManage.blocker.changed",
  unstamped: "projectManage.blocker.unstamped",
  alreadyArchived: "projectManage.blocker.alreadyArchived",
  alreadyActive: "projectManage.blocker.alreadyActive",
  noDestination: "projectManage.blocker.noDestination",
  denied: "projectManage.blocker.denied",
});

/** The mutation a ready confirmation sends, built from the observation only. */
export type ConfirmRequest =
  | { operation: "project.archive" | "project.restore"; input: { projectId: string; expectedRevision: number } }
  | { operation: "registration.detach"; input: { registrationId: string; expectedMappingVersion: number } }
  | { operation: "registration.move"; input: { registrationId: string; expectedMappingVersion: number; destinationProjectId: string } };

export function confirmRequest(view: ConfirmView, hint: Hint): ConfirmRequest | null {
  if (confirmBlockers(view, hint).length > 0 || view.observed === null) return null;
  switch (view.kind) {
    case "archive": case "restore":
      return {
        operation: view.kind === "archive" ? "project.archive" : "project.restore",
        input: { projectId: view.observed.projectId, expectedRevision: view.observed.revision },
      };
    case "detach": {
      const version = view.observed.mappingVersion;
      return version === null ? null
        : { operation: "registration.detach", input: { registrationId: view.observed.registrationId, expectedMappingVersion: version } };
    }
    case "move": {
      const version = view.observed.mappingVersion;
      if (version === null || view.destinationId === null) return null;
      return {
        operation: "registration.move",
        input: { registrationId: view.observed.registrationId, expectedMappingVersion: version, destinationProjectId: view.destinationId },
      };
    }
  }
}

/** Warnings about the registration's server shown before a move or detach. */
export function registrationWarnings(registration: ObservedRegistration): ("running" | "claimed")[] {
  const warnings: ("running" | "claimed")[] = [];
  if (registration.phase !== "stopped" && registration.phase !== "failed") warnings.push("running");
  if (registration.claim !== "none") warnings.push("claimed");
  return warnings;
}

function validProject(value: string | undefined): ProjectId | null {
  if (value === undefined) return null;
  try { return parseProjectId(value); } catch { return null; }
}
function validRegistration(value: string | undefined): RegistrationId | null {
  if (value === undefined) return null;
  try { return parseRegistrationId(value); } catch { return null; }
}

/** Where the dialog opens; an ID outside the contract grammar is ignored. */
export function initialView(action: "create" | "manage" | "detach" | undefined, project?: string, registration?: string): View {
  const projectId = validProject(project);
  const registrationId = validRegistration(registration);
  if (action === "create") return { kind: "create" };
  if (action === "detach" && registrationId !== null) {
    return projectId === null
      ? { kind: "resolve", registrationId, action: "detach" }
      : { kind: "detach", registrationId, projectId, observed: null, changed: false, gone: false };
  }
  if (projectId !== null) return { kind: "project", projectId };
  if (registrationId !== null) return { kind: "resolve", registrationId, action: "manage" };
  return { kind: "list" };
}

// Idempotency keys --------------------------------------------------------------

/** 24 random bytes in hex: `randomUUID` is unavailable on a plain HTTP dashboard. */
export function randomKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, "0")).join("");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter(key => record[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * One idempotency key per intent: the operation with exactly the same input.
 * Any change of input is another intent with a fresh key.
 *
 * A failure that leaves the intent's effect open (`keepKey`: an unknown
 * outcome, a request still in progress, a change saved before a refusal)
 * holds its key. From then on every failed attempt of that exact intent
 * keeps the key, whatever it reports (a busy controller, a conflict), and is
 * reported as `unknown` when it would otherwise say that nothing changed: the
 * earlier attempt is still unconfirmed, and only the same key lets the
 * controller recognize it instead of applying it again. The key is dropped
 * only when an attempt succeeds, or with the dialog session (`clear`, or the
 * session's end). A definitive failure of an intent whose key is not held
 * drops the key, so the user's next decision is a new attempt.
 */
export class IntentKeys {
  readonly #keys = new Map<string, { key: string; held: boolean }>();
  readonly #generate: () => string;
  constructor(generate: () => string = randomKey) { this.#generate = generate; }
  keyFor(operation: ProjectMutationId, input: object): string {
    const intent = intentOf(operation, input);
    let entry = this.#keys.get(intent);
    if (entry === undefined) {
      entry = { key: this.#generate(), held: false };
      this.#keys.set(intent, entry);
    }
    return entry.key;
  }
  /** Whether the intent's key outlives any failure: an earlier attempt's effect is still open. */
  held(operation: ProjectMutationId, input: object): boolean {
    return this.#keys.get(intentOf(operation, input))?.held ?? false;
  }
  /**
   * A failed attempt of the intent: holds the key when the failure leaves the effect open, keeps a held key
   * whatever the failure, otherwise forgets it. Returns the failure as the dialog reports it.
   */
  failed(operation: ProjectMutationId, input: object, failure: MutationFailure): MutationFailure {
    const intent = intentOf(operation, input);
    const entry = this.#keys.get(intent);
    if (entry === undefined) return failure;
    if (!entry.held && !failure.keepKey) {
      this.#keys.delete(intent);
      return failure;
    }
    entry.held = true;
    if (failure.keepKey) return failure;
    return UNCONFIRMED_AGAIN.has(failure.kind) ? { ...failure, kind: "unknown", keepKey: true, refresh: true } : { ...failure, keepKey: true, refresh: true };
  }
  /** The attempt succeeded: the next decision of the same input is a new intent. */
  forget(operation: ProjectMutationId, input: object): void {
    this.#keys.delete(intentOf(operation, input));
  }
  clear(): void { this.#keys.clear(); }
}

const intentOf = (operation: ProjectMutationId, input: object) => `${operation} ${canonical(input)}`;

/** Failures that would tell the user nothing changed, which a held intent cannot claim of its earlier attempt. */
const UNCONFIRMED_AGAIN: ReadonlySet<FailureKind> = new Set(["retryable", "failed", "conflict"]);

// Failures ----------------------------------------------------------------------

/**
 * What a failure means to the dialog:
 * - `session`: the login is gone (401), whatever the effect;
 * - `committed`: refused after the change was saved; the key is kept;
 * - `unknown`: the outcome cannot be told, or an attempt under the same key is
 *   still in progress (`request_in_progress`); the key is kept; refresh before
 *   deciding again;
 * - `conflict`: the state differs from the request; refresh, decide again;
 * - `access`: the target is not visible or not manageable (403, 404);
 * - `freshLogin`: the controller wants a recent sign-in;
 * - `invalid`: the controller refused the input;
 * - `retryable`: nothing changed; a later attempt may succeed;
 * - `failed`: nothing changed, for another reason.
 */
export type FailureKind = "session" | "committed" | "unknown" | "conflict" | "access" | "freshLogin" | "invalid" | "retryable" | "failed";

export interface MutationFailure {
  kind: FailureKind;
  /** The released or client reason, a fixed machine-readable code; null when none can be told. */
  reason: string | null;
  /**
   * Keep the intent's key: the request may have reached the controller with an effect it could not report, or
   * its effect was saved. An identical retry must present the same key, so it is recognized, never applied twice.
   */
  keepKey: boolean;
  /** Read the current state again before anything else is decided. */
  refresh: boolean;
}

const REASON = /^[a-z][a-z0-9_]{0,63}$/;
/** Refusals under a key whose earlier attempt may still take or have taken effect, whatever category they carry. */
const UNCERTAIN_REASONS: ReadonlySet<string> = new Set(["request_in_progress", "previous_attempt_outcome_unknown"]);

export function classifyMutationFailure(error: unknown): MutationFailure {
  if (!(error instanceof ProjectReadError)) return { kind: "unknown", reason: null, keepKey: true, refresh: true };
  const reason = REASON.test(error.reason) ? error.reason : null;
  if (error.status === 401) return { kind: "session", reason, keepKey: true, refresh: false };
  if (error.effect === "committed" || error.effect === "cleanup_unconfirmed") return { kind: "committed", reason, keepKey: true, refresh: true };
  if (error.effect === "unknown" || error.category === "outcome_unknown" || UNCERTAIN_REASONS.has(error.reason)) {
    return { kind: "unknown", reason, keepKey: true, refresh: true };
  }
  if (error.category === "login_stale") return { kind: "freshLogin", reason, keepKey: false, refresh: false };
  if (error.status === 403 || error.status === 404) return { kind: "access", reason, keepKey: false, refresh: true };
  if (error.category === "conflict" || error.category === "claim_held" || error.category === "gone") return { kind: "conflict", reason, keepKey: false, refresh: true };
  if (error.category === "invalid_request" || error.category === "payload_too_large") return { kind: "invalid", reason, keepKey: false, refresh: false };
  if (error.retry === "retry" || error.category === "busy" || error.category === "unavailable" || error.category === "rate_limited") {
    return { kind: "retryable", reason, keepKey: false, refresh: false };
  }
  return { kind: "failed", reason, keepKey: false, refresh: false };
}

export const FAILURE_KEYS: Readonly<Record<Exclude<FailureKind, "session">, TranslationKey>> = Object.freeze({
  committed: "projectManage.failure.committed",
  unknown: "projectManage.failure.unknown",
  conflict: "projectManage.failure.conflict",
  access: "projectManage.failure.access",
  freshLogin: "projectManage.failure.freshLogin",
  invalid: "projectManage.failure.invalid",
  retryable: "projectManage.failure.retryable",
  failed: "projectManage.failure.failed",
});

/** Explanations of the reasons the six mutations and their transport release; any other reason shows only its kind. */
const REASON_KEYS: Readonly<Record<string, TranslationKey>> = Object.freeze({
  revision_conflict: "projectManage.reason.revisionConflict",
  mapping_version_conflict: "projectManage.reason.mappingConflict",
  resource_changed: "projectManage.reason.resourceChanged",
  project_archived: "projectManage.reason.projectArchived",
  project_already_archived: "projectManage.reason.alreadyArchived",
  project_already_active: "projectManage.reason.alreadyActive",
  same_project: "projectManage.reason.sameProject",
  repository_registered: "projectManage.reason.repositoryRegistered",
  repository_unavailable: "projectManage.reason.repositoryUnavailable",
  port_registered: "projectManage.reason.portRegistered",
  port_assigned: "projectManage.reason.portRegistered",
  port_unavailable: "projectManage.reason.portUnavailable",
  no_available_port: "projectManage.reason.noAvailablePort",
  launch_unresolved: "projectManage.reason.launchUnresolved",
  godot_web_unavailable: "projectManage.reason.godotWeb",
  godot_web_invalid: "projectManage.reason.godotWeb",
  vault_present: "projectManage.reason.vaultPresent",
  registration_busy: "projectManage.reason.registrationBusy",
  registration_claimed: "projectManage.reason.registrationClaimed",
  tests_pending: "projectManage.reason.testsPending",
  remote_work_pending: "projectManage.reason.testsPending",
  registration_unstamped: "projectManage.reason.unstamped",
  worker_grant_active: "projectManage.reason.legacyGrant",
  delegation_active: "projectManage.reason.legacyGrant",
  membership_active: "projectManage.reason.legacyGrant",
  credential_scope_active: "projectManage.reason.legacyGrant",
  project_limit: "projectManage.reason.limit",
  registration_limit: "projectManage.reason.limit",
  project_registration_limit: "projectManage.reason.limit",
  coordination_capacity: "projectManage.reason.coordination",
  coordination_lost: "projectManage.reason.coordination",
  coordination_unavailable: "projectManage.reason.coordination",
  coordination_ended: "projectManage.reason.coordination",
  transport_failed: "projectManage.reason.transport",
  malformed_response: "projectManage.reason.unconfirmed",
  mismatched_response: "projectManage.reason.unconfirmed",
});

export function reasonKey(reason: string | null): TranslationKey | null {
  return reason !== null && Object.prototype.hasOwnProperty.call(REASON_KEYS, reason) ? REASON_KEYS[reason] : null;
}

/** What a failed read means to the dialog; a 401 ends the session before this is asked. */
export type ReadFailure = "access" | "busy" | "unavailable" | "failed";

export function classifyReadFailure(error: unknown): ReadFailure | "session" {
  if (!(error instanceof ProjectReadError)) return "failed";
  if (error.status === 401) return "session";
  if (error.status === 403 || error.status === 404) return "access";
  if (error.category === "busy" || error.category === "rate_limited") return "busy";
  if (error.category === "unavailable" || error.retry === "retry" || error.status >= 500) return "unavailable";
  return "failed";
}

export const READ_FAILURE_KEYS: Readonly<Record<ReadFailure, TranslationKey>> = Object.freeze({
  access: "projectManage.read.access",
  busy: "projectManage.read.busy",
  unavailable: "projectManage.read.unavailable",
  failed: "projectManage.read.failed",
});

import { describe, expect, it } from "vitest";

import { OperationError } from "@/features/operations/operation-client";
import { type ProjectId, type ProjectListItem, type RegistrationId, type SessionDescription } from "./project-reads-client";
import { parseProjectMutation } from "@/shared/contracts/project-mutations";
import {
  IntentKeys, classifyMutationFailure, combineHints, confirmBlockers, confirmRequest, createHint, initialView, locateRegistration, manageHint,
  moveDestinations, observeRegistration, parsePort, reasonKey, reconcileView, reviewAgain, validateAttach, validateCreate,
  type ConfirmView, type ManagementSnapshot, type MutationFailure, type RegistrationDraft,
} from "./project-management-model";

const P = (value: string) => value as ProjectId;
const R = (value: string) => value as RegistrationId;

function description(overrides: Partial<SessionDescription> = {}): SessionDescription {
  return {
    actor: { kind: "human", accountId: null }, mode: "better-auth", listener: "api", fullAuthority: false, installationPermissions: [],
    projects: [], projectsTruncated: false, freshLogin: { state: "exempt", validUntil: null }, ...overrides,
  };
}

const registration = (id: string, mappingVersion: number | null = 3, phase: "stopped" | "running" = "stopped") => ({
  registrationId: R(id), name: `repo-${id}`, port: 3001, phase, worktreePath: null, claim: "none" as const, mappingVersion,
});

const items: ProjectListItem[] = [
  { projectId: P("alpha"), name: "Alpha", status: "active", registrations: [registration("r1")], registrationsTruncated: false },
  { projectId: P("beta"), name: "Beta", status: "active", registrations: [], registrationsTruncated: false },
  { projectId: P("gamma"), name: "Gamma", status: "archived", registrations: [], registrationsTruncated: false },
  { projectId: null, name: "loose", status: null, registrations: [registration("r9", 7)], registrationsTruncated: false },
];

function snapshot(overrides: Partial<ManagementSnapshot> = {}, version: number | null = 3, phase: "stopped" | "running" = "stopped"): ManagementSnapshot {
  return {
    description: description({ fullAuthority: true }), items, detailFor: P("alpha"), detailFailure: null,
    detail: {
      projectId: P("alpha"), name: "Alpha", status: "active", revision: 5, writable: true, compact: true,
      registrations: [registration("r1", version, phase), registration("r2", 1)], registrationsTruncated: false,
    },
    ...overrides,
  };
}

const detachView = (projectId: string | null = "alpha", id = "r1"): ConfirmView =>
  ({ kind: "detach", registrationId: R(id), projectId: projectId === null ? null : P(projectId), observed: null, changed: false, gone: false });

describe("authority hints", () => {
  it("never infers authority beyond the description, and leaves a truncated prefix to the controller", () => {
    const listed = description({ projects: [{ projectId: P("alpha"), permissions: ["project:read", "project:manage"] }, { projectId: P("beta"), permissions: ["project:read"] }] });
    expect(manageHint(listed, "alpha")).toBe("allowed");
    expect(manageHint(listed, "beta")).toBe("denied");
    expect(manageHint(listed, "zeta")).toBe("denied");
    expect(manageHint({ ...listed, projectsTruncated: true }, "zeta")).toBe("unknown");
    expect(manageHint({ ...listed, projectsTruncated: true }, "beta")).toBe("denied");
    expect(manageHint(listed, null)).toBe("denied");
    expect(manageHint(description({ fullAuthority: true }), null)).toBe("allowed");
  });

  it("allows creation only with projects:create or full authority", () => {
    expect(createHint(description())).toBe("denied");
    expect(createHint(description({ installationPermissions: ["projects:create"] }))).toBe("allowed");
    expect(createHint(description({ fullAuthority: true }))).toBe("allowed");
  });

  it("combines a move's two projects: a denial wins, then an unknown", () => {
    expect(combineHints("allowed", "allowed")).toBe("allowed");
    expect(combineHints("allowed", "unknown")).toBe("unknown");
    expect(combineHints("unknown", "denied")).toBe("denied");
  });
});

describe("forms", () => {
  const draft = (overrides: Partial<RegistrationDraft> = {}): RegistrationDraft => ({ repositoryPath: "/srv/app", port: "", launchPreset: "auto", ...overrides });

  it("parses an optional port within the contract range", () => {
    expect(parsePort("")).toBeUndefined();
    expect(parsePort(" 4100 ")).toBe(4100);
    expect(parsePort("1023")).toBeNull();
    expect(parsePort("65536")).toBeNull();
    expect(parsePort("40.5")).toBeNull();
    expect(parsePort("1e4")).toBeNull();
  });

  it("builds inputs the shared contract accepts, bare and with a registration", () => {
    const bare = validateCreate("  Docs  ", null);
    expect(bare).toEqual({ ok: true, input: { name: "Docs" } });
    if (bare.ok) expect(parseProjectMutation("project.create", bare.input)).toEqual({ name: "Docs" });

    const godot = validateCreate("Game", draft({ launchPreset: "godot-web", port: "4200" }));
    expect(godot).toEqual({ ok: true, input: { name: "Game", registration: { repositoryPath: "/srv/app", launchPreset: "godot-web", port: 4200 } } });
    if (godot.ok) expect(() => parseProjectMutation("project.create", godot.input)).not.toThrow();

    const attach = validateAttach("alpha", "Second", draft());
    expect(attach).toEqual({ ok: true, input: { projectId: "alpha", name: "Second", repositoryPath: "/srv/app", launchPreset: "auto" } });
    if (attach.ok) expect(() => parseProjectMutation("registration.attach", attach.input)).not.toThrow();
  });

  it("uses the stricter name bound with a registration and keeps the path exact", () => {
    expect(validateCreate("x".repeat(120), null).ok).toBe(true);
    expect(validateCreate("x".repeat(81), draft())).toEqual({ ok: false, errors: { name: "nameTooLong" } });
    expect(validateCreate(" ", draft({ repositoryPath: "srv/app", port: "80" })))
      .toEqual({ ok: false, errors: { name: "nameRequired", repositoryPath: "pathAbsolute", port: "portInvalid" } });
    expect(validateAttach("alpha", "n", draft({ repositoryPath: "" }))).toEqual({ ok: false, errors: { repositoryPath: "pathRequired" } });
    expect(validateAttach("alpha", "n", draft({ repositoryPath: "/srv/a\u0007" }))).toEqual({ ok: false, errors: { repositoryPath: "pathControl" } });
    const spaced = validateAttach("alpha", "n", draft({ repositoryPath: "/srv/app " }));
    expect(spaced.ok && spaced.input.repositoryPath).toBe("/srv/app ");
  });
});

describe("confirmations", () => {
  it("binds a confirmation to the first read that shows it and sends the observed version", () => {
    const view = reconcileView(detachView(), snapshot()) as ConfirmView;
    expect(view.observed).toMatchObject({ registrationId: "r1", projectId: "alpha", projectName: "Alpha", mappingVersion: 3 });
    expect(confirmRequest(view, "allowed")).toEqual({ operation: "registration.detach", input: { registrationId: "r1", expectedMappingVersion: 3 } });
  });

  it("blocks after a read that differs until the current state is reviewed again", () => {
    const first = reconcileView(detachView(), snapshot()) as ConfirmView;
    const fresh = snapshot({}, 4);
    const changed = reconcileView(first, fresh) as ConfirmView;
    expect(changed.changed).toBe(true);
    expect((changed.observed as { mappingVersion: number | null }).mappingVersion).toBe(3);
    expect(confirmBlockers(changed, "allowed")).toEqual(["changed"]);
    expect(confirmRequest(changed, "allowed")).toBeNull();
    const reviewed = reviewAgain(changed, fresh);
    expect(reviewed && confirmRequest(reviewed, "allowed")).toEqual({ operation: "registration.detach", input: { registrationId: "r1", expectedMappingVersion: 4 } });
  });

  it("treats a change of the server's phase as a change of what was reviewed", () => {
    const first = reconcileView(detachView(), snapshot()) as ConfirmView;
    expect((reconcileView(first, snapshot({}, 3, "running")) as ConfirmView).changed).toBe(true);
  });

  it("marks a target missing from its project's read as gone, but keeps the review after a failed read or another project's read", () => {
    const first = reconcileView(detachView(), snapshot()) as ConfirmView;
    const base = snapshot();
    const without = base.detail === null ? base : { ...base, detail: { ...base.detail, registrations: [registration("r2", 1)] } };
    expect((reconcileView(first, without) as ConfirmView).gone).toBe(true);
    expect(reconcileView(first, snapshot({ detail: null, detailFailure: "unavailable" }))).toBe(first);
    expect(reconcileView(first, snapshot({ detailFor: P("beta") }))).toBe(first);
    const unread = reconcileView(detachView("alpha", "r404"), snapshot()) as ConfirmView;
    expect(confirmBlockers(unread, "allowed")).toEqual(["gone"]);
  });

  it("refuses a registration without a mapping version and an action the hints deny", () => {
    const unstamped = reconcileView(detachView(), snapshot({}, null)) as ConfirmView;
    expect(confirmBlockers(unstamped, "allowed")).toEqual(["unstamped"]);
    const stamped = reconcileView(detachView(), snapshot()) as ConfirmView;
    expect(confirmBlockers(stamped, "denied")).toEqual(["denied"]);
    expect(confirmBlockers(stamped, "unknown")).toEqual([]);
  });

  it("observes a parentless registration from the list only", () => {
    expect(observeRegistration(snapshot(), "r9", null)).toMatchObject({ projectId: null, mappingVersion: 7 });
    expect(observeRegistration(snapshot(), "r1", null)).toBeNull();
  });

  it("moves only to another active project and drops a destination that stopped qualifying", () => {
    expect(moveDestinations(items, "alpha").map(item => item.projectId)).toEqual(["beta"]);
    const move: ConfirmView = { kind: "move", registrationId: R("r1"), projectId: P("alpha"), destinationId: P("beta"), observed: null, changed: false, gone: false };
    const ready = reconcileView(move, snapshot()) as ConfirmView;
    expect(confirmRequest(ready, "allowed")).toEqual({
      operation: "registration.move", input: { registrationId: "r1", expectedMappingVersion: 3, destinationProjectId: "beta" },
    });
    const archived = snapshot({ items: items.map(item => (item.projectId === "beta" ? { ...item, status: "archived" as const } : item)) });
    const dropped = reconcileView(ready, archived) as ConfirmView;
    expect(dropped.kind === "move" && dropped.destinationId).toBeNull();
    expect(confirmBlockers(dropped, "allowed")).toEqual(["noDestination"]);
  });

  it("archives with the observed revision and refuses a project already in the target state", () => {
    const archive = reconcileView({ kind: "archive", projectId: P("alpha"), observed: null, changed: false, gone: false }, snapshot()) as ConfirmView;
    expect(confirmRequest(archive, "allowed")).toEqual({ operation: "project.archive", input: { projectId: "alpha", expectedRevision: 5 } });
    const restore = reconcileView({ kind: "restore", projectId: P("alpha"), observed: null, changed: false, gone: false }, snapshot()) as ConfirmView;
    expect(confirmBlockers(restore, "allowed")).toEqual(["alreadyActive"]);
  });
});

describe("opening and locating", () => {
  it("opens the requested view and ignores IDs outside the grammar", () => {
    expect(initialView("create", "alpha")).toEqual({ kind: "create" });
    expect(initialView("detach", "alpha", "r1")).toMatchObject({ kind: "detach", projectId: "alpha", registrationId: "r1", observed: null });
    expect(initialView("detach", undefined, "r1")).toEqual({ kind: "resolve", registrationId: "r1", action: "detach" });
    expect(initialView("manage", undefined, "r1")).toEqual({ kind: "resolve", registrationId: "r1", action: "manage" });
    expect(initialView("manage", "alpha")).toEqual({ kind: "project", projectId: "alpha" });
    expect(initialView(undefined, "../x", " r1")).toEqual({ kind: "list" });
  });

  it("locates a registration's parent in the list, a parentless one as null", () => {
    expect(locateRegistration(items, "r1")).toBe("alpha");
    expect(locateRegistration(items, "r9")).toBeNull();
    expect(locateRegistration(items, "r404")).toBeUndefined();
  });
});

describe("idempotency keys", () => {
  it("keeps one key per intent, independent of key order, until it is forgotten", () => {
    let counter = 0;
    const keys = new IntentKeys(() => `k${++counter}`);
    const first = keys.keyFor("registration.detach", { registrationId: "r1", expectedMappingVersion: 3 });
    expect(keys.keyFor("registration.detach", { expectedMappingVersion: 3, registrationId: "r1" })).toBe(first);
    expect(keys.keyFor("registration.detach", { registrationId: "r1", expectedMappingVersion: 4 })).not.toBe(first);
    expect(keys.keyFor("registration.move", { registrationId: "r1", expectedMappingVersion: 3 })).not.toBe(first);
    keys.forget("registration.detach", { registrationId: "r1", expectedMappingVersion: 3 });
    expect(keys.keyFor("registration.detach", { registrationId: "r1", expectedMappingVersion: 3 })).not.toBe(first);
  });

  const failure = (kind: MutationFailure["kind"], keepKey: boolean, reason: string | null = null): MutationFailure =>
    ({ kind, reason, keepKey, refresh: kind !== "retryable" && kind !== "failed" && kind !== "invalid" });

  it("drops the key of a definitive first failure, so the next decision is a new attempt", () => {
    let counter = 0;
    const keys = new IntentKeys(() => `k${++counter}`);
    const input = { registrationId: "r1", expectedMappingVersion: 3 };
    const first = keys.keyFor("registration.detach", input);
    const conflict = failure("conflict", false, "registration_busy");
    expect(keys.failed("registration.detach", input, conflict)).toBe(conflict);
    expect(keys.held("registration.detach", input)).toBe(false);
    expect(keys.keyFor("registration.detach", input)).not.toBe(first);
  });

  it("keeps an unconfirmed intent's key through every later failure until an attempt succeeds", () => {
    let counter = 0;
    const keys = new IntentKeys(() => `k${++counter}`);
    const input = { name: "Docs", registration: { repositoryPath: "/srv/docs", launchPreset: "auto" } };
    const key = keys.keyFor("project.create", input);
    expect(keys.failed("project.create", input, failure("unknown", true, "transport_failed"))).toMatchObject({ kind: "unknown", keepKey: true });
    expect(keys.held("project.create", input)).toBe(true);
    // A request still in progress, a busy controller, a conflict and an unclassified refusal: none of them confirms
    // the earlier attempt, so each keeps the key, is reported as unknown and reads the state again.
    expect(keys.failed("project.create", input, failure("unknown", true, "request_in_progress"))).toMatchObject({ kind: "unknown", keepKey: true });
    for (const [kind, reason] of [["retryable", "busy"], ["conflict", "port_registered"], ["failed", "unexpected"]] as const) {
      expect(keys.failed("project.create", input, failure(kind, false, reason))).toEqual({ kind: "unknown", reason, keepKey: true, refresh: true });
      expect(keys.keyFor("project.create", { registration: { launchPreset: "auto", repositoryPath: "/srv/docs" }, name: "Docs" })).toBe(key);
    }
    // A refusal that asks something of the user keeps its own kind, and the key.
    expect(keys.failed("project.create", input, failure("freshLogin", false, "fresh_login_required"))).toMatchObject({ kind: "freshLogin", keepKey: true, refresh: true });
    expect(keys.keyFor("project.create", input)).toBe(key);
    // Another input is another intent with its own key, which a definitive failure drops as before.
    const other = { name: "Docs 2" };
    const otherKey = keys.keyFor("project.create", other);
    expect(otherKey).not.toBe(key);
    keys.failed("project.create", other, failure("invalid", false, "invalid_input"));
    expect(keys.keyFor("project.create", other)).not.toBe(otherKey);
    expect(keys.keyFor("project.create", input)).toBe(key);
    // A confirmed success ends the intent: the same input later is a new decision.
    keys.forget("project.create", input);
    expect(keys.held("project.create", input)).toBe(false);
    expect(keys.keyFor("project.create", input)).not.toBe(key);
  });

  it("holds the key after a change saved before a refusal, and loses every key with the session", () => {
    let counter = 0;
    const keys = new IntentKeys(() => `k${++counter}`);
    const input = { name: "Notes" };
    const key = keys.keyFor("project.create", input);
    keys.failed("project.create", input, classifyMutationFailure(new OperationError(503, "coordination_lost", "unavailable", null, "committed")));
    expect(keys.keyFor("project.create", input)).toBe(key);
    keys.clear();
    expect(keys.held("project.create", input)).toBe(false);
    expect(keys.keyFor("project.create", input)).not.toBe(key);
  });

  it("generates keys in the runner's grammar", () => {
    expect(new IntentKeys().keyFor("project.create", { name: "x" })).toMatch(/^[0-9a-f]{48}$/);
  });
});

describe("mutation failures", () => {
  const error = (status: number, reason: string, category: ConstructorParameters<typeof OperationError>[2], effect: ConstructorParameters<typeof OperationError>[4]) =>
    new OperationError(status, reason, category, null, effect);

  it("ends the session on a 401 whatever the effect", () => {
    expect(classifyMutationFailure(error(401, "account_changed", "unauthenticated", "committed")).kind).toBe("session");
  });

  it("refreshes and keeps the key when the outcome is unknown, an attempt is in progress or a refusal came after the change was saved", () => {
    expect(classifyMutationFailure(error(0, "transport_failed", null, "unknown"))).toEqual({ kind: "unknown", reason: "transport_failed", keepKey: true, refresh: true });
    expect(classifyMutationFailure(error(409, "outcome_unknown", "outcome_unknown", "unknown")).keepKey).toBe(true);
    // The runner's answer to a key whose record is reserved or started: no effect of this request, but the first may still apply.
    expect(classifyMutationFailure(error(409, "request_in_progress", "conflict", "not_started"))).toEqual({
      kind: "unknown", reason: "request_in_progress", keepKey: true, refresh: true,
    });
    expect(classifyMutationFailure(error(409, "previous_attempt_outcome_unknown", "conflict", "not_started"))).toMatchObject({ kind: "unknown", keepKey: true });
    expect(classifyMutationFailure(error(0, "coordination_lost", "unavailable", "committed"))).toEqual({ kind: "committed", reason: "coordination_lost", keepKey: true, refresh: true });
    expect(classifyMutationFailure(error(409, "cleanup_pending", "conflict", "cleanup_unconfirmed"))).toMatchObject({ kind: "committed", keepKey: true });
    expect(classifyMutationFailure(new Error("late"))).toMatchObject({ kind: "unknown", keepKey: true });
  });

  it("drops the key and refreshes after a conflict or a refused target", () => {
    expect(classifyMutationFailure(error(409, "mapping_version_conflict", "conflict", "not_started"))).toEqual({
      kind: "conflict", reason: "mapping_version_conflict", keepKey: false, refresh: true,
    });
    expect(classifyMutationFailure(error(404, "resource_not_found", "not_found", "not_started"))).toMatchObject({ kind: "access", refresh: true });
    expect(classifyMutationFailure(error(403, "fresh_login_required", "login_stale", "not_started")).kind).toBe("freshLogin");
  });

  it("keeps the form after an invalid or retryable refusal that changed nothing", () => {
    expect(classifyMutationFailure(error(400, "invalid_registration", "invalid_request", "not_started"))).toMatchObject({ kind: "invalid", refresh: false });
    expect(classifyMutationFailure(error(503, "busy", "busy", "not_started"))).toMatchObject({ kind: "retryable", keepKey: false });
    expect(classifyMutationFailure(error(0, "invalid_input", null, null))).toMatchObject({ kind: "failed", keepKey: false });
  });

  it("explains known reasons and nothing else", () => {
    expect(reasonKey("vault_present")).toBe("projectManage.reason.vaultPresent");
    expect(reasonKey("constructor")).toBeNull();
    expect(reasonKey(null)).toBeNull();
  });
});

import { types } from "node:util";
import { z } from "zod";
import { projectId as contractProjectId, registrationId as contractRegistrationId } from "@/shared/contracts/operations";
import {
  PROJECT_NAME_MAX_LENGTH, REGISTRATION_NAME_MAX_LENGTH, REGISTRATION_PORT_MAX, REGISTRATION_PORT_MIN,
  type ProjectMutationId, type ProjectMutationResults,
} from "@/shared/contracts/project-mutations";
import { OperationError } from "./errors";
import { serializeRelease } from "./release";
import type { ResolvedResources } from "./requirements";

/**
 * Release projection of the six project and registration mutations (D3-3a;
 * dispositions section 3.2, rows 2.1 and 2.2 of section 5.2). Unmounted: no
 * operation definition imports it yet. The results are the
 * `ProjectMutationResults` of `shared/contracts/project-mutations.ts`.
 *
 * {@link projectMutationResult} is pure and deterministic. The value is first
 * copied by the strict release serializer (no accessors, proxies, `toJSON`,
 * class instances, cycles or non-JSON data), then checked against exact
 * allowlists at every level and returned as that fresh copy: no field is
 * renamed, trimmed or reordered. A summary carries no repository path,
 * selected worktree, executable, arguments, environment, preset or TLS field,
 * so a strict shape refuses any of them.
 *
 * The resources are the commit-point resolution, as the runner gives a
 * projector for an operation with expected transitions: a receipt holds
 * nothing the caller could not see before the effect. Each operation has an
 * exact set of slots, and the result must agree with them:
 *
 * - `project.create`: no slots. A new active project at revision 1 with a
 *   trimmed name; a registration, if any, is parented to it, has the same
 *   name (so within the registration bound), an ID other than the project's
 *   and a new-registration port.
 * - `project.archive`, `project.restore`: `project`. The same project, with
 *   the status the action leaves (`archived`, `active`) and a revision of at
 *   least 2, since a status write advances it from at least 1.
 * - `registration.attach`: `project`. A new registration parented to it,
 *   with a trimmed name, an ID other than the project's and a new-registration
 *   port.
 * - `registration.move`: `source` (the registration, parent nullable) and
 *   `destination` (a project). The same registration under the destination,
 *   which differs from the old parent, with a mapping version above the one
 *   recorded at the commit point: the mapping clock issues a larger one on
 *   every parent change.
 * - `registration.detach`: `registration` (parent nullable). The same
 *   registration and its old parent, `null` included, with `detached: true`.
 *
 * Bounds are the widest a new or stored row may legitimately have, in UTF-16
 * code units:
 *
 * - A new project or registration has the contract's trimmed names (1 to
 *   120, 1 to 80) and a port from 1024 to 65535.
 * - A stored project (archive, restore) may come from a project import,
 *   whose schema (`project-transfer-schema.ts`) does not trim: 1 to 120,
 *   untrimmed.
 * - A stored registration (move) may come from the legacy writers:
 *   `ControlService.addProject` trims but has no length bound, and the offline
 *   CLI passes `--name` through unbounded, so the name is non-empty, untrimmed
 *   and at most {@link STORED_REGISTRATION_NAME_MAX_LENGTH} (one argument of
 *   a Linux command line); the schema's `CHECK(port BETWEEN 1 AND 65535)` is
 *   the port bound.
 *
 * IDs are in the contract grammar (`operations.ts`); the resolver releases no
 * other. Any fault, an unknown operation included, throws
 * `internal`/`invalid_projection`; nothing about the value reaches the error.
 */

/** A stored registration name: one argument of a Linux command line (`MAX_ARG_STRLEN`), the widest the offline CLI could pass. */
export const STORED_REGISTRATION_NAME_MAX_LENGTH = 131_072;
/** The port bound of the `projects` table (`CHECK(port BETWEEN 1 AND 65535)`), wider than the writers' 1024. */
export const STORED_REGISTRATION_PORT_MIN = 1;

const OPERATIONS = Object.freeze([
  "project.create", "project.archive", "project.restore", "registration.attach", "registration.detach", "registration.move",
] as const satisfies readonly ProjectMutationId[]);

const own = <T>(entries: Record<ProjectMutationId, T>): Readonly<Record<ProjectMutationId, T>> =>
  Object.freeze(Object.assign(Object.create(null) as Record<ProjectMutationId, T>, entries));

const PUBLIC_KEYS = own<readonly string[]>({
  "project.create": Object.freeze(["project", "registration"]),
  "project.archive": Object.freeze(["project"]),
  "project.restore": Object.freeze(["project"]),
  "registration.attach": Object.freeze(["registration"]),
  "registration.detach": Object.freeze(["registrationId", "projectId", "detached"]),
  "registration.move": Object.freeze(["registration"]),
});

type SlotKind = "project" | "registration";
/** The exact slots of each operation and the kind each resolves. */
const SLOTS = own<Readonly<Record<string, SlotKind>>>({
  "project.create": Object.freeze({}),
  "project.archive": Object.freeze({ project: "project" }),
  "project.restore": Object.freeze({ project: "project" }),
  "registration.attach": Object.freeze({ project: "project" }),
  "registration.detach": Object.freeze({ registration: "registration" }),
  "registration.move": Object.freeze({ source: "registration", destination: "project" }),
});

const fail = () => new OperationError("internal", "invalid_projection");
const ensure = (condition: boolean) => { if (!condition) throw fail(); };
const isOperation = (name: unknown): name is ProjectMutationId => typeof name === "string" && (OPERATIONS as readonly string[]).includes(name);

/** The exact top-level keys a result of `id` may carry. Throws `internal`/`invalid_projection` outside the six operations. */
export function projectMutationKeys(id: ProjectMutationId): readonly string[] {
  if (!isOperation(id)) throw fail();
  return PUBLIC_KEYS[id];
}

// ---------------------------------------------------------------------------
// Shapes. No schema transforms: each only checks the serialized copy.
// ---------------------------------------------------------------------------

const grammar = (parse: (value: unknown) => string) => z.string().refine(value => {
  try { return parse(value) === value; } catch { return false; }
});
const projectIdShape = grammar(contractProjectId);
const registrationIdShape = grammar(contractRegistrationId);
const positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const trimmed = (maximum: number) => z.string().min(1).max(maximum).refine(value => value.trim() === value);

const newPort = z.number().int().min(REGISTRATION_PORT_MIN).max(REGISTRATION_PORT_MAX);
const storedPort = z.number().int().min(STORED_REGISTRATION_PORT_MIN).max(REGISTRATION_PORT_MAX);

const projectSummary = (name: z.ZodType) => z.strictObject({ projectId: projectIdShape, name, status: z.enum(["active", "archived"]), revision: positive });
const registrationSummary = (name: z.ZodType, port: z.ZodType) =>
  z.strictObject({ registrationId: registrationIdShape, projectId: projectIdShape, name, port, mappingVersion: positive });

const newProject = projectSummary(trimmed(PROJECT_NAME_MAX_LENGTH));
const storedProject = projectSummary(z.string().min(1).max(PROJECT_NAME_MAX_LENGTH));
const newRegistration = registrationSummary(trimmed(REGISTRATION_NAME_MAX_LENGTH), newPort);
const storedRegistration = registrationSummary(z.string().min(1).max(STORED_REGISTRATION_NAME_MAX_LENGTH), storedPort);

const RESULT_SHAPES = own<z.ZodType>({
  "project.create": z.strictObject({ project: newProject, registration: newRegistration.nullable() }),
  "project.archive": z.strictObject({ project: storedProject }),
  "project.restore": z.strictObject({ project: storedProject }),
  "registration.attach": z.strictObject({ registration: newRegistration }),
  "registration.detach": z.strictObject({ registrationId: registrationIdShape, projectId: projectIdShape.nullable(), detached: z.literal(true) }),
  "registration.move": z.strictObject({ registration: storedRegistration }),
});

/** A resolved slot as `resolveAll` builds it; a project or a registration carries no relation. */
const resolvedShape = z.strictObject({
  ref: z.strictObject({ kind: z.enum(["project", "registration"]), id: z.string() }),
  projectId: z.string().nullable(), version: positive, relation: z.null(),
});
interface Slot { readonly id: string; readonly projectId: string | null; readonly version: number }

/** Checks the serialized copy against `schema`; the copy itself is what is released. */
function check<T>(schema: z.ZodType, value: unknown): T {
  if (!schema.safeParse(value).success) throw fail();
  return value as T;
}

// ---------------------------------------------------------------------------
// Resources: exactly the operation's slots, each of its declared kind.
// ---------------------------------------------------------------------------

function slotOf(resources: object, name: string, kind: SlotKind): Slot {
  const descriptor = Object.getOwnPropertyDescriptor(resources, name);
  if (descriptor === undefined || !("value" in descriptor) || !descriptor.enumerable) throw fail();
  const resolved = check<z.infer<typeof resolvedShape>>(resolvedShape, serializeRelease(descriptor.value));
  ensure(resolved.ref.kind === kind);
  if (kind === "project") {
    // A project resolves to itself.
    ensure(projectIdShape.safeParse(resolved.ref.id).success && resolved.projectId === resolved.ref.id);
  } else {
    // A registration resolves to its parent, or to `null` when it has none.
    ensure(registrationIdShape.safeParse(resolved.ref.id).success && (resolved.projectId === null || projectIdShape.safeParse(resolved.projectId).success));
  }
  return Object.freeze({ id: resolved.ref.id, projectId: resolved.projectId, version: resolved.version });
}

function slotsOf(id: ProjectMutationId, resources: ResolvedResources): Readonly<Record<string, Slot>> {
  if (typeof resources !== "object" || resources === null || types.isProxy(resources)) throw fail();
  const declared = SLOTS[id];
  const names = Object.keys(declared);
  const keys = Reflect.ownKeys(resources);
  ensure(keys.length === names.length && keys.every(key => typeof key === "string" && names.includes(key)));
  const result = Object.create(null) as Record<string, Slot>;
  for (const name of names) result[name] = slotOf(resources, name, declared[name]!);
  return Object.freeze(result);
}

// ---------------------------------------------------------------------------
// Results.
// ---------------------------------------------------------------------------

type Summary = { projectId: string; name: string; status: "active" | "archived"; revision: number };
type Registration = { registrationId: string; projectId: string; name: string; port: number; mappingVersion: number };

function projectCreate(value: unknown): void {
  const { project, registration } = check<{ project: Summary; registration: Registration | null }>(RESULT_SHAPES["project.create"], value);
  ensure(project.status === "active" && project.revision === 1);
  if (registration === null) return;
  // One transaction parents the registration to its project and names both with the same text; the two IDs stay distinct.
  ensure(registration.projectId === project.projectId && registration.name === project.name && registration.registrationId !== project.projectId);
}

function projectStatus(status: "active" | "archived") {
  return (value: unknown, slots: Readonly<Record<string, Slot>>): void => {
    const { project } = check<{ project: Summary }>(RESULT_SHAPES[status === "archived" ? "project.archive" : "project.restore"], value);
    ensure(project.projectId === slots.project!.id && project.status === status && project.revision >= 2);
  };
}

function registrationAttach(value: unknown, slots: Readonly<Record<string, Slot>>): void {
  const { registration } = check<{ registration: Registration }>(RESULT_SHAPES["registration.attach"], value);
  ensure(registration.projectId === slots.project!.id && registration.registrationId !== registration.projectId);
}

function registrationMove(value: unknown, slots: Readonly<Record<string, Slot>>): void {
  const { registration } = check<{ registration: Registration }>(RESULT_SHAPES["registration.move"], value);
  const source = slots.source!, destination = slots.destination!;
  ensure(registration.registrationId === source.id && registration.projectId === destination.id);
  // A move changes the parent, and the mapping clock stamps every parent change above every version it issued before.
  ensure(source.projectId !== destination.id && registration.mappingVersion > source.version);
}

function registrationDetach(value: unknown, slots: Readonly<Record<string, Slot>>): void {
  const result = check<{ registrationId: string; projectId: string | null }>(RESULT_SHAPES["registration.detach"], value);
  const registration = slots.registration!;
  ensure(result.registrationId === registration.id && result.projectId === registration.projectId);
}

const PROJECTORS = own<(value: unknown, slots: Readonly<Record<string, Slot>>) => void>({
  "project.create": projectCreate,
  "project.archive": projectStatus("archived"),
  "project.restore": projectStatus("active"),
  "registration.attach": registrationAttach,
  "registration.detach": registrationDetach,
  "registration.move": registrationMove,
});

/**
 * The released result of `id`: a fresh plain copy of `value` once it and the
 * commit-point `resources` agree as the module comment describes. Throws
 * `internal`/`invalid_projection` for any fault.
 */
export function projectMutationResult<N extends ProjectMutationId>(id: N, value: unknown, resources: ResolvedResources): ProjectMutationResults[N] {
  try {
    if (!isOperation(id)) throw fail();
    const slots = slotsOf(id, resources);
    const released = serializeRelease(value);
    if (typeof released !== "object" || released === null || Array.isArray(released)) throw fail();
    PROJECTORS[id](released, slots);
    const keys = PUBLIC_KEYS[id];
    for (const key of Object.keys(released)) ensure(keys.includes(key));
    return released as ProjectMutationResults[N];
  } catch {
    throw fail();
  }
}

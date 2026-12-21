import { z } from "zod";
import {
  PROJECT_NAME_MAX_LENGTH, projectMutationIds, projectMutationSchemas, REGISTRATION_NAME_MAX_LENGTH, REGISTRATION_PORT_MAX, REGISTRATION_PORT_MIN,
  REPOSITORY_PATH_MAX_LENGTH, type ProjectMutationId,
} from "@/shared/contracts/project-mutations";

/**
 * MCP descriptors of the six project and registration mutations on
 * `/mcp/operations` (D3-3b; dispositions section 3.2, rows 2.1, 2.2, 7.30 to
 * 7.32 and 11.11): `project_create`, `project_archive`, `project_restore`,
 * `registration_attach`, `registration_detach` and `registration_move`, one
 * tool per ID of `projectMutationIds`, named by the ID with its dot replaced
 * by an underscore. The descriptors have the shape of `OPERATIONS_MCP_TOOLS`
 * entries, which include them; this module imports nothing from
 * `operations-mcp.ts`, so that inclusion cannot form a cycle.
 *
 * None is `fullAuthorityOnly`: the six rows carry no `agents: false` flag, so
 * all six are listed to every caller, agents included, and the runner decides
 * each call's authority, including the full authority a parentless
 * registration needs, as on every other transport. Today no role an agent
 * can hold grants `projects:create` or `project:manage` (`maintainer` and
 * `admin` are for humans only), so an agent's call is refused by that
 * authorization, not by the listing.
 *
 * Each input schema is generated from the shared contract's strict schema
 * exactly as `knowledge-content-mcp-tools.ts` generates the content schemas
 * (zod's generator, input side, draft 2020-12, everything inline, dialect URI
 * dropped). All six are writes: each adds the transport's optional top-level
 * `idempotencyKey`, advertised exactly as on `knowledge_create_thread`, which
 * the adapter removes before the parse and hands the runner as transport
 * metadata. The contract refuses a key inside the input.
 *
 * The schema only advertises the input: `parseProjectMutation` stays the one
 * validation on every transport. Bounds JSON Schema cannot state are the
 * parse's alone and are named in the descriptions where callers need them: a
 * name's trimmed length in UTF-16 code units (the advertised one counts the
 * text as sent, in code points), the stricter name bound of a project created
 * with a registration, a Godot Web configuration only beside the `godot-web`
 * preset, and the raw input bounds. `project_create` and
 * `registration_attach`, which carry a Godot Web configuration, take the
 * shared 256 KiB request allowance (`OPERATIONS_HTTP_LIMITS.operationBodyBytes`)
 * plus the MCP envelope; the other four keep the operations defaults.
 */

/** The reserved top-level argument of a mutation tool, as `MCP_IDEMPOTENCY_ARGUMENT`. */
const IDEMPOTENCY_ARGUMENT = "idempotencyKey";
/** As `knowledge_create_thread` advertises it. */
const IDEMPOTENCY_KEY_SCHEMA = Object.freeze({ type: "string" as const, pattern: "^[A-Za-z0-9._:-]{1,128}$",
  description: "Optional. Reuse it to repeat the same request after an uncertain answer; a different request under the same key is a conflict." });

/** The tool name of an operation ID: its one dot replaced by an underscore. */
type ToolName<T extends string> = T extends `${infer Family}.${infer Action}` ? `${Family}_${Action}` : never;

/** A generated, deeply frozen input schema: a strict object at the top level. */
export interface ProjectMutationToolInputSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, object>>;
  readonly required?: readonly string[];
  readonly additionalProperties: false;
  readonly [keyword: string]: unknown;
}

/** One descriptor, compatible with an `OPERATIONS_MCP_TOOLS` entry. */
export interface ProjectMutationMcpTool {
  readonly name: ToolName<ProjectMutationId>;
  readonly operation: ProjectMutationId;
  readonly description: string;
  readonly inputSchema: ProjectMutationToolInputSchema;
}

const PROJECT_SUMMARY = "A project summary is { projectId, name, status, revision }";
const REGISTRATION_SUMMARY = "a registration summary { registrationId, projectId, name, port, mappingVersion }; neither carries repository or worktree paths, commands or environment values";
const REPOSITORY = `repositoryPath: an absolute path of 1 to ${REPOSITORY_PATH_MAX_LENGTH} characters without control characters, kept exactly as given; the repository is discovered and its worktree selected on this machine. port: ${REGISTRATION_PORT_MIN} to ${REGISTRATION_PORT_MAX}; when omitted, the first free port from 3000 to 3999 is chosen. Every registration needs a port no other registration has; a managed server also needs a free loopback port, while launchPreset none may name an external server already listening. launchPreset: auto (the default), node, django, none or godot-web; godotWeb only beside godot-web.`;
const REVISION = "expectedRevision: the project's revision as read last (project_status, or a summary of an earlier answer); a changed revision is refused as conflict/revision_conflict";
const MAPPING = "expectedMappingVersion: the registration's mappingVersion as read last (project_status, project_list or an earlier answer); a changed mapping is refused as conflict/mapping_version_conflict. Refresh the mapping before deciding whether to try again";
const LIFECYCLE = "A running, starting or still owned server, a scan, maintenance, an active claim or a pending test refuses it; stop the server separately first";
const MANAGE = "Requires project:manage";

/** One description per operation; the record type makes the list complete. */
const DESCRIPTIONS: Readonly<Record<ProjectMutationId, string>> = Object.freeze({
  "project.create": `Create a project, optionally with its first registration of a repository on this machine. name: trimmed, 1 to ${PROJECT_NAME_MAX_LENGTH} UTF-16 code units, at most ${REGISTRATION_NAME_MAX_LENGTH} with a registration, which takes the project's name. ${REPOSITORY} The answer is { project, registration }, registration null without one. ${PROJECT_SUMMARY}, ${REGISTRATION_SUMMARY}. Requires installation projects:create. Without idempotencyKey, repeating an uncertain call can create a second project, or with a registration be refused as conflict/repository_registered.`,
  "project.archive": `Archive an active project at the expected revision. ${REVISION}. The answer is { project } with the new revision. ${PROJECT_SUMMARY}. ${MANAGE} on the project.`,
  "project.restore": `Restore an archived project at the expected revision. ${REVISION}. The answer is { project } with the new revision. ${PROJECT_SUMMARY}. ${MANAGE} on the project.`,
  "registration.attach": `Add a machine registration of a repository to an existing, active project. name: trimmed, 1 to ${REGISTRATION_NAME_MAX_LENGTH} UTF-16 code units. ${REPOSITORY} The answer is { registration }, ${REGISTRATION_SUMMARY}. ${MANAGE} on the project. Without idempotencyKey, a repeat after an uncertain success is refused as conflict/repository_registered.`,
  "registration.detach": `Remove one machine registration from its project. The project, its Knowledge, history and grants remain; it is neither archived nor deleted. ${MAPPING}. ${LIFECYCLE}; a registration with Vault data cannot be detached. The answer is { registrationId, projectId, detached: true }, projectId the prior parent or null. ${MANAGE} on the registration's project; a registration without a project needs full authority.`,
  "registration.move": `Move one registration to another, active project; the source project may be archived. ${MAPPING}. ${LIFECYCLE}; an active legacy runtime grant or worker binding must be retired first. Its Vault data, test history and storage samples move with it. The answer is { registration } under its new parent with a new mappingVersion; an older stored name may be longer than the current input bound. ${REGISTRATION_SUMMARY}. ${MANAGE} on both the registration's project and destinationProjectId; a registration without a project needs full authority.`,
});

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const each of Object.values(value)) deepFreeze(each);
    Object.freeze(value);
  }
  return value;
}

/** Each property schema of a generated object schema, checked to be an object. */
function propertySchemasOf(id: ProjectMutationId, properties: unknown): Record<string, object> {
  if (typeof properties !== "object" || properties === null || Array.isArray(properties)) throw new TypeError(`Project mutation schema is not a strict object: ${id}.`);
  const checked: Record<string, object> = {};
  for (const [name, property] of Object.entries(properties)) {
    if (typeof property !== "object" || property === null || Array.isArray(property)) throw new TypeError(`Project mutation schema has an invalid property: ${id}.`);
    checked[name] = property;
  }
  return checked;
}

/** A generated `required` list, absent or each name one of the checked properties. */
function requiredOf(id: ProjectMutationId, required: unknown, properties: Readonly<Record<string, object>>): string[] | undefined {
  if (required === undefined) return undefined;
  if (!Array.isArray(required)) throw new TypeError(`Project mutation schema has an invalid required list: ${id}.`);
  const listed: readonly unknown[] = required, names: string[] = [];
  for (const name of listed) {
    if (typeof name !== "string" || !Object.prototype.hasOwnProperty.call(properties, name)) throw new TypeError(`Project mutation schema has an invalid required list: ${id}.`);
    names.push(name);
  }
  return names;
}

/**
 * The generated schema of one operation with the transport's key added. Its
 * keywords are kept in their generated order; the four this interface types
 * (`type`, `properties`, `required`, `additionalProperties`) are validated and
 * set from their checked values, so the result needs no cast.
 */
function inputSchemaOf(id: ProjectMutationId): ProjectMutationToolInputSchema {
  const schema = { ...z.toJSONSchema(projectMutationSchemas[id], { io: "input", target: "draft-2020-12", unrepresentable: "throw", cycles: "throw", reused: "inline" }) } as Record<string, unknown>;
  delete schema.$schema;
  if (schema.type !== "object" || schema.additionalProperties !== false || "$defs" in schema) throw new TypeError(`Project mutation schema is not a strict object: ${id}.`);
  const properties = propertySchemasOf(id, schema.properties);
  if (Object.prototype.hasOwnProperty.call(properties, IDEMPOTENCY_ARGUMENT)) throw new TypeError(`Project mutation schema names the reserved key: ${id}.`);
  const required = requiredOf(id, schema.required, properties);
  const shaped: ProjectMutationToolInputSchema = {
    ...schema, type: "object", additionalProperties: false,
    properties: { ...properties, [IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA },
    ...(required === undefined ? {} : { required }),
  };
  return deepFreeze(shaped);
}

const toolName = (id: ProjectMutationId) => id.replace(".", "_") as ToolName<ProjectMutationId>;

/** The six descriptors, sorted by operation ID (equivalently by name) and deeply frozen. */
export const PROJECT_MUTATION_MCP_TOOLS: readonly ProjectMutationMcpTool[] = Object.freeze(
  [...projectMutationIds].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)).map((id): ProjectMutationMcpTool => Object.freeze({
    name: toolName(id),
    operation: id,
    description: DESCRIPTIONS[id],
    inputSchema: inputSchemaOf(id),
  })),
);

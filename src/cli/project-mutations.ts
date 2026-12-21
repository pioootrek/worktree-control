import { isAbsolute, resolve } from "node:path";

import { parseStrictProviderJson } from "../server/modules/authentication";
import { type AppPaths, resolveAppPaths } from "../server/paths";
import {
  parseProjectMutation, PROJECT_MUTATION_INVALID_INPUT, PROJECT_MUTATION_MAX_DEPTH, PROJECT_MUTATION_MAX_NODES,
  type ProjectMutationId, type ProjectMutationRequest,
} from "../shared/contracts/project-mutations";
import { knowledgeInputRefusal, readBoundedText, runProjectMutationCommand, type ThreadsCreateOutput } from "./session-describe";

/**
 * The six project and registration writes of the plural `projects` command
 * (D3-3b), as the Operator CLI section of the authorization contract lists
 * them:
 *
 *     projects create --name NAME [--repository PATH]
 *     projects attach PROJECT_ID --name NAME --repository PATH
 *     projects archive|restore PROJECT_ID --expected-revision N
 *     projects move REGISTRATION_ID --destination-project PROJECT_ID --expected-mapping-version N
 *     projects detach REGISTRATION_ID --expected-mapping-version N
 *
 * With a repository, `create` and `attach` also take `--port N`,
 * `--preset PRESET` and `--godot-web-config FILE`. Every write takes
 * `--idempotency-key KEY`, `--data-dir PATH` and `--state-dir PATH`.
 *
 * - Strict grammar: the verb, then the one positional ID where the verb has
 *   one, then flags. Each flag takes exactly the next argument, verbatim,
 *   even one that starts with dashes. An unknown or repeated flag, a flag of
 *   another verb, a missing value or a second positional is a usage error.
 * - The command does no Git work and selects no port. A relative repository
 *   is resolved against the working directory; an absolute one is sent as
 *   given. Discovery, canonicalization and port selection belong to the
 *   operation.
 * - The Godot Web configuration file is read before the lock, bounded to
 *   64 KiB of strict UTF-8, and parsed as strict JSON (no repeated field).
 * - The whole input then passes the shared `parseProjectMutation`, the same
 *   validation the transports apply, before any lock, socket or store work.
 *   A refusal names a reason only, never the input or a path.
 * - The key travels beside the input, never inside it: the private socket
 *   sends it as the `Idempotency-Key` header, the offline runner refuses it
 *   before any write.
 *
 * The legacy `project add` and `project remove` are removed without an alias
 * (`project-management.ts`), and so is `identity create-knowledge-project`.
 */

/** The verbs of the six writes; the reads stay in `parseProjectsCommand`. */
const VERBS = Object.freeze({
  create: "project.create",
  attach: "registration.attach",
  archive: "project.archive",
  restore: "project.restore",
  move: "registration.move",
  detach: "registration.detach",
} as const satisfies Record<string, ProjectMutationId>);
type Verb = keyof typeof VERBS;

const COMMON_FLAGS = ["--idempotency-key", "--data-dir", "--state-dir"] as const;
const REPOSITORY_FLAGS = ["--repository", "--port", "--preset", "--godot-web-config"] as const;
/** The flags each verb accepts, beside its positional ID. */
const VERB_FLAGS: Readonly<Record<Verb, readonly string[]>> = Object.freeze({
  create: ["--name", ...REPOSITORY_FLAGS, ...COMMON_FLAGS],
  attach: ["--name", ...REPOSITORY_FLAGS, ...COMMON_FLAGS],
  archive: ["--expected-revision", ...COMMON_FLAGS],
  restore: ["--expected-revision", ...COMMON_FLAGS],
  move: ["--destination-project", "--expected-mapping-version", ...COMMON_FLAGS],
  detach: ["--expected-mapping-version", ...COMMON_FLAGS],
});
/** Verbs whose first argument is the ID they change. */
const POSITIONAL: ReadonlySet<Verb> = new Set(["attach", "archive", "restore", "move", "detach"]);

/** The bound of a Godot Web configuration file, as the legacy `project add` had it. */
export const GODOT_WEB_CONFIG_FILE_BYTES = 64 * 1024;

export const PROJECTS_MUTATION_USAGE = [
  "Usage: projects create --name NAME [--repository PATH [--port N] [--preset PRESET] [--godot-web-config FILE]]",
  " | projects attach PROJECT_ID --name NAME --repository PATH [--port N] [--preset PRESET] [--godot-web-config FILE]",
  " | projects archive|restore PROJECT_ID --expected-revision N",
  " | projects move REGISTRATION_ID --destination-project PROJECT_ID --expected-mapping-version N",
  " | projects detach REGISTRATION_ID --expected-mapping-version N",
  " [--idempotency-key KEY] [--data-dir PATH] [--state-dir PATH]",
].join("");

const isVerb = (value: unknown): value is Verb => typeof value === "string" && Object.prototype.hasOwnProperty.call(VERBS, value);

/** Whether `args` (after `projects`) name one of the six writes, so the entry point routes them here with the write output. */
export function isProjectsMutation(args: readonly string[]): boolean {
  return isVerb(args[0]);
}

/** A parsed write before its configuration file is read. */
export interface ProjectsMutationCommand {
  operation: ProjectMutationId;
  /** The input before the shared parse: numbers converted, the repository absolute. */
  input: Record<string, unknown>;
  /** The configuration file to read into the registration's `godotWeb`, absolute. */
  godotWebConfigFile?: string;
  idempotencyKey?: string; dataDir?: string; stateDir?: string;
}

/** A decimal integer argument, kept short so the conversion is exact; the shared parse checks its range. */
function integer(value: string, usage: () => Error): number {
  if (!/^(0|[1-9][0-9]{0,15})$/.test(value)) throw usage();
  return Number(value);
}

/**
 * The arguments after `projects` for one of the six writes. Pure: no file,
 * path, lock or socket is touched. `cwd` resolves a relative repository.
 */
export function parseProjectsMutationCommand(args: readonly string[], cwd: string = process.cwd()): ProjectsMutationCommand {
  const usage = () => new Error(PROJECTS_MUTATION_USAGE);
  const [verb, ...rest] = args;
  if (!isVerb(verb)) throw usage();
  let id: string | undefined;
  let flags = rest;
  if (POSITIONAL.has(verb)) {
    [id, ...flags] = rest;
    if (id === undefined || id.startsWith("--")) throw usage();
  }
  const allowed = VERB_FLAGS[verb];
  const values = new Map<string, string>();
  for (let index = 0; index < flags.length; index += 2) {
    const flag = flags[index]!, value = flags[index + 1];
    if (!allowed.includes(flag) || values.has(flag) || value === undefined) throw usage();
    values.set(flag, value);
  }
  const has = (flag: string) => values.has(flag);
  const get = (flag: string) => values.get(flag)!;
  const required = (flag: string) => { if (!has(flag)) throw usage(); return get(flag); };

  let input: Record<string, unknown>;
  let godotWebConfigFile: string | undefined;
  if (verb === "create" || verb === "attach") {
    const name = required("--name");
    const repository = verb === "attach" ? required("--repository") : has("--repository") ? get("--repository") : undefined;
    if (repository === undefined) {
      // The registration options mean nothing without a repository.
      if (REPOSITORY_FLAGS.some(has)) throw usage();
      input = { name };
    } else {
      if (repository === "") throw usage();
      const registration: Record<string, unknown> = { repositoryPath: isAbsolute(repository) ? repository : resolve(cwd, repository) };
      if (has("--port")) registration.port = integer(get("--port"), usage);
      if (has("--preset")) registration.launchPreset = get("--preset");
      if (has("--godot-web-config")) {
        const file = get("--godot-web-config");
        if (file === "") throw usage();
        godotWebConfigFile = resolve(cwd, file);
      }
      input = verb === "create" ? { name, registration } : { projectId: id, name, ...registration };
    }
  } else if (verb === "archive" || verb === "restore") {
    input = { projectId: id, expectedRevision: integer(required("--expected-revision"), usage) };
  } else if (verb === "move") {
    input = { registrationId: id, expectedMappingVersion: integer(required("--expected-mapping-version"), usage),
      destinationProjectId: required("--destination-project") };
  } else {
    input = { registrationId: id, expectedMappingVersion: integer(required("--expected-mapping-version"), usage) };
  }
  return {
    operation: VERBS[verb], input,
    ...(godotWebConfigFile !== undefined ? { godotWebConfigFile } : {}),
    ...(has("--idempotency-key") ? { idempotencyKey: get("--idempotency-key") } : {}),
    ...(has("--data-dir") ? { dataDir: get("--data-dir") } : {}),
    ...(has("--state-dir") ? { stateDir: get("--state-dir") } : {}),
  };
}

const refusal = (category: "invalid_request" | "payload_too_large", reason: string) => knowledgeInputRefusal(true, category, reason);

/** The bounded, strict JSON of a Godot Web configuration file. Never echoes its bytes or its name. */
export async function readGodotWebConfig(file: string): Promise<unknown> {
  const text = await readBoundedText(file, GODOT_WEB_CONFIG_FILE_BYTES, {
    tooLarge: () => refusal("payload_too_large", "godot_web_config_too_large"),
    unreadable: () => refusal("invalid_request", "godot_web_config_unreadable"),
    invalid: () => refusal("invalid_request", "godot_web_config_invalid"),
  });
  try { return parseStrictProviderJson(text, { maxDepth: PROJECT_MUTATION_MAX_DEPTH, maxFields: PROJECT_MUTATION_MAX_NODES }); }
  catch { throw refusal("invalid_request", "godot_web_config_invalid"); }
}

/**
 * The validated request of `command`: the configuration file read into its
 * place, then the shared `parseProjectMutation`. Its refusal is
 * `invalid_request`/`invalid_project_mutation` with effect `not_started`.
 */
export async function prepareProjectsMutation(command: ProjectsMutationCommand): Promise<ProjectMutationRequest & { idempotencyKey?: string }> {
  let raw = command.input;
  if (command.godotWebConfigFile !== undefined) {
    const godotWeb = await readGodotWebConfig(command.godotWebConfigFile);
    raw = command.operation === "project.create"
      ? { ...raw, registration: { ...(raw.registration as Record<string, unknown>), godotWeb } }
      : { ...raw, godotWeb };
  }
  let input: unknown;
  try { input = parseProjectMutation(command.operation, raw); }
  catch { throw refusal("invalid_request", PROJECT_MUTATION_INVALID_INPUT); }
  return { operation: command.operation, input, ...(command.idempotencyKey !== undefined ? { idempotencyKey: command.idempotencyKey } : {}) } as
    ProjectMutationRequest & { idempotencyKey?: string };
}

export interface ProjectsMutationDependencies {
  cwd?: string;
  socketTimeoutMs?: number;
  /** The lock-first runner; tests replace it. */
  run?: (command: ProjectMutationRequest & { idempotencyKey?: string }, paths: AppPaths, output: ThreadsCreateOutput, socketTimeoutMs?: number) => Promise<void>;
}

/**
 * `projects <write> ...`: parsing, the bounded configuration read and the
 * shared input parse happen before any lock, socket or store; then the
 * lock-first runner submits it once and prints the one safe answer.
 */
export async function runProjectsMutationCommand(args: readonly string[], output: ThreadsCreateOutput,
  dependencies: ProjectsMutationDependencies = {}): Promise<void> {
  const command = parseProjectsMutationCommand(args, dependencies.cwd);
  const request = await prepareProjectsMutation(command);
  const paths = resolveAppPaths(command.dataDir, command.stateDir);
  const run = dependencies.run ?? runProjectMutationCommand;
  await (dependencies.socketTimeoutMs === undefined ? run(request, paths, output) : run(request, paths, output, dependencies.socketTimeoutMs));
}

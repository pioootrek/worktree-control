import { parseStrictProviderJson } from "../server/modules/authentication";
import { resolveAppPaths } from "../server/paths";
import {
  isKnowledgeContentWrite, KNOWLEDGE_CONTENT_MAX_DEPTH, KNOWLEDGE_CONTENT_MAX_NODES, knowledgeContentNames, type KnowledgeContentName,
} from "../shared/contracts/knowledge-content";
import {
  isKnowledgeAttachmentName, isKnowledgeAttachmentWrite, KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, KNOWLEDGE_ATTACHMENT_MAX_DEPTH,
  knowledgeAttachmentNames, knowledgeAttachmentRequestBytes, type KnowledgeAttachmentName,
} from "../shared/contracts/knowledge-attachment-operations";
import { knowledgeInputRefusal, readBoundedText, runKnowledgeOperation, type ThreadsCreateOutput } from "./session-describe";

/**
 * `knowledge <name> [--json JSON | --input-file PATH|-] [--idempotency-key KEY]`
 * on the operations surface: the 26 Knowledge content operations and
 * `knowledge.create_thread` (D3-2b) and the five attachment operations
 * (D3-2c), lock-first like `knowledge threads create`. While a controller
 * owns the lock the request goes to its private socket; otherwise one offline
 * store runs it under the held lock. A failed owner request never becomes an
 * offline invocation, and no credential is read or sent: the socket's peer
 * and the held lock are the operator.
 *
 * - The input is one strict JSON object, read before the lock: `--json`
 *   verbatim, or a file (`-`: standard input) bounded while it is read. No
 *   field may repeat at any level. Its serialized form is bounded by the
 *   private socket's ceiling of the operation on every path
 *   (`knowledgeOperationInputBytes`): 256 KiB for a content write, 16 KiB for
 *   a read, the upload's 14,100,000 bytes and the manifest's 4 MiB. Nesting
 *   and fields stay within the ceiling the transports parse that operation
 *   with (`knowledgeOperationJsonCeiling`). The operation's own `parse` stays
 *   the one validation of its content: an embedded `idempotencyKey` or
 *   attribution is refused there, the upload's top-level key included.
 * - A write takes the optional `--idempotency-key`, sent as the
 *   `Idempotency-Key` header or handed to the offline runner, which refuses it
 *   without retention (`idempotency_unavailable`) before any effect. Among the
 *   attachment operations only `create_attachment` is a write. A read takes
 *   none: a key is a usage error before anything is submitted. The retry keys
 *   of a manifest (`check_attachment_batch`) stay in its entries.
 * - A socket reply is printed only when it is exactly the DTO the operation
 *   releases for this request: the definition's own projection and release
 *   allowlist over the input's resources must reproduce it unchanged. Any
 *   other 200 is `admin_invalid_response` for a read and an unknown outcome
 *   for a write, never retried. The reply is bounded by the operation's own
 *   result ceiling (`knowledgeOperationResponseBytes` in `session-describe`).
 * - `knowledge project` and `knowledge projects` are removed: `projects status`
 *   and `projects list` replace them. `archive_project`, `restore_project` and
 *   `link_runtime` are removed with the legacy `/api/knowledge` route (D3-3b):
 *   `projects archive` and `projects restore` replace the first two,
 *   `projects attach` and `projects move` the runtime link. Each removed name
 *   is refused with its replacement before its flags are read, and before any
 *   path, file, lock, store, socket or network request.
 */

/** The flags of a Knowledge operation command; each takes exactly the next argument, verbatim. */
const FLAGS: readonly string[] = Object.freeze(["--json", "--input-file", "--idempotency-key", "--data-dir", "--state-dir"]);
/** The private socket's raw request ceiling of a retained Knowledge write, enforced on every path. */
export const KNOWLEDGE_WRITE_INPUT_BYTES = 256 * 1024;
/** The private socket's ordinary request ceiling, which every Knowledge read has, enforced on every path. */
export const KNOWLEDGE_READ_INPUT_BYTES = 16 * 1024;
/**
 * The field ceiling the transports parse a manifest with: five fields for
 * each of at most 10,000 entries, plus 16 for the envelope and evidence.
 */
export const KNOWLEDGE_ATTACHMENT_BATCH_FIELDS = KNOWLEDGE_ATTACHMENT_MANIFEST_FILES * 5 + 16;
/** The transports' default JSON ceiling, which every other attachment input is parsed with. */
const ORDINARY_JSON = Object.freeze({ maxDepth: KNOWLEDGE_ATTACHMENT_MAX_DEPTH, maxFields: 128 });
/** The removed project reads and lifecycle writes, and their replacements. */
const REMOVED: Readonly<Record<string, string>> = Object.freeze({
  project: "knowledge project was removed. Use: projects status PROJECT_ID [--compact]",
  projects: "knowledge projects was removed. Use: projects list [--limit N] [--cursor CURSOR]",
  archive_project: "knowledge archive_project was removed. Use: projects archive PROJECT_ID --expected-revision N",
  restore_project: "knowledge restore_project was removed. Use: projects restore PROJECT_ID --expected-revision N",
  link_runtime: "knowledge link_runtime was removed. Use: projects attach PROJECT_ID --name NAME --repository PATH for a new registration,"
    + " or projects move REGISTRATION_ID --destination-project PROJECT_ID --expected-mapping-version N for an existing one",
});

/** The names this command refuses as removed, each with its replacement. */
export const REMOVED_KNOWLEDGE_OPERATIONS: readonly string[] = Object.freeze(Object.keys(REMOVED));

export type KnowledgeOperationName = KnowledgeContentName | "create_thread" | KnowledgeAttachmentName;
export type KnowledgeOperationId = `knowledge.${KnowledgeOperationName}`;

const USAGE = `Usage: knowledge <${["create_thread", ...knowledgeContentNames, ...knowledgeAttachmentNames].join("|")}> [--json JSON | --input-file PATH|-]`
  + " [--idempotency-key KEY (writes only)] [--data-dir PATH] [--state-dir PATH]";

const isContentName = (name: unknown): name is KnowledgeContentName =>
  typeof name === "string" && (knowledgeContentNames as readonly string[]).includes(name);
const isOperationName = (name: unknown): name is KnowledgeOperationName =>
  name === "create_thread" || isContentName(name) || isKnowledgeAttachmentName(name);
/** Whether the named operation is a retained write: the thread write, the eleven content writes and the upload. */
const isWrite = (name: KnowledgeOperationName): boolean =>
  name === "create_thread" || (isKnowledgeAttachmentName(name) ? isKnowledgeAttachmentWrite(name) : isKnowledgeContentWrite(name));

/**
 * The private socket's request ceiling of `knowledge.<name>`, in UTF-8 bytes,
 * enforced on every path: the upload's and the manifest's own allowances
 * from the shared attachment contract; 256 KiB for every other write; the
 * ordinary 16 KiB for every other read, the attachment list, policy and
 * download included.
 */
export function knowledgeOperationInputBytes(name: KnowledgeOperationName): number {
  if (name === "create_attachment" || name === "check_attachment_batch") return knowledgeAttachmentRequestBytes(name);
  return isWrite(name) ? KNOWLEDGE_WRITE_INPUT_BYTES : KNOWLEDGE_READ_INPUT_BYTES;
}

/**
 * The strict JSON ceiling the input of `knowledge.<name>` is parsed with: a
 * content input keeps the content parser's own; an attachment input has the
 * ceiling the transports parse it with, the manifest's 50,016 fields or the
 * default 128, within eight levels.
 */
export function knowledgeOperationJsonCeiling(name: KnowledgeOperationName): { readonly maxDepth: number; readonly maxFields: number } {
  if (name === "check_attachment_batch") return { maxDepth: KNOWLEDGE_ATTACHMENT_MAX_DEPTH, maxFields: KNOWLEDGE_ATTACHMENT_BATCH_FIELDS };
  if (isKnowledgeAttachmentName(name)) return ORDINARY_JSON;
  return { maxDepth: KNOWLEDGE_CONTENT_MAX_DEPTH, maxFields: KNOWLEDGE_CONTENT_MAX_NODES };
}

/** The operation name of `args` (after `knowledge`): the first argument that is neither a known flag nor its value. */
function commandName(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    if (FLAGS.includes(args[index]!)) { index++; continue; }
    return args[index];
  }
  return undefined;
}

/**
 * Whether `args` (after `knowledge`) name an operation of this command or a
 * removed name, so the entry point routes it here before the local import
 * commands and their path work. `threads create` is routed before this.
 */
export function isKnowledgeOperationsCommand(args: readonly string[]): boolean {
  const name = commandName(args);
  return isOperationName(name) || (name !== undefined && Object.prototype.hasOwnProperty.call(REMOVED, name));
}

/** Whether `args` (after `knowledge`) name a retained write, so its output reports a failed write as committed. */
export function isKnowledgeOperationsMutation(args: readonly string[]): boolean {
  const name = commandName(args);
  return isOperationName(name) && isWrite(name);
}

/**
 * The terminal refusal of a name this command owns or removed, for a caller
 * of the local import command (`runKnowledgeCommand`), which serves neither.
 */
export function legacyKnowledgeRefusal(name: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(REMOVED, name)) return REMOVED[name];
  if (isOperationName(name)) return `knowledge ${name} runs on the operations surface, through the private socket or the controller lock.`;
  return undefined;
}

export interface KnowledgeOperationCommand {
  name: KnowledgeOperationName;
  operation: KnowledgeOperationId;
  write: boolean;
  source: { json: string } | { file: string } | null;
  idempotencyKey?: string; dataDir?: string; stateDir?: string;
}

/**
 * The arguments after `knowledge`. Exactly one operation name, anywhere;
 * every flag takes exactly the next argument as its value, verbatim, even one
 * that starts with dashes. A flag given twice, an unknown flag, a second
 * name, a missing value, both `--json` and `--input-file`, or a key on a read
 * is a usage error. A removed name is refused before its flags are read.
 */
export function parseKnowledgeOperationCommand(args: readonly string[]): KnowledgeOperationCommand {
  const usage = () => new Error(USAGE);
  const named = commandName(args);
  if (named !== undefined && Object.prototype.hasOwnProperty.call(REMOVED, named)) throw new Error(REMOVED[named]);
  let name: string | undefined;
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (FLAGS.includes(arg)) {
      if (values.has(arg) || index + 1 >= args.length) throw usage();
      values.set(arg, args[++index]!);
      continue;
    }
    if (name !== undefined) throw usage();
    name = arg;
  }
  if (!isOperationName(name)) throw usage();
  if (values.has("--json") && values.has("--input-file")) throw usage();
  const write = isWrite(name);
  if (!write && values.has("--idempotency-key")) throw usage();
  return {
    name, operation: `knowledge.${name}`, write,
    source: values.has("--json") ? { json: values.get("--json")! } : values.has("--input-file") ? { file: values.get("--input-file")! } : null,
    ...(values.has("--idempotency-key") ? { idempotencyKey: values.get("--idempotency-key")! } : {}),
    ...(values.has("--data-dir") ? { dataDir: values.get("--data-dir")! } : {}),
    ...(values.has("--state-dir") ? { stateDir: values.get("--state-dir")! } : {}),
  };
}

const refusal = knowledgeInputRefusal;

/**
 * The input object of `command`, before the lock: `{}` without a source. The
 * text is bounded by the operation's ceiling as it is read
 * (`knowledgeOperationInputBytes`), then parsed as strict JSON (no duplicate
 * field; nesting and fields within `knowledgeOperationJsonCeiling`), must be
 * an object, and its serialization must fit the same ceiling. Without a
 * `name` the content ceilings of a write or a read apply. Never echoes a byte
 * of the input or the file name.
 */
export async function readKnowledgeOperationInput(command: Pick<KnowledgeOperationCommand, "write" | "source"> & { name?: KnowledgeOperationName },
  stdin?: AsyncIterable<unknown> & { destroy?(): void }): Promise<Record<string, unknown>> {
  const { write, source, name } = command;
  const limit = name !== undefined ? knowledgeOperationInputBytes(name) : write ? KNOWLEDGE_WRITE_INPUT_BYTES : KNOWLEDGE_READ_INPUT_BYTES;
  const ceiling = name !== undefined ? knowledgeOperationJsonCeiling(name) : { maxDepth: KNOWLEDGE_CONTENT_MAX_DEPTH, maxFields: KNOWLEDGE_CONTENT_MAX_NODES };
  const tooLarge = () => refusal(write, "payload_too_large", "request_too_large");
  let text: string;
  if (source === null) text = "{}";
  else if ("json" in source) {
    if (Buffer.byteLength(source.json, "utf8") > limit) throw tooLarge();
    text = source.json;
  } else {
    text = await readBoundedText(source.file, limit, {
      tooLarge,
      unreadable: () => refusal(write, "invalid_request", "input_file_unreadable"),
      invalid: () => refusal(write, "invalid_request", "invalid_json"),
    }, stdin);
  }
  let value: unknown;
  try { value = parseStrictProviderJson(text, ceiling); }
  catch { throw refusal(write, "invalid_request", "invalid_json"); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw refusal(write, "invalid_request", "invalid_input");
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > limit) throw tooLarge();
  return value as Record<string, unknown>;
}

// The command -------------------------------------------------------------------

/**
 * `knowledge <name> ...`: parsing and the bounded input read happen before
 * the lock; then `runKnowledgeOperation` runs it lock-first, printing only
 * the exact answer of this request.
 */
export async function runKnowledgeOperationCommand(args: readonly string[], output: ThreadsCreateOutput,
  stdin?: AsyncIterable<unknown> & { destroy?(): void }, socketTimeoutMs = 15_000): Promise<void> {
  const command = parseKnowledgeOperationCommand(args);
  const paths = resolveAppPaths(command.dataDir, command.stateDir);
  const input = await readKnowledgeOperationInput({ name: command.name, write: command.write, source: command.source }, stdin);
  await runKnowledgeOperation({ name: command.name, write: command.write, input,
    ...(command.idempotencyKey !== undefined ? { idempotencyKey: command.idempotencyKey } : {}) }, paths, output, socketTimeoutMs);
}

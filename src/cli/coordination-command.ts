import { randomUUID } from "node:crypto";
import { z } from "zod";

import {
  assertPrivateAdminSocket, COORDINATION_OPERATOR_HEADER, parseCoordinationOperator, requestAdminSocket,
  type AdminReplyHeaders, type CoordinationOperatorFacts,
} from "../server/admin-socket";
import { OperationError, publicError } from "../server/modules/operations";
import { resolveAppPaths, type AppPaths } from "../server/paths";
import type { ErrorCategory } from "../shared/contracts/operations";
import { OperatorSessionFileError, readOperatorSession, removeOperatorSession, saveOperatorSession, type OperatorSessionFile } from "./coordination-file";
import { carriesCoordinationHeaders, mutationReplyDecoder, operatorSessionReason, SessionDescribeError, type ThreadsCreateOutput } from "./session-describe";

/**
 * `session open|renew|close` (D1c-2): the online unix operator's explicit
 * coordination session lifecycle. Online only: every verb goes to the running
 * controller's private socket, checked before anything is sent, and an
 * unavailable controller is a refusal, never an offline fallback that would
 * change the binding. The controller lock is not taken. Each request is
 * exactly `{}`; the session is presented only in headers, never in an
 * argument, the body, a diagnostic or the output. Output is the public session
 * ID with the applicable timestamp.
 *
 * - `open` refuses while a file is saved, sends a fresh random
 *   `Idempotency-Key`, and saves the file only from a fresh answer that
 *   delivered the secret with the operator facts. A lost answer is repaired
 *   by a new open; the unused session expires at its first-use deadline.
 * - `renew` and `close` present the saved file. A missing, malformed or
 *   unsafe file is refused before any request. A refusal, an unknown outcome
 *   or an invalid answer keeps the file; only a confirmed close of the same
 *   session removes it, and only while it still holds that session.
 */
export const COORDINATION_USAGE = "Usage: session open|renew|close [--data-dir PATH] [--state-dir PATH]";

export type CoordinationVerb = "open" | "renew" | "close";
const VERBS: readonly string[] = Object.freeze(["open", "renew", "close"]);
const PATH_FLAGS: readonly string[] = Object.freeze(["--data-dir", "--state-dir"]);
/** The three answers are a few hundred bytes; a larger one is refused while it is read. */
const REPLY_LIMIT = 16 * 1024;

export interface CoordinationCommand { verb: CoordinationVerb; dataDir?: string; stateDir?: string }

/** Whether the arguments after `session` name a lifecycle verb; `describe` and anything else keep their own handling. */
export function isCoordinationCommand(args: readonly string[]): boolean {
  return args[0] !== undefined && VERBS.includes(args[0]);
}

/**
 * The arguments after `session`: one verb, then only `--data-dir` and
 * `--state-dir`, each at most once and each taking the next argument
 * verbatim. Nothing else is accepted, so no secret can be passed as an
 * argument; a usage error echoes no value.
 */
export function parseCoordinationCommand(args: readonly string[]): CoordinationCommand {
  const usage = () => new Error(COORDINATION_USAGE);
  const [verb, ...rest] = args;
  if (verb === undefined || !VERBS.includes(verb) || rest.length % 2 !== 0) throw usage();
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]!, value = rest[index + 1]!;
    if (!PATH_FLAGS.includes(flag) || values.has(flag)) throw usage();
    values.set(flag, value);
  }
  return {
    verb: verb as CoordinationVerb,
    ...(values.has("--data-dir") ? { dataDir: values.get("--data-dir")! } : {}),
    ...(values.has("--state-dir") ? { stateDir: values.get("--state-dir")! } : {}),
  };
}

// ---------------------------------------------------------------------------
// Refusals

const refusal = (category: ErrorCategory, reason: string, effect: "not_started" | "committed") =>
  new SessionDescribeError(publicError(new OperationError(category, reason, { effect })));
/** Nothing was sent, or the controller never received it. */
const notStarted = (category: ErrorCategory, reason: string) => refusal(category, reason, "not_started");
const unknownOutcome = () => new SessionDescribeError(publicError(new OperationError("outcome_unknown", "admin_outcome_unknown", { effect: "unknown" })));
const committedOutputFailure = () => refusal("unavailable", "output_unavailable", "committed");

/** A file refusal before any request: its fixed reason, never its path or content. */
function fileRefusal(error: unknown): SessionDescribeError {
  const code = error instanceof OperatorSessionFileError ? error.code : undefined;
  const category: ErrorCategory = code === "exists" || code === "changed" ? "conflict" : code === "busy" ? "busy" : "unavailable";
  return notStarted(category, operatorSessionReason(error));
}

function savedSession(paths: AppPaths): OperatorSessionFile | null {
  try { return readOperatorSession(paths.stateDirectory); } catch (error) { throw fileRefusal(error); }
}

/** The socket check before anything is sent, secret or not: a refusal here means nothing was submitted. */
function privateSocket(paths: AppPaths): void {
  try { assertPrivateAdminSocket(paths.adminSocketPath); } catch (error) {
    throw notStarted("unavailable", (error as { code?: unknown }).code === "admin_socket_missing" ? "admin_socket_missing" : "admin_socket_unsafe");
  }
}

/**
 * A failed exchange. A typed answer of the controller passes through. A
 * connection that never opened, or a presentation refused before
 * connecting, submitted nothing. Anything else, a broken socket, a timeout,
 * an oversized or invalid answer, is an unknown outcome: no file changes.
 */
function exchangeFailure(cause: unknown): SessionDescribeError {
  if (cause instanceof SessionDescribeError) return cause;
  const code = (cause as { code?: unknown } | null)?.code;
  if (code === "ENOENT") return notStarted("unavailable", "admin_socket_missing");
  if (code === "ECONNREFUSED") return notStarted("unavailable", "admin_socket_refused");
  if (code === "admin_invalid_request") return notStarted("invalid_request", "admin_invalid_request");
  return unknownOutcome();
}

const invalidReply = () => Object.assign(new Error("Invalid admin response."), { code: "admin_invalid_response" });

// ---------------------------------------------------------------------------
// Answers

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** A canonical UTC instant that round-trips through `Date`. */
const instant = z.string().refine(value => {
  if (!INSTANT.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
});
const sessionId = z.string().regex(SESSION_ID);
const opened = z.object({ sessionId, secret: z.string(), expiresAt: instant }).strict()
  .refine(value => value.secret.length === 105 && value.secret.startsWith(`wcs_${value.sessionId}_`) && /^[0-9a-f]{64}$/.test(value.secret.slice(41)));
const receipt = z.object({ sessionId }).strict();
const renewed = z.object({ sessionId, expiresAt: instant }).strict();
const closed = z.object({ sessionId, closedAt: instant }).strict();

type Opened = { session: OperatorSessionFile; expiresAt: string };

/**
 * The answer of `coordination.open`. Only a fresh success that delivered the
 * secret, with exactly one canonical `Coordination-Operator` header and no
 * `Coordination-Session` header, yields a session. A receipt without the
 * secret is a committed open whose secret this command never received;
 * anything else is invalid.
 */
function decodeOpen(status: number | undefined, value: unknown, headers: AdminReplyHeaders): Opened {
  const operators = headers(COORDINATION_OPERATOR_HEADER);
  if (carriesCoordinationHeaders(headers, false)) throw invalidReply();
  if (status !== 200) {
    if (operators.length !== 0) throw invalidReply();
    mutationReplyDecoder(() => false)(status, value);
    throw invalidReply();
  }
  if (receipt.safeParse(value).success) {
    if (operators.length !== 0) throw invalidReply();
    throw refusal("unavailable", "coordination_secret_not_delivered", "committed");
  }
  const parsed = opened.safeParse(value);
  const facts: CoordinationOperatorFacts | undefined = operators.length === 1 ? parseCoordinationOperator(operators[0]) : undefined;
  if (!parsed.success || facts === undefined) throw invalidReply();
  const { installationId, mode, policyGeneration } = facts;
  return { session: Object.freeze({ sessionId: parsed.data.sessionId, secret: parsed.data.secret, installationId, mode, policyGeneration }),
    expiresAt: parsed.data.expiresAt };
}

/** The answer of `coordination.renew` or `coordination.close` for the presented session: no coordination header, the same session ID. */
function presentedDecoder<T extends { sessionId: string }>(schema: z.ZodType<T>, session: OperatorSessionFile) {
  return (status: number | undefined, value: unknown, headers: AdminReplyHeaders): T => {
    if (carriesCoordinationHeaders(headers, true)) throw invalidReply();
    if (status !== 200) {
      mutationReplyDecoder(() => false)(status, value);
      throw invalidReply();
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success || parsed.data.sessionId !== session.sessionId) throw invalidReply();
    return parsed.data;
  };
}

// ---------------------------------------------------------------------------
// Command

export interface CoordinationCommandOptions {
  /** The socket request deadline; tests shorten it. */
  timeoutMs?: number;
  /** The `Idempotency-Key` of `open`; a fresh `randomUUID()` unless a test supplies one. */
  idempotencyKey?: () => string;
}

/**
 * Runs `session open|renew|close`. `output` is the finite command output of
 * the retained mutations: written only after the outcome is known, a failed
 * write reports the committed effect.
 */
export async function runCoordinationCommand(args: readonly string[], output: ThreadsCreateOutput, options: CoordinationCommandOptions = {}): Promise<void> {
  const command = parseCoordinationCommand(args);
  const paths = resolveAppPaths(command.dataDir, command.stateDir);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const emit = (value: Record<string, string>) => {
    try { output.write(JSON.stringify(value, null, 2)); } catch { throw committedOutputFailure(); }
  };

  if (command.verb === "open") {
    // Never overwrite: a saved session, valid or not, refuses before anything is sent.
    if (savedSession(paths) !== null) throw notStarted("conflict", "operator_session_exists");
    privateSocket(paths);
    let result: Opened;
    try {
      result = await requestAdminSocket(paths.adminSocketPath, {}, timeoutMs, REPLY_LIMIT, {
        path: "/api/operations/coordination.open", idempotencyKey: (options.idempotencyKey ?? randomUUID)(), decode: decodeOpen,
      }) as Opened;
    } catch (cause) { throw exchangeFailure(cause); }
    // The session exists now. A file that cannot be saved loses its secret; that unused session expires.
    try { saveOperatorSession(paths.stateDirectory, result.session); }
    catch (error) { throw refusal("unavailable", error instanceof OperatorSessionFileError && error.code === "exists" ? "operator_session_exists" : "operator_session_not_saved", "committed"); }
    emit({ sessionId: result.session.sessionId, expiresAt: result.expiresAt });
    return;
  }

  const session = savedSession(paths);
  if (session === null) throw notStarted("not_found", "operator_session_missing");
  privateSocket(paths);
  const presentation = { secret: session.secret, operator: session };
  if (command.verb === "renew") {
    let result: z.infer<typeof renewed>;
    try {
      result = await requestAdminSocket(paths.adminSocketPath, {}, timeoutMs, REPLY_LIMIT, {
        path: "/api/operations/coordination.renew", coordination: presentation, decode: presentedDecoder(renewed, session),
      }) as z.infer<typeof renewed>;
    } catch (cause) { throw exchangeFailure(cause); }
    emit({ sessionId: result.sessionId, expiresAt: result.expiresAt });
    return;
  }
  let result: z.infer<typeof closed>;
  try {
    result = await requestAdminSocket(paths.adminSocketPath, {}, timeoutMs, REPLY_LIMIT, {
      path: "/api/operations/coordination.close", coordination: presentation, decode: presentedDecoder(closed, session),
    }) as z.infer<typeof closed>;
  } catch (cause) { throw exchangeFailure(cause); }
  // Confirmed closed: remove the file only while it still holds this session.
  try { removeOperatorSession(paths.stateDirectory, session); }
  catch { throw refusal("unavailable", "operator_session_retained", "committed"); }
  emit({ sessionId: result.sessionId, closedAt: result.closedAt });
}

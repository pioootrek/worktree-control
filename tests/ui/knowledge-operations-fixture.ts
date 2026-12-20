import type { Page, Request } from "@playwright/test";
import type { ControllerDashboardResponse } from "../../src/shared/contracts";
import { isLegacyKnowledgeOperation } from "../../src/shared/contracts/knowledge";
import { isKnowledgeContentWrite, knowledgeContentNames, parseKnowledgeContent, type KnowledgeContentName } from "../../src/shared/contracts/knowledge-content";
import { COORDINATION_HEADER, operationRefusal, type OperationAnswer } from "./coordination-fixture";
import { mountDashboard, type FixtureRegistry } from "./dashboard-fixture";

/**
 * The Knowledge surface of the installation dashboard as the controller serves it after D3-2b, for the
 * static-export fixtures. It runs in Node, never in the page, and answers through `mountDashboard`, so
 * every Knowledge request first passes that fixture's credential rules and coordination admission.
 *
 * - The 26 content operations and `knowledge.create_thread` are `POST /api/operations/knowledge.<name>`
 *   with the raw input as the body. A content input must pass the contract's own parser
 *   (`parseKnowledgeContent`); thread creation takes exactly `{projectId, title, body}`. A write carries its
 *   key in `Idempotency-Key` alone, in the runner's grammar; a read carries none. A committed write is
 *   retained under its key: the same key and body replays the retained answer without running any handler,
 *   another body is `conflict`/`idempotency_conflict`. A refusal retains nothing.
 * - A content write answers `{ value }` and thread creation `{ thread }`; a read answers its object.
 * - The legacy `POST /api/knowledge` route serves the eight deferred names only (project archive, restore,
 *   runtime linking and the attachment family), with the session's credential and neither a coordination
 *   presentation nor an idempotency header.
 *
 * Anything else the page sends to either route is a violation: it is answered as the controller would
 * refuse it, recorded in `violations` and copied into the dashboard's `errors`, which the tests assert empty.
 * Project discovery (`project.list`, `project.status`) and `session.describe` stay with `mountDashboard`'s
 * registry; a handler may still answer them, for example to refuse one read.
 */

export const KNOWLEDGE_OPERATION_NAMES: readonly string[] = Object.freeze([...knowledgeContentNames, "create_thread"]);
const isKnowledgeName = (name: string): name is KnowledgeContentName | "create_thread" => KNOWLEDGE_OPERATION_NAMES.includes(name);
export const isKnowledgeWriteName = (name: string): boolean =>
  name === "create_thread" || (isKnowledgeName(name) && isKnowledgeContentWrite(name as KnowledgeContentName));

/** The runner's idempotency key grammar. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const JSON_TYPE = /^application\/json\b/i;
const KNOWLEDGE_PREFIX = "knowledge.";

/** One admitted request to `/api/operations/knowledge.*`, as the fixture received it. */
export interface KnowledgeCall {
  /** The operation's suffix, such as `tasks` or `create_thread`. */
  name: string;
  input: Record<string, unknown>;
  idempotencyKey: string | null;
  authorization: string | null;
  cookie: string | null;
  productToken: string | null;
  /** The `Coordination-Session` header, or null for an unbound request. */
  coordination: string | null;
}

/** One request to the legacy `/api/knowledge` route. */
export interface LegacyKnowledgeCall {
  operation: string;
  input: Record<string, unknown>;
  authorization: string | null;
  cookie: string | null;
  productToken: string | null;
  coordination: string | null;
  idempotencyKey: string | null;
}

/**
 * What a handler makes of a request: `{ result }` succeeds through the controller's envelope (a write is
 * retained under its key), an `OperationAnswer` is sent exactly as given and retains nothing, `"abort"` drops
 * the connection, and `undefined` leaves the request to the next handler.
 */
export type KnowledgeOutcome = { result: unknown } | OperationAnswer | "abort" | undefined;
/** Answers a request to `/api/operations/<operation>`; `call.name` is the Knowledge suffix or the whole ID of another operation. */
export type KnowledgeHandler = (call: KnowledgeCall, request: Request) => KnowledgeOutcome | Promise<KnowledgeOutcome>;
/**
 * A legacy answer. `settled` runs once the fixture's fulfilment ends, with `false` when the page had already abandoned
 * the request.
 */
export interface LegacyAnswer { status?: number; json: unknown; settled?: (delivered: boolean) => void }
/** Answers a legacy request: a `LegacyAnswer`, `"abort"`, or `undefined` for the next handler. */
export type LegacyHandler = (call: LegacyKnowledgeCall) => LegacyAnswer | "abort" | undefined | Promise<LegacyAnswer | "abort" | undefined>;

/** The controller's released refusals the views map, each with the effect its operation may release. */
export const knowledgeRefusal = {
  notFound: () => operationRefusal("not_found", 404, "resource_not_found", "none"),
  forbidden: (reason = "permission_denied") => operationRefusal("forbidden", 403, reason, "none"),
  unauthenticated: (reason = "invalid_credential") => operationRefusal("unauthenticated", 401, reason, "reauthenticate"),
  /** A read's retryable unavailability, or a write's with `not_started`. */
  unavailable: (effect: string | null = null) => operationRefusal("unavailable", 503, "temporarily_unavailable", "retry", effect),
  revisionConflict: () => operationRefusal("conflict", 409, "revision_conflict", "none", "not_started"),
  idempotencyConflict: () => operationRefusal("conflict", 409, "idempotency_conflict", "none", "not_started"),
  invalidInput: (effect: string | null = null) => operationRefusal("invalid_request", 400, "invalid_input", "none", effect),
  /** A write refused as stale at its final phase, after its effect committed. */
  coordinationClosedAfterCommit: () => operationRefusal("unauthenticated", 401, "coordination_session_not_live", "reauthenticate", "committed"),
};

export interface KnowledgeOperationsFixture {
  /** Every admitted Knowledge request on the operations surface, in arrival order. */
  calls: KnowledgeCall[];
  /** Every request to the legacy route, in arrival order. */
  legacy: LegacyKnowledgeCall[];
  /** Requests the controller would refuse because the page broke the contract; also copied into the dashboard's `errors`. */
  violations: string[];
  /** Keys of committed writes and the body each was committed with. */
  committed: Map<string, { name: string; body: string }>;
  /** Registers a handler before the earlier ones; returns its removal. */
  handle(handler: KnowledgeHandler): () => void;
  /** Registers a legacy handler before the earlier ones; returns its removal. */
  handleLegacy(handler: LegacyHandler): () => void;
  /** The next write that commits keeps its effect and retained answer, but its connection drops before the answer. */
  loseNextWrite(): void;
  /** The `mountDashboard` hook: answers one admitted request, or null to leave it to the registry. */
  serve(request: Request, operation: string): Promise<OperationAnswer | "abort" | null>;
  /** Installs the legacy route on `page`; `mountKnowledgeDashboard` does this before the first page load. */
  installLegacy(page: Page): Promise<void>;
  /** Copies violations into `sink` from now on (the dashboard's `errors`), including the ones already recorded. */
  report(sink: string[]): void;
}

const headerOf = (request: Request, name: string) => request.headers()[name] ?? null;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export function createKnowledgeOperations(): KnowledgeOperationsFixture {
  const handlers: KnowledgeHandler[] = [];
  const legacyHandlers: LegacyHandler[] = [];
  const retained = new Map<string, { name: string; body: string; answer: OperationAnswer }>();
  const sinks: string[][] = [];
  let loseWrite = false;

  const violation = (message: string) => {
    fixture.violations.push(message);
    for (const sink of sinks) sink.push(message);
  };
  const register = <T>(list: T[], handler: T) => {
    list.unshift(handler);
    return () => { const index = list.indexOf(handler); if (index >= 0) list.splice(index, 1); };
  };

  /** The controller's refusal of an input the contract does not admit, or null when the request is well formed. */
  const contractRefusal = (name: string, request: Request, body: unknown, key: string | null): OperationAnswer | null => {
    const write = isKnowledgeWriteName(name);
    const effect = write ? "not_started" : null;
    if (!JSON_TYPE.test(headerOf(request, "content-type") ?? "")) {
      violation(`knowledge.${name}: content type ${headerOf(request, "content-type")}`);
      return operationRefusal("invalid_request", 400, "unsupported_media_type", "none", effect);
    }
    if (write && (key === null || !IDEMPOTENCY_KEY.test(key))) {
      violation(`knowledge.${name}: write without a valid Idempotency-Key`);
      return operationRefusal("invalid_request", 400, "idempotency_key_required", "none", effect);
    }
    if (!write && key !== null) {
      violation(`knowledge.${name}: read with an Idempotency-Key`);
      return operationRefusal("invalid_request", 400, "idempotency_not_supported", "none");
    }
    if (!isObject(body)) {
      violation(`knowledge.${name}: body is not a JSON object`);
      return knowledgeRefusal.invalidInput(effect);
    }
    if (Object.hasOwn(body, "idempotencyKey")) {
      violation(`knowledge.${name}: idempotencyKey inside the input`);
      return knowledgeRefusal.invalidInput(effect);
    }
    if (name === "create_thread") {
      if (!exactKeys(body, ["projectId", "title", "body"]) || [body.projectId, body.title, body.body].some(value => typeof value !== "string" || !value.trim())) {
        violation(`knowledge.create_thread: input ${JSON.stringify(body)}`);
        return knowledgeRefusal.invalidInput(effect);
      }
      return null;
    }
    try { parseKnowledgeContent(name as KnowledgeContentName, body); } catch {
      violation(`knowledge.${name}: input refused by the contract ${JSON.stringify(body)}`);
      return knowledgeRefusal.invalidInput(effect);
    }
    return null;
  };

  /** The controller's success envelope of one operation's result. */
  const envelope = (name: string, result: unknown): OperationAnswer =>
    ({ status: 200, json: name === "create_thread" ? { thread: result } : isKnowledgeWriteName(name) ? { value: result } : result });

  const runHandlers = async (call: KnowledgeCall, request: Request): Promise<KnowledgeOutcome> => {
    for (const handler of [...handlers]) {
      const outcome = await handler(call, request);
      if (outcome !== undefined) return outcome;
    }
    return undefined;
  };

  const fixture: KnowledgeOperationsFixture = {
    calls: [],
    legacy: [],
    violations: [],
    committed: new Map(),
    handle: handler => register(handlers, handler),
    handleLegacy: handler => register(legacyHandlers, handler),
    loseNextWrite() { loseWrite = true; },
    report(sink) {
      sinks.push(sink);
      sink.push(...fixture.violations);
    },
    async serve(request, operation) {
      let body: unknown;
      try { body = request.postDataJSON(); } catch { body = request.postData(); }
      const call: KnowledgeCall = {
        name: operation.startsWith(KNOWLEDGE_PREFIX) ? operation.slice(KNOWLEDGE_PREFIX.length) : operation,
        input: isObject(body) ? body : {}, idempotencyKey: headerOf(request, "idempotency-key"),
        authorization: headerOf(request, "authorization"), cookie: headerOf(request, "cookie"),
        productToken: headerOf(request, "x-worktree-control-token"), coordination: headerOf(request, COORDINATION_HEADER),
      };
      // Project discovery and the description stay with the registry unless a handler answers them.
      if (!operation.startsWith(KNOWLEDGE_PREFIX)) {
        const outcome = await runHandlers(call, request);
        if (outcome === undefined) return null;
        if (outcome === "abort") return "abort";
        return "result" in outcome ? { status: 200, json: outcome.result } : outcome;
      }
      const { name } = call;
      if (!isKnowledgeName(name)) {
        violation(`${operation}: not an operation of the Knowledge family`);
        return operationRefusal("not_found", 404, "unknown_operation", "none");
      }
      fixture.calls.push(call);
      const refused = contractRefusal(name, request, body, call.idempotencyKey);
      if (refused) return refused;
      const write = isKnowledgeWriteName(name);
      const fingerprint = JSON.stringify(body);
      if (write) {
        const earlier = retained.get(call.idempotencyKey!);
        // The runner replays a completed request with the same key and input, and refuses another input.
        if (earlier) return earlier.name === name && earlier.body === fingerprint ? earlier.answer : knowledgeRefusal.idempotencyConflict();
      }
      const outcome = await runHandlers(call, request);
      if (outcome === undefined) {
        violation(`${operation}: no fixture answer for ${fingerprint}`);
        return knowledgeRefusal.notFound();
      }
      if (outcome === "abort") return "abort";
      if (!("result" in outcome)) {
        const error: unknown = isObject(outcome.json) ? outcome.json.error : undefined;
        if (!write && isObject(error) && error.effect !== null && error.effect !== undefined) violation(`${operation}: a read refusal released an effect`);
        return outcome;
      }
      // A retained answer is a snapshot: later changes of the test's model never reach a replay.
      const answer = envelope(name, write ? structuredClone(outcome.result) : outcome.result);
      if (write) {
        retained.set(call.idempotencyKey!, { name, body: fingerprint, answer });
        fixture.committed.set(call.idempotencyKey!, { name, body: fingerprint });
        if (loseWrite) { loseWrite = false; return "abort"; }
      }
      return answer;
    },
    async installLegacy(page) {
      await page.route("**/api/knowledge", async route => {
        const request = route.request();
        let parsed: unknown;
        try { parsed = request.postDataJSON(); } catch { parsed = null; }
        const operation = isObject(parsed) && typeof parsed.operation === "string" ? parsed.operation : "";
        const call: LegacyKnowledgeCall = {
          operation, input: isObject(parsed) && isObject(parsed.input) ? parsed.input : {},
          authorization: headerOf(request, "authorization"), cookie: headerOf(request, "cookie"), productToken: headerOf(request, "x-worktree-control-token"),
          coordination: headerOf(request, COORDINATION_HEADER), idempotencyKey: headerOf(request, "idempotency-key"),
        };
        fixture.legacy.push(call);
        const refuse = (message: string, status = 404, code = "unknown_operation") => {
          violation(`/api/knowledge ${operation || "(no operation)"}: ${message}`);
          return route.fulfill({ status, json: { code, error: "Refused by the fixture." } }).catch(() => undefined);
        };
        if (request.method() !== "POST") return refuse(`method ${request.method()}`, 405, "method_not_allowed");
        if (!isLegacyKnowledgeOperation(operation)) return refuse("this operation left the legacy route in D3-2b");
        if (call.coordination !== null) return refuse("presented a coordination session", 400, "invalid_request");
        if (call.idempotencyKey !== null) return refuse("sent an Idempotency-Key header", 400, "invalid_request");
        if (call.productToken !== null) return refuse("sent the product header", 401, "invalid_credential");
        for (const handler of [...legacyHandlers]) {
          const answer = await handler(call);
          if (answer === undefined) continue;
          // The page may abandon a superseded request before the fixture answers.
          if (answer === "abort") return route.abort("failed").catch(() => undefined);
          const delivered = await route.fulfill({ status: answer.status ?? 200, json: answer.json }).then(() => true, () => false);
          answer.settled?.(delivered);
          return;
        }
        // A record's attachment disclosure lists nothing unless a test says otherwise.
        if (operation === "attachments") return route.fulfill({ json: { items: [], nextOffset: null } }).catch(() => undefined);
        return refuse("no fixture answer");
      });
    },
  };
  return fixture;
}

/**
 * Answers the next request of `name` (a Knowledge suffix or another operation's ID) once with `outcome`, whoever
 * sends it. Discovery reads are the shell's operations too, so a test arms this right before a Knowledge action
 * while the shell is idle.
 */
export function answerOnce(knowledge: KnowledgeOperationsFixture, name: string, outcome: Exclude<KnowledgeOutcome, undefined>) {
  let armed = true;
  const remove = knowledge.handle(call => {
    if (!armed || call.name !== name) return undefined;
    armed = false;
    remove();
    return outcome;
  });
  return { consumed: () => !armed };
}

/** A Knowledge project of the registry without registrations, as `project.list` and `project.status` release it. */
export const knowledgeRegistryProject = (projectId: string, name: string, status: "active" | "archived" = "active") =>
  ({ projectId, name, status, registrationIds: [] as string[] });

/**
 * `mountDashboard` with the Knowledge surface: the operations hook, the registry the views discover
 * their projects in, and the legacy route; violations reach the returned `errors`.
 */
export async function mountKnowledgeDashboard(page: Page, data: ControllerDashboardResponse,
  options: NonNullable<Parameters<typeof mountDashboard>[2]> & { registry: FixtureRegistry }, knowledge: KnowledgeOperationsFixture = createKnowledgeOperations()) {
  const dashboard = await mountDashboard(page, data, {
    ...options, operationApi: (request, operation) => knowledge.serve(request, operation),
    // Registered after the fixture's catch-all, so it takes precedence, and before the first page load.
    beforeGoto: async () => { await knowledge.installLegacy(page); await options.beforeGoto?.(); },
  });
  knowledge.report(dashboard.errors);
  return { ...dashboard, knowledge, registry: options.registry };
}

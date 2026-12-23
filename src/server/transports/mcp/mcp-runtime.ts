import { registerScopedVerificationTools } from "./scoped-verification-tools";
import type { DevVaultOperations } from "@/server/modules/dev-vault";
import { registerDevVaultTools } from "./dev-vault-tools";
import { testPresetTimeoutSchema, testHistorySchema, testMetricsSchema, testSummarySchema, testComparisonSchema } from "@/server/modules/verification";
import type { McpDiagnosticsSnapshot, McpSessionDiagnostics } from "@/shared/contracts/mcp-diagnostics";
import { registerRemoteVerificationTools } from "./remote-verification-tools";
import { registerScopedRuntimeTools, type ScopedSessionPort } from "./scoped-runtime-tools";
import { registerScopedConfigurationTools } from "./scoped-configuration-tools";
import { ScopedRuntimeError } from "../../modules/runtime";
import { McpDiagnostics, type McpSessionObservation, type McpCloseReason } from "../../mcp-diagnostics";
import { randomUUID } from "node:crypto";
import { admissionOf, databaseAdmissionFailure } from "../../database-admission";
import type { IncomingMessage, ServerResponse } from "node:http";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ErrorCode, McpError, isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";

import packageJson from "../../../../package.json";
import { runStatusWaitSchema, testPresetArgsSchema } from "@/shared/contracts/scoped-verification";
import { localizeServerMessage } from "../../../i18n/server-errors";
import type { ControlService } from "../../control-service";
import type { ControllerAuthentication } from "../../modules/identity";
import { registerScopedDiagnosticsTools } from "./scoped-diagnostics-tools";
import { McpSessionGovernor, type GovernedMcpSession, type McpPolicyCloseReason } from "../../modules/mcp-sessions";

interface McpSession {
  observation: McpSessionObservation;
  closeReason: McpCloseReason;
  authentication: ControllerAuthentication;
  authenticationKey: string;
  owner: string;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  configurationOperations: Map<string, ConfigurationOperationEntry>;
  /** Admission, liveness and drain policy owned by the mcp-sessions module. */
  governed: GovernedMcpSession;
  /** No new work: set when a policy close begins draining or the session closes. */
  closing: boolean;
  /** Final disposal ran; late settlements release their own resources. */
  closed: boolean;
  cleanedUp: boolean;
  closeAnnounced: boolean;
  /** Call responses still awaiting the SDK; answered with an unknown outcome if the session closes first. */
  pendingCalls: Map<ServerResponse, unknown>;
  /** The shared budget found this session's credential permanently revoked. */
  revoked: boolean;
  /** The initialize's HTTP response until that initialize returns; destroyed, its client left before learning the session ID. */
  initializeResponse: ServerResponse | null;
}

/**
 * The shared logical-session budget's decision for one legacy session, as
 * bootstrap's coordination budget answers it. On success `release` (when
 * present) ends the shared lease; the runtime calls it exactly once, when the
 * closed session's accepted work and responses have settled.
 */
export type McpSharedSessionDecision =
  | { allowed: true; release?: () => void }
  | { allowed: false; scope: "global" | "credential" | "rate"; retryAfterSeconds: number };

/**
 * Admission of one legacy session in the shared legacy/new logical-session
 * budget. Synchronous, and called only inside the initialize's core database
 * admission, with the authentication verified in that same admission.
 * `onRevoked` is called at most once, at a later admission that finds the
 * credential permanently revoked; it must not touch the database. `undefined`
 * means no shared budget exists (a standalone legacy controller without the
 * operations runtime): the legacy governor alone admits.
 */
export type McpSharedSessionAdmission = (authentication: ControllerAuthentication, onRevoked: () => void) => McpSharedSessionDecision | undefined;

/** Verifies this request's credentials again; synchronous, run by the runtime inside a core database admission. */
export type McpRequestAuthentication = () => ControllerAuthentication | null;

/** Upper bound of a shared-budget refusal's Retry-After, in seconds. */
const SHARED_RETRY_AFTER_LIMIT = 3600;
const SHARED_RETRY_AFTER_DEFAULT = 60;

type SharedAdmission =
  | { allowed: true; release: () => void }
  | { allowed: false; scope: "global" | "credential" | "rate"; retryAfterSeconds: number };

type InitializeAdmission =
  | { kind: "unauthenticated" }
  | { kind: "shared-refused"; scope: "global" | "credential" | "rate"; retryAfterSeconds: number }
  | { kind: "refused"; scope: "global" | "credential"; limit: number }
  | { kind: "created"; session: McpSession; revokedEarly: boolean };

/** What an initialize admitted: its governed slot, its session once constructed, and the settle of the initialize's own work hold. */
interface InitializeHolds { governed?: GovernedMcpSession; session?: McpSession; settle?: () => void }

/** An immutable copy of a verified authentication; the session keeps this, never the resolver's object. */
function frozenAuthentication(authentication: ControllerAuthentication): ControllerAuthentication {
  if (authentication.kind === "legacy") return Object.freeze({ kind: "legacy" as const });
  const { principalId, principalKind, credentialId, authenticationMethod } = authentication.actor;
  const actor = Object.freeze({ principalId, principalKind, credentialId, authenticationMethod });
  return Object.freeze(authentication.kind === "principal" ? { kind: "principal" as const, actor } : { kind: "installation" as const, actor });
}

function unauthenticated(response: ServerResponse): void {
  response.writeHead(401, { "Content-Type": "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff" });
  response.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "A valid MCP bearer token is required." }, id: null }));
}

interface ConfigurationOperationEntry {
  fingerprint: string;
  promise: Promise<{ replayed: boolean }>;
  settled: boolean;
  counted: boolean;
}

function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function jsonContent(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

async function english<T>(operation: () => T | Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(localizeServerMessage(message, "en"));
  }
}

export class McpRuntime {
  private readonly sessions = new Map<string, McpSession>();
  /** Sessions removed from routing that still drain accepted calls. */
  private readonly draining = new Set<McpSession>();
  /** Sessions constructed for an initialize that is not yet routed; shutdown and policy close reach them too. */
  private readonly initializing = new Set<McpSession>();
  private configurationOperationCount = 0;

  constructor(
    private readonly service: ControlService,
    private readonly diagnostic: (message: string, details?: Record<string, unknown>) => void = () => undefined,
    private readonly diagnostics = new McpDiagnostics(),
    private readonly governor = new McpSessionGovernor(),
    private readonly devVault?: DevVaultOperations,
    private readonly sharedAdmission: McpSharedSessionAdmission = () => undefined,
  ) {}

  private get clock() { return this.governor.clock; }

  /**
   * `authenticate` verifies the request's credentials afresh. An initialize
   * runs it inside the one admission that also takes the shared budget lease,
   * the legacy governor's slot and constructs the session, so no gap
   * separates the verified authentication from the admission it holds.
   */
  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    authenticate: McpRequestAuthentication,
    body?: unknown,
  ): Promise<void> {
    const sessionId = header(request, "mcp-session-id");
    if (request.method === "POST" && !sessionId && isInitializeRequest(body)) {
      await this.initialize(request, response, authenticate, body);
      return;
    }
    const authentication = await admissionOf(this.service).run(authenticate);
    if (!authentication) return unauthenticated(response);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!session) {
      const status = sessionId ? 404 : 400;
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: sessionId ? "MCP session not found." : "Missing MCP session ID.",
        },
        id: null,
      }));
      return;
    }
    if (session.authenticationKey !== this.authenticationKey(authentication)) {
      response.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "MCP session authentication changed." },
        id: null,
      }));
      return;
    }
    await this.handleTransport(session, request, response, body);
  }

  /**
   * One initialize. Inside a single core admission, in this order: fresh
   * authentication, the shared budget (its rate limit, then the shared pool),
   * the legacy governor (its own global and per-credential limits) and the
   * session's construction. Nothing is allocated for a refusal, and no SDK
   * object exists before both budgets admit. From then on the governor's slot
   * owns the shared lease and releases both together, once, after the closed
   * session's last call and response settle, including after a failed
   * construction, connection or first dispatch. The admitted initialize holds
   * that release until its own work returns and its HTTP response finishes or
   * closes, whenever policy or shutdown closes the session meanwhile.
   */
  private async initialize(request: IncomingMessage, response: ServerResponse, authenticate: McpRequestAuthentication, body: unknown): Promise<void> {
    const built: InitializeHolds = {};
    try {
      await this.admitInitialize(request, response, authenticate, body, built);
    } finally {
      if (built.session) built.session.initializeResponse = null;
      built.settle?.();
    }
  }

  private async admitInitialize(request: IncomingMessage, response: ServerResponse, authenticate: McpRequestAuthentication, body: unknown, built: InitializeHolds): Promise<void> {
    const id = (body as { id?: string | number }).id ?? null;
    // The budget signals revocation only at a later admission; the holder lets that signal find this session.
    const target: { session: McpSession | null; revokedEarly: boolean } = { session: null, revokedEarly: false };
    const onRevoked = () => {
      if (target.session) this.revoke(target.session);
      else target.revokedEarly = true;
    };
    let admission: InitializeAdmission;
    try {
      admission = await admissionOf(this.service).run((): InitializeAdmission => {
        const verified = authenticate();
        if (!verified) return { kind: "unauthenticated" };
        const authentication = frozenAuthentication(verified);
        const shared = this.shared(authentication, onRevoked);
        if (!shared.allowed) return { kind: "shared-refused", scope: shared.scope, retryAfterSeconds: shared.retryAfterSeconds };
        const governed = this.governor.admit(this.authenticationKey(authentication), shared.release);
        if (!governed.admitted) {
          shared.release();
          return { kind: "refused", scope: governed.scope, limit: governed.limit };
        }
        built.governed = governed.session;
        // The initialize's own work and its HTTP response hold the admission
        // until both settle; the caller settles the work hold when it returns.
        built.settle = governed.session.hold();
        this.holdUntilSettled(governed.session, response);
        // Registration reads current diagnostic permissions. Keep this bounded
        // construction inside the same SQLite admission as other identity reads.
        const session = this.createSession(authentication, governed.session);
        built.session = session;
        target.session = session;
        return { kind: "created", session, revokedEarly: target.revokedEarly };
      });
    } catch (error) {
      // An admission that failed after construction still owns what it built.
      if (built.session) await this.abandonInitialize(built.session, "initialization-failed");
      else built.governed?.markClosed();
      throw error;
    }
    if (admission.kind === "unauthenticated") return unauthenticated(response);
    if (admission.kind === "shared-refused") return this.refuseShared(response, admission, id);
    if (admission.kind === "refused") return this.refuseGoverned(response, admission, id);
    const session = admission.session;
    session.initializeResponse = response;
    if (admission.revokedEarly) this.revoke(session);
    try {
      if (!session.closing && !response.destroyed) {
        await session.server.connect(session.transport);
        this.observeMessages(session);
      }
      if (session.closing || response.destroyed) {
        // Revoked or closed by policy, or left by its client, before the
        // initialize was dispatched: it never is, and nothing can route to it.
        await this.abandonInitialize(session, "transport-close");
        if (response.destroyed) return;
        if (session.revoked) return unauthenticated(response);
        response.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32000, message: "The MCP session closed before initialization completed. Start a new session." },
          id,
        }));
        return;
      }
      await this.handleTransport(session, request, response, body, true);
      if (!session.transport.sessionId) {
        await this.abandonInitialize(session, "initialization-failed");
      } else if (session.closing && !session.cleanedUp && !this.draining.has(session)) {
        // Closed while dispatching, and nothing else will dispose it.
        await this.abandonInitialize(session, session.closeReason);
      }
    } catch (error) {
      await this.abandonInitialize(session, "initialization-failed");
      throw error;
    }
  }

  /** Holds the admission until this response finishes or closes, including a response that closed before this call. */
  private holdUntilSettled(governed: GovernedMcpSession, response: ServerResponse): void {
    const settle = governed.hold();
    const settled = () => {
      response.off("finish", settled); response.off("close", settled);
      settle();
    };
    response.once("finish", settled); response.once("close", settled);
    if (response.destroyed) settled();
  }

  /** Closes a session whose initialize did not complete; its admission is released when its responses settle. */
  private async abandonInitialize(session: McpSession, reason: McpCloseReason): Promise<void> {
    if (!session.closing) session.closeReason = reason;
    try { await session.server.close(); }
    finally { this.cleanupSession(session); }
  }

  /** The shared budget's decision, read defensively; a malformed answer fails the admission closed. */
  private shared(authentication: ControllerAuthentication, onRevoked: () => void): SharedAdmission {
    const decision: unknown = this.sharedAdmission(authentication, onRevoked);
    if (decision === undefined) return { allowed: true, release: () => undefined };
    const allowed = typeof decision === "object" && decision !== null ? (decision as { allowed?: unknown }).allowed : undefined;
    if (allowed === true) {
      const release: unknown = (decision as { release?: unknown }).release;
      if (release !== undefined && typeof release !== "function") throw new Error("The shared MCP session budget answered malformed.");
      let released = false;
      return {
        allowed: true,
        release: () => {
          if (released) return;
          released = true;
          if (typeof release !== "function") return;
          try { (release as () => void)(); } catch { this.diagnostic("mcp.session_budget_release_failed"); }
        },
      };
    }
    const scope = allowed === false ? (decision as { scope?: unknown }).scope : undefined;
    if (scope !== "global" && scope !== "credential" && scope !== "rate") throw new Error("The shared MCP session budget answered malformed.");
    const retry: unknown = (decision as { retryAfterSeconds?: unknown }).retryAfterSeconds;
    const retryAfterSeconds = typeof retry === "number" && Number.isFinite(retry)
      ? Math.min(SHARED_RETRY_AFTER_LIMIT, Math.max(1, Math.ceil(retry)))
      : SHARED_RETRY_AFTER_DEFAULT;
    return { allowed: false, scope, retryAfterSeconds };
  }

  /** Predictable refusal: established sessions are untouched and no session state, timer or transport exists for it. */
  private refuseShared(response: ServerResponse, refusal: { scope: "global" | "credential" | "rate"; retryAfterSeconds: number }, id: string | number | null): void {
    this.diagnostics.refused();
    this.diagnostic("mcp.session_refused", { reason: refusal.scope === "rate" ? "rate-limited" : "admission-refused", scope: refusal.scope, budget: "shared" });
    response.writeHead(503, { "Content-Type": "application/json; charset=utf-8", "Retry-After": String(refusal.retryAfterSeconds) });
    const message = refusal.scope === "rate"
      ? "MCP session initialization is rate limited. Existing sessions keep working; retry after the indicated delay."
      : `MCP session limit reached (shared ${refusal.scope === "global" ? "controller" : "per-owner"} limit). Existing sessions keep working; close unused MCP clients or retry later.`;
    response.end(JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message,
        data: { reason: refusal.scope === "rate" ? "rate-limited" : "admission-refused", scope: refusal.scope, retryAfterSeconds: refusal.retryAfterSeconds },
      },
      id,
    }));
  }

  private refuseGoverned(response: ServerResponse, admission: { scope: "global" | "credential"; limit: number }, id: string | number | null): void {
    // Predictable refusal: established sessions are untouched and no
    // session state, timer or transport is created for this request.
    this.diagnostics.refused();
    this.diagnostic("mcp.session_refused", { reason: "admission-refused", scope: admission.scope, limit: admission.limit });
    response.writeHead(503, { "Content-Type": "application/json; charset=utf-8", "Retry-After": "60" });
    response.end(JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: `MCP session limit reached (${admission.scope === "global" ? "controller" : "per-credential"} limit ${admission.limit}). Existing sessions keep working; close unused MCP clients or retry later.`,
        data: { reason: "admission-refused", scope: admission.scope, limit: admission.limit },
      },
      id,
    }));
  }

  /**
   * The shared budget proved this session's credential permanently revoked.
   * Called synchronously inside another request's admission, so it touches
   * no storage: it stops new work and routing now, stops its timers,
   * and starts the bounded drain after that admission's synchronous work.
   * The slot and the shared lease are released only after the session's
   * accepted calls and responses settle.
   */
  private revoke(session: McpSession): void {
    if (session.revoked) return;
    session.revoked = true;
    // Already closing or closed: its own settlement releases the slot.
    if (session.closing) return;
    session.closing = true;
    session.closeReason = "authentication-policy";
    const sessionId = session.transport.sessionId;
    if (sessionId && this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
    this.initializing.delete(session);
    this.draining.add(session);
    this.cancelWaits(session);
    this.diagnostics.close(session.observation, "authentication-policy");
    this.announceClosed(session);
    queueMicrotask(() => {
      if (session.cleanedUp) return;
      session.governed.beginDrain(() => { void session.server.close(); });
    });
  }

  /** Immediate close for controller shutdown and authentication policy; draining sessions keep their policy reason. */
  async close(reason: McpCloseReason = "controller-shutdown"): Promise<void> {
    const sessions = [...new Set([...this.sessions.values(), ...this.draining, ...this.initializing])];
    this.sessions.clear();
    this.initializing.clear();
    for (const session of sessions) {
      if (!session.closing) session.closeReason = reason;
      session.closing = true;
      this.cancelWaits(session);
      this.disposeConfigurationOperations(session);
    }
    await Promise.allSettled(sessions.map((session) => session.server.close()));
  }

  diagnosticsSnapshot(): McpDiagnosticsSnapshot {
    const snapshot = this.diagnostics.snapshot();
    const live = new Map<number, McpSession>();
    for (const session of [...this.sessions.values(), ...this.draining, ...this.initializing]) live.set(session.observation.label, session);
    return {
      ...snapshot,
      runtimeRetryEntries: this.configurationOperationCount,
      ...this.governor.describe(),
      sessions: snapshot.sessions.map((entry): McpSessionDiagnostics => {
        const session = live.get(entry.label);
        const deadline = session?.governed.deadline ?? null;
        return {
          ...entry,
          state: session ? session.governed.state : "closed",
          transportPhase: session && !session.closing ? session.governed.transport : "closed",
          renewalPolicyState: "none",
          closeDueAt: deadline ? new Date(deadline.at).toISOString() : null,
          closeDueReason: deadline?.reason ?? null,
          statusWaits: session && !session.closing ? this.service.statusWaitDiagnostics?.(session.owner) ?? null : null,
        };
      }),
    };
  }

  private observeMessages(session: McpSession): void {
    const onmessage = session.transport.onmessage;
    session.transport.onmessage = (message, extra) => {
      this.diagnostics.clientMessage(session.observation, "method" in message && ["tools/call", "tools/list", "resources/read", "resources/list", "resources/templates/list", "prompts/get", "prompts/list"].includes(message.method));
      onmessage?.(message, extra);
    };
  }

  private async handleTransport(session: McpSession, request: IncomingMessage, response: ServerResponse, body?: unknown, initialize = false): Promise<void> {
    this.diagnostics.change(session.observation, "openResponses", 1);
    const governed = session.governed.openResponse();
    if (request.method === "POST" && !initialize) session.pendingCalls.set(response, body && typeof body === "object" && "id" in body ? body.id : null);
    let ended = false, sse = false;
    const end = () => {
      if (ended) return;
      ended = true;
      session.pendingCalls.delete(response);
      response.off("finish", end); response.off("close", end);
      if (response.writeHead === observeHead) response.writeHead = writeHead;
      this.diagnostics.change(session.observation, "openResponses", -1);
      if (sse) this.diagnostics.change(session.observation, "sseResponses", -1);
      session.observation.lastTransportEndedAt = new Date(this.clock.now()).toISOString();
      governed.close();
    };
    // The SDK/Hono handler remains pending for a streaming body. Observe the
    // public HTTP header write, rather than awaiting that handler or inspecting
    // SDK internals. Successful SDK GET is its standalone SSE transport.
    const writeHead = response.writeHead;
    const observeHead: typeof response.writeHead = function (this: ServerResponse, ...args: [number, ...unknown[]]) {
      const result = Reflect.apply(writeHead, this, args);
      if (!ended && !sse && request.method === "GET" && args[0] === 200) {
        sse = true;
        diagnostics.change(session.observation, "sseResponses", 1);
        governed.markStream();
      }
      return result;
    };
    const diagnostics = this.diagnostics;
    response.writeHead = observeHead;
    response.once("finish", end); response.once("close", end);
    // A response whose client left while the request awaited admission has
    // already emitted close; settle its handle now rather than never.
    if (response.destroyed) end();
    await session.transport.handleRequest(request, response, body);
  }

  private authenticationKey(authentication: ControllerAuthentication): string {
    if (authentication.kind === "legacy") return "legacy";
    return `${authentication.kind}:${authentication.actor.credentialId}`;
  }

  private createSession(authentication: ControllerAuthentication, governed: GovernedMcpSession): McpSession {
    const observation = this.diagnostics.create();
    try {
      const session: McpSession = {
        observation,
        closeReason: "transport-close",
        authentication,
        authenticationKey: this.authenticationKey(authentication),
        owner: "",
        server: null as unknown as McpServer,
        transport: null as unknown as StreamableHTTPServerTransport,
        configurationOperations: new Map(),
        governed,
        closing: false,
        closed: false,
        cleanedUp: false,
        closeAnnounced: false,
        pendingCalls: new Map(),
        revoked: false,
        initializeResponse: null,
      };
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        enableJsonResponse: true,
        onsessionclosed: () => { if (!session.closing) session.closeReason = "client-delete"; },
        onsessioninitialized: (sessionId) => {
          session.owner = `agent:mcp:${sessionId}`;
          this.initializing.delete(session);
          // The client left before this response could deliver the session ID: nothing can route to it.
          if (!session.closing && session.initializeResponse?.destroyed) {
            session.closing = true;
            session.closeReason = "transport-close";
          }
          // Revoked, closed or left while this initialize was dispatched: never routed, never resurrected.
          if (session.closing) return;
          this.sessions.set(sessionId, session);
          this.diagnostics.initialize(session.observation);
          this.diagnostic("mcp.session_started", { sessionId });
        },
      });
      session.transport = transport;
      session.server = this.createProtocolServer(session);
      // One deadline timer per session covers absolute lifetime and idle policy;
      // the diagnostics keep reporting it as the session's lifetime timer.
      governed.start(
        reason => this.beginClose(session, reason),
        (kind, delta) => this.diagnostics.change(session.observation, kind === "deadline" ? "lifetimeTimers" : "drainTimers", delta),
      );
      transport.onclose = () => {
        this.cleanupSession(session);
      };
      this.initializing.add(session);
      return session;
    } catch (error) {
      // Nothing has connected yet. Do not retain a partially constructed
      // session's observation; the caller releases its admission and timers.
      this.diagnostics.close(observation, "initialization-failed");
      throw error;
    }
  }

  /**
   * Policy close: admit no new work, drain accepted calls for
   * a bounded time. Their real outcomes stay reported; nothing is replayed.
   * Managed servers, accepted test jobs and client processes are untouched.
   */
  private beginClose(session: McpSession, reason: McpPolicyCloseReason): void {
    if (session.closing) return;
    session.closing = true;
    session.closeReason = reason;
    const sessionId = session.transport.sessionId;
    if (sessionId) this.sessions.delete(sessionId);
    this.initializing.delete(session);
    this.draining.add(session);
    this.cancelWaits(session);
    this.diagnostics.close(session.observation, reason);
    this.announceClosed(session);
    session.governed.beginDrain(() => { void session.server.close(); });
  }

  private announceClosed(session: McpSession): void {
    if (session.closeAnnounced) return;
    session.closeAnnounced = true;
    this.diagnostic("mcp.session_closed", { sessionId: session.transport.sessionId, reason: session.closeReason });
  }

  private cleanupSession(session: McpSession): void {
    if (session.cleanedUp) return;
    session.cleanedUp = true;
    session.closing = true;
    const sessionId = session.transport.sessionId;
    if (sessionId && this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
    this.initializing.delete(session);
    this.draining.delete(session);
    this.cancelWaits(session);
    this.disposeConfigurationOperations(session);
    this.answerPendingCalls(session);
    session.governed.markClosed();
    this.diagnostics.close(session.observation, session.closeReason);
    this.announceClosed(session);
  }

  /**
   * The SDK drops a pending JSON response when its transport closes, which
   * would keep the HTTP response and the admission slot open indefinitely.
   * Answer it truthfully instead: the call may still complete, so its outcome
   * is unknown and must be inspected rather than replayed.
   */
  private answerPendingCalls(session: McpSession): void {
    for (const [response, id] of [...session.pendingCalls]) {
      session.pendingCalls.delete(response);
      if (response.headersSent || response.writableEnded) continue;
      response.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "The MCP session closed before this request completed. Its outcome is unknown: inspect current status before retrying, and do not repeat a mutation blindly.",
          data: { reason: session.closeReason, outcome: "unknown" },
        },
        id: id ?? null,
      }));
    }
  }

  private recordActivity(session: McpSession): void {
    if (session.closing) return;
    session.governed.activity();
    this.diagnostics.qualifyingActivity(session.observation, new Date(this.clock.now()).toISOString());
  }

  private createProtocolServer(session: McpSession): McpServer {
    const server = new McpServer({ name: "worktree-control", version: packageJson.version });
    const setRequestHandler = server.server.setRequestHandler.bind(server.server);
    server.server.setRequestHandler = (schema, handler) => setRequestHandler(schema, async (request, extra) => {
      if (session.closing) throw new McpError(ErrorCode.InvalidRequest, "The MCP session is closing and accepts no new work. Start a new session.");
      // Qualifying activity: an authenticated tool call or resource read,
      // stamped when it starts and when it settles. Listing, initialize,
      // ping and SSE reconnects never extend liveness.
      const qualifying = request.method === "tools/call" || request.method === "resources/read";
      const settle = session.governed.callStarted();
      this.diagnostics.change(session.observation, "operations", 1);
      if (qualifying) this.recordActivity(session);
      // One admitted operation per protocol request; long waits inside release it.
      try {
        return await admissionOf(this.service).run(() => {
          // Closing/aborting a request while it waits must revoke its queued work too.
          if (session.closing || extra.signal.aborted) throw new McpError(ErrorCode.InvalidRequest, "The MCP request is closed and accepts no further work.");
          return handler(request, extra);
        }, { signal: extra.signal });
      }
      catch (error) {
        const failure = databaseAdmissionFailure(error);
        if (!failure) throw error;
        throw new McpError(ErrorCode.InternalError, failure.retryable
          ? "The controller database is busy; retry the request."
          : "The controller database is unavailable.", { reason: failure.code, retryable: failure.retryable });
      }
      finally {
        if (qualifying) this.recordActivity(session);
        this.diagnostics.change(session.observation, "operations", -1);
        settle();
      }
    });
    if (session.authentication.kind !== "legacy") {
      const actor = session.authentication.actor;
      registerDevVaultTools(server, this.devVault, actor);
      registerRemoteVerificationTools(server, this.service, actor);
      // Only the installation authority continues to the other legacy tools.
      if (session.authentication.kind === "principal") {
        if (actor.principalKind === "agent" && this.service.scopedRuntimeEnabled?.()) {
          const port = this.scopedPort(session);
          registerScopedRuntimeTools(server, this.service, actor, port);
          registerScopedConfigurationTools(server, this.service, actor, port);
          registerScopedVerificationTools(server, this.service, actor, port);
          registerScopedDiagnosticsTools(server, this.service, actor);
        }
        return server;
      }
    }
    const owner = () => {
      if (!session.owner) throw new Error("MCP session is not initialized.");
      return session.owner;
    };
    // Resource URIs are a stable client contract like tool names, so they keep the
    // `worktree-switcher://` scheme from before the product rename. The project
    // list, status and worktree views moved to the project family on
    // /mcp/operations (D3-1e); only the capacity and queue views stay here.
    server.registerResource(
      "server-capacity",
      "worktree-switcher://capacity",
      { description: "Global managed-server capacity and current slot holders", mimeType: "application/json" },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await english(() => this.service.serverCapacity()), null, 2) }] }),
    );
    server.registerResource(
      "test-queue",
      "worktree-switcher://tests/queue",
      { description: "Global test queue limit and current usage", mimeType: "application/json" },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await english(() => this.service.testQueueStatus()), null, 2) }] }),
    );

    server.registerTool("get_server_capacity", {
      description: "Read the global managed-server limit, current usage, available slots, and slot holders.",
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async () => jsonContent(await english(() => this.service.serverCapacity())));

    server.registerTool("get_test_queue", {
      description: "Read the global parallel-test limit and current running and queued counts.",
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async () => jsonContent(await english(() => this.service.testQueueStatus())));

    server.registerTool("get_runtime_logs", {
      description: "Read a bounded tail of the managed runtime's in-memory logs.",
      inputSchema: { projectId: z.string().uuid(), limit: z.number().int().min(1).max(100).optional() },
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async ({ projectId, limit }) => jsonContent(await english(() => this.service.runtimeLogs(projectId, limit))));

    server.registerTool("get_project_storage", {
      description: "Read cached disk-usage snapshots and bounded history for every discovered worktree in one project.",
      inputSchema: { projectId: z.string().uuid() },
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async ({ projectId }) => jsonContent((await english(() => this.service.projectSnapshot(projectId))).storage));

    server.registerTool("list_test_presets", {
      description: "List safe test and verification presets discovered in each worktree of one project.",
      inputSchema: { projectId: z.string().uuid() },
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async ({ projectId }) => jsonContent((await english(() => this.service.projectSnapshot(projectId))).testPresets));

    server.registerTool("run_test", {
      description: "Queue one discovered test preset for an exact worktree. Runs are globally bounded and serialized per worktree. Optional args are separate argv elements and must match the preset's repository-declared allowlist (see args in list_test_presets); presets without one refuse args.",
      inputSchema: {
        projectId: z.string().uuid(),
        worktreePath: z.string().min(1).max(4096),
        presetId: z.string().min(1).max(160),
        idempotencyKey: z.string().min(1).max(120),
        args: testPresetArgsSchema.optional(),
        responseMode: z.enum(["full", "compact"]).optional(),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    }, async ({ projectId, worktreePath, presetId, idempotencyKey, args, responseMode }) => {
      const run = await english(() => this.service.enqueueTest(projectId, worktreePath, presetId, { owner: owner() }, idempotencyKey, args));
      return jsonContent(responseMode === "compact" ? await english(() => this.service.compactTestRunStatus(run.id)) : run);
    });

    server.registerTool("get_test_run", {
      description: "Read one queued, active, or completed test run including its bounded output tail and passive resource summary with sampling quality.",
      inputSchema: { runId: z.string().uuid() },
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async ({ runId }) => {
      const run = await english(() => this.service.testRun(runId));
      return jsonContent({ ...run, error: run.error ? localizeServerMessage(run.error, "en") : null });
    });

    server.registerTool("list_test_runs", {
      description: "Page retained compact summaries by enqueue time [from,to], maximum 31 days. Exact filters; up to 50 results, 1000 scanned candidates. Follow nextCursor even on an empty filtered page. Live keyset, not a snapshot; retention can remove rows.",
      inputSchema: testHistorySchema,
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async input => jsonContent(await english(() => this.service.listTestHistory(input))));
    server.registerTool("get_test_run_summary", {
      description: "Read one retained compact summary within a project, including passive resource measurements and quality, even after detailed test-run pruning. No logs or raw command/environment data.",
      inputSchema: testSummarySchema,
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async input => jsonContent(await english(() => this.service.testRunSummary(input))));
    server.registerTool("get_test_metrics", {
      description: "Analyze up to 5000 newest retained candidates in project enqueue window [from,to] (maximum 31 days), before exact filters. Separate outcome/source axes and censored populations; explicit truncation, retention and missing samples. Sampled CPU/RSS peak statistics include quality and sample denominators; runner wait remains unavailable.",
      inputSchema: testMetricsSchema,
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async input => jsonContent(await english(() => this.service.testMetrics(input))));
    server.registerTool("compare_test_runs", {
      description: "Compare two retained summaries in one project. Right-minus-left duration deltas, descriptive sampled resource peak deltas for compatible completed observations, identity differences and comparability caveats; no automatic regression, duplicate or flakiness verdict.",
      inputSchema: testComparisonSchema,
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async input => jsonContent(await english(() => this.service.compareTestRuns(input))));

    server.registerTool("get_test_run_status", {
      description: "Read a cheap bounded test phase, placement, process result, and explicitly qualified source summary.",
      inputSchema: { runId: z.string().uuid() },
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async ({ runId }) => jsonContent(await english(() => this.service.compactTestRunStatus(runId))));

    // The project target left this wait for `project.wait` on /mcp/operations (D3-3c). The shared
    // strict schema refuses projectId, alone or beside runId, in input validation: never a dispatch.
    server.registerTool("wait_for_status_change", {
      description: "Wait up to 20 seconds for one compact test run status cursor to change. A project change is project.wait.",
      inputSchema: runStatusWaitSchema,
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async ({ runId, cursor, timeoutMs }, extra) => jsonContent(await english(() => this.service.waitForStatusChange(
      { runId, cursor, timeoutMs }, owner(), extra.signal,
    ))));

    server.registerTool("cancel_test_run", {
      description: "Cancel a queued or active test run created by this MCP session.",
      inputSchema: { runId: z.string().uuid() },
      annotations: { destructiveHint: true },
    }, async ({ runId }) => jsonContent(await english(() => this.service.cancelTest(runId, { owner: owner() }))));

    server.registerTool("set_project_environment", {
      description: "Replace a project's literal development-server environment overrides. The server must be stopped; PORT and NODE_ENV are reserved.",
      inputSchema: {
        projectId: z.string().uuid(),
        environment: z.record(z.string(), z.string()),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    }, async ({ projectId, environment }) => jsonContent({
      project: await english(() => this.service.setProjectEnvironment(projectId, environment, { owner: owner() })),
      restartRequired: true,
    }));

    server.registerTool("list_environment_profiles", {
      description: "List a project's named environment profiles and the selected profile.",
      inputSchema: { projectId: z.string().uuid() },
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async ({ projectId }) => {
      const project = (await english(() => this.service.projectSnapshot(projectId))).project;
      return jsonContent({ selectedProfile: project.selectedEnvironmentProfile, profiles: project.environmentProfiles });
    });

    server.registerTool("save_environment_profile", {
      description: "Create or replace a named literal environment profile. Editing the selected profile requires a stopped server.",
      inputSchema: { projectId: z.string().uuid(), name: z.string().min(1).max(40), environment: z.record(z.string(), z.string()) },
      annotations: { destructiveHint: true, idempotentHint: true },
    }, async ({ projectId, name, environment }) => jsonContent({
      project: await english(() => this.service.saveEnvironmentProfile(projectId, name, environment, { owner: owner() })),
    }));

    server.registerTool("select_environment_profile", {
      description: "Select an existing environment profile for subsequent managed-server starts. The server must be stopped.",
      inputSchema: { projectId: z.string().uuid(), name: z.string().min(1).max(40) },
      annotations: { destructiveHint: true, idempotentHint: true },
    }, async ({ projectId, name }) => jsonContent({
      project: await english(() => this.service.selectEnvironmentProfile(projectId, name, { owner: owner() })),
      restartRequired: true,
    }));

    server.registerTool("delete_environment_profile", {
      description: "Delete a non-default, non-selected environment profile.",
      inputSchema: { projectId: z.string().uuid(), name: z.string().min(1).max(40) },
      annotations: { destructiveHint: true, idempotentHint: true },
    }, async ({ projectId, name }) => jsonContent({
      project: await english(() => this.service.deleteEnvironmentProfile(projectId, name, { owner: owner() })),
    }));

    server.registerTool("list_test_environment_profiles", {
      description: "List a project's test environment profiles, their policy, and the profile assigned to each test preset. Variable names are returned without values.",
      inputSchema: { projectId: z.string().uuid() },
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async ({ projectId }) => jsonContent(await english(() => this.service.testEnvironmentProfiles(projectId))));

    server.registerTool("save_test_environment_profile", {
      description: "Create or replace a test environment profile. Test processes start from a fixed system allowlist; a profile only adds its own variables. Inheriting a development-server profile requires naming that profile explicitly.",
      inputSchema: {
        projectId: z.string().uuid(),
        name: z.string().min(1).max(40),
        environment: z.record(z.string(), z.string()),
        mode: z.enum(["clean", "inherit-server-profile"]).optional(),
        serverProfile: z.string().min(1).max(40).nullable().optional(),
        nodeEnv: z.enum(["development", "production", "test"]).nullable().optional(),
        requiredVariables: z.array(z.string().min(1).max(128)).optional(),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    }, async ({ projectId, name, environment, mode, serverProfile, nodeEnv, requiredVariables }) => {
      await english(() => this.service.saveTestEnvironmentProfile(
        projectId, { name, environment, mode, serverProfile, nodeEnv, requiredVariables }, { owner: owner() },
      ));
      return jsonContent(await english(() => this.service.testEnvironmentProfiles(projectId)));
    });

    server.registerTool("delete_test_environment_profile", {
      description: "Delete a test environment profile that is neither built in nor assigned to a preset.",
      inputSchema: { projectId: z.string().uuid(), name: z.string().min(1).max(40) },
      annotations: { destructiveHint: true, idempotentHint: true },
    }, async ({ projectId, name }) => {
      await english(() => this.service.deleteTestEnvironmentProfile(projectId, name, { owner: owner() }));
      return jsonContent(await english(() => this.service.testEnvironmentProfiles(projectId)));
    });

    server.registerTool("set_test_preset_timeout", {
      description: "Set a project-wide timeout for one preset (1–86400000 ms), or null to restore its 15-minute default. Applies to future enqueues across all worktrees; queued/running jobs keep their timeout.",
      inputSchema: { projectId: z.string().uuid(), ...testPresetTimeoutSchema.shape },
      annotations: { destructiveHint: true, idempotentHint: true },
    }, async ({ projectId, presetId, timeoutMs }) => {
      const project = await english(() => this.service.setTestPresetTimeout(projectId, presetId, timeoutMs, { owner: owner() }));
      return jsonContent({ projectId, presetTimeouts: project.testPresetTimeouts });
    });

    server.registerTool("assign_test_preset_profile", {
      description: "Assign a test environment profile to one discovered preset, or clear the assignment to fall back to the built-in default.",
      inputSchema: { projectId: z.string().uuid(), presetId: z.string().min(1).max(160), name: z.string().min(1).max(40).nullable() },
      annotations: { destructiveHint: true, idempotentHint: true },
    }, async ({ projectId, presetId, name }) => {
      await english(() => this.service.assignTestPresetProfile(projectId, presetId, name, { owner: owner() }));
      return jsonContent(await english(() => this.service.testEnvironmentProfiles(projectId)));
    });

    server.registerTool("configure_godot_web", {
      description: "Opt a stopped Godot project into the godot-web preset (or pass config null to return to verification-only). Exports use a standard Web preset or a project-owned command and run in the shared test queue.",
      inputSchema: {
        projectId: z.string().uuid(),
        config: z.record(z.string(), z.unknown()).nullable(),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    }, async ({ projectId, config }) => jsonContent({
      project: await english(() => this.service.configureGodotWeb(projectId, config, { owner: owner() })),
    }));

    server.registerTool("get_web_export_status", {
      description: "Read the Godot Web export state: served generation, build/queue state, watcher and last failure.",
      inputSchema: { projectId: z.string().uuid() },
      annotations: { readOnlyHint: true, idempotentHint: true },
    }, async ({ projectId }) => jsonContent({ webExport: await english(() => this.service.webExportStatus(projectId)) }));

    server.registerTool("rebuild_web_export", {
      description: "Queue a fresh Godot Web export for the running preview (coalesced with any export in flight). Publication happens only after a complete successful export.",
      inputSchema: { projectId: z.string().uuid() },
      annotations: { idempotentHint: true },
    }, async ({ projectId }) => jsonContent({ webExport: await english(() => this.service.rebuildWebExport(projectId, { owner: owner() })) }));

    return server;
  }

  /** Session-scoped idempotency ledger; `beforeReplay` re-authorizes before a retained receipt is returned. */
  private async runConfigurationOperation<T extends { replayed: boolean }>(
    session: McpSession,
    idempotencyKey: string,
    fingerprint: string,
    execute: () => Promise<T>,
    beforeReplay: () => void = () => undefined,
  ): Promise<T> {
    const existing = session.configurationOperations.get(idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new ScopedRuntimeError("idempotency_conflict", "The idempotency key was already used for a different operation in this MCP session.");
      let receipt: T;
      try {
        receipt = await existing.promise as T;
      } catch (error) {
        // A retained failure is also released only to current authority.
        beforeReplay();
        throw error;
      }
      beforeReplay();
      return { ...receipt, replayed: true };
    }
    if (session.closing) throw new ScopedRuntimeError("session_closed", "The MCP session is closed.");
    if (session.configurationOperations.size >= 64 || this.configurationOperationCount >= 512) {
      throw new ScopedRuntimeError("retry_ledger_full", "The configuration retry ledger is full. Start a new MCP session before submitting another operation.");
    }
    const entry: ConfigurationOperationEntry = { fingerprint, promise: null as unknown as Promise<T>, settled: false, counted: true };
    this.configurationOperationCount += 1;
    const promise = execute().then((receipt) => {
      entry.settled = true;
      return receipt;
    }, (error) => {
      entry.settled = true;
      throw error;
    }).finally(() => {
      if (session.closed) this.releaseConfigurationOperationEntry(session, idempotencyKey, entry);
    });
    entry.promise = promise;
    session.configurationOperations.set(idempotencyKey, entry);
    return promise;
  }

  /** Legacy configuration still uses its bounded session retry ledger. */
  private scopedPort(session: McpSession): ScopedSessionPort {
    const owner = () => {
      if (!session.owner) throw new ScopedRuntimeError("session_uninitialized", "MCP session is not initialized.");
      return session.owner;
    };
    return {
      owner,
      closing: () => session.closing,
      // A legacy session cannot present a coordination binding to configuration or tests.
      claimToken: () => { throw new ScopedRuntimeError("claim_not_owned", "This listener cannot present a claim."); },
      runOperation: (idempotencyKey, fingerprint, execute, beforeReplay) => this.runConfigurationOperation(session, idempotencyKey, fingerprint, execute, beforeReplay),
    };
  }

  private disposeConfigurationOperations(session: McpSession): void {
    session.closed = true;
    for (const [key, entry] of session.configurationOperations) {
      if (entry.settled) this.releaseConfigurationOperationEntry(session, key, entry);
    }
  }

  private releaseConfigurationOperationEntry(session: McpSession, key: string, entry: ConfigurationOperationEntry): void {
    if (!entry.counted) return;
    entry.counted = false;
    session.configurationOperations.delete(key);
    this.configurationOperationCount -= 1;
  }

  private cancelWaits(session: McpSession): void {
    if (session.owner) this.service.cancelStatusWaits?.(session.owner);
  }
}

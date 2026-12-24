"use client";

import { beginTabCoordination, endTabCoordination, type TabCoordination } from "@/features/coordination/tab-coordination";
import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { configure, readConfigurations } from "@/features/configuration/configuration-reads";
import { subscribeEvents } from "@/features/events/event-stream";
import { createChangeFeed, EVERYTHING_CHANGED } from "@/features/events/live-changes";
import { endInstallationDraftSession } from "@/features/knowledge/installation-draft-session";
import { everyProjectChanged, NO_KNOWLEDGE_CHANGE, projectsChanged } from "@/features/knowledge/knowledge-change";
import type { McpDiagnosticsRead } from "@/features/mcp/session-summary";
import {
  describeSession, listAllProjects, ProjectReadError, runtimeMetrics, systemOperation,
  type ProjectId, type ProjectListItem, type ProjectReadCredential, type SessionDescription,
} from "@/features/projects/project-reads-client";
import { eachBounded, readOutcome, type RefreshReadOptions } from "@/features/projects/read-outcome";
import { hasPlacement, livePhase, registrationSnapshot, withGodotWeb, withStorage, withWorktrees } from "@/features/projects/registration-snapshot";
import { NO_VIEWS, registrationViews, type RegistrationViews } from "@/features/projects/registry-claims";
import type { CapacityView } from "@/features/runtime/capacity-dialog";
import { UNKNOWN_TEST_QUEUE, type TestQueueView } from "@/features/verification/test-activity";
import { mergeActivity, mergeQueue, readTestActivity, readTestQueue } from "@/features/verification/test-run-reads";
import { readStoredValue, removeStoredValue, writeStoredValue } from "@/lib/browser-storage";
import type { RuntimeResourceMetrics } from "@/shared/contracts";
import type { SystemMutationId } from "@/shared/contracts/system-operations";
import type { McpDiagnosticsDto } from "@/shared/contracts/system-results";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UNKNOWN_MCP_STATUS } from "./defaults";
import { completeListing, installationCredential, listedEntries, needsList, OPEN_ACCESS, projectsToRead, registrationParents, relist } from "./installation-session";
import { covers, EVERYTHING, isIdle, mergePlan, NOTHING, ON_FOCUS, passing, planAfter, planFor, RETRY_FIRST_MS, RETRY_MAX_MS, scopeSize, type RefreshPlan, type Scope } from "./refresh-plan";
import { readDetails, readStorage, readWorktrees } from "./registration-reads";

/** No registry read on screen: no registration has a known parent. */
const NO_PARENTS: ReadonlyMap<string, ProjectId | null> = new Map();
/** What the dashboard shows, composed from its operations; never a literal value, a command or an output. */
export interface DashboardData {
  projects: ConfiguredSnapshot[];
  /** The server limit; null until its first read answered. */
  capacity: CapacityView | null;
  testQueue: TestQueueView;
  /** The MCP listener; null until its first read answered, and of an unknown phase when that failed. */
  mcp: McpDiagnosticsDto["server"] | null;
  /** `host:port` of the API listener, once known. */
  listen: string | null;
}
const EMPTY_DATA: DashboardData = Object.freeze({ projects: [], capacity: null, testQueue: UNKNOWN_TEST_QUEUE, mcp: null, listen: null });
const ACCESS_TOKEN_KEY = "token";
/**
 * The separate Knowledge credential of earlier versions. Knowledge now reads and writes with the session's own
 * credential, so the value is never read or sent; it is only removed, on restore and whenever the session ends.
 */
const OBSOLETE_KNOWLEDGE_TOKEN_KEY = "knowledge-token";
/** The User backups dialog's scoped credential; the dialog writes and reads it, the session decides when it ends. */
const USER_SCHEDULE_TOKEN_KEY = "user-schedule-token";

const NO_SCAN: { worktrees: ReadonlySet<string>; presets: ReadonlySet<string> } = Object.freeze({ worktrees: new Set<string>(), presets: new Set<string>() });

export { OPEN_ACCESS };

const isAbort = (cause: unknown) => cause instanceof DOMException && cause.name === "AbortError";
/** A registry answer that is not a transport failure: a refusal, or an answer the client could not trust. */
const isRegistryRefusal = (cause: unknown): cause is ProjectReadError => cause instanceof ProjectReadError && cause.reason !== "transport_failed";
/** The controller refused the credential itself (401), or it is not one this dashboard may send. */
const refusesCredential = (cause: unknown) => cause instanceof ProjectReadError
  && (cause.status === 401 || (cause.status === 0 && cause.reason === "invalid_credential"));

/**
 * Why the dashboard's project data is not current. Each kind maps to fixed,
 * localized text; no cause message, reason code, status or token is shown.
 * - `refused`: the controller refused the session's project reads (a released
 *   or derived error that retrying does not resolve);
 * - `unavailable`: a server failure, rate limit or retryable refusal;
 * - `untrusted`: an answer the client could not verify (malformed, redirected,
 *   mismatched with the session, or beyond the catalogue bounds);
 * - `notLoaded`: a transport failure with no project data of this session to
 *   keep;
 * - `stale`: the same failure, or a failed read of the installation's own
 *   status, while the last successful read stays shown;
 * - `connectionLost`: no event stream is open, because it dropped or was refused for load; shown data may be stale.
 */
export type RefreshFailure = "refused" | "unavailable" | "untrusted" | "notLoaded" | "stale" | "connectionLost";

const HIDING_FAILURES: ReadonlySet<RefreshFailure> = new Set(["refused", "unavailable", "untrusted", "notLoaded"]);
/** True when the failure left no project data on screen; false when the last successful read is still shown. */
export const refreshFailureHidesProjects = (failure: RefreshFailure) => HIDING_FAILURES.has(failure);
function registryFailure(cause: ProjectReadError): RefreshFailure {
  if (cause.status >= 500 || cause.status === 429 || cause.retry === "retry") return "unavailable";
  return cause.category === null ? "untrusted" : "refused";
}
/** A failure that hides projects keeps its explanation until a listing succeeds; a weaker one does not replace it. */
const keepHiding = (current: RefreshFailure | null, next: RefreshFailure | null) =>
  current !== null && HIDING_FAILURES.has(current) && (next === null || !HIDING_FAILURES.has(next) || next === "notLoaded") ? current : next;

/**
 * What the Knowledge view and project management of one session receive: the session's own credential, the tab's
 * coordination handle that this session began (never a second one), its mode and the loss report bound to
 * that session.
 */
export interface KnowledgeBinding {
  readonly credential: ProjectReadCredential;
  readonly coordination: TabCoordination;
  readonly access: "installation" | "open";
  readonly onSessionLost: () => void;
}

/** Removes the obsolete Knowledge credential under both prefixes; a refused storage keeps nothing in memory either. */
function discardObsoleteKnowledgeCredential(): void {
  try { removeStoredValue(window.sessionStorage, OBSOLETE_KNOWLEDGE_TOKEN_KEY); } catch { /* Storage refused; nothing reads it. */ }
}

function newestResources(current: RuntimeResourceMetrics, incoming: RuntimeResourceMetrics): RuntimeResourceMetrics {
  if (!current.sampledAt) return incoming;
  if (!incoming.sampledAt) return current;
  return incoming.sampledAt >= current.sampledAt ? incoming : current;
}

export function useDashboard(sessionsActive = false) {
  const [data, setData] = useState<DashboardData>(EMPTY_DATA);
  /** What `data` holds, for a read that needs the current trees or presets; every change goes through `update`. */
  const store = useRef<DashboardData>(EMPTY_DATA);
  const update = useCallback((change: (current: DashboardData) => DashboardData) => {
    store.current = change(store.current);
    setData(store.current);
  }, []);
  /** The credential and coordination handle the session's reads use, once `session.describe` proved the credential. */
  const sessionBinding = useRef<{ generation: number; credential: ProjectReadCredential; coordination: TabCoordination } | null>(null);
  /** The registry as last read, with the detail entries of its projects. */
  const registry = useRef<readonly ProjectListItem[]>([]);
  /** The registry refused the session or answered untrustworthily: nothing is known about projects, which is not "no projects". */
  const [projectsUnavailable, setProjectsUnavailable] = useState(false);
  /** Projects or registrations the joined view cannot show completely. */
  const [incompleteProjects, setIncompleteProjects] = useState<string[]>([]);
  /**
   * Each shown registration's parent in the registry read that produced the cards (null when parentless); cleared
   * whenever the cards are. Project management confirms it on its own fresh read.
   */
  const [registryParents, setRegistryParents] = useState<ReadonlyMap<string, ProjectId | null>>(NO_PARENTS);
  /**
   * The registry's view of each shown registration's claim (its relation to this session, its own claim's ID and
   * expiry, the exact claim a human may force to release), cleared with the cards.
   */
  const [registryViews, setRegistryViews] = useState<RegistrationViews>(NO_VIEWS);
  const [token, setToken] = useState("");
  const [mcpDiagnostics, setMcpDiagnostics] = useState<McpDiagnosticsRead & { credential: string }>({ credential: "", body: null, receivedAt: 0, loading: false, error: null });
  const refreshDiagnostics = useRef<(() => void) | null>(null);
  const deniedDiagnosticsCredential = useRef<string | null>(null);
  const [accessRequired, setAccessRequired] = useState<"missing" | "invalid" | null>(null);
  /**
   * The coordination handle one session began, with that session's generation. Knowledge is mounted
   * only while it belongs to the session on screen; a refresh of the same session keeps the same object.
   */
  const [knowledgeTab, setKnowledgeTab] = useState<{ generation: number; coordination: TabCoordination } | null>(null);
  const [knowledgeChange, setKnowledgeChange] = useState(NO_KNOWLEDGE_CHANGE);
  /**
   * The generation whose latest read listed the registry successfully, or null after the registry refused or
   * answered untrustworthily. Project management is offered only while it names the session on screen, even when the
   * list released no registration; a new session starts without it.
   */
  const [listedSession, setListedSession] = useState<number | null>(null);
  /** Grows each time the session's User backups credential is discarded; it keys that dialog so no typed value stays. */
  const [userBackupsSession, setUserBackupsSession] = useState(0);
  /**
   * Ends the installation session for everything this tab keeps beside the
   * installation credential: its Knowledge drafts and the User backups
   * credential entered during it, in storage and in memory, so neither is
   * offered to the next session, for example as the User backups dialog's
   * initial credential. The obsolete separate Knowledge credential is removed
   * with them. Called on sign-out, on a refused
   * credential (including a switch to open mode), on an explicit sign-in (typed
   * or from a link) and when the reload probe finds that the installation now
   * asks for a credential. A transient failure, an obsolete probe or a reload
   * that continues the session does not call it. The
   * credential-bound retry records (`backup-request`, `user-schedule-request`)
   * are kept: they are replayed only when their credential is presented again.
   *
   * The tab's coordination session ends with it, in memory and in tab storage,
   * so no later read of this tab presents it. Only an explicit sign-out passes
   * `close`, which starts a bounded close with the credential still in memory
   * and does not delay the sign-out.
   */
  const endInstallationSession = useCallback((options?: { close?: boolean }) => {
    endTabCoordination(options);
    endInstallationDraftSession();
    setKnowledgeTab(null);
    setUserBackupsSession(current => current + 1);
    try { removeStoredValue(window.sessionStorage, USER_SCHEDULE_TOKEN_KEY); } catch { /* Storage refused; nothing in memory keeps the credential. */ }
    discardObsoleteKnowledgeCredential();
  }, []);
  const [loading, setLoading] = useState(true);
  const [observedAt, setObservedAt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [readFailure, setRefreshFailure] = useState<RefreshFailure | null>(null);
  /** No event stream is open, until the next `ready`. A read that succeeds meanwhile does not make the page live again. */
  const [streamLost, setStreamLost] = useState(false);
  const refreshFailure = readFailure ?? (streamLost ? "connectionLost" : null);
  /** Whether a registry read of the current session succeeded and its projects are still shown. */
  const projectsLoaded = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const generation = useRef(0);
  /**
   * The session this render acts for: `generation` as of the latest start,
   * sign-out or refused credential. An action that outlives its session reports
   * nothing and reads nothing for the next one, even when the next session uses
   * the same token. Returned to the dashboard, which keys and guards the dialogs
   * and views of one session with it.
   */
  const [sessionGeneration, setSessionGeneration] = useState(0);
  /** What the session still has to read. The registry and its fast reads run in one lane, Git scans in another. */
  const pending = useRef<RefreshPlan>(NOTHING);
  /** What a failed pass or a passing failure left unread: the next pass, or the retry, reads it as well. */
  const owed = useRef<RefreshPlan>(NOTHING);
  /** The registry refused the last pass, or answered untrustworthily: asking again on a timer would not help. */
  const refusedPass = useRef(false);
  const retry = useRef<{ timer: number | null; delay: number }>({ timer: null, delay: RETRY_FIRST_MS });
  const pendingScan = useRef<{ worktrees: ReadonlySet<string>; presets: ReadonlySet<string> }>(NO_SCAN);
  const lane = useRef<object | null>(null);
  const scanLane = useRef<object | null>(null);
  /** A description the open-mode probe just read, used once instead of describing again. */
  const described = useRef<SessionDescription | null>(null);
  /** Ends every request of the current session. */
  const requests = useRef(new AbortController());

  /** Starts an open-mode session; assigned once `start` exists. */
  const openModeSession = useRef<() => void>(() => undefined);

  const resetRequests = useCallback(() => {
    generation.current += 1;
    projectsLoaded.current = false;
    requests.current.abort();
    requests.current = new AbortController();
    pending.current = NOTHING;
    owed.current = NOTHING;
    refusedPass.current = false;
    if (retry.current.timer !== null) window.clearTimeout(retry.current.timer);
    retry.current = { timer: null, delay: RETRY_FIRST_MS };
    pendingScan.current = NO_SCAN;
    lane.current = null;
    scanLane.current = null;
    described.current = null;
    registry.current = [];
  }, []);
  /** Nothing of the previous session stays on screen. */
  const clearView = useCallback(() => {
    setSessionGeneration(generation.current);
    update(() => EMPTY_DATA);
    setProjectsUnavailable(false);
    setIncompleteProjects([]);
    setRegistryParents(NO_PARENTS);
    setRegistryViews(NO_VIEWS);
    setRefreshFailure(null);
    setStreamLost(false);
    setError(null);
    setNotice(null);
  }, [update]);

  /**
   * Handles a failure that ended a pass. A refused credential ends the session; an untrustworthy or refused registry
   * hides the projects; anything else keeps what is shown and says so.
   */
  const settleFailure = useCallback((accessToken: string, owner: number, cause: unknown) => {
    if (generation.current !== owner || isAbort(cause)) return;
    if (refusesCredential(cause)) {
      const openMode = cause instanceof ProjectReadError && cause.reason === "credential_in_open_mode" && accessToken !== OPEN_ACCESS;
      // The refused installation's Knowledge drafts and User backups credential are not offered to whoever signs in next.
      endInstallationSession();
      resetRequests();
      clearView();
      removeStoredValue(window.sessionStorage, ACCESS_TOKEN_KEY);
      setToken("");
      setLoading(false);
      // A rotated or mistyped token cannot recover by retrying; ask for the current one.
      setAccessRequired(accessToken === OPEN_ACCESS ? "missing" : "invalid");
      // The installation now runs in open mode: the refused token is discarded, and the new session sends no credential.
      if (openMode) openModeSession.current();
      return;
    }
    // Without a trustworthy registry answer nothing is known about the projects: show none, and not as an empty installation.
    // Installation status (mode banner, MCP, queue) of this same session stays; project data and holder names go.
    const refused = isRegistryRefusal(cause);
    if (refused) {
      projectsLoaded.current = false;
      registry.current = [];
      // The holders' names come back with the projects.
      owed.current = mergePlan(owed.current, { capacity: true });
      setListedSession(null);
      update(current => ({ ...current, projects: [], capacity: current.capacity && { ...current.capacity, holders: [] } }));
      setIncompleteProjects([]);
      setRegistryParents(NO_PARENTS);
      setRegistryViews(NO_VIEWS);
    }
    // Fixed, localized text only: a cause's message may carry a raw reason or a controller string.
    const failure: RefreshFailure = refused ? registryFailure(cause) : projectsLoaded.current ? "stale" : "notLoaded";
    if (HIDING_FAILURES.has(failure)) setProjectsUnavailable(true);
    setRefreshFailure(current => keepHiding(current, failure));
    setLoading(false);
  }, [clearView, endInstallationSession, resetRequests, update]);

  /** Changes one registration's snapshot, when it is still shown. */
  const updateRegistration = useCallback((registrationId: string, change: (snapshot: ConfiguredSnapshot) => ConfiguredSnapshot) => {
    update(current => ({ ...current, projects: current.projects.map(snapshot => (snapshot.project.id === registrationId ? change(snapshot) : snapshot)) }));
  }, [update]);

  /** The recorded sizes of the trees one registration shows; without trees there is nothing to ask for. */
  const readSizes = useCallback(async (registrationId: string, options: RefreshReadOptions) => {
    const owner = generation.current;
    const trees = store.current.projects.find(({ project }) => project.id === registrationId)?.worktrees ?? [];
    if (trees.length === 0) return;
    const read = await readStorage(registrationId, trees.map(({ path }) => path), options);
    if (generation.current !== owner) return;
    if (passing(read)) owed.current = mergePlan(owed.current, { storage: new Set([registrationId]) });
    updateRegistration(registrationId, snapshot => withStorage(snapshot, read));
  }, [updateRegistration]);

  /**
   * Called when a lane ends: what a passing failure left unread is read again after 15 seconds, then at growing
   * intervals up to a minute, because no event announces that a read would succeed now. Nothing owed ends it.
   */
  const settleOwed = useCallback((again: () => void) => {
    if (lane.current || scanLane.current) return;
    const state = retry.current;
    if (isIdle(owed.current) || refusedPass.current) {
      if (state.timer !== null) window.clearTimeout(state.timer);
      retry.current = { timer: null, delay: RETRY_FIRST_MS };
      return;
    }
    if (state.timer !== null) return;
    const wait = (delay: number) => {
      state.timer = window.setTimeout(() => {
        // A hidden page asks for nothing; it waits as long again.
        if (document.hidden) { wait(delay); return; }
        state.timer = null;
        state.delay = Math.min(delay * 2, RETRY_MAX_MS);
        again();
      }, delay);
    };
    wait(state.delay);
  }, []);

  /**
   * Queues a Git scan: the worktrees of some registrations, then their storage sizes, and their test presets. Four
   * registrations are scanned at once, each shown as soon as it answers. Scans have their own lane, so a slow
   * repository never holds back a status, a run or a claim.
   */
  const scan = useCallback((accessToken: string, options: RefreshReadOptions, worktrees: ReadonlySet<string>, presets: ReadonlySet<string>, again: () => void) => {
    if (worktrees.size === 0 && presets.size === 0) return;
    const queued = pendingScan.current;
    pendingScan.current = { worktrees: new Set([...queued.worktrees, ...worktrees]), presets: new Set([...queued.presets, ...presets]) };
    for (const id of worktrees) updateRegistration(id, snapshot => ({ ...snapshot, discovery: { ...snapshot.discovery, loading: true } }));
    if (scanLane.current) return;
    const owner = generation.current;
    const live = () => generation.current === owner;
    scanLane.current = {};
    void (async () => {
      while (live() && pendingScan.current !== NO_SCAN) {
        const batch = pendingScan.current;
        pendingScan.current = NO_SCAN;
        try {
          await eachBounded([...batch.worktrees, ...batch.presets], async registrationId => {
            if (batch.worktrees.has(registrationId)) {
              const read = await readWorktrees(registrationId, options);
              if (!live()) return;
              if (passing(read)) owed.current = mergePlan(owed.current, { worktrees: new Set([registrationId]) });
              updateRegistration(registrationId, snapshot => withWorktrees(snapshot, read, Date.now()));
              if (read.ok) await readSizes(registrationId, options);
            }
            if (live() && batch.presets.has(registrationId)) {
              const found = await readConfigurations([registrationId], { ...options, structure: false, discover: () => true });
              if (!live()) return;
              if (passing(found.get(registrationId)?.presets)) owed.current = mergePlan(owed.current, { presets: new Set([registrationId]) });
              updateRegistration(registrationId, snapshot => configure(snapshot, snapshot, found.get(registrationId)));
            }
          });
        } catch (cause) {
          settleFailure(accessToken, owner, cause);
        }
      }
      if (!live()) return;
      scanLane.current = null;
      settleOwed(again);
    })();
  }, [readSizes, settleFailure, settleOwed, updateRegistration]);

  /**
   * Queues a refresh for `accessToken` and coalesces it with the one in flight.
   * A caller bound to one session passes that session's generation as `owner`:
   * once a sign-out, a new sign-in or a refused credential has replaced it, the
   * request changes nothing, so a late focus, stream event or action of the old
   * session never sends its token on behalf of the new one.
   */
  const reconcile = useCallback(function run(accessToken: string, request: Partial<RefreshPlan>, owner: number): void {
    if (owner !== generation.current) return;
    pending.current = mergePlan(pending.current, request);
    if (lane.current || isIdle(pending.current)) return;
    const live = () => generation.current === owner;
    const again = () => run(accessToken, owed.current, owner);
    /** Remembers what a passing failure of this session left unread. */
    const miss = (request: Partial<RefreshPlan>) => { if (live()) owed.current = mergePlan(owed.current, request); };
    const { signal } = requests.current;
    const fatal = (cause: unknown) => isAbort(cause) || refusesCredential(cause);
    const credential = installationCredential(accessToken);

    /** Proves the credential, begins the tab's coordination and lists the registry; null when the session was replaced. */
    const readList = async (): Promise<{ options: RefreshReadOptions; items: ProjectListItem[] } | null> => {
      // `start` never lets such a token reach this point; it is refused, not sent.
      if (!credential) throw new ProjectReadError(0, "invalid_credential");
      // The client accepts only the credential's own mode on the API listener with full installation authority.
      const proven = described.current !== null;
      described.current = null;
      if (!proven) await describeSession(credential, signal);
      if (!live()) return null;
      // The tab's coordination session is begun only now, for the identity just proved and the current session:
      // a replaced session's late answer returned above and cannot adopt it. The identity probe stays unbound.
      const coordination = beginTabCoordination(credential.kind === "open" ? "open" : "token");
      // Knowledge presents this same handle. Repeating it for a refresh of the session keeps the state unchanged, so
      // nothing below it re-renders or remounts.
      setKnowledgeTab(current => current?.generation === owner && current.coordination === coordination ? current : { generation: owner, coordination });
      sessionBinding.current = { generation: owner, credential, coordination };
      const listed = await listAllProjects(credential, signal, coordination);
      if (!live()) return null;
      setListedSession(owner);
      return { options: { credential, tab: coordination, signal, fatal }, items: relist(listed, registry.current) };
    };

    /** What the session's reads use once a listing proved the credential; null before. */
    const boundOptions = (): RefreshReadOptions | null => {
      const binding = sessionBinding.current;
      return binding?.generation === owner ? { credential: binding.credential, tab: binding.coordination, signal, fatal } : null;
    };

    /** The server limit, the queue and the MCP listener. A failed one keeps the last value and marks the view stale. */
    const readInstallation = async (plan: RefreshPlan, options: RefreshReadOptions, listed: boolean): Promise<boolean> => {
      const { tab } = options;
      const [capacity, mcp, queue] = await Promise.all([
        plan.capacity ? readOutcome(() => systemOperation(options.credential, "capacity.detail_read", {}, { signal, tab }), options) : undefined,
        plan.mcp ? readOutcome(() => systemOperation(options.credential, "diagnostics.mcp", {}, { signal, tab }), options) : undefined,
        plan.queue ? readTestQueue(options) : undefined,
      ]);
      if (!live()) return true;
      miss({ capacity: passing(capacity), mcp: passing(mcp), queue: passing(queue) });
      update(current => ({
        ...current,
        // The counts stay useful while the registry is unavailable; the holders' names go with the projects.
        ...(capacity?.ok ? { capacity: listed || projectsLoaded.current ? capacity.value : { ...capacity.value, holders: [] } } : {}),
        ...(mcp?.ok ? { mcp: mcp.value.server, listen: mcp.value.listen } : mcp ? { mcp: current.mcp ?? UNKNOWN_MCP_STATUS } : {}),
        testQueue: mergeQueue(current.testQueue, queue),
      }));
      return capacity?.ok !== false && mcp?.ok !== false;
    };

    /** The registrations: details and configuration first, which complete the cards, then everything else. */
    const readRegistrations = async (plan: RefreshPlan, options: RefreshReadOptions, items: readonly ProjectListItem[], listed: boolean) => {
      // Projects a failed listing hid come back with the next listing only.
      if (!listed && !projectsLoaded.current) return;
      const reads = await readDetails(listed || scopeSize(plan.details) > 0 ? projectsToRead(items, plan.details) : [], options);
      if (!live()) return;
      const completed = completeListing(items, reads);
      const entries = listedEntries(completed.items);
      const shown = store.current.projects;
      const added = new Set<string>(entries.map(entry => entry.registrationId).filter(id => !shown.some(({ project }) => project.id === id)));
      const wanted = (scope: Scope) => entries.map(entry => entry.registrationId as string).filter(id => added.has(id) || covers(scope, id));
      const structure = await readConfigurations(wanted(plan.configuration), { ...options, structure: true, discover: () => false });
      if (!live()) return;
      registry.current = completed.items;
      miss({
        details: new Set([...completed.failures].filter(([, failure]) => passing({ ok: false, failure })).map(([id]) => id)),
        configuration: new Set([...structure].filter(([, read]) => passing(read.configuration)).map(([id]) => id)),
      });
      if (listed) {
        projectsLoaded.current = true;
        setProjectsUnavailable(false);
        setRefreshFailure(null);
      }
      setIncompleteProjects(completed.incomplete);
      setRegistryParents(registrationParents(completed.items));
      setRegistryViews(registrationViews(completed.items));
      update(current => ({
        ...current,
        projects: entries.map(entry => {
          const id = entry.registrationId;
          const previous = current.projects.find(({ project }) => project.id === id);
          const failure = completed.failures.get(id) ?? (hasPlacement(entry) ? null : previous?.detailFailure ?? null);
          return configure(registrationSnapshot(entry, failure, previous), previous, structure.get(id));
        }),
      }));
      // The cards are current now: the first load ends here, never after the scans and reads below.
      setLoading(false);
      setObservedAt(Date.now());
      const worktrees = new Set(wanted(plan.worktrees));
      scan(accessToken, options, worktrees, new Set(wanted(plan.presets)), again);
      const runs = readTestActivity(wanted(plan.runs), { ...options, now: Date.now() }).then(activity => {
        if (!live() || activity.size === 0) return;
        miss({ runs: new Set([...activity].filter(([, read]) => passing(read)).map(([id]) => id)) });
        update(current => ({
          ...current,
          projects: current.projects.map(snapshot => (activity.has(snapshot.project.id) ? { ...snapshot, tests: mergeActivity(snapshot.tests, activity.get(snapshot.project.id)) } : snapshot)),
        }));
      });
      // A scan reads the sizes of the trees it found itself.
      const sizes = eachBounded(wanted(plan.storage).filter(id => !worktrees.has(id)), registrationId => readSizes(registrationId, options));
      const previews = eachBounded(wanted(plan.godotWeb), async registrationId => {
        const preset = store.current.projects.find(({ project }) => project.id === registrationId)?.configuration?.launchPreset;
        if (preset !== "godot-web") {
          updateRegistration(registrationId, snapshot => (snapshot.godotWeb || snapshot.godotWebFailure ? { ...snapshot, godotWeb: null, godotWebFailure: null } : snapshot));
          return;
        }
        const read = await readOutcome(() => systemOperation(options.credential, "godot_web.status", { registrationId }, { signal, tab: options.tab }), options);
        if (!live()) return;
        if (passing(read)) miss({ godotWeb: new Set([registrationId]) });
        updateRegistration(registrationId, snapshot => withGodotWeb(snapshot, read));
      });
      await Promise.all([runs, sizes, previews]);
      // A project the session may no longer read: the list decides whether it is still shown.
      if (live() && !listed && [...reads.values()].some(read => !read.ok && read.failure === "access")) pending.current = mergePlan(pending.current, { list: true });
    };

    lane.current = {};
    void (async () => {
      // A replaced session's loop stops: it never sends a newer session's requests with its own credential.
      while (live() && !isIdle(pending.current)) {
        const plan = mergePlan(pending.current, owed.current);
        pending.current = NOTHING;
        owed.current = NOTHING;
        refusedPass.current = false;
        try {
          const bound = boundOptions();
          const listed = plan.list || bound === null || (scopeSize(plan.details) > 0 && needsList(registry.current, plan.details));
          const read = listed ? await readList().catch(async cause => {
            // The installation's own reads do not depend on the registry: they answer although it does not.
            const options = boundOptions();
            if (options && !fatal(cause)) await readInstallation(plan, options, false);
            throw cause;
          }) : { options: bound, items: registry.current };
          if (read === null) return;
          const [current] = await Promise.all([readInstallation(plan, read.options, listed), readRegistrations(plan, read.options, read.items, listed)]);
          if (!live()) return;
          setRefreshFailure(failure => keepHiding(failure, current ? null : "stale"));
          setObservedAt(Date.now());
        } catch (cause) {
          // The failure of a replaced session leaves nothing for the new one to read.
          if (!live()) return;
          owed.current = mergePlan(owed.current, plan);
          refusedPass.current = isRegistryRefusal(cause) && registryFailure(cause) !== "unavailable";
          settleFailure(accessToken, owner, cause);
        }
      }
      if (!live()) return;
      lane.current = null;
      settleOwed(again);
    })();
  }, [readSizes, scan, settleFailure, settleOwed, update, updateRegistration]);

  /**
   * Starts a session for one credential. Everything shown for the previous
   * session is cleared first. A token of another kind than the installation
   * bearer is refused here and never sent.
   */
  const start = useCallback((accessToken: string, persist: boolean, session: SessionDescription | null = null) => {
    resetRequests();
    clearView();
    if (!installationCredential(accessToken)) {
      removeStoredValue(window.sessionStorage, ACCESS_TOKEN_KEY);
      setToken("");
      setLoading(false);
      setAccessRequired("invalid");
      return;
    }
    if (persist) writeStoredValue(window.sessionStorage, ACCESS_TOKEN_KEY, accessToken);
    setAccessRequired(null);
    setLoading(true);
    setToken(accessToken);
    described.current = session;
    reconcile(accessToken, EVERYTHING, generation.current);
  }, [clearView, reconcile, resetRequests]);

  useEffect(() => {
    openModeSession.current = () => start(OPEN_ACCESS, false);
  }, [start]);

  /**
   * Signs in with a typed installation token. The open-mode marker is not a
   * token. An explicit sign-in ends the previous installation session (its
   * Knowledge drafts and the User backups credential); restoring the stored
   * token on reload does not.
   */
  const signIn = useCallback((value: string) => {
    const accessToken = value.trim();
    if (!accessToken) return;
    endInstallationSession();
    start(accessToken === OPEN_ACCESS ? "" : accessToken, true);
  }, [endInstallationSession, start]);

  const signOut = useCallback(() => {
    endInstallationSession({ close: true });
    resetRequests();
    clearView();
    removeStoredValue(window.sessionStorage, ACCESS_TOKEN_KEY);
    setToken("");
    setLoading(false);
    setAccessRequired("missing");
  }, [clearView, endInstallationSession, resetRequests]);

  useEffect(() => {
    const probe = new AbortController();
    const initialRefresh = window.setTimeout(() => {
      const fragment = new URLSearchParams(window.location.hash.slice(1));
      const linkedToken = fragment.get("token");
      const accessToken = linkedToken ?? readStoredValue(window.sessionStorage, ACCESS_TOKEN_KEY);
      if (window.location.hash) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
      // No session, continued or new, gets the obsolete Knowledge credential back; the User backups dialog reads its own.
      discardObsoleteKnowledgeCredential();
      // A token in the link is an explicit sign-in, like a typed one, even when it is empty or not a token:
      // the previous session ends before anything of it is restored, its stored installation token included.
      if (linkedToken !== null) {
        endInstallationSession();
        removeStoredValue(window.sessionStorage, ACCESS_TOKEN_KEY);
      }
      if (accessToken) {
        // A linked or stored value is external input like a typed one: the open-mode marker is not a token,
        // so it is refused locally, never persisted and never sent.
        const external = accessToken.trim();
        const credential = external === OPEN_ACCESS ? "" : external;
        // A stored token restored on reload continues its session; a stored value the dashboard may not use ends it.
        if (linkedToken === null && !installationCredential(credential)) endInstallationSession();
        start(credential, true);
        return;
      }
      // Open mode accepts a request without any credential; any other mode asks for a token.
      void describeSession({ kind: "open" }, probe.signal).then((session) => {
        if (probe.signal.aborted) return;
        // The open-mode session of this tab continues.
        start(OPEN_ACCESS, false, session);
      }).catch((cause: unknown) => {
        // An obsolete probe (an unmount replaced it) decides nothing.
        if (probe.signal.aborted) return;
        // A current 401: the installation asks for a credential, so the session this tab kept has ended.
        // Any other failure keeps drafts and stored credentials; the sign-in form does not offer them.
        if (cause instanceof ProjectReadError && cause.status === 401) endInstallationSession();
        setLoading(false);
        setAccessRequired("missing");
      });
    }, 0);
    return () => {
      window.clearTimeout(initialRefresh);
      probe.abort();
      resetRequests();
    };
  }, [endInstallationSession, resetRequests, start]);

  // The focus and stream callbacks belong to the session of the render that set them up:
  // one that fires after the session was replaced, before React removes it, does nothing.
  useEffect(() => {
    if (!token) return;
    const owner = sessionGeneration;
    const focusHandler = () => reconcile(token, ON_FOCUS, owner);
    window.addEventListener("focus", focusHandler);
    return () => window.removeEventListener("focus", focusHandler);
  }, [reconcile, sessionGeneration, token]);

  /** What the tab's event stream reports, for the panels that read their own data. */
  const [changes] = useState(createChangeFeed);
  // One subscription per session, authenticated by the session's own credential alone. A new session, even with the
  // same token, subscribes again.
  useEffect(() => {
    const credential = token ? installationCredential(token) : null;
    if (!credential) return;
    const owner = sessionGeneration;
    const owned = () => generation.current === owner;
    const readEverything = () => {
      if (!owned()) return;
      setKnowledgeChange(everyProjectChanged);
      changes.publish(EVERYTHING_CHANGED);
      reconcile(token, EVERYTHING, owner);
    };
    const stream = subscribeEvents({
      credential,
      onChange(frame) {
        if (!owned()) return;
        if (frame.type === "knowledge-changed") {
          setKnowledgeChange(current => projectsChanged(current, frame.projectIds));
          return;
        }
        changes.publish(frame);
        reconcile(token, planFor(frame), owner);
      },
      onReady() {
        if (owned()) setStreamLost(false);
        readEverything();
      },
      onDenied: readEverything,
      onLost() {
        if (owned()) setStreamLost(true);
      },
      // After a rotation or mode change the registry read shows the sign-in form on 401.
      onUnauthorized: () => reconcile(token, { list: true }, owner),
    });
    return () => stream.close();
  }, [changes, reconcile, sessionGeneration, token]);

  /** Shows a failed operation for this render's session; one that belongs to a replaced session changes nothing. */
  const reportError = useCallback((message: string | null) => {
    if (generation.current === sessionGeneration) setError(message);
  }, [sessionGeneration]);

  /** Shows a success notice for this render's session; a notice of a replaced session is dropped. */
  const notify = useCallback((message: string) => {
    if (generation.current !== sessionGeneration) return;
    setNotice(message);
    setError(null);
  }, [sessionGeneration]);

  /** Reads what one of this session's own requests changed; a report of a replaced session, or after sign-out, reads nothing. */
  const refresh = useCallback((request: Partial<RefreshPlan>) => {
    if (token) reconcile(token, request, sessionGeneration);
  }, [reconcile, sessionGeneration, token]);
  /**
   * Knowledge or a panel reports a lost login, or project management a change it made: the registry is listed again,
   * which shows the sign-in form on a refusal (or moves to open mode) and completes the cards otherwise.
   */
  const refreshProjects = useCallback(() => refresh({ list: true }), [refresh]);
  /** A claim or runtime change of one registration. */
  const refreshRegistration = useCallback((registrationId: string) => refresh({ details: new Set([registrationId]), capacity: true }), [refresh]);
  /** A change of profiles or assignments may change which presets the controller would enqueue. */
  const refreshConfiguration = useCallback((registrationId: string) => {
    const scope = new Set([registrationId]);
    refresh({ details: scope, configuration: scope, presets: scope, godotWeb: scope });
  }, [refresh]);
  /** The user's explicit refresh: the worktrees and test presets of the named registrations are discovered again. */
  const refreshWorktrees = useCallback((registrationIds: readonly string[]) => {
    const scope = new Set(registrationIds);
    refresh({ worktrees: scope, presets: scope });
  }, [refresh]);
  /** Runs or the queue changed through this session's own request: read them again, nothing else. */
  const refreshTests = useCallback(() => refresh({ runs: "all", queue: true }), [refresh]);
  const refreshSystem = useCallback((operation: SystemMutationId, registrationId: string | null) => refresh(planAfter(operation, registrationId)), [refresh]);
  const projectsListed = listedSession === sessionGeneration;
  // Stable for the session: a routine refresh, a stream event or a metrics poll changes no Knowledge prop.
  const knowledgeCredential = useMemo(() => (token ? installationCredential(token) : null), [token]);
  const knowledgeCoordination = knowledgeTab?.generation === sessionGeneration ? knowledgeTab.coordination : null;
  const knowledge = useMemo<KnowledgeBinding | null>(() => knowledgeCredential && knowledgeCoordination ? {
    credential: knowledgeCredential,
    coordination: knowledgeCoordination,
    access: knowledgeCredential.kind === "open" ? "open" : "installation",
    onSessionLost: refreshProjects,
  } : null, [knowledgeCoordination, knowledgeCredential, refreshProjects]);

  const runningCount = useMemo(
    () => data.projects.filter(({ runtime }) => runtime.phase === "running").length,
    [data.projects],
  );
  const monitoredProjectIds = useMemo(
    () => data.projects.filter(({ runtime }) => runtime.phase === "running" || runtime.phase === "starting").map(({ project }) => project.id).join(","),
    [data.projects],
  );

  useEffect(() => {
    if (!token || (!monitoredProjectIds && !sessionsActive)) return;
    let cancelled = false;
    const controller = new AbortController();
    let metricsPolling = false;
    let diagnosticsPolling = false;
    const pollDiagnostics = async () => {
      if (!knowledgeCredential || !sessionsActive || diagnosticsPolling || deniedDiagnosticsCredential.current === token || cancelled || document.hidden) return;
      diagnosticsPolling = true;
      setMcpDiagnostics(current => ({ ...(current.credential === token ? current : { body: null, receivedAt: 0, error: null }), credential: token, loading: true }));
      try {
        const body = await systemOperation(knowledgeCredential, "diagnostics.mcp", {}, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) });
        if (cancelled) return;
        setMcpDiagnostics({ credential: token, body, receivedAt: Date.now(), loading: false, error: null });
        update(current => ({ ...current, mcp: body.server, listen: body.listen }));
      } catch (cause) {
        if (cancelled) return;
        if (cause instanceof ProjectReadError && (cause.status === 401 || cause.status === 403)) {
          // The same credential stays denied across tab and runtime changes.
          deniedDiagnosticsCredential.current = token;
          setMcpDiagnostics({ credential: token, body: null, receivedAt: 0, loading: false, error: cause.status === 401 ? "unauthorized" : "forbidden" });
        } else {
          setMcpDiagnostics(current => ({ ...current, loading: false, error: "failed" }));
        }
      } finally {
        diagnosticsPolling = false;
      }
    };
    const pollMetrics = async () => {
      if (!monitoredProjectIds || metricsPolling || cancelled || document.hidden) return;
      metricsPolling = true;
      try {
        // `runtime.metrics` on the operations surface, with this session's own credential and the tab's binding.
        if (!knowledgeCredential) return;
        const items = await runtimeMetrics(knowledgeCredential, { signal: controller.signal, ...(knowledgeCoordination ? { tab: knowledgeCoordination } : {}) });
        if (cancelled) return;
        setObservedAt(Date.now());
        const metrics = new Map<string, RuntimeResourceMetrics>(items.map(({ registrationId, resources }) => [registrationId, resources]));
        update(current => ({
          ...current,
          projects: current.projects.map(snapshot => (livePhase(snapshot.runtime.phase) ? {
            ...snapshot,
            runtime: { ...snapshot.runtime, resources: newestResources(snapshot.runtime.resources, metrics.get(snapshot.project.id) ?? snapshot.runtime.resources) },
          } : snapshot)),
        }));
      } catch {
        // The refresh and the event stream own the visible connection error state.
      } finally {
        metricsPolling = false;
      }
    };
    // One timer owns both reads; a slow diagnostics read cannot delay metrics.
    const poll = () => { void pollDiagnostics(); void pollMetrics(); };
    const refresh = () => { deniedDiagnosticsCredential.current = null; poll(); };
    refreshDiagnostics.current = refresh;
    void poll();
    const interval = window.setInterval(() => void poll(), 5_000);
    const visibility = () => { if (!document.hidden) void poll(); };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", visibility);
      if (refreshDiagnostics.current === refresh) refreshDiagnostics.current = null;
    };
  }, [monitoredProjectIds, sessionsActive, token, knowledgeCredential, knowledgeCoordination, update]);

  return {
    mcpDiagnostics: mcpDiagnostics.credential === token ? mcpDiagnostics : { body: null, receivedAt: 0, loading: false, error: null },
    refreshMcpDiagnostics: () => refreshDiagnostics.current?.(), data, changes, observedAt, token, accessRequired, signIn, signOut, knowledge, knowledgeChange,
    userBackupsSession, sessionGeneration, projectsListed, refreshProjects, refreshRegistration, refreshConfiguration, refreshWorktrees, refreshTests, refreshSystem,
    loading, projectsUnavailable, incompleteProjects, registryParents, registryViews, refreshFailure, error, notice, notify, dismissNotice: () => setNotice(null),
    setError: reportError, runningCount,
  };
}

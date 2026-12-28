"use client";

import type { SessionLostNotice } from "@/features/account/session-lost-notice";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { configure, readConfigurations } from "@/features/configuration/configuration-reads";
import { subscribeEvents } from "@/features/events/event-stream";
import { createChangeFeed, EVERYTHING_CHANGED } from "@/features/events/live-changes";
import { everyProjectChanged, NO_KNOWLEDGE_CHANGE, projectsChanged } from "@/features/knowledge/knowledge-change";
import type { McpDiagnosticsRead } from "@/features/mcp/session-summary";
import { type OperationCredential, OperationError } from "@/features/operations/operation-client";
import {
  describeSession, listAllProjects, runtimeMetrics, systemOperation, type ProjectId, type ProjectListItem, type SessionDescription,
} from "@/features/projects/project-reads-client";
import { eachBounded, readOutcome, type RefreshReadOptions } from "@/features/projects/read-outcome";
import { hasPlacement, livePhase, registrationSnapshot, withGodotWeb, withStorage, withWorktrees } from "@/features/projects/registration-snapshot";
import { NO_VIEWS, registrationViews, type RegistrationViews } from "@/features/projects/registry-claims";
import type { CapacityView } from "@/features/runtime/capacity-dialog";
import { UNKNOWN_TEST_QUEUE, type TestQueueView } from "@/features/verification/test-activity";
import { mergeActivity, mergeQueue, readTestActivity, readTestQueue } from "@/features/verification/test-run-reads";
import type { RuntimeResourceMetrics } from "@/shared/contracts";
import type { SystemMutationId } from "@/shared/contracts/system-operations";
import type { McpDiagnosticsDto } from "@/shared/contracts/system-results";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { UNKNOWN_MCP_STATUS } from "./defaults";
import {
  completeListing, listedEntries, listedProjects, needsList, projectsToRead, registrationParents, relist, withReadable, withSameRights, type ListedProject,
} from "./installation-session";
import {
  afterGap, EVERYTHING, isIdle, mergePlan, nextReads, NOTHING, NOTHING_UNREAD, ON_FOCUS, passing, permittedFlags, planAfter, planFor, RETRY_FIRST_MS, RETRY_MAX_MS,
  SCAN_INTERVAL_MS, scannedIn, scopeSize, selectionOf, type Demand, type ListedPlan, type RefreshPlan,
} from "./refresh-plan";
import { keepPermitted, readDetails, readStorage, readWorktrees } from "./registration-reads";
import { holderRights, sessionAccess } from "./session-access";
import type { WorkspaceSession } from "./workspace-session";

/** No registry read on screen: no registration has a known parent. */
const NO_PARENTS: ReadonlyMap<string, ProjectId | null> = new Map();
const NO_REGISTRATIONS: ReadonlySet<string> = new Set();
const NO_PROJECTS: readonly ListedProject[] = Object.freeze([]);
/** Rights that roles give, and the projects they show, change without an event: they are read again on this timer, which scans nothing. */
const RIGHTS_REFRESH_MS = 60_000;
const NO_DIAGNOSTICS: McpDiagnosticsRead = Object.freeze({ body: null, receivedAt: 0, loading: false, error: null });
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
const NO_SCAN: { worktrees: ReadonlySet<string>; presets: ReadonlySet<string> } = Object.freeze({ worktrees: NO_REGISTRATIONS, presets: NO_REGISTRATIONS });

const isAbort = (cause: unknown) => cause instanceof DOMException && cause.name === "AbortError";
/** A registry answer that is not a transport failure: a refusal, or an answer the client could not trust. */
const isRegistryRefusal = (cause: unknown): cause is OperationError => cause instanceof OperationError && cause.reason !== "transport_failed";
/** The controller refused the credential itself (401), or it is not one this dashboard may send. */
const refusesCredential = (cause: unknown) => cause instanceof OperationError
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
 * - `dataUnavailable`: the controller said that it cannot use its data for now, such as on a full disk, while the last
 *   successful read stays shown;
 * - `connectionLost`: no event stream is open, because it dropped or was refused for load; shown data may be stale.
 */
export type RefreshFailure = "refused" | "unavailable" | "untrusted" | "notLoaded" | "stale" | "dataUnavailable" | "connectionLost";

const HIDING_FAILURES: ReadonlySet<RefreshFailure> = new Set(["refused", "unavailable", "untrusted", "notLoaded"]);
/** True when the failure left no project data on screen; false when the last successful read is still shown. */
export const refreshFailureHidesProjects = (failure: RefreshFailure) => HIDING_FAILURES.has(failure);
function registryFailure(cause: OperationError): RefreshFailure {
  if (cause.status >= 500 || cause.status === 429 || cause.retry === "retry") return "unavailable";
  return cause.category === null ? "untrusted" : "refused";
}
/**
 * The controller cannot use its data for now and says that it will: nothing about the session or its projects was
 * refused, so what is shown stays, as it does when the controller does not answer.
 */
const waitsForData = (cause: OperationError) => cause.reason === "database_unavailable" && cause.retry === "retry";
/** A failure that hides projects keeps its explanation until a listing succeeds; a weaker one does not replace it. */
const keepHiding = (current: RefreshFailure | null, next: RefreshFailure | null) =>
  current !== null && HIDING_FAILURES.has(current) && (next === null || !HIDING_FAILURES.has(next) || next === "notLoaded") ? current : next;

/**
 * What the Knowledge view and project management of one session receive: the session's own credential, the tab's
 * coordination handle that this session began (never a second one), the mode it was described in and the loss report
 * bound to that session.
 */
export interface KnowledgeBinding {
  readonly credential: OperationCredential;
  readonly coordination: TabCoordination;
  /** For wording and commands that differ by mode; never what the session may do. */
  readonly mode: SessionDescription["mode"];
  readonly onSessionLost: () => void;
}

function newestResources(current: RuntimeResourceMetrics, incoming: RuntimeResourceMetrics): RuntimeResourceMetrics {
  if (!current.sampledAt) return incoming;
  if (!incoming.sampledAt) return current;
  return incoming.sampledAt >= current.sampledAt ? incoming : current;
}

/**
 * The workspace of one session, whoever signed in (`WorkspaceSession`): the registry, what the open view shows of it,
 * the tab's one event stream and the polls. `view` says what is on screen; nothing else is read (`refresh-plan.ts`),
 * and nothing is asked for that the session's own description denies (`session-access.ts`).
 */
export function useWorkspace(session: WorkspaceSession | null, view: Pick<Demand, "section" | "testForm"> & {
  /** The registrations (or `ALL_PROJECTS`) to show, best first. A read takes the first one the controller listed. */
  wanted: readonly string[];
  /** The MCP session table is open: its diagnostics are polled. */
  diagnostics: boolean;
}) {
  const [data, setData] = useState<DashboardData>(EMPTY_DATA);
  /** What `data` holds, for a read that needs the current trees or presets; every change goes through `update`. */
  const store = useRef<DashboardData>(EMPTY_DATA);
  const update = useCallback((change: (current: DashboardData) => DashboardData) => {
    store.current = change(store.current);
    setData(store.current);
  }, []);
  /** The session whose requests run now; a request of any other one changes nothing. */
  const live = useRef<WorkspaceSession | null>(null);
  /** The coordination handle the session's reads use, once `session.describe` proved the credential. */
  const binding = useRef<TabCoordination | null>(null);
  /** The session's last description, and the state the controls are drawn from. */
  const description = useRef<SessionDescription | null>(null);
  const [describedAs, setDescribedAs] = useState<SessionDescription | null>(null);
  /** The registry as last read, with the detail entries of its projects. */
  const registry = useRef<readonly ProjectListItem[]>([]);
  /** The description its last listing was read under. */
  const registryRights = useRef<SessionDescription | null>(null);
  /** The `holderRights` under which the shown holders of the server limit were read. */
  const capacityRights = useRef<string | null>(null);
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
  /** The projects of the same registry read, also those without a registration; cleared with the cards. */
  const [registryProjects, setRegistryProjects] = useState(NO_PROJECTS);
  /** The registrations whose worktrees may have changed since they were read. */
  const [outdated, setOutdated] = useState(NO_REGISTRATIONS);
  const [mcpDiagnostics, setMcpDiagnostics] = useState<McpDiagnosticsRead>(NO_DIAGNOSTICS);
  const refreshDiagnostics = useRef<(() => void) | null>(null);
  const deniedDiagnostics = useRef<WorkspaceSession | null>(null);
  /**
   * The coordination handle the session began. Knowledge is mounted only with it; a refresh of the same session keeps
   * the same object.
   */
  const [coordination, setCoordination] = useState<TabCoordination | null>(null);
  const [knowledgeChange, setKnowledgeChange] = useState(NO_KNOWLEDGE_CHANGE);
  /**
   * Whether the session's latest read listed the registry; false after the registry refused or answered
   * untrustworthily. Project management is offered only then, even when the list released no registration.
   */
  const [projectsListed, setProjectsListed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [observedAt, setObservedAt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [readFailure, setRefreshFailure] = useState<RefreshFailure | null>(null);
  /** Why no event stream is open, until the next `ready`. A read that succeeds meanwhile does not make the page live again. */
  const [streamLost, setStreamLost] = useState<"connection" | "data" | null>(null);
  const lost: RefreshFailure | null = streamLost === "data" ? "dataUnavailable" : streamLost && "connectionLost";
  // The stream may know the reason of a refresh that only failed.
  const refreshFailure = readFailure === null || (readFailure === "stale" && streamLost === "data") ? lost : readFailure;
  /** Whether a registry read of the current session succeeded and its projects are still shown. */
  const projectsLoaded = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** What the session still has to read. The registry and its fast reads run in one lane, Git scans in another. */
  const pending = useRef<RefreshPlan>(NOTHING);
  /** What a failed pass or a passing failure left unread: the next pass, or the retry, reads it as well. */
  const owed = useRef<RefreshPlan>(NOTHING);
  /** The registry refused the last pass, or answered untrustworthily: asking again on a timer would not help. */
  const refusedPass = useRef(false);
  const retry = useRef<{ timer: number | null; delay: number }>({ timer: null, delay: RETRY_FIRST_MS });
  /** What is not current and waits: until a view shows it, or until the session may read it. */
  const unread = useRef<ListedPlan>(NOTHING_UNREAD);
  /** What the page shows. A pass takes it when it knows the registrations. */
  const demand = useRef<Pick<typeof view, "section" | "testForm" | "wanted">>(view);
  /** When each registration's worktrees were last scanned, and the wait of an outdated list until it may be scanned again. */
  const scannedAt = useRef(new Map<string, number>());
  const scanTimer = useRef<number | null>(null);
  /** The registrations with a scan queued or running; it asks for the sizes of the trees it found. */
  const scanning = useRef(new Set<string>());
  const pendingScan = useRef<{ worktrees: ReadonlySet<string>; presets: ReadonlySet<string> }>(NO_SCAN);
  const lane = useRef<object | null>(null);
  const scanLane = useRef<object | null>(null);
  /** A description the sign-in just read, used once instead of describing again. */
  const described = useRef<SessionDescription | null>(null);
  /** Ends every request of the current session. */
  const requests = useRef(new AbortController());

  // Nothing of the previous session stays on screen, not even for the first render of the next one.
  const [shownSession, setShownSession] = useState(session);
  if (shownSession !== session) {
    setShownSession(session);
    setData(EMPTY_DATA);
    setDescribedAs(null);
    setCoordination(null);
    setProjectsListed(false);
    setProjectsUnavailable(false);
    setIncompleteProjects([]);
    setRegistryParents(NO_PARENTS);
    setRegistryViews(NO_VIEWS);
    setRegistryProjects(NO_PROJECTS);
    setOutdated(NO_REGISTRATIONS);
    setMcpDiagnostics(NO_DIAGNOSTICS);
    setLoading(true);
    setRefreshFailure(null);
    setStreamLost(null);
    setError(null);
    setNotice(null);
  }

  /** Ends the session's requests and forgets what they read. */
  const resetRequests = useCallback(() => {
    live.current = null;
    projectsLoaded.current = false;
    requests.current.abort();
    requests.current = new AbortController();
    pending.current = NOTHING;
    owed.current = NOTHING;
    unread.current = NOTHING_UNREAD;
    refusedPass.current = false;
    if (retry.current.timer !== null) window.clearTimeout(retry.current.timer);
    retry.current = { timer: null, delay: RETRY_FIRST_MS };
    if (scanTimer.current !== null) window.clearTimeout(scanTimer.current);
    scanTimer.current = null;
    pendingScan.current = NO_SCAN;
    scannedAt.current.clear();
    scanning.current.clear();
    lane.current = null;
    scanLane.current = null;
    described.current = null;
    description.current = null;
    binding.current = null;
    capacityRights.current = null;
    registry.current = [];
    registryRights.current = null;
    store.current = EMPTY_DATA;
  }, []);

  /**
   * Handles a failure that ended a pass. A refused credential ends the session; an untrustworthy or refused registry
   * hides the projects; anything else, also a controller without its data for now, keeps what is shown and says so.
   */
  const settleFailure = useCallback((owner: WorkspaceSession, cause: unknown) => {
    if (live.current !== owner || isAbort(cause)) return;
    if (refusesCredential(cause)) {
      // Nothing of this session is asked for again, not even before the page shows the next one.
      resetRequests();
      owner.end(cause instanceof OperationError && cause.reason === "credential_in_open_mode" ? "openMode" : "refused");
      return;
    }
    // Without a trustworthy registry answer nothing is known about the projects: show none, and not as an empty installation.
    // Installation status (mode banner, MCP, queue) of this same session stays; project data and holder names go.
    const waits = projectsLoaded.current && isRegistryRefusal(cause) && waitsForData(cause);
    const refused = !waits && isRegistryRefusal(cause);
    if (refused) {
      projectsLoaded.current = false;
      registry.current = [];
      // Every registration of the next listing is a new one, read in full.
      unread.current = NOTHING_UNREAD;
      // The holders' names come back with the projects.
      owed.current = mergePlan(owed.current, { capacity: true });
      setProjectsListed(false);
      update(current => ({ ...current, projects: [], capacity: current.capacity && { ...current.capacity, holders: [] } }));
      setIncompleteProjects([]);
      setRegistryParents(NO_PARENTS);
      setRegistryViews(NO_VIEWS);
      setRegistryProjects(NO_PROJECTS);
    }
    // Fixed, localized text only: a cause's message may carry a raw reason or a controller string.
    const failure: RefreshFailure = refused ? registryFailure(cause) : waits ? "dataUnavailable" : projectsLoaded.current ? "stale" : "notLoaded";
    if (HIDING_FAILURES.has(failure)) setProjectsUnavailable(true);
    setRefreshFailure(current => keepHiding(current, failure));
    setLoading(false);
  }, [resetRequests, update]);

  /** Changes one registration's snapshot, when it is still shown. */
  const updateRegistration = useCallback((registrationId: string, change: (snapshot: ConfiguredSnapshot) => ConfiguredSnapshot) => {
    update(current => ({ ...current, projects: current.projects.map(snapshot => (snapshot.project.id === registrationId ? change(snapshot) : snapshot)) }));
  }, [update]);

  /** The recorded sizes of the trees one registration shows; without trees there is nothing to ask for. */
  const readSizes = useCallback(async (registrationId: string, options: RefreshReadOptions) => {
    const owner = live.current;
    const trees = store.current.projects.find(({ project }) => project.id === registrationId)?.worktrees ?? [];
    if (trees.length === 0) return;
    const read = await readStorage(registrationId, trees.map(({ path }) => path), options);
    if (live.current !== owner) return;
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
   * Queues a Git scan: the worktrees of some registrations, and their test presets. Four registrations are scanned at
   * once, each shown as soon as it answers; `found` then asks for the sizes of its trees. Scans have their own lane, so
   * a slow repository never holds back a status, a run or a claim.
   */
  const scan = useCallback((owner: WorkspaceSession, options: RefreshReadOptions, { worktrees, presets }: Pick<ListedPlan, "worktrees" | "presets">, found: (registrationId: string) => void, again: () => void) => {
    if (worktrees.size === 0 && presets.size === 0) return;
    const queued = pendingScan.current;
    pendingScan.current = { worktrees: new Set([...queued.worktrees, ...worktrees]), presets: new Set([...queued.presets, ...presets]) };
    for (const id of worktrees) {
      scannedAt.current.set(id, Date.now());
      scanning.current.add(id);
      updateRegistration(id, snapshot => ({ ...snapshot, discovery: { ...snapshot.discovery, loading: true } }));
    }
    if (scanLane.current) return;
    const current = () => live.current === owner;
    scanLane.current = {};
    void (async () => {
      while (current() && pendingScan.current !== NO_SCAN) {
        const batch = pendingScan.current;
        pendingScan.current = NO_SCAN;
        try {
          await eachBounded([...batch.worktrees, ...batch.presets], async registrationId => {
            if (batch.worktrees.has(registrationId)) {
              const read = await readWorktrees(registrationId, options);
              if (!current()) return;
              scanning.current.delete(registrationId);
              if (passing(read)) owed.current = mergePlan(owed.current, { worktrees: new Set([registrationId]) });
              updateRegistration(registrationId, snapshot => withWorktrees(snapshot, read, Date.now()));
              if (read.ok) found(registrationId);
            }
            if (batch.presets.has(registrationId)) {
              const discovered = await readConfigurations([registrationId], { ...options, structure: false, discover: () => true });
              if (!current()) return;
              if (passing(discovered.get(registrationId)?.presets)) owed.current = mergePlan(owed.current, { presets: new Set([registrationId]) });
              updateRegistration(registrationId, snapshot => configure(snapshot, snapshot, discovered.get(registrationId)));
            }
          });
        } catch (cause) {
          settleFailure(owner, cause);
        }
      }
      if (!current()) return;
      scanLane.current = null;
      settleOwed(again);
    })();
  }, [settleFailure, settleOwed, updateRegistration]);

  /**
   * Queues a refresh of one session and coalesces it with the one in flight. Once a sign-out, a new sign-in or a
   * refused credential has replaced the session, the request changes nothing, so a late focus, stream event or action
   * of the old session never sends its credential on behalf of the new one.
   */
  const reconcile = useCallback(function run(owner: WorkspaceSession, request: Partial<RefreshPlan>): void {
    if (live.current !== owner) return;
    pending.current = mergePlan(pending.current, request);
    if (lane.current || isIdle(pending.current)) return;
    const current = () => live.current === owner;
    const again = () => run(owner, owed.current);
    /** Remembers what a passing failure of this session left unread. */
    const miss = (request: Partial<RefreshPlan>) => { if (current()) owed.current = mergePlan(owed.current, request); };
    const { signal } = requests.current;
    const fatal = (cause: unknown) => isAbort(cause) || refusesCredential(cause);
    const { credential } = owner;

    /** Proves the credential, begins the tab's coordination and lists the registry; null when the session was replaced. */
    const readList = async (): Promise<{ options: RefreshReadOptions; items: ProjectListItem[] } | null> => {
      // The client accepts only the credential's own mode on the API listener with the authority that belongs to it.
      const answer = described.current ?? await describeSession(credential, signal);
      if (!current()) return null;
      described.current = null;
      description.current = answer;
      setDescribedAs(answer);
      // What an earlier right had shown goes as soon as it is known to be gone, even when the listing below fails.
      const readable = withReadable(registry.current, answer);
      if (readable.length < registry.current.length) {
        registry.current = readable;
        setRegistryProjects(listedProjects(readable));
        setIncompleteProjects(names => names.filter(name => readable.some(item => item.name === name)));
      }
      const parents = registrationParents(readable);
      const access = sessionAccess(answer, parents);
      update(current => ({
        ...current, projects: current.projects.filter(({ project }) => parents.has(project.id)).map(snapshot => keepPermitted(snapshot, access)),
      }));
      // The tab's coordination session is begun only now, for the identity just proved and the current session:
      // a replaced session's late answer returned above and cannot adopt it. The identity probe stays unbound.
      // Knowledge presents this same handle. Repeating it for a refresh of the session keeps the state unchanged, so
      // nothing below it re-renders or remounts.
      const tab = owner.coordination();
      binding.current = tab;
      setCoordination(tab);
      const items = await listAllProjects(credential, signal, tab);
      if (!current()) return null;
      setProjectsListed(true);
      const same = withSameRights(registry.current, registryRights.current, answer);
      // A Godot Web status carries fields of other permissions, as the detail does.
      const changed = listedEntries(registry.current.filter(item => !same.includes(item))).map(({ registrationId }) => registrationId as string);
      if (changed.length > 0) unread.current = { ...unread.current, godotWeb: new Set([...unread.current.godotWeb, ...changed]) };
      return { options: { credential, tab, signal, fatal }, items: relist(items, same) };
    };

    /** What the session's reads use once a listing proved the credential; null before. */
    const boundOptions = (): RefreshReadOptions | null => (binding.current ? { credential, tab: binding.current, signal, fatal } : null);

    /** The server limit, the queue and the MCP listener. A failed one keeps the last value and marks the view stale. */
    const readInstallation = async (plan: RefreshPlan, options: RefreshReadOptions, listed: boolean): Promise<boolean> => {
      const { tab } = options;
      const access = sessionAccess(description.current, NO_PARENTS);
      const rights = holderRights(description.current);
      // Holders named under other rights are not shown any longer, so who may be named now is read at once.
      const regranted = rights !== capacityRights.current;
      const flags = permittedFlags(mergePlan(mergePlan(plan, unread.current), { capacity: regranted }), access);
      const [capacity, mcp, queue] = await Promise.all([
        flags.capacity ? readOutcome<CapacityView>(() => (access.installation("capacity:read") === "denied"
          ? systemOperation(credential, "capacity.read", {}, { signal, tab })
          : systemOperation(credential, "capacity.detail_read", {}, { signal, tab })), options) : undefined,
        flags.mcp ? readOutcome(() => systemOperation(credential, "diagnostics.mcp", {}, { signal, tab }), options) : undefined,
        flags.queue ? readTestQueue(options) : undefined,
      ]);
      if (!current()) return true;
      capacityRights.current = rights;
      miss({ capacity: passing(capacity), mcp: passing(mcp), queue: passing(queue) });
      const allowed = permittedFlags({ queue: true, capacity: true, mcp: true }, access);
      const shownCapacity = (previous: CapacityView | null): CapacityView | null => {
        if (!allowed.capacity || (capacity && !capacity.ok && capacity.failure === "access")) return null;
        // The counts stay useful while the registry is unavailable; the holders' names go with the projects.
        if (capacity?.ok) return listed || projectsLoaded.current ? capacity.value : { ...capacity.value, holders: [] };
        return previous && regranted ? { ...previous, holders: [] } : previous;
      };
      update(current => ({
        ...current,
        capacity: shownCapacity(current.capacity),
        ...(mcp?.ok ? { mcp: mcp.value.server, listen: mcp.value.listen } : mcp ? { mcp: current.mcp ?? UNKNOWN_MCP_STATUS } : {}),
        // What the session may not read any more is gone, not out of date.
        ...(allowed.mcp ? {} : { mcp: null, listen: null }),
        testQueue: allowed.queue ? mergeQueue(current.testQueue, queue) : UNKNOWN_TEST_QUEUE,
      }));
      return capacity?.ok !== false && mcp?.ok !== false;
    };

    /** Marks the lists that wait again when the first of them may be scanned. A hidden page waits as long again. */
    const scanLater = (wait: number | null) => {
      if (scanTimer.current !== null) window.clearTimeout(scanTimer.current);
      scanTimer.current = wait === null ? null : window.setTimeout(() => {
        scanTimer.current = null;
        if (document.hidden) scanLater(SCAN_INTERVAL_MS);
        else run(owner, { outdated: unread.current.outdated });
      }, wait);
    };

    /** The registrations: details and configuration first, which complete the cards, then everything else. */
    const readRegistrations = async (plan: RefreshPlan, options: RefreshReadOptions, items: readonly ProjectListItem[], listed: boolean) => {
      // Projects a failed listing hid come back with the next listing only.
      if (!listed && !projectsLoaded.current) return;
      const reads = await readDetails(listed || scopeSize(plan.details) > 0 ? projectsToRead(items, plan.details) : [], options);
      if (!current()) return;
      const completed = completeListing(items, reads);
      const entries = listedEntries(completed.items);
      const shown = store.current.projects;
      const ids = entries.map(entry => entry.registrationId as string);
      const added = new Set(ids.filter(id => !shown.some(({ project }) => project.id === id)));
      for (const id of added) scannedAt.current.delete(id);
      const parents = registrationParents(completed.items);
      // This pass reads for the view as it is now, so a change of the view queued meanwhile needs none of its own.
      const access = sessionAccess(description.current, parents);
      const opened = plan.opened || pending.current.opened;
      pending.current = { ...pending.current, opened: false };
      const next = nextReads({ ...plan, opened }, unread.current, {
        access, demand: { ...demand.current, ...selectionOf(demand.current.wanted, ids) }, ids, added, scannedAt: scannedAt.current, now: Date.now(),
      });
      unread.current = next.unread;
      setOutdated(next.unread.outdated);
      scanLater(next.wait);
      const structure = await readConfigurations(next.read.configuration, { ...options, structure: true, discover: () => false });
      if (!current()) return;
      registry.current = completed.items;
      if (listed) registryRights.current = description.current;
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
      setRegistryParents(parents);
      setRegistryViews(registrationViews(completed.items));
      setRegistryProjects(listedProjects(completed.items));
      update(current => ({
        ...current,
        projects: entries.map(entry => {
          const id = entry.registrationId;
          const previous = current.projects.find(({ project }) => project.id === id);
          const failure = completed.failures.get(id) ?? (hasPlacement(entry) ? null : previous?.detailFailure ?? null);
          return keepPermitted(configure(registrationSnapshot(entry, failure, previous), previous, structure.get(id)), access);
        }),
      }));
      // The cards are current now: the first load ends here, never after the scans and reads below.
      setLoading(false);
      setObservedAt(Date.now());
      scan(owner, options, next.read, registrationId => run(owner, { storage: new Set([registrationId]) }), again);
      const runs = readTestActivity(next.read.runs, { ...options, now: Date.now() }).then(activity => {
        if (!current() || activity.size === 0) return;
        miss({ runs: new Set([...activity].filter(([, read]) => passing(read)).map(([id]) => id)) });
        update(current => ({
          ...current,
          projects: current.projects.map(snapshot => (activity.has(snapshot.project.id) ? { ...snapshot, tests: mergeActivity(snapshot.tests, activity.get(snapshot.project.id)) } : snapshot)),
        }));
      });
      // A scan asks for the sizes of the trees it finds itself.
      const sizes = eachBounded([...next.read.storage].filter(id => !scanning.current.has(id)), registrationId => readSizes(registrationId, options));
      const previews = eachBounded(next.read.godotWeb, async registrationId => {
        const preset = store.current.projects.find(({ project }) => project.id === registrationId)?.configuration?.launchPreset;
        if (preset !== "godot-web") {
          updateRegistration(registrationId, snapshot => (snapshot.godotWeb || snapshot.godotWebFailure ? { ...snapshot, godotWeb: null, godotWebFailure: null } : snapshot));
          return;
        }
        const read = await readOutcome(() => systemOperation(credential, "godot_web.status", { registrationId }, { signal, tab: options.tab }), options);
        if (!current()) return;
        if (passing(read)) miss({ godotWeb: new Set([registrationId]) });
        updateRegistration(registrationId, snapshot => withGodotWeb(snapshot, read));
      });
      await Promise.all([runs, sizes, previews]);
      // A project the session may no longer read: the list decides whether it is still shown.
      if (current() && !listed && [...reads.values()].some(read => !read.ok && read.failure === "access")) pending.current = mergePlan(pending.current, { list: true });
    };

    lane.current = {};
    void (async () => {
      // A replaced session's loop stops: it never sends a newer session's requests with its own credential.
      while (current() && !isIdle(pending.current)) {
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
          const [answered] = await Promise.all([readInstallation(plan, read.options, listed), readRegistrations(plan, read.options, read.items, listed)]);
          if (!current()) return;
          // A pass for one view or registration says nothing about the connection or the installation's own status.
          if (listed || plan.capacity || plan.mcp) setRefreshFailure(failure => keepHiding(failure, answered ? null : "stale"));
          setObservedAt(Date.now());
        } catch (cause) {
          // The failure of a replaced session leaves nothing for the new one to read.
          if (!current()) return;
          owed.current = mergePlan(owed.current, plan);
          refusedPass.current = isRegistryRefusal(cause) && registryFailure(cause) !== "unavailable";
          settleFailure(owner, cause);
        }
      }
      if (!current()) return;
      lane.current = null;
      settleOwed(again);
    })();
  }, [readSizes, scan, settleFailure, settleOwed, update, updateRegistration]);

  /**
   * The session is gone, as a request refused with 401 says. An account's cookie is gone, so its session ends at once. After a
   * rotation or mode change of the installation the next listing tells which sign-in it needs.
   */
  const loseSession = useCallback((owner: WorkspaceSession, notice?: SessionLostNotice) => {
    if (live.current !== owner) return;
    if (owner.accountId === null) { reconcile(owner, { list: true }); return; }
    resetRequests();
    owner.end("refused", notice);
  }, [reconcile, resetRequests]);

  // One session starts and ends here. The layout effect leaves no moment in which an answer of the old session reaches
  // the page of the new one; the first reads follow in a microtask, so an effect run twice sends them once.
  useLayoutEffect(() => {
    if (!session) return;
    let ended = false;
    live.current = session;
    described.current = session.described;
    queueMicrotask(() => { if (!ended) reconcile(session, EVERYTHING); });
    return () => { ended = true; resetRequests(); };
  }, [reconcile, resetRequests, session]);

  // Another view, selection or form: what it shows is read now. Before the first pass nothing waits for a view.
  const { section, wanted, testForm, diagnostics } = view;
  useLayoutEffect(() => {
    demand.current = { section, wanted, testForm };
    const owner = live.current;
    if (owner && (lane.current || registry.current.length > 0)) reconcile(owner, { opened: true });
  }, [reconcile, section, testForm, wanted]);

  // The focus, timer and stream callbacks belong to the session of the render that set them up:
  // one that fires after the session was replaced, before React removes it, does nothing.
  const fullAuthority = describedAs?.fullAuthority === true;
  useEffect(() => {
    if (!session) return;
    const refocus = () => reconcile(session, ON_FOCUS);
    window.addEventListener("focus", refocus);
    const timer = !fullAuthority
      ? window.setInterval(() => { if (!document.hidden) reconcile(session, { list: true }); }, RIGHTS_REFRESH_MS)
      : undefined;
    return () => {
      window.removeEventListener("focus", refocus);
      window.clearInterval(timer);
    };
  }, [fullAuthority, reconcile, session]);

  /** What the tab's event stream reports, for the panels that read their own data. */
  const [changes] = useState(createChangeFeed);
  // One subscription per session, authenticated by the session's own credential alone. A new session, even with the
  // same token, subscribes again.
  useEffect(() => {
    if (!session) return;
    const owned = () => live.current === session;
    const readEverything = () => {
      if (!owned()) return;
      setKnowledgeChange(everyProjectChanged);
      changes.publish(EVERYTHING_CHANGED);
      reconcile(session, afterGap(scannedAt.current.keys()));
    };
    const stream = subscribeEvents({
      credential: session.credential,
      onChange(frame) {
        if (!owned()) return;
        if (frame.type === "knowledge-changed") {
          setKnowledgeChange(current => projectsChanged(current, frame.projectIds));
          return;
        }
        changes.publish(frame);
        reconcile(session, planFor(frame));
      },
      onReady() {
        if (owned()) setStreamLost(null);
        readEverything();
      },
      onDenied: readEverything,
      onLost(reason) {
        if (owned()) setStreamLost(reason);
      },
      onUnauthorized: () => loseSession(session),
    });
    return () => stream.close();
  }, [changes, loseSession, reconcile, session]);

  /** Shows a failed operation for this render's session; one that belongs to a replaced session changes nothing. */
  const reportError = useCallback((message: string | null) => {
    if (live.current === session) setError(message);
  }, [session]);

  /** Shows a success notice for this render's session; a notice of a replaced session is dropped. */
  const notify = useCallback((message: string) => {
    if (live.current !== session) return;
    setNotice(message);
    setError(null);
  }, [session]);

  /** Reads what one of this session's own requests changed; a report of a replaced session, or after sign-out, reads nothing. */
  const refresh = useCallback((request: Partial<RefreshPlan>) => {
    if (session) reconcile(session, request);
  }, [reconcile, session]);
  /** Project management reports a change it made. */
  const refreshProjects = useCallback(() => refresh({ list: true }), [refresh]);
  /** The user asks for the current list: what a regained focus reads. */
  const refreshList = useCallback(() => refresh(ON_FOCUS), [refresh]);
  /** A claim or runtime change of one registration. */
  const refreshRegistration = useCallback((registrationId: string) => refresh({ details: new Set([registrationId]), capacity: true }), [refresh]);
  /** A change of profiles or assignments may change which presets the controller would enqueue. */
  const refreshConfiguration = useCallback((registrationId: string) => {
    const scope = new Set([registrationId]);
    refresh({ details: scope, configuration: scope, presets: scope, godotWeb: scope });
  }, [refresh]);
  /** The user's explicit refresh: the worktrees of the named registrations are discovered again, their presets when a form shows them. */
  const refreshWorktrees = useCallback((registrationIds: readonly string[]) => {
    const scope = new Set(registrationIds);
    refresh({ worktrees: scope, presets: scope });
  }, [refresh]);
  /** Runs or the queue changed through this session's own request: read them again, nothing else. */
  const refreshTests = useCallback(() => refresh({ runs: "all", queue: true }), [refresh]);
  const refreshSystem = useCallback((operation: SystemMutationId, registrationId: string | null) => refresh(planAfter(operation, registrationId)), [refresh]);
  // Stable for the session: a routine refresh, a stream event or a metrics poll changes no Knowledge prop.
  const mode = describedAs?.mode ?? null;
  const knowledge = useMemo<KnowledgeBinding | null>(() => session && coordination && mode ? {
    credential: session.credential, coordination, mode, onSessionLost: () => loseSession(session),
  } : null, [coordination, loseSession, mode, session]);
  /** A view of this session saw it end; the notice says on an account's sign-in screen why. */
  const reportLoss = useCallback((notice?: SessionLostNotice) => { if (session) loseSession(session, notice); }, [loseSession, session]);
  const access = useMemo(() => sessionAccess(describedAs, registryParents, session?.accountId ?? null), [describedAs, registryParents, session]);
  const mayDiagnose = access.installation("diagnostics:read") !== "denied";
  const mayMeasure = access.any("project:read") !== "denied";
  // A view that reads the shown lists by itself has an unread one on its way, and keeps one that may have changed until
  // its next scan. Elsewhere runs and sizes are compared with the trees: such a list counts as unread, which offers its read.
  const shownData = useMemo<DashboardData>(() => {
    const ids = data.projects.map(({ project }) => project.id);
    const coming = new Set(scannedIn({ section, ...selectionOf(wanted, ids) }, ids));
    return { ...data, projects: data.projects.map(snapshot => {
      const { project: { id }, discovery } = snapshot;
      if (coming.has(id) && discovery.result === null) return { ...snapshot, discovery: { ...discovery, loading: true } };
      if (section !== "worktrees" && !coming.has(id) && outdated.has(id) && discovery.result !== "unavailable") return { ...snapshot, discovery: { ...discovery, result: null } };
      return snapshot;
    }) };
  }, [data, outdated, section, wanted]);

  const runningCount = useMemo(
    () => data.projects.filter(({ runtime }) => runtime.phase === "running").length,
    [data.projects],
  );
  const monitoredProjectIds = useMemo(
    () => data.projects.filter(({ runtime }) => runtime.phase === "running" || runtime.phase === "starting").map(({ project }) => project.id).join(","),
    [data.projects],
  );

  const sessionsActive = diagnostics && mayDiagnose;
  const metricsShown = section === "resources" && mayMeasure;
  useEffect(() => {
    // A refusal holds as long as the session is described with the right. Once it is described without it, the refusal
    // is explained, and a right that comes back is used at once.
    if (!mayDiagnose) deniedDiagnostics.current = null;
    if (!session || (!monitoredProjectIds && !sessionsActive)) return;
    let cancelled = false;
    const controller = new AbortController();
    let metricsPolling = false;
    let diagnosticsPolling = false;
    const pollDiagnostics = async () => {
      // What the session may read is known only with the handle, and an account never reads without it.
      if (!coordination || !sessionsActive || diagnosticsPolling || deniedDiagnostics.current === session || cancelled || document.hidden) return;
      diagnosticsPolling = true;
      setMcpDiagnostics(current => ({ ...current, loading: true }));
      try {
        const body = await systemOperation(session.credential, "diagnostics.mcp", {}, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]), tab: coordination,
        });
        if (cancelled) return;
        setMcpDiagnostics({ body, receivedAt: Date.now(), loading: false, error: null });
        update(current => ({ ...current, mcp: body.server, listen: body.listen }));
      } catch (cause) {
        if (cancelled) return;
        if (cause instanceof OperationError && (cause.status === 401 || cause.status === 403)) {
          // The same session stays denied across tab and runtime changes.
          deniedDiagnostics.current = session;
          setMcpDiagnostics({ ...NO_DIAGNOSTICS, error: cause.status === 401 ? "unauthorized" : "forbidden" });
          if (cause.status === 401) loseSession(session);
        } else {
          setMcpDiagnostics(current => ({ ...current, loading: false, error: "failed" }));
        }
      } finally {
        diagnosticsPolling = false;
      }
    };
    const pollMetrics = async () => {
      if (!monitoredProjectIds || cancelled || document.hidden) return;
      // Only Resources shows the figures; the clock of a running test goes on everywhere.
      if (!metricsShown) { setObservedAt(Date.now()); return; }
      if (metricsPolling) return;
      metricsPolling = true;
      try {
        // `runtime.metrics` on the operations surface, with this session's own credential and the tab's binding.
        const items = await runtimeMetrics(session.credential, { signal: controller.signal, ...(coordination ? { tab: coordination } : {}) });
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
    const refresh = () => { deniedDiagnostics.current = null; poll(); };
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
  }, [coordination, loseSession, mayDiagnose, metricsShown, monitoredProjectIds, session, sessionsActive, update]);

  return {
    data: shownData, access, changes, observedAt, knowledge, knowledgeChange, mcpDiagnostics, refreshMcpDiagnostics: () => refreshDiagnostics.current?.(),
    projectsListed, refreshProjects, refreshList, refreshRegistration, refreshConfiguration, refreshWorktrees, refreshTests, refreshSystem,
    loading, loseSession: reportLoss, projectsUnavailable, incompleteProjects, registryParents, registryProjects, registryViews, refreshFailure, error, notice, notify, dismissNotice: () => setNotice(null),
    setError: reportError, runningCount,
  };
}

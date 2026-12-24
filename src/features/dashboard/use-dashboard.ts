"use client";

import type { McpDiagnosticsRead } from "@/features/mcp/session-summary";
import { EMPTY_RESOURCES } from "@/features/runtime/defaults";

import { parseResponse } from "@/features/control-client";
import { beginTabCoordination, endTabCoordination, type TabCoordination } from "@/features/coordination/tab-coordination";
import { describeSession, listAllProjects, ProjectReadError, projectRegistrations, runtimeMetrics, systemOperation, type ProjectId, type ProjectReadCredential, type SessionDescription } from "@/features/projects/project-reads-client";
import { NO_VIEWS, registrationViews, type RegistrationViews } from "@/features/projects/registry-claims";
import { configure, readConfigurations } from "@/features/configuration/configuration-reads";
import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { endInstallationDraftSession } from "@/features/knowledge/installation-draft-session";
import { useI18n } from "@/i18n/provider";
import { readStoredValue, removeStoredValue, writeStoredValue } from "@/lib/browser-storage";
import { mergeActivity, mergeQueue, readTestActivity, readTestQueue } from "@/features/verification/test-run-reads";
import { UNKNOWN_TEST_QUEUE, type TestQueueView } from "@/features/verification/test-activity";
import type {
  AggregateProjectSnapshot,
  ControllerDashboardResponse,
  DashboardChangeEvent,
  DashboardLiveResponse,
  DashboardSection,
  RuntimeResourceMetrics,
} from "@/shared/contracts";
import type { SystemMutationId } from "@/shared/contracts/system-operations";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { connectDashboardEvents } from "./dashboard-events";
import { EMPTY_CAPACITY, EMPTY_MCP_STATUS } from "./defaults";
import { aggregateMatchesSession, expandTruncated, installationCredential, joinRegistry, OPEN_ACCESS, registrationParents } from "./installation-session";

interface PendingRefresh {
  bootstrap: boolean;
  /**
   * The bootstrap also discovers every shown registration's test presets (`test_preset.list`): a new session, a
   * worktree or topology change, a reconnect or the user's own action. Otherwise only registrations without a
   * discovery are discovered; a regained focus never repeats a discovery.
   */
  discover: boolean;
  projectIds: Set<string>;
  sections: Set<DashboardSection>;
  /**
   * Read the runs again from the registry (D3-7): every shown registration's, or only `testProjectIds` when it names
   * some, and the queue. A bootstrap always reads them; the aggregate's live sections never carry them.
   */
  tests: boolean;
  testProjectIds: Set<string>;
  /** A description the open-mode probe just read, used once instead of describing again. */
  session: SessionDescription | null;
}

const emptyPending = (): PendingRefresh => ({ bootstrap: false, discover: false, projectIds: new Set(), sections: new Set(), tests: false, testProjectIds: new Set(), session: null });
/** No registry read on screen: no registration has a known parent. */
const NO_PARENTS: ReadonlyMap<string, ProjectId | null> = new Map();
/** The aggregate as the controller releases it: no verification data (D3-7). */
type AggregateAnswer = Omit<ControllerDashboardResponse, "projects" | "testQueue"> & { projects: AggregateProjectSnapshot[] };
/**
 * What the dashboard shows: the aggregate with each registration's configuration reads (D3-6) and its recent runs and
 * the test queue (D3-7). The aggregate carries neither; `config.read`, `test_preset.list`, `test_run.history_list` and
 * `test_queue.read` on the operations surface do, never a literal value, a command or output.
 */
export type DashboardData = Omit<AggregateAnswer, "projects"> & { projects: ConfiguredSnapshot[]; testQueue: TestQueueView };
const emptyData = (): DashboardData => ({ projects: [], capacity: EMPTY_CAPACITY, testQueue: UNKNOWN_TEST_QUEUE, mcp: EMPTY_MCP_STATUS });
const ACCESS_TOKEN_KEY = "token";
/**
 * The separate Knowledge credential of earlier versions. Knowledge now reads and writes with the session's own
 * credential, so the value is never read or sent; it is only removed, on restore and whenever the session ends.
 */
const OBSOLETE_KNOWLEDGE_TOKEN_KEY = "knowledge-token";
/** The User backups dialog's scoped credential; the dialog writes and reads it, the session decides when it ends. */
const USER_SCHEDULE_TOKEN_KEY = "user-schedule-token";

export { OPEN_ACCESS };

/** The aggregate refused the session's credential. */
class AggregateUnauthorized extends Error {}

const isAbort = (cause: unknown) => cause instanceof DOMException && cause.name === "AbortError";
/** A registry answer that is not a transport failure: a refusal, or an answer the client could not trust. */
const isRegistryRefusal = (cause: unknown): cause is ProjectReadError => cause instanceof ProjectReadError && cause.reason !== "transport_failed";
/** The controller refused the credential itself (401 from the registry or the aggregate), or it is not one this dashboard may send. */
const refusesCredential = (cause: unknown) => cause instanceof AggregateUnauthorized
  || (cause instanceof ProjectReadError && (cause.status === 401 || (cause.status === 0 && cause.reason === "invalid_credential")));

/** One read of a bootstrap pair that did not refuse the credential. */
type PeerOutcome<T> = { ok: true; value: T } | { ok: false; cause: unknown };
/**
 * Lets a credential refusal reject at once and turns every other result into a
 * fulfilled outcome. `Promise.all` over such reads ends with the first refusal
 * without waiting for the other read, and otherwise waits for both, so a later
 * refusal still outranks an earlier ordinary failure.
 */
const unlessRefused = <T>(read: Promise<T>): Promise<PeerOutcome<T>> => read.then<PeerOutcome<T>, PeerOutcome<T>>(
  value => ({ ok: true, value }),
  (cause: unknown) => {
    if (refusesCredential(cause)) throw cause;
    return { ok: false, cause };
  },
);

/**
 * Why the dashboard's project data is not current. Each kind maps to fixed,
 * localized text; no cause message, reason code, status or token is shown.
 * - `refused`: the controller refused the session's project reads (a released
 *   or derived error that retrying does not resolve);
 * - `unavailable`: a server failure, rate limit or retryable refusal;
 * - `untrusted`: an answer the client could not verify (malformed, redirected,
 *   mismatched with the session, or beyond the catalogue bounds);
 * - `notLoaded`: a transport or aggregate failure with no project data of this
 *   session to keep;
 * - `stale`: the same failure while the last successful read stays shown;
 * - `connectionLost`: the event stream dropped; shown data may be stale.
 */
export type RefreshFailure = "refused" | "unavailable" | "untrusted" | "notLoaded" | "stale" | "connectionLost";

const HIDING_FAILURES: ReadonlySet<RefreshFailure> = new Set(["refused", "unavailable", "untrusted", "notLoaded"]);
/** True when the failure left no project data on screen; false when the last successful read is still shown. */
export const refreshFailureHidesProjects = (failure: RefreshFailure) => HIDING_FAILURES.has(failure);
function registryFailure(cause: ProjectReadError): RefreshFailure {
  if (cause.status >= 500 || cause.status === 429 || cause.retry === "retry") return "unavailable";
  return cause.category === null ? "untrusted" : "refused";
}
/** A failure that hides projects keeps its explanation until a bootstrap succeeds; a weaker one does not replace it. */
const keepHiding = (current: RefreshFailure | null, next: RefreshFailure | null) =>
  current !== null && HIDING_FAILURES.has(current) && (next === null || !HIDING_FAILURES.has(next) || next === "notLoaded") ? current : next;

/**
 * What the Knowledge view and project management of one session receive: the session's own credential, the tab's
 * coordination handle that this session's bootstrap began (never a second one), its mode and the loss report bound to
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
  const { locale, t } = useI18n();
  const [data, setData] = useState<DashboardData>(emptyData);
  /** Registrations with a discovery of this session, read when deciding which to discover; mirrors `data`. */
  const discovered = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    discovered.current = new Set(data.projects.filter(project => project.presets !== null || project.presetsFailure !== null).map(project => project.project.id));
  }, [data.projects]);
  /** The registrations shown, read when a change asks for their runs; mirrors `data`. */
  const shownProjects = useRef<readonly string[]>([]);
  useEffect(() => { shownProjects.current = data.projects.map(project => project.project.id); }, [data.projects]);
  /** The credential and coordination handle the latest bootstrap of a session read with; the runs are read with them. */
  const sessionBinding = useRef<{ generation: number; credential: ProjectReadCredential; coordination: TabCoordination } | null>(null);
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
   * expiry, the exact claim a human may force to release), cleared with the cards. Nothing of a claim comes from the
   * aggregate.
   */
  const [registryViews, setRegistryViews] = useState<RegistrationViews>(NO_VIEWS);
  const [token, setToken] = useState("");
  const [mcpDiagnostics, setMcpDiagnostics] = useState<McpDiagnosticsRead & { credential: string }>({ credential: "", body: null, receivedAt: 0, loading: false, error: null });
  const refreshDiagnostics = useRef<(() => void) | null>(null);
  const deniedDiagnosticsCredential = useRef<string | null>(null);
  const [accessRequired, setAccessRequired] = useState<"missing" | "invalid" | null>(null);
  /**
   * The coordination handle the bootstrap of one session began, with that session's generation. Knowledge is mounted
   * only while it belongs to the session on screen; a refresh of the same session keeps the same object.
   */
  const [knowledgeTab, setKnowledgeTab] = useState<{ generation: number; coordination: TabCoordination } | null>(null);
  const [knowledgeChange, setKnowledgeChange] = useState({ version: 0, projectIds: [] as string[] });
  /**
   * The generation whose latest bootstrap listed the registry successfully, or null after the registry refused or
   * answered untrustworthily. Project management is offered only while it names the session on screen, even when the
   * list released no registration or the aggregate failed; a new session starts without it.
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
   * asks for a credential. A transient failure, an obsolete probe, a locale
   * change or a reload that continues the session does not call it. The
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
  const [refreshFailure, setRefreshFailure] = useState<RefreshFailure | null>(null);
  /** Whether a bootstrap of the current session succeeded and its projects are still shown. */
  const projectsLoaded = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const generation = useRef(0);
  /**
   * The session this render's `mutate` and `setError` act for: `generation` as
   * of the latest start, sign-out or refused credential. An action that outlives
   * its session reports nothing and reads nothing for the next one, even when
   * the next session uses the same token. Returned to the dashboard, which keys
   * and guards the dialogs and views of one session with it.
   */
  const [sessionGeneration, setSessionGeneration] = useState(0);
  const pending = useRef<PendingRefresh>(emptyPending());
  const inFlight = useRef<Promise<void> | null>(null);
  const requestAbort = useRef<AbortController | null>(null);

  /** Starts an open-mode session; assigned once `start` exists. */
  const openModeSession = useRef<() => void>(() => undefined);

  /**
   * Queues a refresh for `accessToken` and coalesces it with the one in flight.
   * A caller bound to one session passes that session's generation as `owner`:
   * once a sign-out, a new sign-in or a refused credential has replaced it, the
   * request changes nothing, so a late focus, stream event or action of the old
   * session never sends its token on behalf of the new one.
   */
  const reconcile = useCallback((accessToken: string, request: { bootstrap?: boolean; discover?: boolean; projectIds?: string[]; sections?: DashboardSection[]; tests?: boolean; session?: SessionDescription } = {}, owner?: number): Promise<void> => {
    if (owner !== undefined && owner !== generation.current) return Promise.resolve();
    if (request.bootstrap) pending.current.bootstrap = true;
    if (request.bootstrap && request.discover) pending.current.discover = true;
    if (request.session) pending.current.session = request.session;
    // Runs are the registry's: a "tests" change reads them there, never from the aggregate's live sections.
    const tests = request.tests === true || (request.sections ?? []).includes("tests");
    if (tests) {
      // An earlier request for every registration stays one for every registration.
      const all = (pending.current.tests && pending.current.testProjectIds.size === 0) || (request.projectIds ?? []).length === 0;
      pending.current.tests = true;
      if (all) pending.current.testProjectIds.clear();
      else for (const id of request.projectIds ?? []) pending.current.testProjectIds.add(id);
    }
    for (const id of request.projectIds ?? []) pending.current.projectIds.add(id);
    for (const section of request.sections ?? []) if (section !== "tests") pending.current.sections.add(section);
    if (inFlight.current) return inFlight.current;
    const activeGeneration = generation.current;
    // Ends this session: nothing read with the refused credential stays on screen.
    const refuseCredential = () => {
      // The refused installation's Knowledge drafts and User backups credential are not offered to whoever signs in next.
      endInstallationSession();
      generation.current += 1;
      setSessionGeneration(generation.current);
      projectsLoaded.current = false;
      removeStoredValue(window.sessionStorage, ACCESS_TOKEN_KEY);
      setToken("");
      setData(emptyData());
      setProjectsUnavailable(false);
      setIncompleteProjects([]);
      setRegistryParents(NO_PARENTS);
      setRegistryViews(NO_VIEWS);
      setRefreshFailure(null);
      setError(null);
      setNotice(null);
      setLoading(false);
      setAccessRequired(accessToken === OPEN_ACCESS ? "missing" : "invalid");
    };
    const readAggregate = async (signal: AbortSignal) => {
      const response = await fetch("/api/dashboard", {
        cache: "no-store",
        signal,
        headers: { "Accept-Language": locale, "X-Worktree-Control-Token": accessToken },
      });
      if (response.status === 401) {
        // Released without waiting: a body that never ends must not delay ending the session.
        void response.body?.cancel().catch(() => undefined);
        throw new AggregateUnauthorized();
      }
      return parseResponse<AggregateAnswer>(response, t("http.error", { status: response.status }));
    };
    /**
     * The authenticated bootstrap: the session description first, then the
     * registry and the aggregate together, then every registration of each
     * project the list truncated, one project at a time with the same
     * credential and binding (`expandTruncated`). Resolves null when a newer
     * session replaced this one.
     *
     * The first credential refusal of either read rejects at once, without
     * waiting for the other, which the caller then aborts; any later result of
     * that other read is ignored, so its abort never replaces the refusal. Other
     * failures wait for both reads, so a refusal that arrives later outranks
     * them, and the registry's failure is reported before the aggregate's.
     * An expansion that fails leaves its project incomplete, except a refused
     * credential, which ends the session like a refused list.
     */
    const readBootstrap = async (session: SessionDescription | null, signal: AbortSignal) => {
      const credential = installationCredential(accessToken);
      // `start` never lets such a token reach this point; it is refused, not sent.
      if (!credential) throw new ProjectReadError(0, "invalid_credential");
      // The client accepts only the credential's own mode on the API listener with full installation authority.
      const described = session ?? await describeSession(credential, signal);
      if (generation.current !== activeGeneration) return null;
      // The tab's coordination session is begun only now, for the identity just proved and the current session:
      // a replaced session's late bootstrap returned above and cannot adopt it. Of this hook's reads only the list
      // presents it; the identity probe, the aggregate and every other request stay unbound.
      const coordination = beginTabCoordination(credential.kind === "open" ? "open" : "token");
      // Knowledge presents this same handle. Repeating it for a refresh of the session keeps the state unchanged, so
      // nothing below it re-renders or remounts.
      setKnowledgeTab(current => current?.generation === activeGeneration && current.coordination === coordination ? current : { generation: activeGeneration, coordination });
      sessionBinding.current = { generation: activeGeneration, credential, coordination };
      const [listed, aggregate] = await Promise.all([unlessRefused(listAllProjects(credential, signal, coordination)), unlessRefused(readAggregate(signal))]);
      if (generation.current !== activeGeneration) return null;
      if (!listed.ok) throw listed.cause;
      setListedSession(activeGeneration);
      if (!aggregate.ok) throw aggregate.cause;
      if (!aggregateMatchesSession(described, aggregate.value)) throw new ProjectReadError(0, "mismatched_response");
      // The list decides access: only projects it released are expanded, and the aggregate never fills a gap.
      const items = await expandTruncated(listed.value, projectId => projectRegistrations(credential, projectId, { compact: true, signal, tab: coordination }), {
        stopped: () => generation.current !== activeGeneration,
        fatal: cause => isAbort(cause) || refusesCredential(cause),
      });
      if (items === null || generation.current !== activeGeneration) return null;
      // The claim ID of a registration is read on demand, when an action or a display needs it: nothing is read ahead.
      const joined = joinRegistry(items, aggregate.value.projects);
      // Each shown registration's structure, before its card: the aggregate no longer carries it. A refused credential
      // ends the session like a refused list; any other failure is kept with that registration alone.
      const reads = await readConfigurations(joined.projects.map(({ project }) => project.id), {
        credential, tab: coordination, signal, structure: true, discover: () => false, fatal: cause => isAbort(cause) || refusesCredential(cause),
      });
      if (generation.current !== activeGeneration) return null;
      return { items, joined, reads, credential, coordination, dashboard: aggregate.value };
    };
    /**
     * The runs of `ids` and the queue, from the registry (D3-7), with the session's own credential and binding. A
     * refused credential ends the session and resolves false, as does a replaced session; any other failure is kept
     * beside what was shown.
     */
    const readTests = async (ids: readonly string[], controller: AbortController): Promise<boolean> => {
      const binding = sessionBinding.current;
      if (!binding || binding.generation !== activeGeneration) return true;
      const options = {
        credential: binding.credential, tab: binding.coordination, signal: controller.signal,
        fatal: (cause: unknown) => isAbort(cause) || refusesCredential(cause),
      };
      try {
        const [activity, queue] = await Promise.all([readTestActivity(ids, { ...options, now: Date.now() }), readTestQueue(options)]);
        if (generation.current !== activeGeneration) return false;
        setData(current => ({
          ...current,
          testQueue: mergeQueue(current.testQueue, queue),
          projects: current.projects.map(project => (activity.has(project.project.id)
            ? { ...project, tests: mergeActivity(project.tests, activity.get(project.project.id)) } : project)),
        }));
        setObservedAt(Date.now());
        return true;
      } catch (cause) {
        if (generation.current !== activeGeneration || isAbort(cause)) throw cause;
        if (refusesCredential(cause)) { refuseCredential(); controller.abort(); return false; }
        throw cause;
      }
    };
    const operation = (async () => {
      // A replaced session's loop stops: it never sends a newer session's requests with its own credential.
      while (generation.current === activeGeneration && (pending.current.bootstrap || pending.current.sections.size > 0 || pending.current.tests)) {
        const next = pending.current;
        pending.current = emptyPending();
        const controller = new AbortController();
        requestAbort.current = controller;
        try {
          if (next.bootstrap) {
            const result = await readBootstrap(next.session, controller.signal).catch((cause: unknown) => {
              if (generation.current !== activeGeneration || isAbort(cause)) throw cause;
              if (refusesCredential(cause)) {
                const openMode = cause instanceof ProjectReadError && cause.reason === "credential_in_open_mode" && accessToken !== OPEN_ACCESS;
                // A rotated or mistyped token cannot recover by retrying; ask for the current one.
                refuseCredential();
                // The other read of the pair may still be pending and may ignore the abort; nothing waits for it.
                controller.abort();
                // The installation now runs in open mode: the refused token is discarded, and the new session sends no credential.
                if (openMode) openModeSession.current();
                return null;
              }
              // Without a trustworthy registry answer nothing is known about the projects: show none, and not as an empty installation.
              // Installation status (mode banner, MCP, queue) of this same session stays; project data and holder names go.
              if (isRegistryRefusal(cause)) {
                projectsLoaded.current = false;
                setListedSession(null);
                setData(current => ({ ...current, projects: [], capacity: { ...current.capacity, holders: [] } }));
                setIncompleteProjects([]);
                setRegistryParents(NO_PARENTS);
                setRegistryViews(NO_VIEWS);
                setProjectsUnavailable(true);
              }
              throw cause;
            });
            if (result === null || generation.current !== activeGeneration) return;
            const { joined, reads } = result;
            const dashboard = result.dashboard;
            projectsLoaded.current = true;
            setProjectsUnavailable(false);
            setRefreshFailure(null);
            setIncompleteProjects(joined.incomplete);
            setRegistryParents(registrationParents(result.items));
            setRegistryViews(registrationViews(result.items));
            setData((current) => {
              const resources = new Map(current.projects.map((project) => [project.project.id, project.runtime.resources]));
              return {
                ...dashboard,
                capacity: dashboard.capacity ?? EMPTY_CAPACITY,
                testQueue: current.testQueue,
                mcp: dashboard.mcp ?? EMPTY_MCP_STATUS,
                projects: joined.projects.map((project) => configure({
                  ...project,
                  runtime: {
                    ...project.runtime,
                    resources: newestResources(resources.get(project.project.id) ?? EMPTY_RESOURCES, project.runtime.resources ?? EMPTY_RESOURCES),
                  },
                }, current.projects.find(previous => previous.project.id === project.project.id), reads.get(project.project.id))),
              };
            });
            // The cards are current now: the first load ends here, never after the worktree scans below.
            setLoading(false);
            setObservedAt(Date.now());
            // Preset discovery follows the cards: it scans worktrees, so it runs only where asked or never done.
            const discoverAll = next.discover;
            const known = discovered.current;
            const pendingDiscovery = joined.projects.map(({ project }) => project.id).filter(id => discoverAll || !known.has(id));
            if (pendingDiscovery.length > 0) {
              try {
                const found = await readConfigurations(pendingDiscovery, {
                  credential: result.credential, tab: result.coordination, signal: controller.signal, structure: false, discover: () => true,
                  fatal: cause => isAbort(cause) || refusesCredential(cause),
                });
                if (generation.current !== activeGeneration) return;
                setData(current => ({
                  ...current,
                  projects: current.projects.map(project => (found.has(project.project.id) ? configure(project, project, found.get(project.project.id)) : project)),
                }));
              } catch (cause) {
                if (generation.current !== activeGeneration || isAbort(cause)) throw cause;
                if (refusesCredential(cause)) { refuseCredential(); controller.abort(); return; }
                throw cause;
              }
            }
            // The runs and the queue follow too: every shown registration's, whatever a pending change named.
            pending.current.tests = false;
            pending.current.testProjectIds.clear();
            if (!await readTests(joined.projects.map(({ project }) => project.id), controller)) return;
          } else if (next.sections.size === 0) {
            const shown = shownProjects.current;
            const ids = next.testProjectIds.size ? shown.filter(id => next.testProjectIds.has(id)) : shown;
            if (!await readTests(ids, controller)) return;
          } else {
            const query = new URLSearchParams();
            for (const projectId of next.projectIds) query.append("project", projectId);
            for (const section of next.sections) query.append("section", section);
            const response = await fetch(`/api/dashboard/live?${query}`, {
              cache: "no-store",
              signal: controller.signal,
              headers: { "Accept-Language": locale, "X-Worktree-Control-Token": accessToken },
            });
            if (response.status === 401) {
              // Released without waiting, like the aggregate's refusal.
              void response.body?.cancel().catch(() => undefined);
              // A refused live refresh ends the session like a refused bootstrap: no data of it stays.
              if (generation.current === activeGeneration) refuseCredential();
              return;
            }
            const live = await parseResponse<DashboardLiveResponse>(response, t("http.error", { status: response.status }));
            if (generation.current !== activeGeneration) return;
            const updates = new Map(live.projects.map((project) => [project.projectId, project]));
            // Capacity counts remain useful while the registry is unavailable.
            // Only a successful bootstrap can restore the project names.
            const capacity = live.capacity && !projectsLoaded.current ? { ...live.capacity, holders: [] } : live.capacity;
            setData((current) => ({
              ...current,
              capacity: capacity ?? current.capacity,
              projects: current.projects.map((snapshot) => {
                const update = updates.get(snapshot.project.id);
                if (!update) return snapshot;
                return {
                  ...snapshot,
                  runtime: update.runtime ? {
                    ...update.runtime,
                    resources: newestResources(snapshot.runtime.resources ?? EMPTY_RESOURCES, update.runtime.resources ?? EMPTY_RESOURCES),
                  } : snapshot.runtime,
                  lastLaunchedAt: update.lastLaunchedAt ?? snapshot.lastLaunchedAt,
                  storage: update.storage ?? snapshot.storage,
                  webExport: update.webExport !== undefined ? update.webExport : snapshot.webExport,
                };
              }),
            }));
            // A live update does not restore projects a refusal hid; only a bootstrap does.
            setRefreshFailure(current => keepHiding(current, null));
            if (next.tests) {
              const shown = shownProjects.current;
              if (!await readTests(next.testProjectIds.size ? shown.filter(id => next.testProjectIds.has(id)) : shown, controller)) return;
            } else if (next.sections.has("controller")) {
              // A controller change may be the queue limit: the queue alone is read again, no registration's runs.
              if (!await readTests([], controller)) return;
            }
          }
          setObservedAt(Date.now());
        } catch (cause) {
          if (generation.current === activeGeneration && !isAbort(cause)) {
            // Fixed, localized text only: a cause's message may carry a raw reason or a controller string.
            const failure: RefreshFailure = isRegistryRefusal(cause) ? registryFailure(cause) : projectsLoaded.current ? "stale" : "notLoaded";
            // Nothing of this session is on screen: not an empty installation either.
            if (failure === "notLoaded") setProjectsUnavailable(true);
            setRefreshFailure(current => keepHiding(current, failure));
          }
        } finally {
          if (generation.current === activeGeneration) setLoading(false);
          if (requestAbort.current === controller) requestAbort.current = null;
        }
      }
    })().finally(() => {
      if (inFlight.current === operation) inFlight.current = null;
    });
    inFlight.current = operation;
    return operation;
  }, [endInstallationSession, locale, t]);

  const resetRequests = useCallback(() => {
    generation.current += 1;
    projectsLoaded.current = false;
    requestAbort.current?.abort();
    requestAbort.current = null;
    pending.current = emptyPending();
    inFlight.current = null;
  }, []);

  /**
   * Starts a session for one credential. Everything shown for the previous
   * session is cleared first. A token of another kind than the installation
   * bearer is refused here and never sent.
   */
  const start = useCallback((accessToken: string, persist: boolean, session: SessionDescription | null = null) => {
    resetRequests();
    setSessionGeneration(generation.current);
    setData(emptyData());
    setProjectsUnavailable(false);
    setIncompleteProjects([]);
    setRegistryParents(NO_PARENTS);
    setRegistryViews(NO_VIEWS);
    // Nothing the previous credential's session reported stays on screen.
    setRefreshFailure(null);
    setError(null);
    setNotice(null);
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
    void reconcile(accessToken, session ? { bootstrap: true, discover: true, session } : { bootstrap: true, discover: true });
  }, [reconcile, resetRequests]);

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
    setSessionGeneration(generation.current);
    removeStoredValue(window.sessionStorage, ACCESS_TOKEN_KEY);
    setToken("");
    setData(emptyData());
    setProjectsUnavailable(false);
    setIncompleteProjects([]);
    setRegistryParents(NO_PARENTS);
    setRegistryViews(NO_VIEWS);
    setRefreshFailure(null);
    setError(null);
    setNotice(null);
    setLoading(false);
    setAccessRequired("missing");
  }, [endInstallationSession, resetRequests]);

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
        // An obsolete probe (a locale change or an unmount replaced it) decides nothing.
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
    const focusHandler = () => void reconcile(token, { bootstrap: true }, owner);
    window.addEventListener("focus", focusHandler);
    return () => window.removeEventListener("focus", focusHandler);
  }, [reconcile, sessionGeneration, token]);

  // One subscription per session, authenticated by the session's own credential alone; Knowledge changes reach it
  // through that credential. A new session, even with the same token, subscribes again.
  const eventVersion = useRef<string | null>(null);
  const streamInterrupted = useRef(false);
  useEffect(() => {
    if (!token) return;
    const owner = sessionGeneration;
    const owned = () => generation.current === owner;
    let readyCount = 0;
    const events = connectDashboardEvents({
      token,
      onEvent(type, payload) {
        if (!owned()) return;
        if (type === "knowledge-changed") {
          try {
            const value = JSON.parse(payload) as { projectIds: string[] };
            if (Array.isArray(value.projectIds) && value.projectIds.every(id => typeof id === "string")) setKnowledgeChange(current => ({ version: current.version + 1, projectIds: value.projectIds }));
          } catch { /* A reconnect reconciles knowledge separately. */ }
          return;
        }
        if (type === "ready") {
          setKnowledgeChange(current => ({ version: current.version + 1, projectIds: [] }));
          let version: string | null = null;
          try {
            const value = JSON.parse(payload) as Pick<DashboardChangeEvent, "epoch" | "revision">;
            if (typeof value.epoch === "string" && Number.isInteger(value.revision)) version = JSON.stringify([value.epoch, value.revision]);
          } catch { /* Unknown versions require reconciliation after a reconnect. */ }
          if (readyCount > 0 || streamInterrupted.current || (eventVersion.current !== null && eventVersion.current !== version)) {
            void reconcile(token, { bootstrap: true, discover: true }, owner);
          }
          readyCount += 1;
          eventVersion.current = version;
          streamInterrupted.current = false;
          return;
        }
        if (type !== "changed") return;
        try {
          const change = JSON.parse(payload) as DashboardChangeEvent;
          eventVersion.current = JSON.stringify([change.epoch, change.revision]);
          // A claim is the registry's: its change is read from the registry, never from the aggregate's sections.
          if (change.kinds.includes("topology") || change.kinds.includes("metadata") || change.kinds.includes("reservation")) {
            // Worktrees or registrations changed: their presets are discovered again. A claim alone discovers nothing.
            void reconcile(token, { bootstrap: true, discover: !(change.kinds.length === 1 && change.kinds[0] === "reservation") }, owner);
            return;
          }
          const sections = change.kinds.filter((kind): kind is DashboardSection =>
            ["runtime", "tests", "storage", "controller"].includes(kind),
          );
          void reconcile(token, { projectIds: change.allProjects ? [] : change.projectIds, sections }, owner);
        } catch {
          void reconcile(token, { bootstrap: true }, owner);
        }
      },
      onError: () => {
        if (!owned()) return;
        streamInterrupted.current = true;
        setRefreshFailure(current => keepHiding(current, "connectionLost"));
      },
      // After a rotation or mode change the bootstrap read shows the sign-in form on 401.
      onUnauthorized: () => void reconcile(token, { bootstrap: true }, owner),
    });
    return () => events.close();
  }, [token, reconcile, sessionGeneration, t]);

  /**
   * Sends one action with this render's session credential. The action's own
   * result reaches the caller unchanged: a failure rejects and a success
   * resolves. Its notice and its refresh belong to that session alone: once a
   * sign-out, a new sign-in or a refused credential has replaced it, a late
   * success neither shows a notice nor reads anything, because a refresh would
   * send the old token or end the newer session.
   */
  const mutate = useCallback(async (path: string, body: unknown, success: string, method: "POST" | "DELETE" = "POST") => {
    const owned = () => generation.current === sessionGeneration;
    if (!token || !owned()) throw new Error(t("dashboard.sessionPending"));
    setNotice(null);
    const response = await fetch(path, {
      method,
      headers: { "Accept-Language": locale, "Content-Type": "application/json", "X-Worktree-Control-Token": token },
      body: JSON.stringify(body),
    });
    await parseResponse(response, t("http.error", { status: response.status }));
    if (!owned()) return;
    setNotice(success);
    setError(null);
    await reconcile(token, { bootstrap: true, discover: true }, sessionGeneration);
  }, [locale, reconcile, sessionGeneration, t, token]);

  /**
   * The operation-error setter handed to feature code, bound to this render's
   * session like `mutate`. A caller that reports a failure of a replaced
   * session's action (its catch runs after the sign-out) changes nothing.
   */
  const reportError = useCallback((message: string | null) => {
    if (generation.current === sessionGeneration) setError(message);
  }, [sessionGeneration]);

  /** Shows a success notice for this render's session; a notice of a replaced session is dropped, as for `mutate`. */
  const notify = useCallback((message: string) => {
    if (generation.current !== sessionGeneration) return;
    setNotice(message);
    setError(null);
  }, [sessionGeneration]);

  /**
   * Knowledge reports a lost login of its own session. The report re-reads the bootstrap of that session alone, which
   * shows the sign-in form on a refusal (or moves to open mode) and changes nothing when the credential still holds. A
   * report of a replaced session, or one after sign-out, is ignored; nothing is written or retried.
   */
  const latestReconcile = useRef(reconcile);
  useEffect(() => { latestReconcile.current = reconcile; }, [reconcile]);
  const knowledgeSessionLost = useCallback(() => {
    if (!token || generation.current !== sessionGeneration) return;
    void latestReconcile.current(token, { bootstrap: true }, sessionGeneration);
  }, [sessionGeneration, token]);
  /**
   * Project management reports a change it made. The same bounded re-read of this session's bootstrap: a report of a
   * replaced session, or one after sign-out, reads nothing, and a report during a refresh queues one more bootstrap
   * after it.
   */
  const refreshProjects = knowledgeSessionLost;
  /**
   * A configuration change this session made: the same bounded bootstrap, discovering presets again, since a change
   * of profiles or assignments may change which presets the controller would enqueue.
   */
  const refreshConfiguration = useCallback(() => {
    if (!token || generation.current !== sessionGeneration) return;
    void latestReconcile.current(token, { bootstrap: true, discover: true }, sessionGeneration);
  }, [sessionGeneration, token]);
  /** Runs or the queue changed through this session's own request: read them again, nothing else. */
  const refreshTests = useCallback(() => {
    if (!token || generation.current !== sessionGeneration) return;
    void latestReconcile.current(token, { tests: true }, sessionGeneration);
  }, [sessionGeneration, token]);
  /** What a system request of this session changed: the aggregate's sections that show it, or its bootstrap for a new launch preset. */
  const refreshSystem = useCallback((operation: SystemMutationId, registrationId: string | null) => {
    if (!token || generation.current !== sessionGeneration) return;
    const projectIds = registrationId === null ? [] : [registrationId];
    void latestReconcile.current(token, operation === "godot_web.configure" ? { bootstrap: true, discover: true }
      : { projectIds, sections: [operation === "capacity.set" ? "controller" : operation === "godot_web.rebuild" ? "runtime" : "storage"] }, sessionGeneration);
  }, [sessionGeneration, token]);
  const projectsListed = listedSession === sessionGeneration;
  // Stable for the session: a routine refresh, a stream event or a metrics poll changes no Knowledge prop.
  const knowledgeCredential = useMemo(() => (token ? installationCredential(token) : null), [token]);
  const knowledgeCoordination = knowledgeTab?.generation === sessionGeneration ? knowledgeTab.coordination : null;
  const knowledge = useMemo<KnowledgeBinding | null>(() => knowledgeCredential && knowledgeCoordination ? {
    credential: knowledgeCredential,
    coordination: knowledgeCoordination,
    access: knowledgeCredential.kind === "open" ? "open" : "installation",
    onSessionLost: knowledgeSessionLost,
  } : null, [knowledgeCoordination, knowledgeCredential, knowledgeSessionLost]);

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
        if (!cancelled) setMcpDiagnostics({ credential: token, body, receivedAt: Date.now(), loading: false, error: null });
      } catch (cause) {
        if (cancelled) return;
        if (cause instanceof ProjectReadError && (cause.status === 401 || cause.status === 403)) {
          // The same credential stays denied across tab, locale and runtime changes.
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
        setData((current) => ({
          ...current,
          projects: current.projects.map((snapshot) => ({
            ...snapshot,
            runtime: {
              ...snapshot.runtime,
              resources: newestResources(snapshot.runtime.resources ?? EMPTY_RESOURCES, metrics.get(snapshot.project.id) ?? snapshot.runtime.resources ?? EMPTY_RESOURCES),
            },
          })),
        }));
      } catch {
        // The dashboard/SSE connection owns the visible connection error state.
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
  }, [monitoredProjectIds, sessionsActive, token, knowledgeCredential, knowledgeCoordination]);

  return { mcpDiagnostics: mcpDiagnostics.credential === token ? mcpDiagnostics : { body: null, receivedAt: 0, loading: false, error: null }, refreshMcpDiagnostics: () => refreshDiagnostics.current?.(), data, observedAt, token, accessRequired, signIn, signOut, knowledge,
    knowledgeChange, userBackupsSession, sessionGeneration, projectsListed, refreshProjects, refreshConfiguration, refreshTests, refreshSystem, loading, projectsUnavailable, incompleteProjects, registryParents, registryViews, refreshFailure, error, notice, notify, dismissNotice: () => setNotice(null), mutate, setError: reportError, runningCount };
}

"use client";

import { RefreshCw, ServerCog } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef } from "react";

import { Button } from "@/components/ui/button";
import { Verdict } from "@/components/verdict";
import { ViewEmpty, ViewFailed, ViewLoading, ViewStale } from "@/components/view-state";
import { useCommands, type Command } from "@/features/commands";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { useFocusPlace } from "@/features/exports/use-focus-place";
import type { OperationCredential } from "@/features/operations/operation-client";
import { useI18n } from "@/i18n/provider";
import { PROJECT_MAX_WORKERS } from "@/shared/contracts/remote-operations";
import type { ProjectWorker } from "@/shared/contracts/remote-results";
import { RequestHistory } from "./request-history";
import type { SentRegistration } from "./saved-steps";
import { useAgents } from "./use-agents";
import { useRegistration } from "./use-registration";
import { useWorkers, type ObserveWorkers } from "./use-workers";
import { useWorkersSession } from "./use-workers-session";
import { WorkerForm } from "./worker-form";
import { WorkerList } from "./worker-list";
import { draftOf, newWorker, workersVerdict, type WorkerMode } from "./worker-model";
import { PLACES, WRAPS, type KnownPresets, type WorkerPlaces } from "./worker-parts";
import { WorkerSetup } from "./worker-setup";

const NO_WORKERS: ProjectWorker[] = [];

/**
 * The machines that run the tests of one project: which can take work now, and for whoever holds `workers:manage` their
 * registration, up to the first contact of the other machine; and the tests that were sent to them. A token is neither
 * shown nor asked for here.
 */
export function WorkersView({ credential, coordination, onSessionLost, owner, mode, project, manage, manages, presets, places, notify }: {
  credential: OperationCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
  /** Whose drafts the tab keeps. */
  owner: string;
  mode: WorkerMode;
  project: { projectId: string; name: string; archived: boolean };
  manage: boolean;
  /** `manage` is known, and not only offered until the controller decides. */
  manages: boolean;
  presets: KnownPresets;
  places: WorkerPlaces;
  notify: (message: string) => void;
}) {
  const { t } = useI18n();
  const { projectId } = project;
  const session = useWorkersSession({ credential, tab: coordination, onSessionLost });
  const observer = useRef<ObserveWorkers | null>(null);
  /** Whose first contact the page on screen waits for. */
  const awaited = useRef<string | null>(null);
  const { value, askedAt, receivedAt, failure, reads, refresh } = useWorkers(session, projectId, observer, awaited);
  const workers = value ?? NO_WORKERS;
  const { move } = useFocusPlace();

  const accepted = useCallback(({ input, reason }: SentRegistration) => {
    refresh();
    notify(t(reason === "new" ? "workers.saved.new" : "workers.saved.changed", { name: input.name }));
    move(...(reason === null ? [PLACES.edit(input.workerId), PLACES.register] : [PLACES.heading]));
  }, [move, notify, refresh, t]);
  const registration = useRegistration({ session, owner, projectId, workers, onAccepted: accepted, onOpen: refresh });
  const { step, edit, close, showSetup, observe } = registration;
  useEffect(() => { observer.current = observe; }, [observe]);
  const { archived } = project;
  const editable = manage && !archived;
  const shown = editable ? step : null;
  const connecting = shown?.kind === "setup" ? shown.workerId : null;
  useEffect(() => { awaited.current = connecting; }, [connecting]);
  const agents = useAgents(credential, projectId, onSessionLost, !editable || mode !== "better-auth" ? null : shown !== null ? shown.kind : workers.some(({ accountId }) => typeof accountId === "string") ? "list" : null);

  const full = workers.length >= PROJECT_MAX_WORKERS;
  const blocked = full ? t("workers.full", { most: PROJECT_MAX_WORKERS }) : null;
  const create = useCallback(() => { edit(null, newWorker()); move(PLACES.heading); }, [edit, move]);
  const change = useCallback((worker: ProjectWorker) => { edit(worker.workerId, draftOf(worker, mode)); move(PLACES.heading); }, [edit, mode, move]);
  const setup = useCallback((worker: ProjectWorker) => { showSetup(worker); refresh(); move(PLACES.heading); }, [move, refresh, showSetup]);
  const withdrawn = useCallback(({ name }: ProjectWorker) => {
    notify(t("workers.withdrawn", { name }));
    move(PLACES.register);
  }, [move, notify, t]);
  const back = useCallback(() => {
    const from = step?.kind === "form" ? step.editing : step?.workerId ?? null;
    close();
    move(...(from === null ? [] : [PLACES.edit(from), PLACES.any(from)]), PLACES.register);
  }, [close, move, step]);

  // The form offers what the project has: reading it scans the worktrees, so only an open form asks.
  const { discover } = presets;
  const inForm = shown?.kind === "form";
  useEffect(() => { if (inForm) discover(); }, [discover, inForm]);

  const listed = Array.isArray(value);
  useCommands("view", useMemo<Command[]>(() => [
    ...(editable && listed && shown === null ? [{ id: "workers.register", title: t("workers.register"), icon: ServerCog, shortcut: "n", run: create, ...(blocked === null ? {} : { disabled: blocked }) }] : []),
    { id: "workers.refresh", title: t("workers.refresh"), icon: RefreshCw, run: refresh },
  ], [blocked, create, editable, listed, refresh, shown, t]));

  if (value === undefined) return failure ? <ViewFailed title={t("workers.unread")} detail={failure.message} onRetry={refresh} /> : <ViewLoading shape="table" />;
  if (value === null) return <ViewEmpty title={t("workers.denied")} description={t("workers.deniedHint")} />;

  const register = editable && (
    <Button type="button" className={WRAPS} onClick={create} disabled={blocked !== null} aria-describedby={blocked === null ? undefined : "workers-full"} data-worker-register><ServerCog aria-hidden />{t("workers.register")}</Button>
  );
  const place = { mode, archived };
  const verdict = workersVerdict(value, place);

  let content;
  if (shown?.kind === "form") {
    content = (
      <WorkerForm key={shown.editing ?? "new"} registration={registration} step={shown} projectId={projectId} mode={mode} workers={value} presets={presets} agents={agents} places={places} onClose={back} />
    );
  } else if (shown?.kind === "setup") {
    // Until a list asked for after the registration arrives, the one here has the presets and the account from before it.
    const current = askedAt >= registration.began;
    content = <WorkerSetup worker={(current && value.find(({ workerId }) => workerId === shown.workerId)) || null} reason={shown.reason} current={current} session={session} reads={reads} project={project} mode={mode} agents={agents} places={places} onClose={back} />;
  } else if (value.length === 0) {
    content = (
      <ViewEmpty title={t("workers.none")} action={register}
        description={<>{t("workers.what")}{!editable && <span className="mt-1 block">{t(archived ? "workers.archivedEmpty" : "workers.askAdministrator")}</span>}</>} />
    );
  } else {
    content = (
      <>
        <Verdict tone={verdict.tone} text={archived ? `${t("workers.archived")}${manage ? ` ${t("workers.archivedManage")}` : ""}` : t(`workers.verdict.${verdict.text}`, { working: verdict.working, count: value.length, name: value[0]!.name })}
          action={<div className="flex min-w-0 flex-wrap items-center gap-2"><Button type="button" variant="ghost" size="icon" aria-label={t("workers.refresh")} title={t("workers.refresh")} onClick={refresh}><RefreshCw aria-hidden /></Button>{register}</div>} />
        {blocked !== null && editable && <p id="workers-full" className="max-w-prose text-sm text-muted-foreground">{blocked}</p>}
        <WorkerList session={session} workers={value} projectId={projectId} place={place} agents={agents} manage={manage} places={places} onWithdrawn={withdrawn} onChanged={refresh} onEdit={change} onSetup={setup} />
        <p className="max-w-prose text-xs text-pretty text-muted-foreground">{t("workers.what")}</p>
      </>
    );
  }
  return (
    <div className="grid min-w-0 grid-cols-1 gap-5 wrap-break-word" data-workers-view>
      {failure && <div className="grid gap-1"><ViewStale at={receivedAt} onRefresh={refresh} /><p className="text-xs text-muted-foreground">{failure.message}</p></div>}
      {content}
      {/* Also without a worker: what was sent to one that is gone stays. */}
      {shown === null && <RequestHistory session={session} projectId={projectId} mode={mode} manages={manages} workers={value} reads={reads} notify={notify} />}
    </div>
  );
}

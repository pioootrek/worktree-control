"use client";

import { AlertTriangle, CheckCircle2, LoaderCircle, RefreshCw } from "lucide-react";
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { AttachRepositoryForm, CreateProjectForm } from "@/features/projects/project-management-forms";
import {
  FAILURE_KEYS, IntentKeys, READ_FAILURE_KEYS, classifyMutationFailure, confirmRequest, createHint, detailTarget, initialView,
  locateRegistration, manageHint, observeProject, observeRegistration, reasonKey, reconcileView, reviewAgain,
  type ConfirmView, type ManagementSnapshot, type MutationFailure, type View,
} from "@/features/projects/project-management-model";
import { useManagementReads } from "@/features/projects/project-management-reads";
import { ConfirmChangeView, ProjectDetailView, ProjectListView, confirmHint } from "@/features/projects/project-management-views";
import type { OperationCredential } from "@/features/operations/operation-client";
import { projectMutation, type ProjectId, type ProjectMutationId, type ProjectMutationResults, type RegistrationId } from "@/features/projects/project-reads-client";
import { useSystemSession } from "@/features/system/system-session";
import type { TranslationKey, TranslationValues } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";

/**
 * Project management in both dashboards: the six project and registration
 * mutations (`project.create` bare or with its first repository,
 * `project.archive`, `project.restore`, `registration.attach`,
 * `registration.move`, `registration.detach`) over the operations client,
 * in one modal without nested modals. The dashboards mount it and own its
 * trigger.
 *
 * Reads. Opening reads `session.describe`, every `project.list` page and,
 * for an open project, every registration (compact `project.status`
 * pages), one after the other. Every list, registration and mutation
 * request presents `coordination`. Nothing polls or subscribes; the dialog
 * reads again when the user asks and after each mutation, and tells the
 * dashboard through `onChanged`.
 *
 * Authority. The description's permissions are hints that enable or explain
 * actions, never a decision. A project beyond its truncated prefix stays
 * actionable; the controller decides. A parentless registration (shown to
 * full authority only) is manageable only with full authority.
 *
 * Confirmations. Archive and restore are bound to the project revision the
 * user reviewed; move and detach to the observed mapping version, never an
 * edited one, and a registration without one cannot be changed. A later read
 * that differs blocks the confirmation until the user reviews the current
 * state again. The request is built from the reviewed state only.
 *
 * Mutations. Each intent (operation and exact input) has one idempotency
 * key. A request is sent once; nothing is repeated automatically. A 401 ends
 * the session through `onSessionLost`. A conflict, a refused target (403,
 * 404), a committed refusal and an unknown outcome read the state again and
 * leave the next decision to the user. After an unknown outcome, a request
 * still in progress or a change saved before a refusal, the same intent keeps
 * its key through every later failure (a busy controller included) until an
 * attempt succeeds or the dialog session ends, so an identical retry is
 * recognized and never applied twice; another input is another intent. While
 * a request is pending the dialog cannot be closed. Its actions stay disabled
 * until the read after the answer ends, but a successful answer alone already
 * lets the dialog close.
 *
 * Isolation. All state belongs to one dialog session: closing the dialog,
 * another coordination handle or another credential kind discards drafts,
 * reads and keys, and a late answer from an earlier session shows nothing.
 * The pending hold belongs to the session that took it: only that session
 * releases it, when its request succeeded or settled or when it unmounts, so a late answer
 * of an earlier session never releases the hold of the live one.
 * Nothing is stored in the browser.
 */

export interface ProjectManagementDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  credential: OperationCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
  onChanged: () => void;
  returnFocus?: () => void;
  initialProjectId?: string;
  initialRegistrationId?: string;
  initialAction?: "create" | "manage" | "detach";
}

/** A number per coordination handle: a new handle is a new dialog session. */
const sessions = new WeakMap<TabCoordination, number>();
let lastSession = 0;
function sessionOf(coordination: TabCoordination): number {
  let session = sessions.get(coordination);
  if (session === undefined) {
    session = ++lastSession;
    sessions.set(coordination, session);
  }
  return session;
}

export function ProjectManagementDialog({
  open, onOpenChange, credential, coordination, onSessionLost, onChanged, returnFocus, initialProjectId, initialRegistrationId, initialAction,
}: ProjectManagementDialogProps) {
  const { t } = useI18n();
  /** The dialog session whose request is pending, if any; only that session releases it. */
  const holdRef = useRef<object | null>(null);
  const change = (next: boolean) => {
    if (!next && holdRef.current !== null) return;
    onOpenChange(next);
  };
  const holdWhilePending = (event: Event) => { if (holdRef.current !== null) event.preventDefault(); };
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent
        className="grid-rows-[auto_minmax(0,1fr)] overflow-hidden sm:max-w-2xl"
        closeLabel={t("common.close")}
        onOpenAutoFocus={event => {
          // The view focuses its heading once it is read; until then the dialog itself holds focus.
          event.preventDefault();
          if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus();
        }}
        onEscapeKeyDown={holdWhilePending}
        onInteractOutside={holdWhilePending}
        onCloseAutoFocus={returnFocus ? event => { event.preventDefault(); returnFocus(); } : undefined}
      >
        <DialogHeader>
          <DialogTitle>{t("project.manage")}</DialogTitle>
          <DialogDescription>{t("projectManage.description")}</DialogDescription>
        </DialogHeader>
        {open && (
          <ManagementSession
            key={`${credential.kind}:${sessionOf(coordination)}`}
            credential={credential}
            coordination={coordination}
            onSessionLost={onSessionLost}
            onChanged={onChanged}
            holdRef={holdRef}
            initial={initialView(initialAction, initialProjectId, initialRegistrationId)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The dialog only browses with its system session: it writes nothing there. */
const nothing = () => undefined;

type Notice =
  | { tone: "success" | "warning"; key: TranslationKey; values?: TranslationValues }
  | { tone: "failure"; failure: MutationFailure };

const success = (key: TranslationKey, values: TranslationValues): Notice => ({ tone: "success", key, values });

/** What identifies a view for focus: a new one moves focus to its heading, a refresh of the same one does not. */
function focusKey(view: View, ready: boolean): string {
  if (!ready) return "loading";
  const parts: string[] = [view.kind];
  if ("projectId" in view && view.projectId !== null) parts.push(view.projectId);
  if ("registrationId" in view) parts.push(view.registrationId);
  return parts.join(" ");
}

function ManagementSession({ credential, coordination, onSessionLost, onChanged, holdRef, initial }: {
  credential: OperationCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
  onChanged: () => void;
  holdRef: RefObject<object | null>;
  initial: View;
}) {
  const { t } = useI18n();
  const reads = useManagementReads(credential, coordination, onSessionLost);
  const [view, setView] = useState<View>(initial);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState(false);
  const [keys] = useState(() => new IntentKeys());
  /** This session's identity in `holdRef`. */
  const [holder] = useState<object>(() => ({}));
  const current = useRef<View>(initial);
  const mounted = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const { snapshot, load, refresh } = reads;
  const system = useSystemSession({ credential, tab: coordination, notify: nothing, onChanged: nothing, onSessionLost });
  // `directory.browse` needs `projects:create`; without it the path is typed.
  const browse = snapshot && createHint(snapshot.description) === "allowed" ? system : null;

  const go = (next: View) => {
    current.current = next;
    setView(next);
  };

  /** A fresh snapshot: confirmations compare it with what was reviewed; a registration named alone is located. */
  const apply = (fresh: ManagementSnapshot): ProjectId | null => {
    const reconciled = reconcileView(current.current, fresh);
    if (reconciled.kind !== "resolve") {
      go(reconciled);
      return null;
    }
    const parent = locateRegistration(fresh.items, reconciled.registrationId);
    if (parent === undefined) {
      setNotice({ tone: "warning", key: "projectManage.registrationNotListed" });
      go({ kind: "list" });
      return null;
    }
    const next: View = reconciled.action === "detach"
      ? { kind: "detach", registrationId: reconciled.registrationId, projectId: parent, observed: null, changed: false, gone: false }
      : parent === null ? { kind: "list" } : { kind: "project", projectId: parent };
    go(parent === null ? reconcileView(next, fresh) : next);
    return parent;
  };

  /** Reads and applies; a located parent is read next, so its registrations are complete. */
  const readAndApply = async (target: ProjectId | null, scope: "all" | "detail", start: typeof load) => {
    const fresh = await start(target, scope);
    if (!fresh || !mounted.current) return;
    const parent = apply(fresh);
    if (parent !== null) {
      const detail = await load(parent, "detail");
      if (detail && mounted.current) apply(detail);
    }
  };

  /** Only this session's own hold: a session that replaced it may hold one already. */
  const release = useCallback(() => { if (holdRef.current === holder) holdRef.current = null; }, [holdRef, holder]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      release();
    };
  }, [release]);

  useEffect(() => {
    void readAndApply(detailTarget(initial), "all", load);
    // The first read of this dialog session only; later reads follow the user's actions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const ready = snapshot !== null;
  const focus = focusKey(view, ready);
  useEffect(() => { heading.current?.focus(); }, [focus]);
  // A failure or warning takes focus so it is read, and so focus never rests on an action it disabled.
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (notice && notice.tone !== "success") noticeRef.current?.focus(); }, [notice]);

  const navigate = (next: View, read: ProjectId | null = null) => {
    setNotice(null);
    go(next);
    if (read !== null) void readAndApply(read, "detail", refresh);
  };
  const reload = () => {
    setNotice(null);
    void readAndApply(detailTarget(current.current), "all", refresh);
  };
  /**
   * Reads everything again for a view the last read did not reach; the outcome of a change stays shown. The refresh
   * that asked is replaced by progress, so focus returns to the view's heading once the read settles.
   */
  const readAgain = async () => {
    await readAndApply(detailTarget(current.current), "all", refresh);
    if (mounted.current) heading.current?.focus();
  };

  const submit = async <N extends ProjectMutationId>(operation: N, input: object,
    done: (result: ProjectMutationResults[N]) => { view: View; notice: Notice }) => {
    if (pending || holdRef.current !== null) return;
    holdRef.current = holder;
    setPending(true);
    setNotice(null);
    const key = keys.keyFor(operation, input);
    try {
      const result = await projectMutation(credential, operation, input, { idempotencyKey: key, tab: coordination });
      // The outcome is known, so the user may leave while the state is read again.
      release();
      if (!mounted.current) return;
      keys.forget(operation, input);
      onChanged();
      const outcome = done(result);
      go(outcome.view);
      setNotice(outcome.notice);
      await readAndApply(detailTarget(outcome.view), "all", refresh);
    } catch (error) {
      if (!mounted.current) return;
      // The key of an intent whose earlier attempt is unconfirmed survives every later failure of that intent.
      const failure = keys.failed(operation, input, classifyMutationFailure(error));
      if (failure.kind === "session") {
        onSessionLost();
        return;
      }
      setNotice({ tone: "failure", failure });
      if (failure.kind === "committed" || failure.kind === "unknown") onChanged();
      if (failure.refresh) await readAndApply(detailTarget(current.current), "all", refresh);
    } finally {
      release();
      if (mounted.current) setPending(false);
    }
  };

  const confirm = (view: ConfirmView, fresh: ManagementSnapshot) => {
    const request = confirmRequest(view, confirmHint(view, fresh));
    if (!request) return;
    const name = view.observed?.name ?? "";
    const back: View = view.projectId === null ? { kind: "list" } : { kind: "project", projectId: view.projectId };
    switch (request.operation) {
      case "project.archive": case "project.restore":
        void submit(request.operation, request.input, result => ({
          view: { kind: "project", projectId: result.project.projectId as ProjectId },
          notice: success(request.operation === "project.archive" ? "projectManage.done.archived" : "projectManage.done.restored", { name: result.project.name }),
        }));
        return;
      case "registration.detach":
        void submit(request.operation, request.input, () => ({ view: back, notice: success("projectManage.done.detached", { name }) }));
        return;
      case "registration.move": {
        const destination = fresh.items.find(item => item.projectId === request.input.destinationProjectId)?.name ?? request.input.destinationProjectId;
        void submit(request.operation, request.input, result => ({
          view: { kind: "project", projectId: result.registration.projectId as ProjectId },
          notice: success("projectManage.done.moved", { name: result.registration.name, destination }),
        }));
        return;
      }
    }
  };

  if (!snapshot) {
    return (
      <div className="grid min-h-0 content-start gap-3 overflow-y-auto overscroll-contain p-1">
        {reads.failure
          ? (
            <Alert variant="destructive">
              <AlertTriangle aria-hidden />
              <AlertDescription className="grid gap-2">
                <span>{t(READ_FAILURE_KEYS[reads.failure])}</span>
                <Button size="sm" variant="outline" className="w-fit" onClick={reload} disabled={reads.loading}>{t("projectManage.refresh")}</Button>
              </AlertDescription>
            </Alert>
          )
          : (
            <p role="status" className="py-8 text-center text-sm text-muted-foreground">
              <LoaderCircle className="mr-2 inline size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t("projectManage.loading")}
            </p>
          )}
      </div>
    );
  }

  const listed = (projectId: ProjectId) => snapshot.items.find(item => item.projectId === projectId) ?? null;
  const toProject = (projectId: ProjectId) => navigate({ kind: "project", projectId }, projectId);
  const confirmView = (kind: "archive" | "restore", projectId: ProjectId): View =>
    ({ kind, projectId, observed: observeProject(snapshot, projectId), changed: false, gone: false });
  const registrationView = (kind: "move" | "detach", registrationId: RegistrationId, projectId: ProjectId | null): View => {
    const observed = observeRegistration(snapshot, registrationId, projectId);
    return kind === "move"
      ? { kind, registrationId, projectId, destinationId: null, observed, changed: false, gone: false }
      : { kind, registrationId, projectId, observed, changed: false, gone: false };
  };

  let body: ReactNode;
  switch (view.kind) {
    case "list": case "resolve":
      body = (
        <ProjectListView snapshot={snapshot} pending={pending} headingRef={heading}
          onCreate={() => navigate({ kind: "create" })}
          onOpen={toProject}
          onMove={registrationId => navigate(registrationView("move", registrationId, null))}
          onDetach={registrationId => navigate(registrationView("detach", registrationId, null))} />
      );
      break;
    case "create":
      body = (
        <CreateProjectForm browse={browse} hint={createHint(snapshot.description)} pending={pending} headingRef={heading}
          onCancel={() => navigate({ kind: "list" })}
          onSubmit={input => void submit("project.create", input, result => ({
            view: { kind: "project", projectId: result.project.projectId as ProjectId },
            notice: result.registration
              ? success("projectManage.done.createdWithRegistration", { name: result.project.name, port: result.registration.port })
              : success("projectManage.done.created", { name: result.project.name }),
          }))} />
      );
      break;
    case "project": {
      const projectId = view.projectId;
      body = (
        <ProjectDetailView snapshot={snapshot} projectId={projectId} loading={reads.loading} readFailure={reads.failure} pending={pending} headingRef={heading}
          onBack={() => navigate({ kind: "list" })}
          onRetry={() => navigate(view, projectId)}
          onReadAgain={() => void readAgain()}
          onAttach={() => navigate({ kind: "attach", projectId })}
          onArchive={() => navigate(confirmView("archive", projectId))}
          onRestore={() => navigate(confirmView("restore", projectId))}
          onMove={registrationId => navigate(registrationView("move", registrationId, projectId))}
          onDetach={registrationId => navigate(registrationView("detach", registrationId, projectId))} />
      );
      break;
    }
    case "attach": {
      const projectId = view.projectId;
      const detail = snapshot.detailFor === projectId ? snapshot.detail : null;
      const project = detail ?? listed(projectId);
      body = (
        <AttachRepositoryForm browse={browse} projectId={projectId} projectName={project?.name ?? projectId}
          archived={project?.status === "archived"} hint={manageHint(snapshot.description, projectId)} pending={pending} headingRef={heading}
          onCancel={() => navigate({ kind: "project", projectId })}
          onSubmit={input => void submit("registration.attach", input, result => ({
            view: { kind: "project", projectId },
            notice: success("projectManage.done.attached", { name: result.registration.name, port: result.registration.port }),
          }))} />
      );
      break;
    }
    default: {
      const confirmation = view;
      body = (
        <ConfirmChangeView view={confirmation} snapshot={snapshot} pending={pending} loading={reads.loading} headingRef={heading}
          onConfirm={() => confirm(confirmation, snapshot)}
          onReview={() => { const next = reviewAgain(confirmation, snapshot); if (next) navigate(next); }}
          onDestination={destinationId => { if (confirmation.kind === "move") go({ ...confirmation, destinationId }); }}
          onCancel={() => navigate(confirmation.projectId === null ? { kind: "list" } : { kind: "project", projectId: confirmation.projectId })}
          onRefresh={reload} />
      );
    }
  }

  return (
    <div className="grid min-h-0 content-start gap-4 overflow-y-auto overscroll-contain p-1" aria-busy={pending || reads.loading}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="min-h-5 text-xs text-muted-foreground">
          {pending ? t("projectManage.saving") : reads.loading ? t("projectManage.refreshing") : ""}
        </p>
        <Button size="sm" variant="ghost" onClick={reload} disabled={pending || reads.loading}>
          <RefreshCw aria-hidden className={reads.loading ? "animate-spin motion-reduce:animate-none" : undefined} />{t("projectManage.refresh")}
        </Button>
      </div>
      {reads.failure && (
        <Alert variant="warning">
          <AlertTriangle aria-hidden />
          <AlertDescription>{t(READ_FAILURE_KEYS[reads.failure])} {t("projectManage.stale")}</AlertDescription>
        </Alert>
      )}
      {notice && <div ref={noticeRef} tabIndex={-1} className="outline-none"><NoticeView notice={notice} /></div>}
      {body}
    </div>
  );
}

function NoticeView({ notice }: { notice: Notice }) {
  const { t } = useI18n();
  if (notice.tone !== "failure") {
    return notice.tone === "success"
      ? <p role="status" className="flex items-start gap-2 rounded-lg border border-success-foreground/25 bg-success px-2.5 py-2 text-sm text-success-foreground">
        <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" />{t(notice.key, notice.values)}
      </p>
      : <Alert variant="warning"><AlertTriangle aria-hidden /><AlertDescription>{t(notice.key, notice.values)}</AlertDescription></Alert>;
  }
  const { failure } = notice;
  const explanation = reasonKey(failure.reason);
  const kind = failure.kind === "session" ? "failed" : failure.kind;
  return (
    <Alert variant={failure.kind === "committed" || failure.kind === "unknown" ? "warning" : "destructive"}>
      <AlertTriangle aria-hidden />
      <AlertDescription className="grid gap-1">
        <span>{t(FAILURE_KEYS[kind])}</span>
        {explanation && <span>{t(explanation)}</span>}
        {failure.reason && <span className="font-mono text-xs break-all">{t("projectManage.reasonCode", { reason: failure.reason })}</span>}
      </AlertDescription>
    </Alert>
  );
}

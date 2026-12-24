"use client";

import { AlertTriangle, ArrowLeft, Archive, ArchiveRestore, FolderPlus, LoaderCircle, MoveRight, Plus, Unlink } from "lucide-react";
import { type ReactNode, type RefObject, useId } from "react";

import { CopyButton } from "@/components/copy-button";
import { PortValue } from "@/components/port-value";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { ProjectId, ProjectListItem, RegistrationId, RegistrationSummary } from "@/features/projects/project-reads-client";
import {
  BLOCKER_KEYS, READ_FAILURE_KEYS, combineHints, confirmBlockers, createHint, manageHint, moveDestinations, registrationWarnings,
  type ConfirmView, type Hint, type ManagementSnapshot, type ObservedRegistration, type ReadFailure,
} from "@/features/projects/project-management-model";
import { useI18n } from "@/i18n/provider";

/**
 * The list, project and confirmation views of the project management
 * dialog. They render a snapshot and report what the user chose; the
 * dialog owns every read and mutation. A disabled action states its reason
 * in text next to it. Long names and IDs wrap instead of being cut off.
 */

type Heading = RefObject<HTMLHeadingElement | null>;
type Translate = ReturnType<typeof useI18n>["t"];

function Id({ children }: { children: string }) {
  return <span className="font-mono text-xs break-all text-muted-foreground">{children}</span>;
}

function CopyableId({ value }: { value: string }) {
  const { t } = useI18n();
  return <span className="inline-flex min-w-0 items-center gap-1"><Id>{value}</Id><CopyButton value={value} label={t("copy.id")} /></span>;
}

function ArchivedBadge() {
  const { t } = useI18n();
  return <Badge variant="secondary">{t("projectManage.archived")}</Badge>;
}

function HintLine({ hint }: { hint: Hint }) {
  const { t } = useI18n();
  if (hint === "allowed") return null;
  return <p className="text-sm text-muted-foreground">{t(hint === "denied" ? "projectManage.manageDenied" : "projectManage.hintUnknown")}</p>;
}

function registrationCount(t: Translate, item: ProjectListItem): string {
  if (item.registrations.length === 0) return t("projectManage.noRegistrations");
  return t(item.registrationsTruncated ? "projectManage.registrationCountMore" : "projectManage.registrationCount", { count: item.registrations.length });
}

// List ---------------------------------------------------------------------------

export function ProjectListView({ snapshot, pending, headingRef, onCreate, onOpen, onMove, onDetach }: {
  snapshot: ManagementSnapshot;
  pending: boolean;
  headingRef: Heading;
  onCreate: () => void;
  onOpen: (projectId: ProjectId) => void;
  onMove: (registrationId: RegistrationId) => void;
  onDetach: (registrationId: RegistrationId) => void;
}) {
  const { t } = useI18n();
  const { description, items } = snapshot;
  const create = createHint(description);
  const projects = items.filter((item): item is ProjectListItem & { projectId: ProjectId } => item.projectId !== null);
  const parentless = items.filter(item => item.projectId === null).flatMap(item => item.registrations);
  return (
    <section className="grid min-w-0 gap-4" aria-labelledby="project-management-list">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="project-management-list" ref={headingRef} tabIndex={-1} className="text-base font-medium outline-none">{t("projectManage.listTitle")}</h3>
        <Button onClick={onCreate} disabled={pending || create === "denied"}><Plus aria-hidden />{t("add.trigger")}</Button>
      </div>
      {create === "denied" && <p className="text-sm text-muted-foreground">{t("projectManage.createDenied")}</p>}
      {description.projectsTruncated && <p className="text-sm text-muted-foreground">{t("projectManage.descriptionTruncated")}</p>}
      {projects.length === 0
        ? <p className="py-6 text-center text-sm text-muted-foreground">{t("projectManage.noProjects")}</p>
        : (
          <ul className="grid divide-y rounded-lg border" aria-label={t("projectManage.listTitle")}>
            {projects.map(item => (
              <li key={item.projectId}>
                <button type="button" disabled={pending} onClick={() => onOpen(item.projectId)}
                  className="grid w-full min-w-0 gap-1 px-3 py-2.5 text-left outline-none hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60">
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-medium break-words">{item.name}</span>
                    {item.status === "archived" && <ArchivedBadge />}
                    {manageHint(description, item.projectId) === "denied" && <Badge variant="outline">{t("projectManage.viewOnly")}</Badge>}
                  </span>
                  <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                    <span>{registrationCount(t, item)}</span>
                    <Id>{item.projectId}</Id>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      {parentless.length > 0 && (
        <section className="grid gap-2" aria-labelledby="project-management-parentless">
          <h4 id="project-management-parentless" className="text-sm font-medium">{t("projectManage.parentlessTitle")}</h4>
          <p className="text-sm text-muted-foreground">{t("projectManage.parentlessDescription")}</p>
          <ul className="grid divide-y rounded-lg border">
            {parentless.map(registration => (
              <RegistrationRow key={registration.registrationId} registration={registration} pending={pending} hint={manageHint(description, null)}
                moveLabel={t("projectManage.moveToProject")} onMove={onMove} onDetach={onDetach} />
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

function RegistrationRow({ registration, pending, hint, moveLabel, noDestination = false, onMove, onDetach }: {
  registration: RegistrationSummary;
  pending: boolean;
  hint: Hint;
  moveLabel: string;
  noDestination?: boolean;
  onMove: (registrationId: RegistrationId) => void;
  onDetach: (registrationId: RegistrationId) => void;
}) {
  const { t } = useI18n();
  const nameId = useId();
  const unstamped = registration.mappingVersion === null;
  const blocked = pending || unstamped || hint === "denied";
  return (
    <li className="grid min-w-0 gap-2 px-3 py-2.5">
      <div className="grid min-w-0 gap-0.5">
        <span id={nameId} className="font-medium break-words">{registration.name}</span>
        <span className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <PortValue port={registration.port} />
          <span>{t(`projectManage.phase.${registration.phase}`)}</span>
          <span>{unstamped ? t("projectManage.unstamped") : t("projectManage.mappingVersion", { version: registration.mappingVersion ?? 0 })}</span>
          <CopyableId value={registration.registrationId} />
        </span>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" aria-describedby={nameId} disabled={blocked || noDestination} onClick={() => onMove(registration.registrationId)}>
          <MoveRight aria-hidden />{moveLabel}
        </Button>
        <Button size="sm" variant="outline" aria-describedby={nameId} disabled={blocked} onClick={() => onDetach(registration.registrationId)}>
          <Unlink aria-hidden />{t("project.detach")}
        </Button>
      </div>
      {unstamped && <p className="text-xs text-muted-foreground">{t("projectManage.blocker.unstamped")}</p>}
      {!unstamped && noDestination && <p className="text-xs text-muted-foreground">{t("projectManage.noDestinations")}</p>}
    </li>
  );
}

// Project ------------------------------------------------------------------------

/**
 * One project. Its registrations come from a read of this project. Until a
 * read reaches it the view shows progress, unless the last load failed before
 * reaching it (a change landed here and the read after it failed): then
 * nothing more will arrive, and the view states the failure and offers a
 * refresh, which `onReadAgain` performs on request only.
 */
export function ProjectDetailView({
  snapshot, projectId, loading, readFailure, pending, headingRef, onBack, onAttach, onArchive, onRestore, onMove, onDetach, onRetry, onReadAgain,
}: {
  snapshot: ManagementSnapshot;
  projectId: ProjectId;
  loading: boolean;
  /** The last load failed; `snapshot` is from an earlier one. */
  readFailure: ReadFailure | null;
  pending: boolean;
  headingRef: Heading;
  onBack: () => void;
  onAttach: () => void;
  onArchive: () => void;
  onRestore: () => void;
  onMove: (registrationId: RegistrationId) => void;
  onDetach: (registrationId: RegistrationId) => void;
  /** Reads this project's registrations again after their read failed. */
  onRetry: () => void;
  /** Reads everything again when no read reached this project. */
  onReadAgain: () => void;
}) {
  const { t } = useI18n();
  const listed = snapshot.items.find(item => item.projectId === projectId) ?? null;
  const read = snapshot.detailFor === projectId;
  const detail = read ? snapshot.detail : null;
  const failure = read ? snapshot.detailFailure : null;
  /** Why no read reached this project when the last load failed before it: nothing will arrive unless the user asks. */
  const unread = !read && !loading ? readFailure : null;
  const name = detail?.name ?? listed?.name ?? projectId;
  const status = detail?.status ?? listed?.status ?? null;
  const hint = manageHint(snapshot.description, projectId);
  const denied = hint === "denied";
  const archived = status === "archived";
  const destinations = moveDestinations(snapshot.items, projectId);
  return (
    <section className="grid min-w-0 gap-4" aria-labelledby="project-management-project">
      <Button variant="ghost" size="sm" className="w-fit" onClick={onBack} disabled={pending}><ArrowLeft aria-hidden />{t("projectManage.back")}</Button>
      <div className="grid min-w-0 gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 id="project-management-project" ref={headingRef} tabIndex={-1} className="text-base font-medium break-words outline-none">{name}</h3>
          {archived && <ArchivedBadge />}
        </div>
        <span className="flex min-w-0 flex-wrap gap-x-3 text-xs text-muted-foreground">
          <CopyableId value={projectId} />
          {detail && <span>{t("projectManage.revision", { revision: detail.revision })}</span>}
        </span>
      </div>
      <HintLine hint={hint} />
      {failure && (
        <Alert variant="destructive">
          <AlertTriangle aria-hidden />
          <AlertDescription className="grid gap-2">
            <span>{t(failure === "access" ? "projectManage.projectUnavailable" : READ_FAILURE_KEYS[failure])}</span>
            <Button size="sm" variant="outline" className="w-fit" onClick={onRetry} disabled={loading || pending}>{t("projectManage.refresh")}</Button>
          </AlertDescription>
        </Alert>
      )}
      {unread && (
        <Alert variant="destructive">
          <AlertTriangle aria-hidden />
          <AlertDescription className="grid gap-2">
            <span>{t(READ_FAILURE_KEYS[unread])}</span>
            <Button size="sm" variant="outline" className="w-fit" onClick={onReadAgain} disabled={pending}>{t("projectManage.refresh")}</Button>
          </AlertDescription>
        </Alert>
      )}
      {!read && unread === null && (
        <p role="status" className="text-sm text-muted-foreground">
          <LoaderCircle className="mr-2 inline size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t("projectManage.loadingProject")}
        </p>
      )}
      {detail && (
        <>
          <div className="grid gap-2">
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={onAttach} disabled={pending || denied || archived}><FolderPlus aria-hidden />{t("projectManage.attach")}</Button>
              {archived
                ? <Button variant="outline" onClick={onRestore} disabled={pending || denied}><ArchiveRestore aria-hidden />{t("projectManage.restore")}</Button>
                : <Button variant="outline" onClick={onArchive} disabled={pending || denied}><Archive aria-hidden />{t("projectManage.archive")}</Button>}
            </div>
            {archived && !denied && <p className="text-xs text-muted-foreground">{t("projectManage.attachArchived")}</p>}
          </div>
          <section className="grid gap-2" aria-labelledby="project-management-registrations">
            <h4 id="project-management-registrations" className="text-sm font-medium">
              {t("projectManage.registrationsTitle", { count: detail.registrations.length })}
            </h4>
            {detail.registrations.length === 0
              ? <p className="text-sm text-muted-foreground">{t("projectManage.noRegistrationsDetail")}</p>
              : (
                <ul className="grid divide-y rounded-lg border">
                  {detail.registrations.map(registration => (
                    <RegistrationRow key={registration.registrationId} registration={registration} pending={pending} hint={hint}
                      moveLabel={t("projectManage.move")} noDestination={destinations.length === 0} onMove={onMove} onDetach={onDetach} />
                  ))}
                </ul>
              )}
          </section>
        </>
      )}
    </section>
  );
}

// Confirmation -------------------------------------------------------------------

/** The hint a confirmation needs: both projects for a move, the one project or full authority otherwise. */
export function confirmHint(view: ConfirmView, snapshot: ManagementSnapshot): Hint {
  const { description } = snapshot;
  if (view.kind === "move") {
    return combineHints(manageHint(description, view.projectId), view.destinationId === null ? "allowed" : manageHint(description, view.destinationId));
  }
  return manageHint(description, view.projectId);
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 gap-0.5 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

function RegistrationFacts({ registration }: { registration: ObservedRegistration }) {
  const { t } = useI18n();
  return (
    <dl className="grid gap-2 rounded-lg border p-3 text-sm">
      <Fact label={t("projectManage.fact.registration")}>{registration.name} <CopyableId value={registration.registrationId} /></Fact>
      <Fact label={t("projectManage.fact.parent")}>
        {registration.projectId === null ? t("projectManage.noParent") : <>{registration.projectName} <Id>{registration.projectId}</Id></>}
      </Fact>
      <Fact label={t("project.port")}><span className="inline-flex items-center gap-1">{registration.port}<CopyButton value={String(registration.port)} label={t("copy.port")} /></span></Fact>
      <Fact label={t("projectManage.fact.server")}>{t(`projectManage.phase.${registration.phase}`)}</Fact>
      <Fact label={t("projectManage.fact.mappingVersion")}>
        {registration.mappingVersion === null ? t("projectManage.unstamped") : registration.mappingVersion}
      </Fact>
    </dl>
  );
}

function ImpactList({ items }: { items: string[] }) {
  return <ul className="grid list-disc gap-1.5 pl-5 text-sm">{items.map(item => <li key={item}>{item}</li>)}</ul>;
}

/** The heading, impact and action of each confirmation. */
function confirmCopy(view: ConfirmView, t: Translate): { title: string; impact: string[]; confirmLabel: string; icon: ReactNode } {
  switch (view.kind) {
    case "archive":
      return {
        title: t("projectManage.archiveTitle", { name: view.observed?.name ?? view.projectId }),
        impact: [t("projectManage.impact.archiveKeeps"), t("projectManage.impact.archiveKnowledge"), t("projectManage.impact.archiveDestination")],
        confirmLabel: t("projectManage.archive"),
        icon: <Archive aria-hidden />,
      };
    case "restore":
      return {
        title: t("projectManage.restoreTitle", { name: view.observed?.name ?? view.projectId }),
        impact: [t("projectManage.impact.restore")],
        confirmLabel: t("projectManage.restore"),
        icon: <ArchiveRestore aria-hidden />,
      };
    case "move":
      return {
        title: t("projectManage.moveTitle", { name: view.observed?.name ?? view.registrationId }),
        impact: [
          t("projectManage.impact.moveVault"), t("projectManage.impact.moveAccess"), t("projectManage.impact.moveStop"), t("projectManage.impact.moveBack"),
        ],
        confirmLabel: t("projectManage.moveSubmit"),
        icon: <MoveRight aria-hidden />,
      };
    case "detach":
      return {
        title: t("projectManage.detachTitle", { name: view.observed?.name ?? view.registrationId }),
        impact: [
          t("projectManage.impact.detachRemoves"), t("projectManage.impact.detachKeeps"), t("projectManage.impact.detachVault"),
          t("projectManage.impact.detachStop"), t("projectManage.impact.detachArchive"),
        ],
        confirmLabel: t("project.detach"),
        icon: <Unlink aria-hidden />,
      };
  }
}

export function ConfirmChangeView({ view, snapshot, pending, loading, headingRef, onConfirm, onReview, onDestination, onCancel, onRefresh }: {
  view: ConfirmView;
  snapshot: ManagementSnapshot;
  pending: boolean;
  loading: boolean;
  headingRef: Heading;
  onConfirm: () => void;
  onReview: () => void;
  onDestination: (projectId: ProjectId) => void;
  onCancel: () => void;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  const hint = confirmHint(view, snapshot);
  const blockers = confirmBlockers(view, hint);
  const observed = view.observed;
  const failure = view.projectId !== null && snapshot.detailFor === view.projectId ? snapshot.detailFailure : null;

  const { title, impact, confirmLabel, icon } = confirmCopy(view, t);

  const registration = view.kind === "move" || view.kind === "detach" ? view.observed : null;
  const warnings = registration ? registrationWarnings(registration) : [];
  const destinations = view.kind === "move" ? moveDestinations(snapshot.items, view.projectId) : [];
  const destination = view.kind === "move" && view.destinationId !== null
    ? destinations.find(item => item.projectId === view.destinationId) ?? null : null;
  const project = view.kind === "archive" || view.kind === "restore" ? view.observed : null;
  const blockerText = blockers.filter(blocker => blocker !== "changed" && blocker !== "unread").map(blocker => t(BLOCKER_KEYS[blocker]));

  return (
    <section className="grid min-w-0 gap-4" aria-labelledby="project-management-confirm">
      <h3 id="project-management-confirm" ref={headingRef} tabIndex={-1} className="text-base font-medium break-words outline-none">{title}</h3>
      {failure && (
        <Alert variant="destructive">
          <AlertTriangle aria-hidden />
          <AlertDescription className="grid gap-2">
            <span>{t(failure === "access" ? "projectManage.projectUnavailable" : READ_FAILURE_KEYS[failure])}</span>
            <Button size="sm" variant="outline" className="w-fit" onClick={onRefresh} disabled={loading || pending}>{t("projectManage.refresh")}</Button>
          </AlertDescription>
        </Alert>
      )}
      {blockers.includes("unread") && !failure && (
        <p role="status" className="text-sm text-muted-foreground">
          <LoaderCircle className="mr-2 inline size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t("projectManage.loadingTarget")}
        </p>
      )}
      {view.changed && (
        <Alert variant="warning">
          <AlertTriangle aria-hidden />
          <AlertDescription className="grid gap-2">
            <span>{t("projectManage.blocker.changed")}</span>
            <Button size="sm" variant="outline" className="w-fit" onClick={onReview} disabled={pending}>{t("projectManage.reviewAgain")}</Button>
          </AlertDescription>
        </Alert>
      )}
      {project && (
        <dl className="grid gap-2 rounded-lg border p-3 text-sm">
          <Fact label={t("projectManage.fact.project")}>{project.name} <Id>{project.projectId}</Id></Fact>
          <Fact label={t("project.status")}>{t(project.status === "archived" ? "projectManage.archived" : "projectManage.active")}</Fact>
          <Fact label={t("projectManage.fact.revision")}>{project.revision}</Fact>
        </dl>
      )}
      {registration && <RegistrationFacts registration={registration} />}
      {view.kind === "move" && view.observed && (
        <div className="grid min-w-0 gap-2">
          <Label htmlFor="project-management-destination">{t("projectManage.destination")}</Label>
          {destinations.length === 0
            ? <p className="text-sm text-muted-foreground">{t("projectManage.noDestinations")}</p>
            : (
              <Select value={view.destinationId ?? ""} onValueChange={value => onDestination(value as ProjectId)} disabled={pending}>
                <SelectTrigger id="project-management-destination" className="w-full min-w-0"><SelectValue placeholder={t("projectManage.chooseDestination")} /></SelectTrigger>
                <SelectContent>
                  {destinations.map(item => {
                    const denied = manageHint(snapshot.description, item.projectId) === "denied";
                    return (
                      <SelectItem key={item.projectId} value={item.projectId} disabled={denied}>
                        {denied ? t("projectManage.destinationDenied", { name: item.name }) : item.name}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            )}
          {destination && (
            <p className="text-sm">
              {t("projectManage.moveSummary", { from: view.observed.projectName ?? t("projectManage.noParent"), to: destination.name })}{" "}
              <Id>{destination.projectId}</Id>
            </p>
          )}
        </div>
      )}
      {observed && (
        <div className="grid gap-2">
          <h4 className="text-sm font-medium">{t("projectManage.impactTitle")}</h4>
          <ImpactList items={impact} />
        </div>
      )}
      {warnings.length > 0 && (
        <Alert variant="warning">
          <AlertTriangle aria-hidden />
          <AlertDescription className="grid gap-1">
            {warnings.includes("running") && registration && <span>{t("projectManage.warning.running", { phase: t(`projectManage.phase.${registration.phase}`) })}</span>}
            {warnings.includes("claimed") && <span>{t("projectManage.warning.claimed")}</span>}
          </AlertDescription>
        </Alert>
      )}
      {hint === "unknown" && <p className="text-sm text-muted-foreground">{t("projectManage.hintUnknown")}</p>}
      {blockerText.length > 0 && (
        <ul className="grid gap-1 text-sm text-muted-foreground">{blockerText.map(text => <li key={text}>{text}</li>)}</ul>
      )}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={pending}>{t("common.cancel")}</Button>
        <Button type="button" variant={view.kind === "detach" ? "destructive" : "default"} onClick={onConfirm} disabled={pending || blockers.length > 0}>
          {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : icon}{confirmLabel}
        </Button>
      </div>
    </section>
  );
}

"use client";

import { CalendarPlus, History, Info, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Verdict } from "@/components/verdict";
import { formatAge, ViewEmpty, ViewFailed, ViewLoading, ViewStale } from "@/components/view-state";
import { useCommands, type Command } from "@/features/commands";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { useLeave } from "@/features/navigation/unsaved-changes";
import type { ProjectReadCredential } from "@/features/projects/project-reads-client";
import { useI18n } from "@/i18n/provider";
import type { UserScheduleDto } from "@/shared/contracts/user-backup-results";
import { cadence, exportsVerdict, formatUntil, newScheduleBlocker, nextExport, type ExportsOverview } from "./exports-model";
import { FileRecovery } from "./file-recovery";
import { ResultsList } from "./results-list";
import { ScheduleEditor } from "./schedule-editor";
import { ScheduleList } from "./schedule-list";
import { useExportsSession, type ExportsSession } from "./use-exports-session";
import { useOverview } from "./use-overview";
import { useNow } from "./when";

/**
 * The export schedules of the session: its own, or all of them with full authority, with their results; and the
 * recovery of export files for whoever holds `backups:manage`. The content of an export stays in component state.
 */
export function ExportsView({ credential, coordination, onSessionLost, schedules, recovery, projects, notify }: {
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
  /** Whether the session may export in any project. */
  schedules: boolean;
  /** Whether the session may recover files. */
  recovery: boolean;
  /** The names of the projects the session lists. */
  projects: ReadonlyMap<string, string>;
  notify: (message: string) => void;
}) {
  const { t } = useI18n();
  const session = useExportsSession({ credential, tab: coordination, onSessionLost });
  const [deleted, setDeleted] = useState(0);
  return (
    <div className="grid min-w-0 gap-8" data-exports-view>
      {schedules ? <Schedules session={session} projects={projects} notify={notify} deleted={deleted} /> : <ViewEmpty title={t("exports.recoveryOnly")} description={t("exports.recoveryOnlyHint")} />}
      {recovery && <FileRecovery session={session} notify={notify} onDeleted={() => setDeleted(count => count + 1)} />}
    </div>
  );
}

type Tab = "schedules" | "results";
/** The form that stands in place of the lists. */
type Editing = { schedule: UserScheduleDto | null } | null;

function Schedules({ session, projects, notify, deleted }: { session: ExportsSession; projects: ReadonlyMap<string, string>; notify: (message: string) => void; deleted: number }) {
  const { t, locale } = useI18n();
  const now = useNow();
  const leave = useLeave();
  const { value: overview, failure, receivedAt, loading, refresh } = useOverview(session);
  const [tab, setTab] = useState<Tab>("schedules");
  const [only, setOnly] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing>(null);

  const allowed = overview?.projects;
  const projectName = useCallback((projectId: string) => allowed?.find(project => project.projectId === projectId)?.name ?? projects.get(projectId) ?? projectId, [allowed, projects]);
  const blocker = overview === null || !overview.policy.enabled ? null : newScheduleBlocker(overview);
  const blocked = blocker === null ? null : t(`exports.blocked.${blocker}`, { limit: overview!.policy.maxSchedules });
  const creatable = overview?.policy.enabled === true;

  const create = useCallback(() => { if (editing === null || editing.schedule !== null) leave(() => setEditing({ schedule: null })); }, [editing, leave]);
  const show = useCallback((next: Tab, scheduleId: string | null = null) => leave(() => { setEditing(null); setTab(next); setOnly(scheduleId); }), [leave]);
  /** Back to the list, with the focus on what opened the form. */
  const close = useCallback(() => {
    const scheduleId = editing?.schedule?.scheduleId;
    setEditing(null);
    setTab("schedules");
    const focus = () => {
      const row = scheduleId === undefined ? null : document.querySelector<HTMLElement>(`[data-export-edit="${CSS.escape(scheduleId)}"]`);
      (row ?? document.querySelector<HTMLElement>("[data-export-new]:not(:disabled)"))?.focus();
    };
    requestAnimationFrame(focus);
    return focus;
  }, [editing]);
  /** The first schedule replaces the empty view, and the focused button with it, once it is read. */
  const refocus = useRef<(() => void) | null>(null);
  const saved = useCallback(() => { refocus.current = close(); refresh(); }, [close, refresh]);
  useEffect(() => {
    const focus = refocus.current;
    refocus.current = null;
    if (document.activeElement === document.body) focus?.();
  }, [overview]);

  useCommands("view", useMemo<Command[]>(() => [
    ...(creatable ? [{ id: "exports.new", title: t("exports.new"), icon: CalendarPlus, shortcut: "n", run: create, ...(blocked === null ? {} : { disabled: blocked }) }] : []),
    ...(overview !== null && overview.schedules.length > 0 ? [{ id: "exports.results", title: t("exports.allResults"), icon: History, run: () => show("results") }] : []),
    { id: "exports.refresh", title: t("exports.refresh"), icon: RefreshCw, run: refresh },
  ], [blocked, creatable, create, overview, refresh, show, t]));

  if (overview === null) return failure ? <ViewFailed title={t("exports.unread")} detail={failure.message} onRetry={refresh} /> : <ViewLoading shape="table" />;

  const newButton = creatable && <Button type="button" onClick={create} disabled={blocked !== null} aria-describedby={blocked === null ? undefined : "export-blocked"} data-export-new><CalendarPlus aria-hidden />{t("exports.new")}</Button>;
  const blockedNote = blocked !== null && <p id="export-blocked" className="max-w-prose text-sm text-muted-foreground">{blocked}</p>;
  const about = <p className="flex max-w-prose items-start gap-2 text-xs text-pretty text-muted-foreground"><Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />{t("exports.about")}</p>;
  const empty = overview.schedules.length === 0;
  const verdict = exportsVerdict(overview, now);
  const next = nextExport(overview);
  const last = overview.schedules.flatMap(({ lastResult }) => (lastResult?.state === "succeeded" ? [lastResult] : [])).sort((a, b) => Date.parse(b.dueAt) - Date.parse(a.dueAt))[0];

  let content;
  if (editing !== null) {
    content = <ScheduleEditor key={editing.schedule?.scheduleId ?? "new"} session={session} overview={overview} schedule={editing.schedule} now={now} projectName={projectName} notify={notify} onSaved={saved} onClose={close} onStale={refresh} />;
  } else if (empty && overview.policy.enabled) {
    content = <ViewEmpty title={t("exports.none")} description={blocked === null ? t("exports.noneHint") : blocked} action={newButton} />;
  } else if (empty) {
    content = <SwitchedOff overview={overview} alone />;
  } else {
    const revision = `${deleted} ${overview.schedules.map(({ scheduleId, lastResult }) => `${scheduleId}:${lastResult?.executionId}:${lastResult?.state}:${lastResult?.available}`).join(" ")}`;
    content = (
      <>
        <Verdict tone={verdict.tone} text={t(`exports.verdict.${verdict.text}`, { count: verdict.count })}
          action={<div className="flex flex-wrap items-center gap-2"><Button type="button" variant="ghost" size="icon" aria-label={t("exports.refresh")} title={t("exports.refresh")} disabled={loading} onClick={refresh}><RefreshCw aria-hidden className={loading ? "animate-spin motion-reduce:animate-none" : undefined} /></Button>{newButton}</div>}
          figures={[
            { label: t("exports.figure.next"), value: next ? formatUntil(locale, Date.parse(next.nextAt), now) ?? t("exports.anyMoment") : "—", ...(next && overview.schedules.length > 1 ? { hint: projectName(next.projectId) } : {}) },
            { label: t("exports.figure.last"), value: last ? formatAge(locale, Date.parse(last.finishedAt ?? last.dueAt), now) : "—", ...(last && overview.schedules.length > 1 ? { hint: projectName(last.projectId) } : {}) },
            { label: t("exports.figure.on"), value: `${overview.schedules.filter(({ enabled }) => enabled).length} / ${overview.schedules.length}`, ...(creatable ? { hint: t("exports.figure.more", { count: overview.remainingSchedules }) } : {}) },
          ]} />
        {blockedNote}
        {!overview.policy.enabled && <SwitchedOff overview={overview} />}
        <Tabs value={tab} onValueChange={value => show(value as Tab)} className="min-w-0 gap-4">
          <TabsList><TabsTrigger value="schedules">{t("exports.schedules")}</TabsTrigger><TabsTrigger value="results">{t("exports.results")}</TabsTrigger></TabsList>
          <TabsContent value="schedules" className="min-w-0">
            <ScheduleList session={session} overview={overview} now={now} projectName={projectName} notify={notify} onChanged={refresh} onResults={scheduleId => show("results", scheduleId)} onEdit={schedule => setEditing({ schedule })} />
          </TabsContent>
          <TabsContent value="results" className="min-w-0">
            <ResultsList session={session} schedules={overview.schedules} scheduleId={overview.schedules.some(({ scheduleId }) => scheduleId === only) ? only : null} onSchedule={setOnly} revision={revision} now={now} projectName={projectName} />
          </TabsContent>
        </Tabs>
      </>
    );
  }
  return (
    <div className="grid min-w-0 gap-5" aria-busy={loading || undefined}>
      {failure && <div className="grid gap-1"><ViewStale at={receivedAt} onRefresh={refresh} /><p className="text-xs text-muted-foreground">{failure.message}</p></div>}
      {content}
      {(!empty || creatable) && about}
    </div>
  );
}

/** The options of `start` and of `service install` that turn the export schedules on. */
const OPTIONS = "--user-backup-enabled --user-backup-scopes knowledge-discussions --user-backup-projects PROJECT_ID --user-backup-target NAME=/DIRECTORY";

/** The operator has not turned the export schedules on: what that takes, and that nothing is lost. */
function SwitchedOff({ overview, alone = false }: { overview: ExportsOverview; alone?: boolean }) {
  const { t, locale } = useI18n();
  return (
    <section aria-labelledby="exports-off" className="grid min-w-0 gap-3 rounded-lg border p-4 sm:p-5" data-exports-off>
      <div className="grid gap-1">
        <h2 id="exports-off" className={alone ? "text-lg font-semibold" : "font-semibold"}>{t(alone ? "exports.off.title" : "exports.off.how")}</h2>
        <p className="max-w-prose text-sm text-muted-foreground">{t(alone ? "exports.off.explain" : "exports.off.kept")}</p>
      </div>
      <p className="max-w-prose text-sm">{t("exports.off.options")}</p>
      <div className="flex min-w-0 max-w-prose items-start gap-1 rounded-md bg-muted px-3 py-2"><code className="min-w-0 flex-1 text-xs leading-6 wrap-anywhere">{OPTIONS}</code><CopyButton value={OPTIONS} label={t("exports.off.copy")} /></div>
      <p className="max-w-prose text-xs text-muted-foreground">{t("exports.off.optional", { least: cadence(overview.policy.minIntervalSeconds, t, locale), schedules: overview.policy.maxSchedules })}</p>
    </section>
  );
}

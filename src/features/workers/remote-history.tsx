"use client";

import { FolderGit2 } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";

import { Combobox, type ComboboxItem } from "@/components/combobox";
import { ViewEmpty, ViewLoading } from "@/components/view-state";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { OperationCredential } from "@/features/operations/operation-client";
import { useI18n } from "@/i18n/provider";
import { RequestHistory } from "./request-history";
import { useWorkers, type ObserveWorkers } from "./use-workers";
import { useWorkersSession, type WorkersSession } from "./use-workers-session";
import type { WorkerMode } from "./worker-model";

interface Shown { mode: WorkerMode; manages: boolean; notify: (message: string) => void }

/**
 * The tests sent for one project, chosen here and not in the header: a project may have no registration on this
 * installation, and then nothing else on the page leads to it. Nothing is read before the choice.
 */
export function RemoteHistory({ credential, coordination, onSessionLost, projects, ...shown }: Shown & {
  credential: OperationCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
  /** Those in which the session may run tests. */
  projects: readonly { projectId: string; name: string; archived: boolean }[];
}) {
  const { t } = useI18n();
  const hint = useId();
  const session = useWorkersSession({ credential, tab: coordination, onSessionLost });
  const [chosen, setChosen] = useState<string | null>(null);
  const items = useMemo<ComboboxItem[]>(() => projects.map(({ projectId, name, archived }) => ({ value: projectId, label: name, icon: FolderGit2, ...(archived ? { state: t("projectManage.archived") } : {}) })), [projects, t]);
  // A project the session may no longer see takes its history with it.
  const project = projects.find(({ projectId }) => projectId === chosen) ?? null;
  return (
    <div className="grid min-w-0 grid-cols-1 gap-5 border-t pt-5" data-remote-history>
      <div className="grid min-w-0 justify-items-start gap-2" data-remote-project>
        <p id={hint} className="max-w-prose text-sm text-muted-foreground">{t("workers.requests.chooseHint")}</p>
        <Combobox label={t("workers.requests.project")} items={items} value={project?.projectId ?? null} onValueChange={setChosen} placeholder={t("workers.requests.choose")} describedBy={hint} />
      </div>
      {project && <ProjectRequests key={project.projectId} session={session} projectId={project.projectId} {...shown} />}
    </div>
  );
}

/** The read of the workers names them and sets the pace, as in the view of a registration. */
function ProjectRequests({ session, projectId, ...shown }: Shown & { session: WorkersSession; projectId: string }) {
  const { t } = useI18n();
  const { value, failure, reads } = useWorkers(session, projectId, useRef<ObserveWorkers | null>(null), useRef<string | null>(null));
  if (reads === 0) return <ViewLoading shape="table" />;
  if (value === null || failure?.read === "access") return <ViewEmpty title={t("workers.denied")} description={t("workers.deniedHint")} />;
  return <RequestHistory session={session} projectId={projectId} workers={value ?? []} reads={reads} {...shown} />;
}

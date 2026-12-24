"use client";

import { type ReactNode, useId } from "react";

import { BackupsSection } from "@/features/backups/backups-section";
import { UserSchedulesSection } from "@/features/backups/user-schedules-section";
import { offered } from "@/features/configuration/configuration-model";
import { refreshFailureHidesProjects } from "@/features/dashboard/use-dashboard";
import { SystemView } from "@/features/system/system-view";
import type { TestQueueView } from "@/features/verification/test-activity";
import { TestQueueDialog } from "@/features/verification/test-queue-dialog";
import { useI18n } from "@/i18n/provider";
import { REFRESH_FAILURE_TEXT } from "./refresh-failure";
import type { ViewProps } from "./view-props";

export function SystemPage({ installation, workspace, actions }: ViewProps) {
  const { t } = useI18n();
  const { access, data, observedAt, refreshFailure, mcpDiagnostics, refreshMcpDiagnostics, refreshSystem } = workspace;
  // What was read stays on the page, and only a failure that may have left it behind is told.
  const readsProjects = offered(access.any("project:read"));
  const failed = refreshFailure !== null && (data.capacity === null || !refreshFailureHidesProjects(refreshFailure));
  return (
    <SystemView
      session={actions.systemSession}
      // Whoever reads a project sees the counts, without the holders of other projects.
      capacity={readsProjects || offered(access.installation("capacity:read")) ? {
        value: data.capacity, failure: failed ? t(REFRESH_FAILURE_TEXT[refreshFailure]) : null, receivedAt: observedAt,
        refresh: () => refreshSystem("capacity.set", null), writable: offered(access.installation("capacity:write")),
      } : null}
      diagnostics={offered(access.installation("diagnostics:read")) ? { read: mcpDiagnostics, refresh: refreshMcpDiagnostics } : null}
      backups={<>
        {/* The counts need a project the session reads; the limit is a setting of the installation. */}
        {(readsProjects || offered(access.installation("settings:write"))) && <Part title={t("tests.queueTitle")} description={t("tests.queueDescription")}>
          {offered(access.installation("settings:write")) ? <TestQueueDialog queue={data.testQueue} session={actions.testRunSession} /> : <QueueUsage queue={data.testQueue} />}
        </Part>}
        {installation?.token.startsWith("wsi_") && <Part title={t("backups.title")} description={t("backups.description")}><BackupsSection token={installation.token} /></Part>}
        {/* It has a credential and a storage of its own and restores only what it saved itself. */}
        {installation && <Part title={t("userBackups.title")} description={t("userBackups.description")}><UserSchedulesSection key={installation.userBackupsSession} token="" restore={!workspace.loading} /></Part>}
      </>}
    />
  );
}

/** The queue for a session that may not change its limit. */
function QueueUsage({ queue: { status, failure } }: { queue: TestQueueView }) {
  const { t } = useI18n();
  return (
    <p className="text-sm" data-test-queue-usage>
      {status ? t("tests.queueUsageAvailable", { running: status.running, queued: status.queued, available: status.available }) : t(failure ? "tests.queueUnknown" : "viewState.loading")}
      {status && !status.admissionAvailable && ` ${t("tests.queueBlocked")}`}
    </p>
  );
}

function Part({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid min-w-0 gap-3">
      <div>
        <h2 id={id} className="font-semibold">{title}</h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

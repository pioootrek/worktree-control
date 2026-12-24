"use client";

import { AlertTriangle, LoaderCircle, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { useChangeRevision } from "@/features/events/live-changes";
import { McpSessionsPanel } from "@/features/mcp/mcp-sessions-panel";
import { classifyReadFailure, READ_FAILURE_KEYS, type ReadFailure } from "@/features/projects/project-management-model";
import { describeSession, type ProjectReadCredential, type SessionDescription } from "@/features/projects/project-reads-client";
import { CapacityForm } from "@/features/runtime/capacity-dialog";
import { useSystemSession, type SystemSession } from "@/features/system/system-session";
import { useSystemRead } from "@/features/system/use-system-read";
import { useI18n } from "@/i18n/provider";
import type { InstallationPermission } from "@/shared/contracts/operations";

const DIAGNOSTICS_POLL_MS = 10_000;

/**
 * The account-mode System tab (D3-8a): the server limit and the MCP sessions of the installation. What it reads and
 * offers follows the account's own description (`session.describe`), read when the tab opens and on request. The limit
 * is `capacity.detail_read` with `capacity:read`, otherwise the counts any project reader may see (`capacity.read`),
 * and is saved only with `capacity:write`. Diagnostics need `diagnostics:read`. The controller decides every request.
 */
export function AccountSystem({ credential, coordination, onSessionLost }: { credential: ProjectReadCredential; coordination: TabCoordination; onSessionLost: () => void }) {
  const { t } = useI18n();
  const [description, setDescription] = useState<SessionDescription | null>(null);
  const [failure, setFailure] = useState<ReadFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [saves, setSaves] = useState(0);
  const system = useSystemSession({ credential, tab: coordination, notify: setNotice, onChanged: () => setSaves(count => count + 1), onSessionLost });
  const session = useMemo<SystemSession | null>(() => system && {
    ...system, write: (operation, input, success) => { setNotice(null); return system.write(operation, input, success); },
  }, [system]);

  useEffect(() => {
    const controller = new AbortController();
    describeSession(credential, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setDescription(value);
      setFailure(null);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      const kind = classifyReadFailure(cause);
      if (kind === "session") onSessionLost();
      else setFailure(kind);
    });
    return () => controller.abort();
  }, [attempt, credential, onSessionLost]);

  const may = useCallback((permission: InstallationPermission) => description !== null
    && (description.fullAuthority || description.installationPermissions.includes(permission)), [description]);
  const readsProject = description !== null && (description.projectsTruncated || description.projects.some(project => project.permissions.includes("project:read")));

  return (
    <div className="grid min-w-0 gap-5" data-account-system>
      {!description && !failure && (
        <p role="status" className="text-sm text-muted-foreground"><LoaderCircle className="mr-2 inline size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t("accountSystem.loading")}</p>
      )}
      {failure && (
        <Alert variant="destructive" role="alert"><AlertTriangle aria-hidden /><AlertDescription className="space-y-2">
          <p>{t(READ_FAILURE_KEYS[failure])}</p>
          <Button variant="outline" size="sm" onClick={() => setAttempt(count => count + 1)}>{t("account.retry")}</Button>
        </AlertDescription></Alert>
      )}
      {description && (
        <>
          <section aria-labelledby="account-capacity" className="grid min-w-0 gap-4 rounded-xl border border-border bg-card/30 p-4 sm:p-5" data-account-capacity>
            {may("capacity:read") || readsProject
              ? <Capacity session={session} operation={may("capacity:read") ? "capacity.detail_read" : "capacity.read"} writable={may("capacity:write")} revision={saves} />
              : <><h2 id="account-capacity" className="text-lg font-semibold">{t("capacity.title")}</h2><p className="text-sm text-muted-foreground">{t("accountSystem.capacityDenied")}</p></>}
            {notice && <p role="status" className="text-sm" data-system-notice>{notice}</p>}
          </section>
          {may("diagnostics:read")
            ? <Diagnostics session={session} />
            : <p className="text-sm text-muted-foreground" data-diagnostics-denied>{t("accountSystem.diagnosticsDenied")}</p>}
        </>
      )}
    </div>
  );
}

function Capacity({ session, operation, writable, revision }: { session: SystemSession | null; operation: "capacity.read" | "capacity.detail_read"; writable: boolean; revision: number }) {
  const { t } = useI18n();
  const changes = useChangeRevision(["controller", "runtime"]);
  const read = useSystemRead(session, operation, {}, { revision: `${revision}:${changes}` });
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0"><h2 id="account-capacity" className="text-lg font-semibold">{t("capacity.title")}</h2><p className="text-sm text-muted-foreground">{t("capacity.description")}</p></div>
        <Button variant="outline" size="sm" onClick={read.refresh} disabled={read.loading} data-capacity-refresh>
          {read.loading ? <LoaderCircle aria-hidden className="size-4 animate-spin motion-reduce:animate-none" /> : <RefreshCw aria-hidden className="size-4" />}{t("accountSystem.refresh")}
        </Button>
      </div>
      {!read.value && !read.failure && <p role="status" className="text-sm text-muted-foreground">{t("accountSystem.loading")}</p>}
      {read.failure && (
        <Alert variant={read.value ? "warning" : "destructive"} role="alert" data-system-read-failure>
          <AlertTriangle aria-hidden /><AlertDescription>{read.failure}{read.value ? ` ${t("accountSystem.stale")}` : ""}</AlertDescription>
        </Alert>
      )}
      {read.value && <CapacityForm status={read.value} session={session} writable={writable} />}
    </>
  );
}

function Diagnostics({ session }: { session: SystemSession | null }) {
  const { t } = useI18n();
  const revision = useChangeRevision(["controller"]);
  const read = useSystemRead(session, "diagnostics.mcp", {}, { revision, polls: () => true, every: DIAGNOSTICS_POLL_MS });
  const body = read.value;
  return (
    <section className="grid min-w-0 gap-4 rounded-xl border border-border bg-card/30 p-4 sm:p-5" aria-label={t("mcpSessions.title")} data-account-diagnostics>
      {body && (
        <dl className="grid min-w-0 gap-x-4 gap-y-2 sm:grid-cols-3">
          {[
            [t("accountSystem.mcpPhase"), t(`accountSystem.mcpPhase.${body.server.phase}`)],
            [t("accountSystem.mcpEndpoint"), body.server.endpoint ?? "—"],
            [t("accountSystem.listen"), body.listen],
          ].map(([label, value]) => <div key={label} className="min-w-0"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="min-w-0 break-all font-mono text-sm">{value}</dd></div>)}
        </dl>
      )}
      {read.exhausted && <p role="status" className="text-sm text-muted-foreground" data-system-poll-stopped>{t("accountSystem.pollStopped")}</p>}
      <McpSessionsPanel refresh={read.refresh}
        read={{ body, receivedAt: read.receivedAt, loading: read.loading, error: read.failure === null ? null : read.kind === "access" ? "forbidden" : "failed" }} />
    </section>
  );
}

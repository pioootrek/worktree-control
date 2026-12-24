"use client";

import type { ReactNode } from "react";

import { Verdict } from "@/components/verdict";
import { ViewFailed, ViewLoading, ViewStale } from "@/components/view-state";
import { McpServerFacts } from "@/features/mcp/mcp-server-facts";
import { McpSessionsPanel } from "@/features/mcp/mcp-sessions-panel";
import type { McpDiagnosticsRead } from "@/features/mcp/session-summary";
import { CapacityForm } from "@/features/runtime/capacity-dialog";
import { bytes } from "@/features/storage/resource-summary";
import { useI18n } from "@/i18n/provider";
import { Disclosure } from "./disclosure";
import type { SystemSession } from "./system-session";
import { mcpPlaces, systemState, type CapacityReading } from "./system-state";

export interface SystemCapacity extends CapacityReading {
  /** When `value` was read, by this browser's clock. */
  receivedAt: number;
  refresh: () => void;
  /** `capacity:write`; without it the limit is only shown. */
  writable: boolean;
}

export interface SystemDiagnostics {
  read: McpDiagnosticsRead;
  refresh: () => void;
  /** The automatic refreshing gave up; only `refresh` reads again. */
  pollStopped?: boolean;
}

/**
 * The state of this controller: its server limit, its MCP server and its backups. It reads nothing itself. `capacity`
 * and `diagnostics` are null when the session may not read them, and the view says so in one line.
 */
export function SystemView({ session, capacity, diagnostics, backups }: {
  session: SystemSession | null;
  capacity: SystemCapacity | null;
  diagnostics: SystemDiagnostics | null;
  backups?: ReactNode;
}) {
  const { t, locale } = useI18n();
  const state = systemState(capacity, diagnostics?.read ?? null);
  const limit = capacity?.value;
  const body = diagnostics?.read.body;
  const places = mcpPlaces(body ?? null);
  const controller = body?.mcp?.controllerProcess;
  const figures = [
    ...(limit ? [{ label: t("systemView.servers"), value: limit.enabled ? `${limit.used} / ${limit.limit}` : String(limit.used) }] : []),
    ...(places ? [{ label: t("systemView.mcpPlaces"), value: `${places.used} / ${places.limit}` }] : []),
    ...(controller ? [{
      label: t("systemView.controllerMemory"), value: bytes(controller.rssBytes),
      hint: controller.cpuPercent === null ? undefined : `CPU ${controller.cpuPercent.toLocaleString(locale, { maximumFractionDigits: 1 })}%`,
    }] : []),
  ];

  return (
    <div className="grid min-w-0 gap-8" data-system-view>
      <Verdict tone={state.tone} text={state.sentences.map(({ key, values }) => t(key, values)).join(" ")} figures={figures} />

      <section aria-label={t("capacity.title")} className="grid min-w-0 gap-4" data-system-capacity>
        <div>
          <h2 className="font-semibold">{t("capacity.title")}</h2>
          <p className="text-sm text-muted-foreground">{t(capacity ? "capacity.description" : "accountSystem.capacityDenied")}</p>
        </div>
        {capacity?.failure && (limit
          ? <div className="grid gap-1"><ViewStale at={capacity.receivedAt} onRefresh={capacity.refresh} /><p className="text-xs text-muted-foreground">{capacity.failure}</p></div>
          : <ViewFailed title={t("systemView.capacityUnread")} detail={capacity.failure} onRetry={capacity.refresh} />)}
        {capacity && !limit && !capacity.failure && <ViewLoading shape="figures" />}
        {capacity && limit && <div className="max-w-xl"><CapacityForm status={limit} session={session} writable={capacity.writable} /></div>}
      </section>

      {diagnostics ? (
        <div className="grid min-w-0 gap-4" data-system-mcp>
          <McpSessionsPanel read={diagnostics.read} refresh={diagnostics.refresh} />
          {diagnostics.pollStopped && <p role="status" className="text-sm text-muted-foreground" data-system-poll-stopped>{t("accountSystem.pollStopped")}</p>}
          {body && <Disclosure className="border-b" title={t("accountSystem.mcpPhase")} value={t(`accountSystem.mcpPhase.${body.server.phase}`)}><McpServerFacts server={body.server} listen={body.listen} /></Disclosure>}
        </div>
      ) : (
        <section aria-label={t("mcpSessions.title")} data-system-mcp>
          <h2 className="font-semibold">{t("mcpSessions.title")}</h2>
          <p className="text-sm text-muted-foreground">{t("accountSystem.diagnosticsDenied")}</p>
        </section>
      )}

      {backups}
    </div>
  );
}

"use client";

import dynamic from "next/dynamic";
import type { ComponentType } from "react";

import { ViewFailed, ViewLoading } from "@/components/view-state";
import { useI18n } from "@/i18n/provider";

/**
 * Views and sections most sessions never open: their code loads with the first look at them. `import()` stands in each
 * `dynamic()` call, because the build reads it there.
 */

/** After an update the controller no longer serves the files of the page that is still open. */
function PartUnavailable() {
  const { t } = useI18n();
  return <ViewFailed title={t("shell.partUnavailable")} detail={t("shell.partUnavailableHint")} onRetry={() => window.location.reload()} />;
}
const orUnavailable = <Props,>(part: Promise<ComponentType<Props>>): Promise<ComponentType<Props>> => part.catch(() => PartUnavailable);

const TableLoading = () => <ViewLoading shape="table" />;
const TextLoading = () => <ViewLoading shape="text" />;
const FiguresLoading = () => <ViewLoading shape="figures" />;

export const VaultView = dynamic(() => orUnavailable(import("@/features/dev-vault/vault-view").then(part => part.VaultView)), { ssr: false, loading: TableLoading });
export const ExportsView = dynamic(() => orUnavailable(import("@/features/exports/exports-view").then(part => part.ExportsView)), { ssr: false, loading: TableLoading });
export const TelemetryDashboard = dynamic(() => orUnavailable(import("@/features/telemetry/telemetry-dashboard").then(part => part.TelemetryDashboard)), { ssr: false, loading: FiguresLoading });
export const BackupsView = dynamic(() => orUnavailable(import("@/features/backups/backups-view").then(part => part.BackupsView)), { ssr: false, loading: FiguresLoading });
/** Only for a session whose backups were open, so its code is there although the controller stops; it shows nothing. */
export const RestoreWatch = dynamic(() => import("@/features/backups/backups-view").then(part => part.RestoreWatch, () => () => null), { ssr: false });
export const WorkersView = dynamic(() => orUnavailable(import("@/features/workers/workers-view").then(part => part.WorkersView)), { ssr: false, loading: TableLoading });
export const RemoteHistory = dynamic(() => orUnavailable(import("@/features/workers/remote-history").then(part => part.RemoteHistory)), { ssr: false, loading: TableLoading });
export const AccountAdministration = dynamic(() => orUnavailable(import("@/features/account-admin/account-administration").then(part => part.AccountAdministration)), { ssr: false, loading: TableLoading });
export const ProjectRolesView = dynamic(() => orUnavailable(import("@/features/account-admin/project-roles").then(part => part.ProjectRolesView)), { ssr: false, loading: TableLoading });
export const AccountSecurity = dynamic(() => orUnavailable(import("@/features/account/account-security").then(part => part.AccountSecurity)), { ssr: false, loading: TextLoading });

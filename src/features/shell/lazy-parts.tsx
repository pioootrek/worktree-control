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

export const DevVaultDashboard = dynamic(() => orUnavailable(import("@/features/dev-vault/dev-vault-dashboard").then(part => part.DevVaultDashboard)), { ssr: false, loading: TextLoading });
export const TelemetryDashboard = dynamic(() => orUnavailable(import("@/features/telemetry/telemetry-dashboard").then(part => part.TelemetryDashboard)), { ssr: false, loading: FiguresLoading });
export const BackupsSection = dynamic(() => orUnavailable(import("@/features/backups/backups-section").then(part => part.BackupsSection)), { ssr: false, loading: TableLoading });
export const UserSchedulesSection = dynamic(() => orUnavailable(import("@/features/backups/user-schedules-section").then(part => part.UserSchedulesSection)), { ssr: false, loading: TextLoading });
export const AccountAdministration = dynamic(() => orUnavailable(import("@/features/account-admin/account-administration").then(part => part.AccountAdministration)), { ssr: false, loading: TableLoading });
export const ProjectRolesView = dynamic(() => orUnavailable(import("@/features/account-admin/project-roles").then(part => part.ProjectRolesView)), { ssr: false, loading: TableLoading });
export const AccountSecurity = dynamic(() => orUnavailable(import("@/features/account/account-security").then(part => part.AccountSecurity)), { ssr: false, loading: TextLoading });
/** Opened by a button, so nothing stands in its place meanwhile. */
export const UserSchedulesDialog = dynamic(() => orUnavailable(import("@/features/backups/user-schedules-dialog").then(part => part.UserSchedulesDialog)), { ssr: false });

"use client";

import { InstallationAccountsSection } from "@/features/account-admin/installation-accounts-section";
import { OPEN_ACCESS } from "@/features/dashboard/installation-session";
import type { ViewProps } from "./view-props";

export function AccountsPage({ installation }: ViewProps) {
  return installation && <InstallationAccountsSection token={installation.token} openAccess={OPEN_ACCESS} split />;
}

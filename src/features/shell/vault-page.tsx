"use client";

import { useId } from "react";

import { ViewEmpty } from "@/components/view-state";
import { offered } from "@/features/configuration/configuration-model";
import { RegistrationIdForm } from "@/features/projects/registration-id-form";
import { useI18n } from "@/i18n/provider";
import { VaultView } from "./lazy-parts";
import type { ViewProps } from "./view-props";

export function VaultPage({ session, all, selected, workspace: { access, data, knowledge, notify, registryViews } }: ViewProps) {
  const { t } = useI18n();
  const id = useId();
  if (!knowledge) return null;
  const { credential, coordination, onSessionLost } = knowledge;
  const registrationId = selected?.project.id;
  const view = registrationId === undefined ? undefined : registryViews.get(registrationId);
  const may = registrationId === undefined ? null
    : { read: access.project(registrationId, "secrets:read"), write: access.project(registrationId, "secrets:write"), audit: access.project(registrationId, "roles:manage") };
  const registration = registrationId !== undefined && may !== null && (offered(may.read) || offered(may.write) || offered(may.audit))
    ? { id: registrationId, mappingVersion: view?.mappingVersion ?? null, archived: view?.archived ?? false, access: may } : null;
  const recovery = offered(access.installation("vault:recover")) ? { onReauthenticate: access.accountId !== null ? () => session.end("signOut") : null } : null;
  // A role with values alone lists no project, so a session with roles may name a registration it does not see.
  const byId = registration === null && access.limited && (offered(access.any("secrets:read")) || offered(access.any("secrets:write")));
  const listed = data.projects.length > 0;

  return (
    <VaultView key={registrationId ?? "none"} credential={credential} coordination={coordination} onSessionLost={onSessionLost} notify={notify} registration={registration} recovery={recovery}>
      {listed ? <ViewEmpty title={t(all ? "shell.chooseProject" : "vault.denied")} description={t(all ? "vault.chooseHint" : "vault.deniedHint")} />
        : !byId && <ViewEmpty title={t("shell.noProjects")} />}
      {byId && (
        <section aria-labelledby={`${id}-heading`} className="grid min-w-0 gap-3" data-vault-by-id>
          <h2 id={`${id}-heading`} className="text-base font-semibold">{t("vault.byId.title")}</h2>
          <p className="max-w-prose text-sm text-muted-foreground">{t("vault.byId.hint")}</p>
          <RegistrationIdForm id={id} openLabel={t("vault.byId.open")}>
            {target => (
              <VaultView credential={credential} coordination={coordination} onSessionLost={onSessionLost} notify={notify} recovery={null}
                registration={{ id: target, mappingVersion: null, archived: false, access: { read: access.any("secrets:read") === "denied" ? "denied" : "unknown", write: access.any("secrets:write") === "denied" ? "denied" : "unknown", audit: "denied" } }} />
            )}
          </RegistrationIdForm>
        </section>
      )}
    </VaultView>
  );
}

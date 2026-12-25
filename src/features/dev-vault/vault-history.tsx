"use client";

import { FilePlus2, KeyRound, Pencil, ScrollText } from "lucide-react";

import { ViewEmpty, ViewFailed, ViewLoading, ViewStale } from "@/components/view-state";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import type { VaultAuditEventDto, VaultEntryDto } from "@/shared/contracts/vault-results";
import type { VaultSession } from "./use-vault-session";
import { useVaultList } from "./use-vault-list";
import { LIMITS } from "./vault-model";

/** An event from before the role-based operations has an operation without the prefix; its other operations no longer exist. */
const OPERATIONS: Readonly<Record<string, { key: TranslationKey; icon: typeof Pencil }>> = {
  import: { key: "vault.history.import", icon: FilePlus2 },
  update: { key: "vault.history.update", icon: Pencil },
  "vault.import": { key: "vault.history.import", icon: FilePlus2 },
  "vault.update": { key: "vault.history.update", icon: Pencil },
  "vault.recover_key": { key: "vault.history.recover", icon: KeyRound },
};

/** Who changed the Vault of one registration, newest first. Reads are not recorded, and the view says so. */
export function VaultHistory({ session, registrationId, entries, revision }: {
  session: VaultSession;
  registrationId: string;
  /** Gives the names of entries, where the session may list them. */
  entries: readonly VaultEntryDto[];
  revision: unknown;
}) {
  const { t, locale } = useI18n();
  const { value, failure, receivedAt, refresh } = useVaultList(session, "vault.audit", registrationId, true, revision);
  const actor = ({ actor: who }: VaultAuditEventDto) => (who.kind === "account" ? who.accountId : t(`vault.history.${who.kind}`));
  if (!value) return failure ? <ViewFailed title={t("vault.history.failed")} detail={failure.message} onRetry={refresh} /> : <ViewLoading shape="table" />;
  return (
    <div className="grid min-w-0 gap-3" data-vault-history>
      {failure && <ViewStale at={receivedAt} onRefresh={refresh} />}
      <p className="max-w-prose text-sm text-muted-foreground">{t("vault.history.note", LIMITS)}</p>
      {value.events.length === 0 ? <ViewEmpty title={t("vault.history.none")} /> : (
        <ol className="min-w-0 divide-y rounded-lg border text-sm" aria-label={t("vault.history.title")}>
          {value.events.map((event, index) => {
            const known = Object.hasOwn(OPERATIONS, event.operation) ? OPERATIONS[event.operation]! : null;
            const Icon = known?.icon ?? ScrollText;
            const entry = entries.find(({ entryId }) => entryId === event.entryId)?.name;
            return (
              <li key={index} className="grid min-w-0 gap-x-4 gap-y-0.5 px-3 py-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_12rem] sm:items-center">
                <span className="flex min-w-0 items-center gap-2">
                  <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 break-words">{known ? t(known.key) : t("vault.history.former", { operation: event.operation })}{event.entryId !== null && <>: <span className={entry ? "font-medium" : "font-mono text-xs break-all"}>{entry ?? event.entryId}</span></>}</span>
                </span>
                <span className="min-w-0 text-xs break-all text-muted-foreground max-sm:pl-6">{actor(event)}</span>
                <time dateTime={event.at} className="text-xs text-muted-foreground tabular-nums max-sm:pl-6 sm:text-right">{new Date(event.at).toLocaleString(locale)}</time>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

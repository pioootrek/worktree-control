"use client";

import { KeyRound, LogOut } from "lucide-react";
import { useRef, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Value } from "@/components/value";
import { Busy, FailureNotice } from "@/features/configuration/section-parts";
import { useLeave } from "@/features/navigation/unsaved-changes";
import { Disclosure, Figures } from "@/features/system/disclosure";
import { useI18n } from "@/i18n/provider";
import type { VaultResult } from "@/shared/contracts/vault-results";
import { nextAttempt, VaultFailure, type VaultSession } from "./use-vault-session";

/** Moves the Vaults of the whole installation from a replaced key to the current one. Repeating it is safe. */
export function KeyRecovery({ session, needed, onReauthenticate, onRecovered }: {
  session: VaultSession;
  /** The Vault on screen does not open with the current key. */
  needed: boolean;
  /** Null for a session that has no login to renew. */
  onReauthenticate: (() => void) | null;
  onRecovered: () => void;
}) {
  const { t } = useI18n();
  const leave = useLeave();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<VaultFailure | null>(null);
  const [result, setResult] = useState<VaultResult<"vault.recover_key"> | null>(null);
  /** Stays open once it was needed: the answer is shown after the Vault opens again. */
  const [open, setOpen] = useState(needed);
  if (needed && !open) setOpen(true);
  /** Kept until an attempt succeeds: a repeated press after an unclear answer is the same request. */
  const attempt = useRef<string | null>(null);
  const recover = async () => {
    setPending(true);
    setFailure(null);
    setResult(null);
    attempt.current ??= nextAttempt();
    try {
      setResult(await session.write("vault.recover_key", {}, attempt.current));
      attempt.current = null;
      onRecovered();
    } catch (cause) {
      if (!(cause instanceof VaultFailure)) throw cause;
      setFailure(cause);
    } finally {
      setPending(false);
    }
  };
  const loginStale = failure?.write === "freshLogin" && onReauthenticate !== null;
  return (
    <Disclosure key={String(open)} defaultOpen={open} title={t("vault.recovery.title")} data-vault-recovery className="border-b">
      <p className="max-w-prose text-sm text-muted-foreground">{t("vault.recovery.explain")}</p>
      <ol className="grid min-w-0 max-w-prose list-decimal grid-cols-1 gap-3 pl-5 text-sm">
        <li>{t("vault.recovery.newKey")}<Value kind="id" hideLabel label={t("vault.variable")} value="WORKTREE_CONTROL_DEV_VAULT_KEY_FILE" className="mt-1" /></li>
        <li>{t("vault.recovery.oldKey")}<Value kind="id" hideLabel label={t("vault.variable")} value="WORKTREE_CONTROL_DEV_VAULT_RECOVERY_KEY_FILE" className="mt-1" /></li>
        <li>{t("vault.recovery.restart")}</li>
      </ol>
      <p className="max-w-prose text-sm text-muted-foreground">{t("vault.recovery.lost")}</p>
      {loginStale ? (
        <Alert variant="destructive"><KeyRound aria-hidden /><AlertDescription className="grid justify-items-start gap-2">
          <span>{t("accountAdmin.error.loginStale")}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => leave(onReauthenticate)}><LogOut aria-hidden />{t("accountAdmin.reauthenticate")}</Button>
        </AlertDescription></Alert>
      ) : <FailureNotice message={failure?.message ?? null} />}
      <Button type="button" variant="outline" className="w-fit" disabled={pending} onClick={() => void recover()} data-vault-recover>
        {pending ? <Busy /> : <KeyRound aria-hidden />}{t("vault.recovery.run")}
      </Button>
      {result && (
        <div role="status" className="grid gap-2" data-vault-recovered>
          <p className="text-sm font-medium">{t(result.unreadable > 0 ? "vault.recovery.partly" : result.recovered > 0 ? "vault.recovery.done" : "vault.recovery.nothing")}</p>
          <Figures items={[
            { label: t("vault.recovery.recovered"), value: result.recovered }, { label: t("vault.recovery.current"), value: result.current },
            { label: t("vault.recovery.unreadable"), value: result.unreadable },
          ]} />
        </div>
      )}
    </Disclosure>
  );
}

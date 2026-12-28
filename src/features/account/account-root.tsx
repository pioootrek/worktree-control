"use client";

import { useCallback, useEffect, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { Dashboard } from "@/features/dashboard/dashboard";
import { removeAccountSelection } from "@/features/dashboard/project-selection";
import { forgetAddressedProject } from "@/features/shell/use-view-address";
import { AlertTriangle, LoaderCircle } from "lucide-react";
import { START_RETRY_MS } from "@/lib/retry";
import { AccountApiError, authStatus } from "./account-client";
import { AccountWorkspace } from "./account-workspace";
import { LoginForm } from "./login-form";
import { useRetiredLink } from "./retired-link";
import type { SessionLostNotice } from "./session-lost-notice";
import { signInModeOf, type SignInMode } from "./sign-in-mode";
import { useAccountSession } from "./use-account-session";

/**
 * Mode switch for the static export. The public `GET /api/auth/status`
 * decides which surface the controller offers: closed account mode renders
 * the account flow, open/token modes render the dashboard of the installation.
 * Only a definitive, well-formed 200 answer selects a surface. Account mode
 * with an unavailable provider, the retired pairing mode, a mode that is not
 * known and a controller that does not answer each render a retriable state that
 * says which it is, instead of a misleading token form; that state asks again by
 * itself every few seconds, so the page opens once the controller can answer.
 */
type ProbeOutcome = SignInMode | "error";

/** What the page says for each outcome that opens no surface. */
const PROBE_FAILURES = {
  unavailable: { title: "account.loginUnavailable", help: "account.loginUnavailableHelp" },
  retired: { title: "account.modeRetired", help: "account.modeRetiredHelp" },
  unrecognized: { title: "account.modeUnrecognized", help: "account.modeUnrecognizedHelp" },
  error: { title: "account.modeProbeFailed", help: "account.modeProbeFailedHelp" },
} as const satisfies Record<Exclude<ProbeOutcome, "installation" | "account">, { title: TranslationKey; help: TranslationKey }>;

/**
 * A controller that runs in no mode it supports says so with this one refusal. Every other failure, another 503
 * included, says nothing about the mode.
 */
function outcomeOfFailure(cause: unknown): ProbeOutcome {
  return cause instanceof AccountApiError && cause.status === 503 && cause.code === "auth_mode_unavailable" ? "unrecognized" : "error";
}

export function AccountRoot() {
  const { t } = useI18n();
  const [mode, setMode] = useState<"loading" | ProbeOutcome>("loading");
  const [attempt, setAttempt] = useState(0);
  const link = useRetiredLink();

  useEffect(() => {
    const abort = new AbortController();
    let timer: number | undefined;
    const settle = (outcome: ProbeOutcome) => {
      setMode(outcome);
      // The failure stays on screen while the next probe runs.
      if (outcome !== "installation" && outcome !== "account") timer = window.setTimeout(() => setAttempt(current => current + 1), START_RETRY_MS);
    };
    authStatus(abort.signal)
      .then(status => { if (!abort.signal.aborted) settle(signInModeOf(status)); })
      .catch((cause: unknown) => { if (!abort.signal.aborted) settle(outcomeOfFailure(cause)); });
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [attempt]);

  if (mode === "loading") {
    return <p role="status" className="grid min-h-dvh place-items-center text-muted-foreground">
      <span><LoaderCircle className="mr-2 inline size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t("dashboard.connecting")}</span>
    </p>;
  }
  if (mode === "installation") return <Dashboard {...link} />;
  if (mode === "account") return <AccountApp {...link} />;
  const { title, help } = PROBE_FAILURES[mode];
  return <RetriableFailure title={t(title)} help={t(help)} retry={t("account.retry")} onRetry={() => { setMode("loading"); setAttempt(current => current + 1); }} />;
}

function RetriableFailure({ title, help, retry, onRetry }: { title: string; help: string; retry: string; onRetry: () => void }) {
  return (
    <main className="grid min-h-dvh place-items-center px-4">
      <Alert variant="destructive" className="max-w-md">
        <AlertTriangle aria-hidden />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>{help}</AlertDescription>
        <Button variant="outline" className="mt-3" onClick={onRetry}>{retry}</Button>
      </Alert>
    </main>
  );
}

function AccountApp({ retiredLink, forgetRetiredLink }: ReturnType<typeof useRetiredLink>) {
  const { state, established, lost, end, returnToAccount, retry } = useAccountSession();
  const { t } = useI18n();
  const [notice, setNotice] = useState<string | null>(null);

  // A session lost without an explicit reason defaults to an honest session-lost notice.
  // A late answer from an earlier session generation is ignored, so it can neither end nor relabel the current one.
  const activeGeneration = state.phase === "authenticated" ? state.generation : null;
  const sessionLost = useCallback((noticeKey?: SessionLostNotice) => {
    if (activeGeneration === null || !lost(activeGeneration)) return;
    forgetAddressedProject();
    setNotice(noticeKey ?? "account.sessionLost");
  }, [activeGeneration, lost]);
  // The project chosen last does not wait here for the next account. An address opened without a session is a link and keeps what it names.
  useEffect(removeAccountSelection, []);
  const { phase } = state;
  useEffect(() => { if (phase === "signingOut") forgetAddressedProject(); }, [phase]);
  // A session makes the notice about the link pointless, now and at its end.
  useEffect(() => { if (retiredLink && phase === "authenticated") forgetRetiredLink(); }, [forgetRetiredLink, phase, retiredLink]);
  const authenticated = async () => {
    setNotice(null);
    await established();
  };
  const signOut = useCallback(() => {
    setNotice(null);
    void end();
  }, [end]);

  if (state.phase === "loading" || state.phase === "signingOut") {
    return <p role="status" className="grid min-h-dvh place-items-center text-muted-foreground">
      <span><LoaderCircle className="mr-2 inline size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t(state.phase === "signingOut" ? "account.signingOut" : "dashboard.connecting")}</span>
    </p>;
  }
  if (state.phase === "unavailable") {
    return <RetriableFailure title={t("account.sessionCheckFailed")} help={t("account.sessionCheckFailedHelp")} retry={t("account.retry")} onRetry={retry} />;
  }
  if (state.phase === "signOutUnconfirmed") {
    return (
      <main className="grid min-h-dvh place-items-center px-4">
        <Alert variant="destructive" className="max-w-md">
          <AlertTriangle aria-hidden />
          <AlertTitle>{t("account.signOutUnconfirmed")}</AlertTitle>
          <AlertDescription>{t("account.signOutUnconfirmedHelp")}</AlertDescription>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => void end()}>{t("account.retrySignOut")}</Button>
            <Button variant="ghost" onClick={returnToAccount}>{t("account.returnToAccount")}</Button>
          </div>
        </Alert>
      </main>
    );
  }
  if (state.phase === "anonymous") return <LoginForm notice={notice ?? (retiredLink ? "account.retiredLink" : null)} onAuthenticated={authenticated} />;
  return (
    <AccountWorkspace
      key={state.generation}
      generation={state.generation}
      session={state.session}
      coordination={state.coordination}
      onSignOut={signOut}
      onSessionLost={sessionLost}
    />
  );
}

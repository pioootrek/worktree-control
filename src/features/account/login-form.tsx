"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import { AlertTriangle, CheckCircle2, Info, KeyRound, LoaderCircle } from "lucide-react";
import { AccountApiError, passkeyOptions, passkeyVerify, signIn, totpVerify } from "./account-client";
import type { SessionLostNotice } from "./session-lost-notice";
import { serializeAssertion, toCredentialRequestOptions, webAuthnAvailable } from "./webauthn";

type Step = { kind: "password" } | { kind: "totp" };
type NoticeTone = "success" | "caution" | "neutral";

/**
 * Only a confirmed effect is a success. A self-disable or a recovery of one's
 * own password whose outcome is unknown asks the user to check before
 * retrying, and a plain session loss is information. Every notice key must
 * choose a tone here.
 */
const NOTICE_TONES = {
  "account.totpEnrolled": "success",
  "account.passkeyEnrolled": "success",
  "accountAdmin.selfDisabled": "success",
  "accountAdmin.selfDisableUncertain": "caution",
  "accountAdmin.provider.selfRecovered": "success",
  "accountAdmin.provider.selfRecoverUncertain": "caution",
  "account.sessionLost": "neutral",
  "account.retiredLink": "neutral",
} as const satisfies Record<SessionLostNotice | "account.retiredLink", NoticeTone>;

const focusNode = (node: HTMLElement | null) => { node?.focus(); };

const NOTICE_ID = "account-sign-in-notice";
const noticeTone = (key: string): NoticeTone => Object.hasOwn(NOTICE_TONES, key) ? NOTICE_TONES[key as keyof typeof NOTICE_TONES] : "neutral";
const NOTICE_PRESENTATION = {
  success: { variant: "success", Icon: CheckCircle2 },
  caution: { variant: "warning", Icon: AlertTriangle },
  neutral: { variant: "default", Icon: Info },
} as const;

/**
 * The closed sign-in surface: email/password, the TOTP challenge that a
 * password sign-in can return, and passkey login when the browser API and the
 * provider both offer it. No signup, reset, redirect or social flow exists;
 * enrollment stays with the protected CLI and the account security panel.
 */
export function LoginForm({ onAuthenticated, notice }: { onAuthenticated: () => void | Promise<void>; notice?: string | null }) {
  const { t } = useI18n();
  const [step, setStep] = useState<Step>({ kind: "password" });
  const [email, setEmail] = useState("");
  /**
   * The password input is uncontrolled: React mirrors a controlled input's value into its `value` attribute, which would
   * put the typed password in the serialized page. The state follows its input, and both are emptied together.
   */
  const passwordInput = useRef<HTMLInputElement>(null);
  const [password, setPassword] = useState("");
  /**
   * The callback ref of the password input. It follows the attached node and, as React detaches that node (a sign-in by
   * passkey or the TOTP step replacing the form, the form leaving), empties the node's live value in that same commit:
   * React never resets an uncontrolled value, and a script holding the detached node could read it. Stable, so an
   * ordinary render never detaches the node and the text being typed stays where it is.
   */
  const passwordNode = useCallback((node: HTMLInputElement | null) => {
    passwordInput.current = node;
    if (!node) return undefined;
    return () => {
      node.value = "";
      if (passwordInput.current === node) passwordInput.current = null;
    };
  }, []);
  // A hidden page may be kept whole for Back and Forward: empty the live value and the state before it is stored.
  useEffect(() => {
    const hide = () => {
      if (passwordInput.current) passwordInput.current.value = "";
      flushSync(() => setPassword(""));
    };
    window.addEventListener("pagehide", hide);
    return () => window.removeEventListener("pagehide", hide);
  }, []);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const failure = (cause: unknown, fallback: string) => {
    if (cause instanceof AccountApiError) {
      if (cause.status === 429) return setError(t("account.rateLimited"));
      if (cause.status >= 500) return setError(t("account.unavailable"));
    }
    setError(fallback);
  };

  const submitPassword = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(null);
    try {
      const result = await signIn(email.trim(), password);
      if (passwordInput.current) passwordInput.current.value = "";
      setPassword("");
      if ("authenticated" in result && result.authenticated) await onAuthenticated();
      else if ("outcome" in result && result.outcome === "challenge" && result.method === "totp") { setCode(""); setStep({ kind: "totp" }); }
      else setError(t("account.signInFailed"));
    } catch (cause) {
      failure(cause, t("account.signInFailed"));
    } finally { setBusy(false); }
  };

  const submitTotp = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(null);
    try {
      const result = await totpVerify(code);
      if ("authenticated" in result && result.authenticated) await onAuthenticated();
      else setError(t("account.signInFailed"));
    } catch (cause) {
      failure(cause, t("account.signInFailed"));
    } finally { setBusy(false); }
  };

  const submitPasskey = async () => {
    setBusy(true); setError(null);
    try {
      const options = await passkeyOptions("authenticate");
      if (!("outcome" in options) || options.outcome !== "options" || !("rpId" in options.options)) {
        setError(t("account.passkeyUnavailable"));
        return;
      }
      const credential = await navigator.credentials.get({
        publicKey: toCredentialRequestOptions(options.options),
      }) as PublicKeyCredential | null;
      if (!credential) { setError(t("account.passkeyFailed")); return; }
      const result = await passkeyVerify("authentication", serializeAssertion(credential));
      if ("authenticated" in result && result.authenticated) await onAuthenticated();
      else setError(t("account.passkeyFailed"));
    } catch (cause) {
      failure(cause, t("account.passkeyFailed"));
    } finally { setBusy(false); }
  };

  return (
    <div className="mx-auto grid min-h-[70dvh] w-full max-w-sm content-center gap-5 px-4 py-10">
      <div className="grid gap-1">
        <h1 className="text-xl font-semibold">{t(step.kind === "totp" ? "account.totpTitle" : "account.title")}</h1>
        <p className="text-sm text-muted-foreground">{t(step.kind === "totp" ? "account.totpHelp" : "account.signInHelp")}</p>
      </div>
      {notice && <SignInNotice notice={notice} text={t(notice as Parameters<typeof t>[0])} />}
      {error && <Alert variant="destructive"><AlertTriangle aria-hidden /><AlertDescription>{error}</AlertDescription></Alert>}
      {step.kind === "password" ? (
        <form key="password" className="grid gap-4" onSubmit={submitPassword}>
          <div className="grid gap-1.5">
            <Label htmlFor="account-email">{t("account.email")}</Label>
            <Input ref={focusNode} id="account-email" aria-describedby={notice ? NOTICE_ID : undefined} type="email" autoComplete="username" required maxLength={254} value={email} onChange={event => setEmail(event.target.value)} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="account-password">{t("account.password")}</Label>
            <Input ref={passwordNode} id="account-password" type="password" autoComplete="current-password" required maxLength={256}
              onChange={event => setPassword(event.target.value)} />
          </div>
          <Button type="submit" size="lg" disabled={busy}>
            {busy && <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />}
            {t("account.signIn")}
          </Button>
          {webAuthnAvailable() && (
            <Button type="button" variant="ghost" size="lg" disabled={busy} onClick={() => void submitPasskey()}>
              <KeyRound aria-hidden />
              {t("account.passkeySignIn")}
            </Button>
          )}
        </form>
      ) : (
        <form key="totp" className="grid gap-4" onSubmit={submitTotp}>
          <div className="grid gap-1.5">
            <Label htmlFor="account-totp">{t("account.totpCode")}</Label>
            <Input ref={focusNode} id="account-totp" className="font-mono tracking-widest" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" minLength={6} maxLength={6} required value={code} onChange={event => setCode(event.target.value)} />
          </div>
          <Button type="submit" size="lg" disabled={busy}>
            {busy && <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />}
            {t("account.verify")}
          </Button>
          <Button type="button" variant="ghost" size="lg" disabled={busy} onClick={() => { setStep({ kind: "password" }); setError(null); }}>
            {t("account.backToSignIn")}
          </Button>
        </form>
      )}
    </div>
  );
}

/**
 * The reason the session ended. It stays an alert because it replaces the work area the user was in. The e-mail field,
 * which takes the focus in the same render, names it as its description, so moving the focus never hides it from a
 * screen reader.
 */
function SignInNotice({ notice, text }: { notice: string; text: string }) {
  const tone = noticeTone(notice);
  const { variant, Icon } = NOTICE_PRESENTATION[tone];
  return <Alert id={NOTICE_ID} variant={variant} data-sign-in-notice={tone}><Icon aria-hidden /><AlertDescription>{text}</AlertDescription></Alert>;
}

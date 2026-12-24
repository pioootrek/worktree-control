"use client";

import { type ReactNode, useState } from "react";
import { CopyButton } from "@/components/copy-button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { AlertTriangle, CheckCircle2, LoaderCircle } from "lucide-react";
import { AccountApiError, changePassword, passkeyOptions, passkeyVerify, totpEnable, totpVerify } from "./account-client";
import { serializeRegistration, serializeAssertion, toCredentialCreationOptions, toCredentialRequestOptions, webAuthnAvailable } from "./webauthn";

/**
 * Self-service account security on the closed factor routes. Both enrollment
 * ceremonies end every session of the account (selection semantics), so a
 * finished enrollment hands back to sign-in instead of keeping this panel.
 * Recovery, removal, replacement and additional passkeys stay with the
 * protected CLI and are not offered here.
 */
export function AccountSecurity({ onEnrollmentComplete, onSessionLost }: {
  onEnrollmentComplete: (message: "account.totpEnrolled" | "account.passkeyEnrolled") => void;
  onSessionLost: () => void;
}) {
  return (
    <div className="mx-auto grid max-w-2xl divide-y px-4 py-2">
      <ChangePasswordForm onSessionLost={onSessionLost} />
      <TotpEnrollment onComplete={() => onEnrollmentComplete("account.totpEnrolled")} onSessionLost={onSessionLost} />
      <PasskeyEnrollment onComplete={() => onEnrollmentComplete("account.passkeyEnrolled")} onSessionLost={onSessionLost} />
    </div>
  );
}

const focusNode = (node: HTMLElement | null) => { node?.focus(); };

/** One way to sign in: what it is, what changing it does, then the form. */
function Method({ id, title, help, children }: { id: string; title: string; help?: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="grid gap-4 py-6">
      <div className="grid gap-1">
        <h2 id={id} className="text-base font-semibold">{title}</h2>
        {help && <p className="text-sm text-pretty text-muted-foreground">{help}</p>}
      </div>
      {children}
    </section>
  );
}

/** The steps of an enrollment, so the user sees how far the end is. */
function Steps({ steps, current }: { steps: readonly string[]; current: number }) {
  return (
    <ol className="flex flex-wrap gap-x-5 gap-y-1 text-xs">
      {steps.map((step, index) => (
        <li key={step} aria-current={index === current ? "step" : undefined} className={cn("flex items-baseline gap-1.5", index === current ? "font-medium" : "text-muted-foreground")}>
          <span className="font-mono">{index + 1}</span>{step}
        </li>
      ))}
    </ol>
  );
}

function errorKey(cause: unknown, fallback: "account.passwordFailed" | "account.enrollFailed"): "account.passwordFailed" | "account.enrollFailed" | "account.rateLimited" | "account.unavailable" {
  if (cause instanceof AccountApiError) {
    if (cause.status === 429) return "account.rateLimited";
    if (cause.status >= 500) return "account.unavailable";
  }
  return fallback;
}

function ChangePasswordForm({ onSessionLost }: { onSessionLost: () => void }) {
  const { t } = useI18n();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(null); setDone(false);
    try {
      await changePassword(currentPassword, newPassword);
      setCurrentPassword(""); setNewPassword(""); setDone(true);
    } catch (cause) {
      if (cause instanceof AccountApiError && cause.status === 401) onSessionLost();
      setError(t(errorKey(cause, "account.passwordFailed")));
    } finally { setBusy(false); }
  };

  return (
    <Method id="account-security-password" title={t("account.password")}>
      {error && <Alert variant="destructive"><AlertTriangle aria-hidden /><AlertDescription>{error}</AlertDescription></Alert>}
      {done && <Alert variant="success"><CheckCircle2 aria-hidden /><AlertDescription>{t("account.passwordChanged")}</AlertDescription></Alert>}
      <form className="grid max-w-sm gap-4" onSubmit={submit}>
        <div className="grid gap-1.5">
          <Label htmlFor="account-current-password">{t("account.currentPassword")}</Label>
          <Input id="account-current-password" type="password" autoComplete="current-password" required maxLength={256} value={currentPassword} onChange={event => setCurrentPassword(event.target.value)} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="account-new-password">{t("account.newPassword")}</Label>
          <Input id="account-new-password" type="password" autoComplete="new-password" required minLength={12} maxLength={256} aria-describedby="account-new-password-help" value={newPassword} onChange={event => setNewPassword(event.target.value)} />
          <p id="account-new-password-help" className="text-xs text-muted-foreground">{t("account.newPasswordHelp")}</p>
        </div>
        <Button type="submit" variant="outline" className="w-fit" disabled={busy}>{busy && <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />}{t("account.changePassword")}</Button>
      </form>
    </Method>
  );
}

function TotpEnrollment({ onComplete, onSessionLost }: { onComplete: () => void; onSessionLost: () => void }) {
  const { t } = useI18n();
  const [password, setPassword] = useState("");
  const [uri, setUri] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(null);
    try {
      const result = await totpEnable(password);
      setPassword("");
      if ("outcome" in result && result.outcome === "enrollment") setUri(result.totpURI);
      else setError(t("account.enrollFailed"));
    } catch (cause) {
      if (cause instanceof AccountApiError && cause.status === 401) onSessionLost();
      setError(t(errorKey(cause, "account.enrollFailed")));
    } finally { setBusy(false); }
  };

  const confirm = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(null);
    try {
      const result = await totpVerify(code);
      // Enrollment ends every session of the account; the parent returns to sign-in.
      if ("outcome" in result && result.outcome === "enrolled") onComplete();
      else setError(t("account.enrollFailed"));
    } catch (cause) {
      if (cause instanceof AccountApiError && cause.status === 401) onSessionLost();
      setError(t(errorKey(cause, "account.enrollFailed")));
    } finally { setBusy(false); }
  };

  return (
    <Method id="account-security-totp" title={t("account.totpHeading")} help={t("account.totpEnableHelp")}>
      <Steps current={uri ? 1 : 0} steps={[t("account.totpStep.confirm"), t("account.totpStep.add")]} />
      {error && <Alert variant="destructive"><AlertTriangle aria-hidden /><AlertDescription>{error}</AlertDescription></Alert>}
      {!uri ? (
        <form className="grid max-w-sm gap-4" onSubmit={start}>
          <div className="grid gap-1.5">
            <Label htmlFor="account-totp-password">{t("account.totpPasswordPrompt")}</Label>
            <Input id="account-totp-password" type="password" autoComplete="current-password" required maxLength={256} value={password} onChange={event => setPassword(event.target.value)} />
          </div>
          <Button type="submit" variant="outline" className="w-fit" disabled={busy}>{busy && <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />}{t("account.totpEnable")}</Button>
        </form>
      ) : (
        <form className="grid gap-4" onSubmit={confirm}>
          <div className="grid gap-1.5">
            <Label htmlFor="account-totp-uri">{t("account.totpUri")}</Label>
            <div className="flex items-center gap-1">
              <Input ref={focusNode} id="account-totp-uri" readOnly value={uri} className="font-mono text-xs" onFocus={event => event.currentTarget.select()} />
              <CopyButton value={uri} label={t("account.totpUriCopy")} />
            </div>
          </div>
          <div className="grid max-w-sm gap-1.5">
            <Label htmlFor="account-totp-confirm">{t("account.totpCode")}</Label>
            <Input id="account-totp-confirm" className="font-mono tracking-widest" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" minLength={6} maxLength={6} required value={code} onChange={event => setCode(event.target.value)} />
          </div>
          <Button type="submit" className="w-fit" disabled={busy}>{busy && <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />}{t("account.verify")}</Button>
        </form>
      )}
    </Method>
  );
}

function PasskeyEnrollment({ onComplete, onSessionLost }: { onComplete: () => void; onSessionLost: () => void }) {
  const { t } = useI18n();
  const [staged, setStaged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const enroll = async () => {
    setBusy(true); setError(null);
    try {
      if (!staged) {
        const options = await passkeyOptions("register");
        if (!("outcome" in options) || options.outcome !== "options" || !("rp" in options.options)) {
          setError(t("account.passkeyUnavailable"));
          return;
        }
        const credential = await navigator.credentials.create({
          publicKey: toCredentialCreationOptions(options.options),
        }) as PublicKeyCredential | null;
        if (!credential) { setError(t("account.enrollFailed")); return; }
        const result = await passkeyVerify("registration", serializeRegistration(credential));
        if ("outcome" in result && result.outcome === "staged") setStaged(true);
        else setError(t("account.enrollFailed"));
      } else {
        const options = await passkeyOptions("confirm");
        if (!("outcome" in options) || options.outcome !== "options" || !("rpId" in options.options)) {
          setError(t("account.passkeyUnavailable"));
          return;
        }
        const credential = await navigator.credentials.get({
          publicKey: toCredentialRequestOptions(options.options),
        }) as PublicKeyCredential | null;
        if (!credential) { setError(t("account.enrollFailed")); return; }
        const result = await passkeyVerify("confirmation", serializeAssertion(credential));
        // Confirmation selects the method and ends every session of the account.
        if ("outcome" in result && result.outcome === "enrolled") onComplete();
        else setError(t("account.enrollFailed"));
      }
    } catch (cause) {
      if (cause instanceof AccountApiError && cause.status === 401) onSessionLost();
      setError(t(errorKey(cause, "account.enrollFailed")));
    } finally { setBusy(false); }
  };

  if (!webAuthnAvailable()) return null;
  return (
    <Method id="account-security-passkey" title={t("account.passkeyHeading")} help={t("account.passkeyEnrollHelp")}>
      <Steps current={staged ? 1 : 0} steps={[t("account.passkeyStep.create"), t("account.passkeyStep.confirm")]} />
      {error && <Alert variant="destructive"><AlertTriangle aria-hidden /><AlertDescription>{error}</AlertDescription></Alert>}
      {staged && <Alert variant="success"><CheckCircle2 aria-hidden /><AlertDescription>{t("account.passkeyStaged")}</AlertDescription></Alert>}
      <Button type="button" variant={staged ? "default" : "outline"} className="w-fit" disabled={busy} onClick={() => void enroll()}>
        {busy && <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />}
        {t(staged ? "account.passkeyConfirm" : "account.passkeyEnroll")}
      </Button>
    </Method>
  );
}

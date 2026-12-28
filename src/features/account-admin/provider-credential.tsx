"use client";

import { useCallback, useEffect, useId, useRef, useState, type Ref, type RefObject } from "react";
import { flushSync } from "react-dom";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import type { TranslationKey } from "@/i18n/messages";
import { AlertTriangle, Eye, KeyRound, LoaderCircle, UserCheck } from "lucide-react";
import type { OperationError } from "@/features/operations/operation-client";
import {
  ENROLLMENT_TEXT_MAX, PASSWORD_MAX, PASSWORD_MIN, emailProblem, enrollmentEmail, enrollmentName, isForbidden, isLoginStale, isRequestInProgress,
  isResourceHidden, isUnauthenticated, mayHaveTakenEffect, nameProblem, newIntentKey, passwordProblem, providerRefusal, tookEffect,
  type AccountDetail, type AccountEnrollInput, type AccountId, type AccountProviderReceipt, type AccountRecoverInput,
  type EnrollmentTextProblem, type PasswordProblem, type ProviderRefusal, type RecoveryFactors,
} from "./account-admin-client";
import { AttemptError } from "./account-admin-views";
import type { AccountAdministration as Administration } from "./use-account-administration";

/** The provider sign-in action of a human account: set one up, or give the existing one a new password. */
export type ProviderAction = "enroll" | "recover";

/**
 * The action an account's detail offers: `enroll` for an active human without
 * a sign-in, `recover` for an active human with one. A disabled account, a
 * revoked sign-in and an agent offer none: neither operation would change
 * them (recovery never re-enables an account).
 */
export function providerActionFor(account: AccountDetail): ProviderAction | null {
  if (account.kind !== "human" || account.status !== "active") return null;
  return account.enrollment === "absent" ? "enroll" : account.enrollment === "active" ? "recover" : null;
}

/** The sign-in section of a human account's detail: the one action it offers, or why it offers none. Agents have none. */
export function ProviderCredentialActions({ account, isSelf, onOpen }: {
  account: AccountDetail;
  isSelf: boolean;
  onOpen: (action: ProviderAction, trigger: HTMLButtonElement) => void;
}) {
  const { t } = useI18n();
  if (account.kind !== "human") return null;
  const action = providerActionFor(account);
  return (
    <div className="grid gap-2 border-t border-border pt-4" data-provider-credential>
      <h4 className="text-sm font-semibold">{t("accountAdmin.provider.heading")}</h4>
      {action ? (
        <>
          <p className="max-w-prose text-xs text-muted-foreground">
            {t(action === "enroll" ? "accountAdmin.provider.enrollHelp" : isSelf ? "accountAdmin.provider.selfRecoverHelp" : "accountAdmin.provider.recoverHelp")}
          </p>
          {/* One button whose label follows the account: an enrollment turns it into recovery, and focus can return to it. */}
          <Button type="button" variant="secondary" className="w-fit" data-provider-open={action} onClick={event => onOpen(action, event.currentTarget)}>
            {action === "enroll" ? <UserCheck aria-hidden /> : <KeyRound aria-hidden />}
            {t(action === "enroll" ? "accountAdmin.provider.enroll" : "accountAdmin.provider.recover")}
          </Button>
        </>
      ) : (
        <p className="max-w-prose text-xs text-muted-foreground" data-provider-note={account.status === "disabled" ? "disabled" : "revoked"}>
          {t(account.status === "disabled" ? "accountAdmin.provider.disabledNote" : "accountAdmin.provider.revokedNote")}
        </p>
      )}
    </div>
  );
}

/** One request exactly as it is sent; a retry under the same key sends this object again, never one rebuilt from the fields. */
type ProviderRequest = { action: "enroll"; input: AccountEnrollInput } | { action: "recover"; input: AccountRecoverInput };

const sameRequest = (left: ProviderRequest, right: ProviderRequest): boolean => {
  if (left.action === "enroll" && right.action === "enroll") {
    return left.input.accountId === right.input.accountId && left.input.email === right.input.email && left.input.name === right.input.name
      && left.input.password === right.input.password;
  }
  if (left.action === "recover" && right.action === "recover") {
    return left.input.accountId === right.input.accountId && left.input.newPassword === right.input.newPassword && left.input.factors === right.input.factors;
  }
  return false;
};

const REFUSAL_MESSAGES: Readonly<Record<ProviderRefusal, TranslationKey>> = {
  invalid_email: "accountAdmin.provider.error.invalidEmail",
  invalid_name: "accountAdmin.provider.error.invalidName",
  invalid_password: "accountAdmin.provider.error.invalidPassword",
  invalid_factors: "accountAdmin.provider.error.invalidFactors",
  invalid_account_id: "accountAdmin.provider.error.invalidAccountId",
  account_not_found: "accountAdmin.provider.error.notFound",
  invalid_account_kind: "accountAdmin.provider.error.accountKind",
  account_disabled: "accountAdmin.provider.error.accountDisabled",
  // The enrollment wording; a recovery's own is chosen where the message is (the sign-in changed while it ran).
  subject_conflict: "accountAdmin.provider.error.subjectConflict",
  email_in_use: "accountAdmin.provider.error.emailInUse",
  not_linked: "accountAdmin.provider.error.notLinked",
  provider_unavailable: "accountAdmin.provider.error.providerUnavailable",
  recovery_unavailable: "accountAdmin.provider.error.recoveryUnavailable",
};
const TEXT_PROBLEMS: Readonly<Record<"email" | "name", Readonly<Record<EnrollmentTextProblem, TranslationKey>>>> = {
  email: {
    required: "accountAdmin.provider.problem.emailRequired", format: "accountAdmin.provider.problem.emailFormat",
    length: "accountAdmin.provider.problem.emailLength", control: "accountAdmin.provider.problem.textControl",
  },
  name: {
    // A trimmed name has no format of its own: only presence, length and storable characters.
    required: "accountAdmin.provider.problem.nameRequired", format: "accountAdmin.provider.problem.nameRequired",
    length: "accountAdmin.provider.problem.nameLength", control: "accountAdmin.provider.problem.textControl",
  },
};
const PASSWORD_PROBLEMS: Readonly<Record<PasswordProblem, TranslationKey>> = {
  short: "accountAdmin.provider.problem.passwordShort",
  long: "accountAdmin.provider.problem.passwordLong",
  surrogate: "accountAdmin.provider.problem.passwordSurrogate",
};
/**
 * The callback ref of one password input: it follows whichever node React attaches and, as React detaches that node (the
 * dialog closing, or the portal replacing its content), empties the node's live value in the same commit. A ref captured
 * once by the dialog would not do: its content renders in a portal that mounts a render later, so at the dialog's own
 * mount the inputs do not exist yet. Kept stable by the caller, so React does not detach the node on an ordinary render.
 */
function secretInputRef(target: RefObject<HTMLInputElement | null>, node: HTMLInputElement | null): (() => void) | undefined {
  target.current = node;
  if (!node) return undefined;
  return () => {
    node.value = "";
    if (target.current === node) target.current = null;
  };
}

/**
 * One labelled field of the sign-in dialog. Declared at module scope, so its type never changes between renders: React
 * keeps the same input node on every edit, a secret field's stable callback ref is not detached by an ordinary render,
 * and focus and the typed text stay where they are.
 */
function ProviderField({ idBase, id, label, value, onChange, inputRef, help, secret = false, problem, refusedBy, pending, reveal, recoveringSelf }: {
  /** The dialog's `useId` value: every id of the field and its texts starts with it. */
  idBase: string;
  id: "email" | "name" | "password" | "repeat";
  label: string;
  /** The value of a controlled field, or a secret field's typed text, which is never rendered back into it. */
  value: string;
  onChange: (value: string) => void;
  /** A secret field's is a stable callback ref that empties the node it detaches. */
  inputRef: Ref<HTMLInputElement>;
  help?: string;
  secret?: boolean;
  /** The field's own problem, shown under it once the user tried to submit. */
  problem: string | null;
  /** The id of the attempt's error when the server refused this field, else null. */
  refusedBy: string | null;
  pending: boolean;
  reveal: boolean;
  recoveringSelf: boolean;
}) {
  const inputId = `${idBase}-${id}`;
  const describedBy = [help ? `${inputId}-help` : "", problem ? `${inputId}-problem` : "", refusedBy ?? ""].filter(Boolean).join(" ");
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={inputId}>{label}</Label>
      {/*
        A secret field has no `value` prop: React mirrors a controlled input's value into its `value` attribute, which would
        put the password in the serialized page. Its live value and the dialog's state change together on input.
      */}
      <Input ref={inputRef} id={inputId} {...(secret ? {} : { value })} disabled={pending}
        // An email stays a text field: the browser's email sanitizing would change the value before it is normalized here.
        type={secret && !reveal ? "password" : "text"}
        // Another person's credential is not this browser's to remember; one's own new password may go to a password manager.
        autoComplete={secret && recoveringSelf ? "new-password" : "off"}
        autoCapitalize="off" autoCorrect="off" spellCheck={false} inputMode={id === "email" ? "email" : undefined}
        data-1p-ignore={secret && !recoveringSelf ? "" : undefined} data-lpignore={secret && !recoveringSelf ? "true" : undefined}
        aria-invalid={problem || refusedBy ? true : undefined} aria-describedby={describedBy || undefined}
        onChange={event => {
          // A secret field cannot change while a request runs (it is disabled); should it, the live value follows the state again.
          if (secret && pending) { event.target.value = value; return; }
          onChange(event.target.value);
        }} />
      {help && <p id={`${inputId}-help`} className="text-xs text-muted-foreground">{help}</p>}
      {problem && <p id={`${inputId}-problem`} className="text-xs text-destructive" data-provider-problem={id}>{problem}</p>}
    </div>
  );
}

/** A server refusal that concerns one field: that field is marked invalid together with the attempt's error. */
const REFUSAL_FIELDS: Partial<Readonly<Record<ProviderRefusal, "email" | "name" | "password">>> = {
  invalid_email: "email", email_in_use: "email", invalid_name: "name", invalid_password: "password",
};

/**
 * Set up (`enroll`) or recover (`recover`) the provider sign-in of one human
 * account, bound to the account captured when the dialog opened. Only an
 * account-mode administrator reaches it; the server decides again, with a
 * fresh login, and refuses agents.
 *
 * Secrets: the password lives only in this component's state, the inputs'
 * live values and the one request body. The password inputs are uncontrolled
 * (no `value` prop), so React never writes the typed text into a `value`
 * attribute: the serialized page holds no password while typing, after a
 * reveal or after a validation re-render. The fields carry no `name`, the form
 * posts nowhere, and the browser is asked not to remember them; nothing is
 * logged, put in a notice, a URL or storage. Closing the dialog, a success,
 * another selection, Back, a refusal or restart (loss of authority), leaving
 * the view and hiding the page unmount it with the password, and the inputs'
 * live values are emptied first; an answer arriving after that is discarded.
 *
 * Hiding the page (it may be kept for Back and Forward) also aborts an attempt
 * still running, so no answer of it reaches the restored page; hiding sends
 * nothing and reads nothing. The surface learns only whether an attempt of
 * this dialog was running or had an unknown outcome: the restored page's
 * re-read then decides what a lost session means, never this dialog's late
 * answer.
 *
 * Keys: one intent key per opened dialog and set of fields. Changing any sent
 * field (including the factor choice) is a new intent with a new key. Nothing
 * is retried on its own: only after an attempt whose outcome is unknown, or
 * that the controller reports still running, does submitting become the
 * explicit retry, which resends the exact request first sent under that key.
 * Once the controller can no longer answer that retry with the original
 * outcome, no retry is offered; Cancel re-reads the account.
 *
 * Recovery keeps the verification code and passkeys unless the user chooses to
 * remove them and confirms that by typing the account ID. Recovering one's own
 * account ends this session: the dialog says so beforehand. A released
 * receipt, or a refusal stating the effect committed, ends the session here as
 * a confirmed recovery; a lost session whose effect is unknown ends it without
 * claiming that the password changed. So does a bare lost session after an
 * attempt of this dialog whose outcome is unknown, met by a later attempt or
 * by the re-read that Cancel starts: the earlier attempt may have committed
 * and ended the session itself.
 */
export function ProviderCredentialDialog({ action, accountId, isSelf, admin, onClose, onHidden, returnFocus, onDone, onSelfRecovered, onSavedBeforeLoss, onReauthenticate }: {
  action: ProviderAction;
  accountId: AccountId;
  isSelf: boolean;
  admin: Administration;
  /** `unresolved` when the user closed it after an attempt whose outcome it never learned; never for a refusal or a discarded answer. */
  onClose: (unresolved: boolean) => void;
  /**
   * The page was hidden: close the dialog, which has already emptied its passwords and abandoned any running attempt.
   * `outcomeUnknown` when an attempt was running then, or an earlier one's outcome was never learned. Called inside the
   * hiding event; it must neither send nor read anything.
   */
  onHidden: (outcomeUnknown: boolean) => void;
  returnFocus: () => void;
  /** A released receipt; `factors` is the recovery's choice, null for an enrollment. Never given the password. */
  onDone: (action: ProviderAction, receipt: AccountProviderReceipt, factors: RecoveryFactors | null) => void;
  /** This session's own recovery ended it: `confirmed` only for a validated receipt or an answer stating the committed effect. */
  onSelfRecovered: (confirmed: boolean) => void;
  /** This dialog's own change committed and the release of its answer was refused (403 or 404 stating the effect committed). */
  onSavedBeforeLoss: () => void;
  onReauthenticate: () => void;
}) {
  const { t } = useI18n();
  const enrolling = action === "enroll";
  const recoveringSelf = isSelf && action === "recover";
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [factors, setFactors] = useState<RecoveryFactors>("preserve");
  const [typed, setTyped] = useState("");
  const [reveal, setReveal] = useState(false);
  /** Field problems are shown once the user tried to submit, then follow every edit. */
  const [checked, setChecked] = useState(false);
  const [key, setKey] = useState(newIntentKey);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<OperationError | null>(null);
  const [attempted, setAttempted] = useState(false);
  /**
   * The exact request last sent under `key`; `uncertain` when it may have
   * taken effect or is still running, `retryable` while the controller can
   * still answer the same request with that outcome. Any edit drops it with
   * the key.
   */
  const [sent, setSent] = useState<{ request: ProviderRequest; uncertain: boolean; retryable: boolean } | null>(null);
  const ids = useId();
  const unresolved = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const hiddenRef = useRef(onHidden);
  useEffect(() => { hiddenRef.current = onHidden; }, [onHidden]);
  /** The attempt in flight, so hiding the page can abandon it; null while none runs. */
  const attempt = useRef<AbortController | null>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const repeatInput = useRef<HTMLInputElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);

  // Detaching a password input empties it during the unmount commit itself, whichever way the dialog closes.
  const passwordNode = useCallback((node: HTMLInputElement | null) => secretInputRef(passwordInput, node), []);
  const repeatNode = useCallback((node: HTMLInputElement | null) => secretInputRef(repeatInput, node), []);

  /** Empty the live values of the uncontrolled password inputs, which React never resets itself. */
  const emptySecretInputs = () => { for (const input of [passwordInput.current, repeatInput.current]) if (input) input.value = ""; };
  // A hidden page may be kept for Back and Forward: drop the password (and the dialog) before it is stored, and abandon a
  // running attempt so that none of its answer is applied to the restored page. Nothing is sent or read here.
  useEffect(() => {
    const hide = () => {
      const running = attempt.current !== null;
      attempt.current?.abort(); attempt.current = null;
      flushSync(() => {
        for (const input of [passwordInput.current, repeatInput.current]) if (input) input.value = "";
        setPassword(""); setRepeat(""); setSent(null); hiddenRef.current(running || unresolved.current);
      });
    };
    window.addEventListener("pagehide", hide);
    return () => window.removeEventListener("pagehide", hide);
  }, []);

  const emailIssue = enrolling ? emailProblem(email) : null;
  const nameIssue = enrolling ? nameProblem(name) : null;
  const passwordIssue = passwordProblem(password);
  const repeatIssue = repeat !== password;
  const resetUnconfirmed = !enrolling && factors === "reset" && typed !== accountId;
  const retrying = sent?.uncertain === true && sent.retryable;
  const stranded = sent?.uncertain === true && !sent.retryable;
  const uncertain = attempted && mayHaveTakenEffect(error);
  const refusal = attempted ? providerRefusal(error) : null;
  const refusedField = refusal ? REFUSAL_FIELDS[refusal] ?? null : null;

  // The submit button that held focus is disabled for good: Cancel, which re-reads the account, is the way on.
  useEffect(() => { if (stranded) cancelButton.current?.focus(); }, [stranded]);

  /** Any change of a sent field is a new intent: a new key, and no earlier attempt to retry. */
  const edit = (apply: () => void) => {
    if (pending) return;
    apply();
    setKey(newIntentKey()); setSent(null); setError(null); setAttempted(false);
  };
  const close = () => { onClose(unresolved.current); };

  const submit = async () => {
    if (pending || stranded) return;
    const retry = retrying && sent ? sent.request : null;
    let request: ProviderRequest;
    let requestKey = key;
    if (retry) {
      request = retry;
    } else {
      const invalid = [
        [emailIssue, emailInput], [nameIssue, nameInput], [passwordIssue, passwordInput], [repeatIssue || null, repeatInput],
      ] as const;
      const first = invalid.find(([problem]) => problem !== null);
      if (first) { setChecked(true); first[1].current?.focus(); return; }
      if (resetUnconfirmed) return;
      request = enrolling
        ? { action: "enroll", input: { accountId, email: enrollmentEmail(email), name: enrollmentName(name), password } }
        : { action: "recover", input: { accountId, newPassword: password, factors } };
      // One key never carries two requests.
      if (sent && !sameRequest(sent.request, request)) { requestKey = newIntentKey(); setKey(requestKey); }
    }
    const sending = request;
    const controller = new AbortController();
    attempt.current = controller;
    setPending(true); setError(null);
    const result = await admin.mutate(
      (operations, signal) => (sending.action === "enroll"
        ? operations.enroll(sending.input, requestKey, signal)
        : operations.recover(sending.input, requestKey, signal)),
      // A recovery of one's own account ends this session when it commits. A lost session whose effect is unknown, or a
      // refusal stating the effect committed, ends it here too; a refusal before any effect is an ordinary refusal. Once an
      // earlier attempt of this dialog may have committed, a bare lost session may be that commit ending the session: it
      // ends it here as an unknown outcome, never as a success (only a receipt or a stated commit confirms one).
      cause => sending.action === "recover" && isSelf
        && ((isUnauthenticated(cause) && (mayHaveTakenEffect(cause) || unresolved.current)) || (isForbidden(cause) && tookEffect(cause))),
      // Hiding the page abandons this attempt: its answer is then discarded, whatever it says.
      { signal: controller.signal },
    );
    if (attempt.current === controller) attempt.current = null;
    // The refusal cleared the detail and unmounted this dialog; the surface keeps the confirmation. Only this attempt's own
    // refusal stating a committed effect counts: never a discarded answer, an unknown outcome or one that did not start.
    if (result.outcome === "refused" && (isForbidden(result.error) || isResourceHidden(result.error)) && tookEffect(result.error)) onSavedBeforeLoss();
    // The session ends with one's own recovery even when this dialog is already gone.
    if (sending.action === "recover" && isSelf) {
      if (result.outcome === "done") { onSelfRecovered(true); return; }
      if (result.outcome === "intercepted") { onSelfRecovered(tookEffect(result.error)); return; }
    }
    if (!alive.current) return;
    setPending(false);
    if (result.outcome === "done") {
      unresolved.current = false;
      emptySecretInputs(); setPassword(""); setRepeat(""); setSent(null);
      onClose(false);
      onDone(sending.action, result.value, sending.action === "recover" ? sending.input.factors ?? "preserve" : null);
      return;
    }
    if (result.outcome === "refused" || result.outcome === "discarded" || result.outcome === "intercepted") { onClose(false); return; }
    const failure = result.error;
    // The same key is still running: its outcome is open, and only that exact request can learn it.
    const running = isRequestInProgress(failure);
    const mayHave = running || mayHaveTakenEffect(failure);
    const uncertainNow = retry !== null || mayHave;
    // The controller no longer knows the original outcome, or refused this retry itself: asking again gets the same answer.
    const retryable = uncertainNow && failure?.reason !== "previous_attempt_outcome_unknown"
      && (failure === null || mayHave || failure.retry === "retry" || failure.retry === "reauthenticate");
    setSent({ request: sending, uncertain: uncertainNow, retryable });
    if (uncertainNow) unresolved.current = true;
    setAttempted(true);
    setError(failure);
  };

  const message = !error ? undefined
    : stranded ? (error.reason === "previous_attempt_outcome_unknown" ? t("accountAdmin.provider.previousUnknown")
      : t("accountAdmin.provider.retryRefused", { reason: error.reason }))
    : isRequestInProgress(error) ? t("accountAdmin.provider.inProgress")
    : isLoginStale(error) || error.reason === "idempotency_conflict" ? undefined
    : uncertain ? t("accountAdmin.provider.uncertain")
    : refusal === "subject_conflict" && !enrolling ? t("accountAdmin.provider.error.subjectChanged")
    : refusal ? t(REFUSAL_MESSAGES[refusal]) : undefined;

  /** The problem shown under one field: its own check once the user tried to submit, or the server's refusal of it. */
  const problemOf = (field: "email" | "name" | "password" | "repeat"): string | null => {
    if (checked) {
      if (field === "email" && emailIssue) return t(TEXT_PROBLEMS.email[emailIssue], { max: ENROLLMENT_TEXT_MAX });
      if (field === "name" && nameIssue) return t(TEXT_PROBLEMS.name[nameIssue], { max: ENROLLMENT_TEXT_MAX });
      if (field === "password" && passwordIssue) return t(PASSWORD_PROBLEMS[passwordIssue], { min: PASSWORD_MIN, max: PASSWORD_MAX });
      if (field === "repeat" && repeatIssue) return t("accountAdmin.provider.problem.repeatMismatch");
    }
    return null;
  };
  const errorId = `${ids}-attempt`;
  const refusedBy = (id: "email" | "name" | "password" | "repeat") => (refusedField === id ? errorId : null);
  /** What every field shares; refs and callbacks reach a field as JSX props only, never through a call during render. */
  const shared = { idBase: ids, pending, reveal, recoveringSelf };
  const submitLabel: TranslationKey = retrying ? "accountAdmin.retrySame"
    : enrolling ? "accountAdmin.provider.enrollSubmit" : factors === "reset" ? "accountAdmin.provider.resetSubmit" : "accountAdmin.provider.recoverSubmit";

  return (
    <Dialog open onOpenChange={open => { if (!open && !pending) close(); }}>
      <DialogContent closeLabel={t("common.close")} className="sm:max-w-lg" data-provider-dialog={action}
        onCloseAutoFocus={event => { event.preventDefault(); returnFocus(); }}
        // A click beside the dialog must not throw away typed passwords; Escape, Close and Cancel still close it.
        onInteractOutside={event => { if (password || repeat) event.preventDefault(); }}>
        <DialogHeader>
          <DialogTitle>{t(enrolling ? "accountAdmin.provider.enrollTitle" : "accountAdmin.provider.recoverTitle")}</DialogTitle>
          <DialogDescription>{t(enrolling ? "accountAdmin.provider.enrollDescription" : "accountAdmin.provider.recoverDescription")}</DialogDescription>
        </DialogHeader>
        {/* POST, and fields without names: even a submission without script could put nothing in a URL. */}
        <form method="post" className="grid gap-4 text-sm" noValidate onSubmit={event => { event.preventDefault(); void submit(); }}>
          <div className="grid gap-1">
            <span className="text-muted-foreground">{t("accountAdmin.provider.target")}</span>
            <code className="break-all rounded-md bg-muted px-2 py-1 font-mono text-xs" data-provider-target>{accountId}</code>
          </div>
          {recoveringSelf && (
            <Alert variant="destructive" data-provider-self><AlertTriangle aria-hidden /><AlertDescription>{t("accountAdmin.provider.self")}</AlertDescription></Alert>
          )}
          {enrolling && (
            <ProviderField {...shared} id="email" label={t("accountAdmin.provider.email")} value={email} inputRef={emailInput}
              help={t("accountAdmin.provider.emailHelp")} problem={problemOf("email")} refusedBy={refusedBy("email")}
              onChange={value => edit(() => setEmail(value))} />
          )}
          {enrolling && (
            <ProviderField {...shared} id="name" label={t("accountAdmin.provider.name")} value={name} inputRef={nameInput}
              help={t("accountAdmin.provider.nameHelp")} problem={problemOf("name")} refusedBy={refusedBy("name")}
              onChange={value => edit(() => setName(value))} />
          )}
          <ProviderField {...shared} id="password" label={t(enrolling ? "accountAdmin.provider.password" : "accountAdmin.provider.newPassword")}
            value={password} inputRef={passwordNode} secret help={t("accountAdmin.provider.passwordHelp", { min: PASSWORD_MIN, max: PASSWORD_MAX })}
            problem={problemOf("password")} refusedBy={refusedBy("password")} onChange={value => edit(() => setPassword(value))} />
          {/* Repeating is checked here only; it is not part of the request, so it never changes the key. */}
          <ProviderField {...shared} id="repeat" label={t("accountAdmin.provider.repeat")} value={repeat} inputRef={repeatNode} secret
            problem={problemOf("repeat")} refusedBy={refusedBy("repeat")} onChange={setRepeat} />
          <Button type="button" variant="ghost" size="sm" className="w-fit" aria-pressed={reveal} disabled={pending}
            aria-controls={`${ids}-password ${ids}-repeat`} onClick={() => setReveal(current => !current)} data-provider-reveal>
            <Eye aria-hidden />{t("accountAdmin.provider.reveal")}
          </Button>
          {!enrolling && (
            <fieldset className="grid gap-2" disabled={pending}>
              <legend className="mb-1 text-sm font-medium">{t("accountAdmin.provider.factors")}</legend>
              {(["preserve", "reset"] as const).map(option => (
                <label key={option} className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 text-sm has-[:checked]:border-primary has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50">
                  <input type="radio" name={`${ids}-factors`} value={option} checked={factors === option} className="mt-1" aria-describedby={`${ids}-factors-${option}`}
                    onChange={() => edit(() => { setFactors(option); setTyped(""); })} />
                  <span className="grid gap-0.5">
                    <span className="font-medium">{t(`accountAdmin.provider.factors.${option}`)}</span>
                    <span id={`${ids}-factors-${option}`} className="text-xs text-muted-foreground">{t(`accountAdmin.provider.factors.${option}Help`)}</span>
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          {!enrolling && factors === "reset" && (
            <div className="grid gap-2" data-provider-reset>
              <Alert variant="destructive"><AlertTriangle aria-hidden /><AlertDescription>{t("accountAdmin.provider.resetWarning")}</AlertDescription></Alert>
              <div className="grid gap-1.5">
                <Label htmlFor={`${ids}-confirm`}>{t("accountAdmin.provider.resetConfirm")}</Label>
                <Input id={`${ids}-confirm`} value={typed} autoComplete="off" spellCheck={false} disabled={pending} onChange={event => setTyped(event.target.value)} />
              </div>
            </div>
          )}
          {error && <div id={errorId}><AttemptError error={error} onReauthenticate={onReauthenticate} message={message} /></div>}
          {/* What a retry sends: never the password, which stays as first sent. */}
          {retrying && sent && (
            <div className="grid min-w-0 gap-0.5 text-xs text-muted-foreground" data-provider-retry-request>
              <p className="max-w-prose">{t("accountAdmin.provider.retryExact")}</p>
              {/* An address or name can be one long unbroken word: it wraps anywhere rather than widen the dialog. */}
              <p className="min-w-0 [overflow-wrap:anywhere]">{sent.request.action === "enroll"
                ? t("accountAdmin.provider.retryEnroll", { email: sent.request.input.email, name: sent.request.input.name })
                : t(sent.request.input.factors === "reset" ? "accountAdmin.provider.retryRecover.reset" : "accountAdmin.provider.retryRecover.preserve")}</p>
              {/* A retry is not always a harmless replay: a first request that never arrived, or an expired result, runs again. */}
              <p className="max-w-prose" data-provider-retry-effect>{t(sent.request.action === "enroll" ? "accountAdmin.provider.retryEffect.enroll"
                : sent.request.input.factors === "reset" ? "accountAdmin.provider.retryEffect.reset" : "accountAdmin.provider.retryEffect.preserve")}</p>
            </div>
          )}
          <DialogFooter>
            <DialogClose asChild><Button ref={cancelButton} type="button" variant="outline" disabled={pending}>{t("common.cancel")}</Button></DialogClose>
            <Button type="submit" variant={!enrolling && factors === "reset" ? "destructive" : "default"} disabled={pending || stranded || (!retrying && resetUnconfirmed)}>
              {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : enrolling ? <UserCheck aria-hidden /> : <KeyRound aria-hidden />}
              {t(submitLabel)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

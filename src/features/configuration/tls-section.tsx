"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CertificateFilePicker } from "@/features/runtime/certificate-file-picker";
import { registrationTarget } from "@/features/system/system-model";
import type { SystemSession } from "@/features/system/system-session";
import type { DiffRecord } from "@/lib/diff";
import { useI18n } from "@/i18n/provider";
import type { DevServerTlsMode, RuntimePhase } from "@/shared/contracts";
import { offered, serverActive, type ConfigurationAccess, type RegistrationConfiguration } from "./configuration-model";
import { Busy, ChangePreview, DraftConflict, FailureNotice, FormActions } from "./section-parts";
import type { ConfigurationSession } from "./use-configuration-session";
import { useSavedDraft } from "./use-saved-draft";

interface Draft { mode: DevServerTlsMode; keyPath: string; certPath: string; caPath: string }

const savedTls = (configuration: RegistrationConfiguration): Draft => ({
  mode: configuration.tlsMode, keyPath: configuration.tlsKeyPath ?? "", certPath: configuration.tlsCertPath ?? "", caPath: configuration.tlsCaPath ?? "",
});

const FIELDS = { mode: "tls.mode", keyPath: "tls.privateKey", certPath: "tls.certificate", caPath: "tls.optionalCa" } as const;

/**
 * The development server's HTTPS settings of one registration (`config.tls_set`, D3-6). Saving needs a stopped server
 * and never restarts one; the controller refuses a live one (`runtime_active`) and a foreign claim. Paths are typed; a
 * session that may browse the controller's directories can also choose them there.
 */
export function TlsSection({ name, registrationId, mappingVersion, configuration, phase, session, access, browse = null, onSaved, onCancel }: {
  name: string;
  registrationId: string;
  /** The registry's mapping version of the registration, sent as the write's expectation when known. */
  mappingVersion: number | null;
  configuration: RegistrationConfiguration;
  phase: RuntimePhase;
  session: ConfigurationSession | null;
  access: ConfigurationAccess;
  /** Browses certificate files (`directory.browse`, `projects:create`); without it paths are typed. */
  browse?: SystemSession | null;
  onSaved?: () => void;
  /** A dialog's way out; without it the section offers to discard its changes. */
  onCancel?: () => void;
}) {
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  /** False once closed: a late answer must not close a dialog opened again. */
  const shown = useRef(true);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  const { draft, before, after, changed, theirs, update, reset, keep } = useSavedDraft(savedTls(configuration), (tls): DiffRecord => ({
    mode: t(`tls.${tls.mode}`),
    // Paths count only in custom mode, whatever was typed.
    keyPath: tls.mode === "custom" && tls.keyPath ? tls.keyPath : null,
    certPath: tls.mode === "custom" && tls.certPath ? tls.certPath : null,
    caPath: tls.mode === "custom" && tls.caPath ? tls.caPath : null,
  }));
  const active = serverActive(phase);
  const writable = offered(access.write);
  const custom = draft.mode === "custom";
  const id = (part: string) => `tls-${part}-${registrationId}`;
  const fieldLabel = (field: string) => t(FIELDS[field as keyof typeof FIELDS]);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (active || pending || !writable || !changed || theirs) return;
    if (!session) return setFailure(t("dashboard.sessionPending"));
    setPending(true);
    setFailure(null);
    try {
      await session.write("config.tls_set", {
        ...registrationTarget(registrationId, mappingVersion), mode: draft.mode,
        keyPath: custom && draft.keyPath ? draft.keyPath : null, certPath: custom && draft.certPath ? draft.certPath : null, caPath: custom && draft.caPath ? draft.caPath : null,
      }, t("tls.saved", { name }));
      if (shown.current) onSaved?.();
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };

  const pathInput = (part: string, value: string, onChange: (path: string) => void, placeholder: string, required = false) => browse && writable
    ? <CertificateFilePicker id={id(part)} session={browse} value={value} onChange={onChange} placeholder={placeholder} required={required} />
    : <Input id={id(part)} value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder} required={required} readOnly={!writable} className="font-mono" />;

  return (
    <form className="grid min-w-0 gap-4" onSubmit={event => void save(event)} data-tls-section>
      <div className="grid gap-2">
        <Label htmlFor={id("mode")}>{t("tls.mode")}</Label>
        <Select value={draft.mode} onValueChange={value => update({ mode: value as DevServerTlsMode })} disabled={!writable}>
          <SelectTrigger id={id("mode")} className="w-full max-w-md"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="off">{t("tls.off")}</SelectItem>
            <SelectItem value="generated">{t("tls.generated")}</SelectItem>
            <SelectItem value="custom">{t("tls.custom")}</SelectItem>
          </SelectContent>
        </Select>
        {draft.mode === "generated" && <p className="max-w-prose text-xs text-muted-foreground">{t("tls.generatedHint")}</p>}
      </div>
      {custom && (
        <div className="grid min-w-0 gap-4">
          <div className="grid gap-2">
            <Label htmlFor={id("key")}>{t("tls.privateKey")}</Label>
            {pathInput("key", draft.keyPath, keyPath => update({ keyPath }), "/home/me/certs/dev-key.pem", true)}
          </div>
          <div className="grid gap-2">
            <Label htmlFor={id("cert")}>{t("tls.certificate")}</Label>
            {pathInput("cert", draft.certPath, certPath => update({ certPath }), "/home/me/certs/dev-cert.pem", true)}
          </div>
          <div className="grid gap-2">
            <Label htmlFor={id("ca")}>{t("tls.optionalCa")}</Label>
            {pathInput("ca", draft.caPath, caPath => update({ caPath }), "/home/me/certs/root-ca.pem")}
          </div>
          <p className="max-w-prose text-xs text-muted-foreground">{t(browse ? "tls.filesHint" : "tls.typedPathsHint")}</p>
        </div>
      )}
      {!writable && <p className="text-sm text-muted-foreground" data-configuration-denied="tls">{t("configuration.writeDenied")}</p>}
      {theirs
        ? <DraftConflict theirs={theirs} mine={after} fieldLabel={fieldLabel} onTakeTheirs={reset} onKeepMine={keep} />
        : changed && <ChangePreview before={before} after={after} fieldLabel={fieldLabel} note={active ? null : t("configuration.nextStart")} />}
      {active && <p className="text-sm text-warning-foreground">{t("tls.stopBeforeSave")}</p>}
      <FailureNotice message={failure} />
      <FormActions>
        {onCancel
          ? <Button type="button" variant="ghost" onClick={onCancel}>{t("common.cancel")}</Button>
          : changed && <Button type="button" variant="ghost" onClick={reset} disabled={pending}>{t("configuration.discard")}</Button>}
        <Button type="submit" disabled={active || pending || !writable || !changed || theirs !== null}>{pending && <Busy />}{t("common.save")}</Button>
      </FormActions>
    </form>
  );
}

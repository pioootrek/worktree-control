"use client";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { offered, serverActive, type ConfigurationAccess, type RegistrationConfiguration } from "@/features/configuration/configuration-model";
import type { ConfigurationSession } from "@/features/configuration/use-configuration-session";
import { CertificateFilePicker } from "@/features/runtime/certificate-file-picker";
import { useI18n } from "@/i18n/provider";
import type { DevServerTlsMode, RuntimePhase } from "@/shared/contracts";
import { AlertTriangle, LoaderCircle, ShieldCheck } from "lucide-react";
import type { SystemSession } from "@/features/system/system-session";
import { FormEvent, useState } from "react";

/**
 * The development server's HTTPS settings of one registration (`config.tls_set`, D3-6). The draft starts from the
 * structure `config.read` gave each time the dialog opens. Saving needs a stopped server and never restarts one;
 * the controller refuses a live one (`runtime_active`) and a foreign claim. Paths are typed; a session
 * that may browse the controller's directories can also choose them there.
 */
export function TlsSettingsDialog({
  name,
  registrationId,
  mappingVersion,
  configuration,
  phase,
  session,
  access,
  browse = null,
}: {
  name: string;
  registrationId: string;
  /** The registry's mapping version of the registration, sent as the write's expectation when known. */
  mappingVersion: number | null;
  configuration: RegistrationConfiguration | null;
  phase: RuntimePhase;
  session: ConfigurationSession | null;
  access: ConfigurationAccess;
  /** Browses certificate files (`directory.browse`, `projects:create`); without it paths are typed. */
  browse?: SystemSession | null;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<DevServerTlsMode>(configuration?.tlsMode ?? "off");
  const [keyPath, setKeyPath] = useState(configuration?.tlsKeyPath ?? "");
  const [certPath, setCertPath] = useState(configuration?.tlsCertPath ?? "");
  const [caPath, setCaPath] = useState(configuration?.tlsCaPath ?? "");
  const [pending, setPending] = useState(false);
  /** A refusal of the last save, shown in the dialog that stays open; fixed localized text only. */
  const [failure, setFailure] = useState<string | null>(null);
  const active = serverActive(phase);
  const writable = offered(access.write);
  const id = (part: string) => `tls-${part}-${registrationId}`;

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!session) return setFailure(t("dashboard.sessionPending"));
    setPending(true);
    setFailure(null);
    try {
      const custom = mode === "custom";
      await session.write("config.tls_set", {
        registrationId, ...(mappingVersion === null ? {} : { expectedMappingVersion: mappingVersion }), mode,
        keyPath: custom && keyPath ? keyPath : null, certPath: custom && certPath ? certPath : null, caPath: custom && caPath ? caPath : null,
      }, t("tls.saved", { name }));
      setOpen(false);
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };

  const pathInput = (part: string, value: string, onChange: (path: string) => void, placeholder: string, required = false) => browse
    ? <CertificateFilePicker id={id(part)} session={browse} value={value} onChange={onChange} placeholder={placeholder} required={required} />
    : <Input id={id(part)} value={value} onChange={event => onChange(event.target.value)} placeholder={placeholder} required={required} className="font-mono" />;

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (next && configuration) {
        setMode(configuration.tlsMode);
        setKeyPath(configuration.tlsKeyPath ?? "");
        setCertPath(configuration.tlsCertPath ?? "");
        setCaPath(configuration.tlsCaPath ?? "");
      }
      setFailure(null);
      setOpen(next);
    }}>
      <DialogTrigger asChild>
        <Button variant="outline" size="icon-sm" aria-label={t("tls.settings")} title={t("tls.settings")} disabled={!configuration || !session}>
          <ShieldCheck aria-hidden />
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("tls.title")}</DialogTitle>
          <DialogDescription>
            {t("tls.description", { name })}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={(event) => void save(event)}>
          <div className="space-y-2">
            <Label htmlFor={id("mode")}>{t("tls.mode")}</Label>
            <Select value={mode} onValueChange={(value) => setMode(value as DevServerTlsMode)} disabled={!writable}>
              <SelectTrigger id={id("mode")} className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="off">{t("tls.off")}</SelectItem>
                <SelectItem value="generated">{t("tls.generated")}</SelectItem>
                <SelectItem value="custom">{t("tls.custom")}</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {mode === "generated" && (
            <Alert>
              <ShieldCheck aria-hidden />
              <AlertDescription>{t("tls.generatedHint")}</AlertDescription>
            </Alert>
          )}

          {mode === "custom" && (
            <div className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor={id("key")}>{t("tls.privateKey")}</Label>
                {pathInput("key", keyPath, setKeyPath, "/home/me/certs/dev-key.pem", true)}
              </div>
              <div className="space-y-2">
                <Label htmlFor={id("cert")}>{t("tls.certificate")}</Label>
                {pathInput("cert", certPath, setCertPath, "/home/me/certs/dev-cert.pem", true)}
              </div>
              <div className="space-y-2">
                <Label htmlFor={id("ca")}>{t("tls.optionalCa")}</Label>
                {pathInput("ca", caPath, setCaPath, "/home/me/certs/root-ca.pem")}
              </div>
              <p className="text-xs text-muted-foreground">{t(browse ? "tls.filesHint" : "tls.typedPathsHint")}</p>
            </div>
          )}

          {!writable && <p className="text-sm text-muted-foreground" data-configuration-denied="tls">{t("configuration.writeDenied")}</p>}
          {active && <p className="text-sm text-warning-foreground">{t("tls.stopBeforeSave")}</p>}
          {failure && (
            <Alert variant="destructive" data-dialog-failure>
              <AlertTriangle aria-hidden /><AlertDescription>{failure}</AlertDescription>
            </Alert>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>{t("common.cancel")}</Button>
            <Button type="submit" disabled={active || pending || !writable}>{pending && <LoaderCircle className="animate-spin" aria-hidden />}{t("common.save")}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

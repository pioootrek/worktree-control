"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, LoaderCircle, RefreshCw, SlidersHorizontal } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  accessFrom, offered, presetParts, tlsApplies,
  type PresetDiscovery, type RegistrationConfiguration,
} from "@/features/configuration/configuration-model";
import { PresetSettings } from "@/features/configuration/preset-settings";
import { AccountProfileValues } from "@/features/account/account-profile-values";
import { ConfigurationFailure, useConfigurationSession } from "@/features/configuration/use-configuration-session";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { concerns, useLiveChange } from "@/features/events/live-changes";
import { EnvironmentSettingsDialog } from "@/features/environments/environment-settings-dialog";
import type { ProjectReadCredential, RegistrationStatus, RegistrationSummary } from "@/features/projects/project-reads-client";
import { TlsSettingsDialog } from "@/features/runtime/tls-settings-dialog";
import { useI18n } from "@/i18n/provider";
import type { ProjectPermission } from "@/shared/contracts/operations";

/**
 * The configuration of one registration on the account Projects tab (D3-6), on the account's cookie and the tab's
 * coordination handle, through the same shared operations and dialogs as the installation dashboard.
 *
 * Nothing is read before the account asks: opening the section reads `config.read` (structure only, never a
 * literal value), and presets are discovered (`test_preset.list`, a Git scan) only on their own request. Literal
 * values are read only inside the environment dialog, on its own request. An account with `secrets:*` but without
 * `config:read` gets only the values of a profile it names (`AccountProfileValues`): no structure is requested. `permissions` is the hint from
 * `session.describe`: a control is offered unless the hint denies it, and the controller decides every request.
 * After a write, a refusal that says the state moved, or an event that names the registration's metadata, the section reads `config.read` again; it never restarts
 * the server. Closing the section, leaving the project or ending the session drops what it read.
 */
export function AccountRegistrationConfiguration({ registration, permissions, mappingVersion, credential, coordination, onSessionLost, nameId }: {
  registration: RegistrationStatus | RegistrationSummary;
  /** The account's permissions on the project; null when they were not read. */
  permissions: ReadonlySet<ProjectPermission> | null;
  /** The registration's mapping version as the registry shows it, sent as the expectation of writes when known. */
  mappingVersion: number | null;
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
  /** The element that names the registration, for the section's description. */
  nameId: string;
}) {
  const { t } = useI18n();
  const sectionId = useId();
  const [open, setOpen] = useState(false);
  if (permissions === null) return null;
  const access = accessFrom(permissions);
  const structure = offered(access.read);
  // Literal values need no structure (authorization contract §4.2): a secrets-only account gets the values alone.
  const valuesOnly = !structure && (offered(access.valuesRead) || offered(access.valuesWrite));
  if (!structure && !valuesOnly) {
    return <p className="text-xs text-muted-foreground" data-registration-configuration="none">{t("accountConfiguration.denied")}</p>;
  }
  return (
    <div className="grid min-w-0 gap-3" data-registration-configuration={registration.registrationId}>
      <Button variant="outline" size="sm" className="w-fit" aria-expanded={open} aria-controls={open ? sectionId : undefined}
        aria-describedby={nameId} data-configuration-toggle onClick={() => setOpen(shown => !shown)}>
        <SlidersHorizontal aria-hidden className="size-4" />{t(open ? "accountConfiguration.hide" : "accountConfiguration.show")}
      </Button>
      {open && structure && (
        <ConfigurationSection id={sectionId} registration={registration} permissions={permissions} mappingVersion={mappingVersion}
          credential={credential} coordination={coordination} onSessionLost={onSessionLost} />
      )}
      {open && valuesOnly && (
        <ValuesOnlySection id={sectionId} registration={registration} permissions={permissions} mappingVersion={mappingVersion}
          credential={credential} coordination={coordination} onSessionLost={onSessionLost} />
      )}
    </div>
  );
}

function ConfigurationSection({ id, registration, permissions, mappingVersion, credential, coordination, onSessionLost }: {
  id: string;
  registration: RegistrationStatus | RegistrationSummary;
  permissions: ReadonlySet<ProjectPermission>;
  mappingVersion: number | null;
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
}) {
  const { t } = useI18n();
  const registrationId = registration.registrationId;
  const access = accessFrom(permissions);
  const [configuration, setConfiguration] = useState<RegistrationConfiguration | null>(null);
  const [readFailure, setReadFailure] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [presets, setPresets] = useState<PresetDiscovery | null>(null);
  const [presetsFailure, setPresetsFailure] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** A preset write in flight: the other preset controls wait for it. */
  const [busy, setBusy] = useState(false);
  /** Every read belongs to this mounted section: closing it aborts them, so no answer lands later. */
  const owned = useRef<Set<AbortController>>(new Set());
  useEffect(() => {
    const live = owned.current;
    return () => { for (const controller of live) controller.abort(); live.clear(); };
  }, []);
  /** One `config.read` at a time; a request made meanwhile runs once after it. */
  const reading = useRef({ running: false, again: false });
  const reload = useRef<() => void>(() => {});
  /** Whether presets are shown: a change then discovers them again, so an effective timeout is never stale. */
  const presetsShown = useRef(false);

  const session = useConfigurationSession({
    credential, tab: coordination, notify: message => { setError(null); setNotice(message); }, onChanged: () => reload.current(), onSessionLost,
  });

  const owning = useCallback(async <T,>(work: (signal: AbortSignal) => Promise<T>): Promise<{ value: T } | { error: unknown } | null> => {
    const controller = new AbortController();
    owned.current.add(controller);
    try {
      const value = await work(controller.signal);
      return controller.signal.aborted ? null : { value };
    } catch (cause) {
      return controller.signal.aborted ? null : { error: cause };
    } finally {
      owned.current.delete(controller);
    }
  }, []);

  const readConfiguration = useCallback(async () => {
    if (!session) return;
    const state = reading.current;
    if (state.running) { state.again = true; return; }
    state.running = true;
    setLoading(true);
    try {
      do {
        state.again = false;
        const outcome = await owning(signal => session.read("config.read", { registrationId }, signal));
        if (outcome === null) return;
        if ("value" in outcome) {
          setConfiguration(outcome.value);
          setReadFailure(null);
        } else {
          const failure = outcome.error;
          // A refusal of access clears what was shown; another failure keeps it beside the failure, as stale.
          if (failure instanceof ConfigurationFailure && failure.read === "access") setConfiguration(null);
          setReadFailure(failure instanceof Error ? failure.message : String(failure));
        }
      } while (state.again);
    } finally {
      state.running = false;
      setLoading(false);
    }
  }, [owning, registrationId, session]);

  /** One discovery at a time; a request made meanwhile runs once after it. */
  const discovery = useRef({ running: false, again: false });
  const discover = async () => {
    if (!session) return;
    const state = discovery.current;
    if (state.running) { state.again = true; return; }
    state.running = true;
    setDiscovering(true);
    try {
      do {
        state.again = false;
        setPresetsFailure(null);
        const outcome = await owning(signal => session.read("test_preset.list", { registrationId }, signal));
        if (outcome === null) return;
        if ("value" in outcome) {
          presetsShown.current = true;
          setPresets(outcome.value);
        } else {
          const failure = outcome.error;
          if (failure instanceof ConfigurationFailure && failure.read === "access") { presetsShown.current = false; setPresets(null); }
          setPresetsFailure(failure instanceof Error ? failure.message : String(failure));
        }
      } while (state.again);
    } finally {
      state.running = false;
      setDiscovering(false);
    }
  };
  useEffect(() => {
    reload.current = () => {
      void readConfiguration();
      if (presetsShown.current) void discover();
    };
  });
  useEffect(() => { void readConfiguration(); }, [readConfiguration]);
  useLiveChange(change => { if (concerns(change, ["metadata"], registrationId)) void readConfiguration(); });

  const showError = (message: string | null) => { setError(message); if (message) setNotice(null); };
  const tls = configuration ? tlsApplies(configuration.launchPreset) : false;

  return (
    <div id={id} className="grid min-w-0 gap-3 rounded-md border border-border/70 p-3" data-configuration-section={registrationId} aria-busy={loading}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium">{t("accountConfiguration.title")}</h4>
        <Button variant="ghost" size="sm" onClick={() => void readConfiguration()} disabled={loading} data-configuration-refresh>
          {loading ? <LoaderCircle aria-hidden className="size-4 animate-spin motion-reduce:animate-none" /> : <RefreshCw aria-hidden className="size-4" />}
          {t("accountConfiguration.refresh")}
        </Button>
      </div>
      {!configuration && !readFailure && (
        <p role="status" className="text-sm text-muted-foreground">{t("accountConfiguration.loading")}</p>
      )}
      {readFailure && (
        <Alert variant={configuration ? "warning" : "destructive"} data-configuration-failure>
          <AlertTriangle aria-hidden />
          <AlertDescription>{readFailure}{configuration ? ` ${t("configuration.stale")}` : ""}</AlertDescription>
        </Alert>
      )}
      {configuration && (
        <>
          <dl className="grid min-w-0 gap-x-4 gap-y-2 sm:grid-cols-2">
            <ConfigurationField label={t("accountConfiguration.launchPreset")} value={t(`preset.${configuration.launchPreset}`)} />
            <ConfigurationField label={t("accountConfiguration.command")} mono
              value={[configuration.executable, ...configuration.args].join(" ")} />
            <ConfigurationField label={t("accountConfiguration.profile")} value={configuration.selectedEnvironmentProfile} />
            {tls && <ConfigurationField label={t("accountConfiguration.tls")} value={t(`tls.${configuration.tlsMode}`)} />}
          </dl>
          <div className="flex flex-wrap gap-2">
            <EnvironmentSettingsDialog name={registration.name} registrationId={registrationId} mappingVersion={mappingVersion}
              configuration={configuration} phase={registration.phase} session={session} access={access} />
            {tls && (
              <TlsSettingsDialog name={registration.name} registrationId={registrationId} mappingVersion={mappingVersion}
                configuration={configuration} phase={registration.phase} session={session} access={access} />
            )}
          </div>
          {/* Discovery needs `tests:read`; without it the presets are not offered at all. */}
          {offered(access.discover) && <div className="grid min-w-0 gap-2" data-configuration-presets>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <Button variant="outline" size="sm" onClick={() => void discover()} disabled={discovering || !session || busy} aria-busy={discovering} data-discover-presets>
                {discovering ? <LoaderCircle aria-hidden className="size-4 animate-spin motion-reduce:animate-none" /> : <RefreshCw aria-hidden className="size-4" />}
                {t("accountConfiguration.discoverPresets")}
              </Button>
              <p className="min-w-0 text-xs text-muted-foreground">{t("accountConfiguration.presetsHint")}</p>
            </div>
            {discovering && <p role="status" className="text-sm text-muted-foreground">{t("accountConfiguration.discovering")}</p>}
            {presetsFailure && (
              <Alert variant="destructive" data-presets-failure>
                <AlertTriangle aria-hidden /><AlertDescription>{presetsFailure}</AlertDescription>
              </Alert>
            )}
            {presets && (presets.worktrees.length === 0
              ? <p className="text-sm text-muted-foreground">{t("accountConfiguration.noWorktrees")}</p>
              : presets.worktrees.map(tree => (
                <div key={tree.worktreePath} className="grid min-w-0 gap-2" data-preset-worktree={tree.worktreePath}>
                  <p className="min-w-0 break-all font-mono text-xs text-muted-foreground">{tree.worktreePath}</p>
                  {tree.presets.length === 0
                    ? <p className="text-sm text-muted-foreground">{t("tests.noPresets")}</p>
                    : (
                      <ul className="grid min-w-0 gap-2" aria-label={t("accountConfiguration.presetsOf", { path: tree.worktreePath })}>
                        {tree.presets.map(preset => {
                          const parts = presetParts(preset.id);
                          return (
                            <li key={preset.id} className="grid min-w-0 gap-2 rounded-md bg-muted/40 px-3 py-2" data-account-preset={preset.id}>
                              <span className="min-w-0 break-all text-sm font-medium">
                                {parts.name}{parts.adapter && <span className="ml-2 text-xs font-normal text-muted-foreground">{parts.adapter}</span>}
                              </span>
                              <PresetSettings key={preset.id} registrationId={registrationId} mappingVersion={mappingVersion}
                                worktreePath={tree.worktreePath} preset={preset} configuration={configuration} session={session} access={access} setError={showError}
                                busy={busy} onPending={setBusy} />
                            </li>
                          );
                        })}
                      </ul>
                    )}
                </div>
              )))}
          </div>}
        </>
      )}
      {error && <Alert variant="destructive" data-configuration-error><AlertTriangle aria-hidden /><AlertDescription>{error}</AlertDescription></Alert>}
      {notice && !error && <p role="status" className="text-sm" data-configuration-notice>{notice}</p>}
    </div>
  );
}

function ConfigurationField({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={`min-w-0 break-all text-sm ${mono ? "font-mono" : ""}`}>{value}</dd>
    </div>
  );
}

/** The values of a profile the account names, for an account that holds `secrets:*` without `config:read`. */
function ValuesOnlySection({ id, registration, permissions, mappingVersion, credential, coordination, onSessionLost }: {
  id: string;
  registration: RegistrationStatus | RegistrationSummary;
  permissions: ReadonlySet<ProjectPermission>;
  mappingVersion: number | null;
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
}) {
  const { t } = useI18n();
  const [notice, setNotice] = useState<string | null>(null);
  // Nothing here reads structure, so a change asks for nothing again: the values editor keeps its own receipt.
  const session = useConfigurationSession({ credential, tab: coordination, notify: setNotice, onChanged: () => {}, onSessionLost });
  return (
    <div id={id} className="grid min-w-0 gap-3 rounded-md border border-border/70 p-3" data-configuration-section={registration.registrationId} data-values-only>
      <h4 className="text-sm font-medium">{t("accountConfiguration.valuesTitle")}</h4>
      <AccountProfileValues registrationId={registration.registrationId} mappingVersion={mappingVersion} phase={registration.phase}
        session={session} access={accessFrom(permissions)} />
      {notice && <p role="status" className="text-sm" data-configuration-notice>{notice}</p>}
    </div>
  );
}

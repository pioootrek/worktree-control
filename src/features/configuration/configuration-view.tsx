"use client";

import { AlertTriangle, RefreshCw, Unlink } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { CopyButton } from "@/components/copy-button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ViewEmpty, ViewFailed, ViewLoading } from "@/components/view-state";
import { ProfilesSection } from "@/features/environments/profiles-section";
import type { ReadFailure } from "@/features/projects/project-management-model";
import type { SystemSession } from "@/features/system/system-session";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import type { RuntimePhase } from "@/shared/contracts";
import type { GodotWebConfig } from "@/shared/contracts/godot-web";
import { commandText, offered, readFailureText, tlsApplies, type ConfigurationAccess, type RegistrationConfiguration } from "./configuration-model";
import { GodotWebSection } from "./godot-web-section";
import { ProfileValues } from "./profile-values";
import { Busy } from "./section-parts";
import { TestPresetsSection, type PresetReads } from "./test-presets-section";
import { TlsSection } from "./tls-section";
import type { ConfigurationSession } from "./use-configuration-session";

interface ConfigurationViewProps {
  registration: { registrationId: string; name: string; repositoryPath: string | null; phase: RuntimePhase };
  /** The registry's mapping version of the registration, sent as every write's expectation when known. */
  mappingVersion: number | null;
  /** Hints of what the session may try; the controller decides each request. */
  access: ConfigurationAccess;
  session: ConfigurationSession | null;
  /** The last `config.read`, kept beside a later failure that is not a refusal. */
  configuration: RegistrationConfiguration | null;
  configurationFailure: ReadFailure | null;
  loading: boolean;
  /** Reads the configuration again. The session's `onChanged` does the same after a write. */
  onRefresh: () => void;
  presets: PresetReads;
  /** What the registration's reads gave of Godot Web, with `config` undefined when it was not released; null while it was not read. */
  godotWeb: { config?: GodotWebConfig | null } | null;
  /** Sends the Godot Web configuration. */
  system: SystemSession | null;
  /** Browses certificate files on the controller; null where paths are typed. */
  browse: SystemSession | null;
  /** Opens the caller's dialog that detaches the registration; left out where the session may not. */
  onDetach?: (trigger: HTMLElement) => void;
}

/**
 * The configuration of one registration on one page, for both kinds of session: what it starts with, its environment
 * profiles, HTTPS, Godot Web and test presets. The caller owns the reads and gives their results; the view reads only
 * what the user asks for in a section (literal values, a reload) and restarts nothing. Changing the registration drops
 * every draft and literal.
 */
export function ConfigurationView(props: ConfigurationViewProps) {
  return <RegistrationPage key={props.registration.registrationId} {...props} />;
}

/** By session: a view opened again still knows that the structure it is given is older than its own last write. */
const seenRevisions = new WeakMap<object, Map<string, number>>();
function seenOf(session: ConfigurationSession | null): Map<string, number> | null {
  const owner = session?.owner;
  if (typeof owner !== "object" || owner === null) return null;
  const known = seenRevisions.get(owner) ?? new Map<string, number>();
  seenRevisions.set(owner, known);
  return known;
}

function RegistrationPage({
  registration, mappingVersion, access, session, configuration, configurationFailure, loading, onRefresh, presets, godotWeb, system, browse, onDetach,
}: ConfigurationViewProps) {
  const { t } = useI18n();
  const id = useId();
  const { registrationId, name, phase } = registration;
  /** The newest configuration revision this session has seen here. */
  const [seen, setSeen] = useState(() => seenOf(session)?.get(registrationId) ?? 0);
  const onSeen = (revision: number) => {
    const known = seenOf(session);
    known?.set(registrationId, Math.max(known.get(registrationId) ?? 0, revision));
    setSeen(current => Math.max(current, revision));
  };
  const structure = offered(access.read);
  const shared = { name, registrationId, mappingVersion, phase };

  const sections: { key: string; title: TranslationKey; content: ReactNode }[] = [];
  if (!structure) {
    if (offered(access.valuesRead) || offered(access.valuesWrite)) {
      sections.push({
        key: "values", title: "accountConfiguration.valuesTitle",
        content: <ProfileValues registrationId={registrationId} mappingVersion={mappingVersion} phase={phase} session={session} access={access} />,
      });
    }
  } else if (configuration) {
    const { launchPreset } = configuration;
    sections.push(
      { key: "overview", title: "configuration.section.overview", content: <Overview registrationId={registrationId} configuration={configuration} repositoryPath={registration.repositoryPath} /> },
      {
        key: "profiles", title: "configuration.section.profiles",
        content: <ProfilesSection {...shared} configuration={configuration} session={session} access={access} seen={seen} onSeen={onSeen} />,
      },
    );
    if (tlsApplies(launchPreset)) {
      sections.push({
        key: "https", title: "accountConfiguration.tls",
        content: <TlsSection {...shared} configuration={configuration} session={session} access={access} browse={browse} />,
      });
    }
    // Not before the saved configuration was read: the form would offer the defaults in its place.
    if (launchPreset === "none" || (launchPreset === "godot-web" && godotWeb)) {
      sections.push({
        key: "godot-web", title: "configuration.section.godotWeb",
        content: <GodotWebSection {...shared} configured={launchPreset === "godot-web"} config={godotWeb?.config} session={system} writable={offered(access.write)} />,
      });
    }
    if (offered(access.discover)) {
      sections.push({
        key: "presets", title: "configuration.section.presets",
        content: <TestPresetsSection registrationId={registrationId} mappingVersion={mappingVersion} configuration={configuration}
          configurationFailure={configurationFailure} session={session} access={access} presets={presets} />,
      });
    }
  }

  const headingId = (key: string) => `${id}-${key}`;
  const goTo = (key: string) => {
    const heading = document.getElementById(headingId(key));
    heading?.scrollIntoView({ block: "start" });
    heading?.focus({ preventScroll: true });
  };

  return (
    <div className="grid min-w-0 gap-6" data-configuration-view={registrationId} aria-busy={loading}>
      <header className="flex min-w-0 flex-wrap items-center gap-2">
        <h2 className="min-w-0 grow text-lg font-semibold break-words">{name}</h2>
        {structure && (
          <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={loading} data-configuration-refresh>
            {loading ? <Busy /> : <RefreshCw aria-hidden />}{t("viewState.refresh")}
          </Button>
        )}
        {onDetach && (
          <Button type="button" variant="outline" size="sm" disabled={phase === "starting" || phase === "stopping"} onClick={event => onDetach(event.currentTarget)}>
            <Unlink aria-hidden />{t("project.detach")}
          </Button>
        )}
      </header>
      {structure && configurationFailure && configuration && (
        <Alert variant="warning" data-configuration-failure={configurationFailure}>
          <AlertTriangle aria-hidden /><AlertDescription>{t("configuration.stale")}. {readFailureText(configurationFailure, t)}</AlertDescription>
        </Alert>
      )}
      {structure && !configuration && (configurationFailure
        ? <ViewFailed title={t("configuration.unavailable")} detail={readFailureText(configurationFailure, t)} onRetry={onRefresh} />
        : <ViewLoading shape="text" label={t("accountConfiguration.loading")} />)}
      {!structure && sections.length === 0 && <ViewEmpty title={t("accountConfiguration.denied")} />}
      <div className={sections.length > 1 ? "grid min-w-0 gap-6 lg:grid-cols-[10rem_minmax(0,1fr)] lg:gap-8" : "min-w-0"}>
        {sections.length > 1 && (
          <nav aria-label={t("configuration.sections")} className="self-start lg:sticky lg:top-18">
            <ul className="flex flex-wrap gap-1 lg:flex-col">
              {sections.map(({ key, title }) => (
                <li key={key}>
                  <Button type="button" variant="ghost" size="sm" className="justify-start text-muted-foreground lg:w-full" onClick={() => goTo(key)}>{t(title)}</Button>
                </li>
              ))}
            </ul>
          </nav>
        )}
        <div className="grid min-w-0 divide-y">
          {sections.map(({ key, title, content }) => (
            <section key={key} aria-labelledby={headingId(key)} className="grid min-w-0 gap-4 py-6 first:pt-0 last:pb-0" data-configuration-part={key}>
              <h3 id={headingId(key)} tabIndex={-1} className="scroll-mt-4 rounded-sm text-base font-semibold outline-none focus-visible:ring-3 focus-visible:ring-ring/50">{t(title)}</h3>
              {content}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

/** What the server starts with, each value ready to copy. */
function Overview({ registrationId, configuration, repositoryPath }: { registrationId: string; configuration: RegistrationConfiguration; repositoryPath: string | null }) {
  const { t } = useI18n();
  const command = commandText(configuration);
  return (
    <dl className="min-w-0 divide-y rounded-lg border">
      <Fact label={t("accountConfiguration.launchPreset")} value={t(`preset.${configuration.launchPreset}`)} />
      {command && <Fact label={t("accountConfiguration.command")} value={command} mono />}
      {repositoryPath && <Fact label={t("configuration.repositoryPath")} value={repositoryPath} mono />}
      <Fact label={t("accountValues.registrationId")} value={registrationId} mono />
      <Fact label={t("accountConfiguration.profile")} value={configuration.selectedEnvironmentProfile} mono />
      {tlsApplies(configuration.launchPreset) && <Fact label={t("accountConfiguration.tls")} value={t(`tls.${configuration.tlsMode}`)} />}
    </dl>
  );
}

function Fact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  const { t } = useI18n();
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 px-3 py-1.5 sm:grid-cols-[10rem_minmax(0,1fr)_auto]">
      <dt className="col-span-2 text-xs text-muted-foreground sm:col-span-1">{label}</dt>
      <dd className={`min-w-0 break-all ${mono ? "font-mono text-xs" : "text-sm"}`}>{value}</dd>
      <dd><CopyButton value={value} label={t("configuration.copy", { field: label })} /></dd>
    </div>
  );
}

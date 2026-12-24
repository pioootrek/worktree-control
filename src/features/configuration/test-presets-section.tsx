"use client";

import { AlertTriangle, ChevronRight, RefreshCw } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ViewEmpty, ViewFailed, ViewLoading } from "@/components/view-state";
import type { ReadFailure } from "@/features/projects/project-management-model";
import { discoveryFailureText } from "@/features/verification/test-run-model";
import { useI18n } from "@/i18n/provider";
import {
  assignedTestProfile, presetParts, readFailureText, timeoutOverride,
  type ConfigurationAccess, type DiscoveredPreset, type PresetDiscovery, type RegistrationConfiguration,
} from "./configuration-model";
import { PresetSettings } from "./preset-settings";
import { Busy, FailureNotice } from "./section-parts";
import type { ConfigurationSession } from "./use-configuration-session";

/** From this many presets on, the list can be filtered. */
const FILTER_FROM = 9;

/** The test presets of a registration as the caller's `test_preset.list` gave them. */
export interface PresetReads {
  discovery: PresetDiscovery | null;
  failure: ReadFailure | null;
  loading: boolean;
  /** Discovers the presets again: a scan of every worktree, so only on the user's request. */
  discover: () => void;
}

/** The test profile and time limit of each preset, worktree by worktree. */
export function TestPresetsSection({ registrationId, mappingVersion, configuration, configurationFailure, session, access, presets }: {
  registrationId: string;
  mappingVersion: number | null;
  configuration: RegistrationConfiguration;
  configurationFailure: ReadFailure | null;
  session: ConfigurationSession | null;
  access: ConfigurationAccess;
  presets: PresetReads;
}) {
  const { t } = useI18n();
  const id = useId();
  const [worktree, setWorktree] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  /** A preset's write in flight: the other presets wait for it. */
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { discovery, failure, loading, discover } = presets;

  if (discovery === null) {
    if (loading) return <ViewLoading shape="table" label={t("accountConfiguration.discovering")} />;
    if (failure) return <ViewFailed title={discoveryFailureText(failure, t)} onRetry={discover} />;
    return (
      <ViewEmpty title={t("configuration.presets.empty")} description={t("configuration.presets.emptyHint")}
        action={<Button type="button" variant="outline" onClick={discover} disabled={!session} data-discover-presets>{t("accountConfiguration.discoverPresets")}</Button>} />
    );
  }

  const trees = discovery.worktrees;
  const tree = trees.find(item => item.worktreePath === worktree) ?? trees[0] ?? null;
  const wanted = query.trim().toLowerCase();
  const filtered = tree !== null && tree.presets.length >= FILTER_FROM && wanted !== "";
  const shown = !tree ? [] : filtered ? tree.presets.filter(preset => preset.id.toLowerCase().includes(wanted)) : tree.presets;
  return (
    <div className="grid min-w-0 gap-3" data-configuration-presets aria-busy={loading}>
      <div className="flex min-w-0 flex-wrap items-end gap-2">
        {tree && trees.length > 1 && (
          <div className="grid min-w-0 grow basis-56 gap-2 sm:max-w-md">
            <Label htmlFor={`${id}-worktree`}>{t("testView.worktree")}</Label>
            <Select value={tree.worktreePath} onValueChange={path => { setWorktree(path); setError(null); }} disabled={busy}>
              <SelectTrigger id={`${id}-worktree`} className="w-full min-w-0 font-mono"><SelectValue /></SelectTrigger>
              <SelectContent>{trees.map(item => <SelectItem key={item.worktreePath} value={item.worktreePath} className="font-mono">{item.worktreePath}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        )}
        {tree && tree.presets.length >= FILTER_FROM && (
          <Input type="search" value={query} onChange={event => setQuery(event.target.value)} aria-label={t("configuration.presets.filter")}
            placeholder={t("configuration.presets.filter")} autoComplete="off" className="min-w-0 grow basis-48 sm:max-w-xs" />
        )}
        <Button type="button" variant="outline" className="ml-auto" onClick={discover} disabled={loading || busy || !session} data-discover-presets>
          {loading ? <Busy /> : <RefreshCw aria-hidden />}{t("configuration.presets.again")}
        </Button>
      </div>
      {failure && (
        <Alert variant="warning" data-presets-failure>
          <AlertTriangle aria-hidden /><AlertDescription>{discoveryFailureText(failure, t)} {t("viewState.stale")}</AlertDescription>
        </Alert>
      )}
      {!tree
        ? <ViewEmpty title={t("accountConfiguration.noWorktrees")} />
        : shown.length === 0
          ? <ViewEmpty title={filtered ? t("configuration.presets.noMatch", { query: query.trim() }) : t("tests.noPresets")}
              action={filtered && <Button type="button" variant="outline" size="sm" onClick={() => setQuery("")}>{t("configuration.presets.clear")}</Button>} />
          : (
            <ul className="min-w-0 divide-y rounded-lg border" aria-label={t("accountConfiguration.presetsOf", { path: tree.worktreePath })} data-preset-worktree={tree.worktreePath}>
              {shown.map(preset => (
                <PresetRow key={`${tree.worktreePath}\n${preset.id}`} preset={preset} configuration={configuration}>
                  <PresetSettings registrationId={registrationId} mappingVersion={mappingVersion} worktreePath={tree.worktreePath} preset={preset}
                    configuration={configuration} configurationFailure={configurationFailure && readFailureText(configurationFailure, t)}
                    session={session} access={access} setError={setError} busy={busy || loading} onPending={setBusy} />
                </PresetRow>
              ))}
            </ul>
          )}
      <FailureNotice message={error} />
    </div>
  );
}

function PresetRow({ preset, configuration, children }: { preset: DiscoveredPreset; configuration: RegistrationConfiguration; children: ReactNode }) {
  const { t, locale } = useI18n();
  const { adapter, name } = presetParts(preset.id);
  const profile = assignedTestProfile(configuration, preset.id);
  const seconds = (timeoutOverride(configuration, preset.id) ?? preset.timeoutMs) / 1000;
  return (
    <Collapsible asChild>
      <li className="min-w-0" data-configuration-preset={preset.id}>
        <CollapsibleTrigger className="group flex min-h-9 w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-sm outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset">
          <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-[state=open]:rotate-90 motion-reduce:transition-none" />
          <span className="flex min-w-0 grow flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <span className="font-mono break-all">{name}</span>
            {adapter && <span className="text-xs text-muted-foreground">{adapter}</span>}
            <span className="text-xs break-all text-muted-foreground sm:ml-auto">
              {profile ?? t("testProfile.automatic")} · {t("configuration.presets.seconds", { seconds: seconds.toLocaleString(locale, { maximumFractionDigits: 3 }) })}
            </span>
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent className="px-3 pt-1 pb-3 sm:pl-9">{children}</CollapsibleContent>
      </li>
    </Collapsible>
  );
}

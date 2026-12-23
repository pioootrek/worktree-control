"use client";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { presetParts, type ConfigurationAccess, type DiscoveredPreset, type RegistrationConfiguration } from "@/features/configuration/configuration-model";
import { PresetSettings } from "@/features/configuration/preset-settings";
import type { ConfigurationSession } from "@/features/configuration/use-configuration-session";
import { useI18n } from "@/i18n/provider";
import { AlertTriangle, LoaderCircle, Play } from "lucide-react";
import { useState } from "react";

import type { Mutate } from "@/features/control-client";

/**
 * Queues one discovered preset in one worktree. Presets come from `test_preset.list`; its `enqueueable` flag is
 * advisory, so it explains and never blocks: the controller decides admission. The preset's settings belong to
 * `PresetSettings`; queueing and a settings write never run at once. Queueing itself is still the test route of D3-7.
 */
export function TestPanel({
  projectId,
  worktreePath,
  presets,
  discoveryError,
  configuration,
  session,
  access,
  mappingVersion,
  onQueued,
  mutate,
  setError,
}: {
  projectId: string;
  worktreePath: string;
  presets: DiscoveredPreset[];
  discoveryError: string | null;
  configuration: RegistrationConfiguration | null;
  session: ConfigurationSession | null;
  access: ConfigurationAccess;
  mappingVersion: number | null;
  onQueued: () => void;
  mutate: Mutate;
  setError: (message: string | null) => void;
}) {
  const { t } = useI18n();
  const [presetId, setPresetId] = useState(presets[0]?.id ?? "");
  const effectivePresetId = presets.some((preset) => preset.id === presetId) ? presetId : presets[0]?.id ?? "";
  const [pending, setPending] = useState(false);
  /** A preset setting is being written: queueing waits, so a run never starts on the configuration it replaces. */
  const [settingsPending, setSettingsPending] = useState(false);
  const selectedPreset = presets.find((preset) => preset.id === effectivePresetId) ?? null;

  const run = async () => {
    if (pending || settingsPending) return;
    setPending(true);
    try {
      await mutate(`/api/projects/${projectId}/tests`, { worktreePath, presetId: effectivePresetId }, t("tests.queuedNotice"));
      onQueued();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="space-y-4" aria-label={t("tests.tab")}>
      {discoveryError ? <Alert variant="destructive"><AlertTriangle aria-hidden /><AlertDescription>{discoveryError}</AlertDescription></Alert> : null}
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <div className="space-y-2">
          <Label htmlFor={`test-preset-${projectId}`}>{t("tests.preset")}</Label>
          <Select value={effectivePresetId} onValueChange={setPresetId} disabled={pending || settingsPending || presets.length === 0}>
            <SelectTrigger id={`test-preset-${projectId}`} className="w-full"><SelectValue placeholder={t("tests.noPresets")} /></SelectTrigger>
            <SelectContent>{presets.map((preset) => {
              const { name, adapter } = presetParts(preset.id);
              return <SelectItem key={preset.id} value={preset.id}>{name} · {adapter}</SelectItem>;
            })}</SelectContent>
          </Select>
        </div>
        <Button onClick={() => void run()} disabled={pending || settingsPending || !effectivePresetId || !worktreePath}>
          {pending ? <LoaderCircle className="animate-spin" aria-hidden /> : <Play aria-hidden />}{t("tests.run")}
        </Button>
      </div>
      {selectedPreset && !selectedPreset.enqueueable && <p className="text-sm text-muted-foreground" data-preset-not-enqueueable>{t("tests.notEnqueueable")}</p>}
      {selectedPreset ? (
        <details className="space-y-2 rounded-md border bg-muted/50 p-3"><summary className="cursor-pointer text-sm">{t("testView.advanced")}</summary>
          <PresetSettings key={selectedPreset.id} registrationId={projectId} mappingVersion={mappingVersion} worktreePath={worktreePath} preset={selectedPreset}
            configuration={configuration} session={session} access={access} setError={setError} busy={pending} onPending={setSettingsPending} />
        </details>
      ) : null}
      {presets.length === 0 && !discoveryError ? <p className="text-sm text-muted-foreground">{t("tests.noPresets")}</p> : null}
    </section>
  );
}

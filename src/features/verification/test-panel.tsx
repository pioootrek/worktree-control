"use client";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { presetParts, type ConfigurationAccess, type DiscoveredPreset, type RegistrationConfiguration } from "@/features/configuration/configuration-model";
import { PresetSettings } from "@/features/configuration/preset-settings";
import type { ConfigurationSession } from "@/features/configuration/use-configuration-session";
import { useI18n } from "@/i18n/provider";
import { AlertTriangle, LoaderCircle, Play } from "lucide-react";
import { useRef, useState } from "react";

import { testRunFailureMessage, type TestRunSession } from "./test-run-session";

/**
 * What a dashboard hands its enqueue controls (D3-7): the session that sends `test_run.enqueue` (bound to the tab's
 * coordination session, which becomes the run's originating session) and the exact own claim to present. A claim is
 * never acquired for a test: `reservation` resolves the ID of this session's own claim when it pins the same
 * worktree, and null otherwise; the controller still decides, and refuses a worktree another session reserved.
 */
export interface EnqueueControls {
  session: TestRunSession | null;
  reservation: (registrationId: string, worktreePath: string) => Promise<string | null>;
  /** Runs changed: the dashboard reads them again. */
  onQueued?: () => void;
}

/**
 * Queues one discovered preset in one worktree. Presets come from `test_preset.list`; its `enqueueable` flag is
 * advisory, so it explains and never blocks: the controller decides admission. The preset's settings belong to
 * `PresetSettings`; queueing and a settings write never run at once. Queueing is `test_run.enqueue` (D3-7) with the
 * registration's mapping version and, when this session's own claim pins the worktree, that claim's ID.
 *
 * A failed enqueue or settings write is shown here, beside the control that sent it, and announced: the panel lives
 * in a modal dialog, so the dashboard's own error line behind it would be neither seen nor read. The panel is keyed
 * by its target, so an error never outlives the worktree it was about.
 *
 * `discoveryError` means no usable presets (not discovered yet, refused, failed with nothing kept); `discoveryWarning`
 * means the presets shown are the last ones discovered and may be stale. `configurationFailure` is the fixed text of
 * the last failed configuration read, so the settings say whether they are unknown or possibly stale.
 */
export function TestPanel({
  projectId,
  worktreePath,
  presets,
  discoveryError,
  discoveryWarning,
  configuration,
  configurationFailure,
  session,
  access,
  mappingVersion,
  onQueued,
  enqueue,
}: {
  projectId: string;
  worktreePath: string;
  presets: DiscoveredPreset[];
  discoveryError: string | null;
  discoveryWarning: string | null;
  configuration: RegistrationConfiguration | null;
  configurationFailure: string | null;
  session: ConfigurationSession | null;
  access: ConfigurationAccess;
  mappingVersion: number | null;
  onQueued: () => void;
  enqueue: EnqueueControls;
}) {
  const { t } = useI18n();
  const [presetId, setPresetId] = useState(presets[0]?.id ?? "");
  const effectivePresetId = presets.some((preset) => preset.id === presetId) ? presetId : presets[0]?.id ?? "";
  const [pending, setPending] = useState(false);
  /** Set before the first await: a second click before the re-render sends nothing. */
  const sending = useRef(false);
  /** A preset setting is being written: queueing waits, so a run never starts on the configuration it replaces. */
  const [settingsPending, setSettingsPending] = useState(false);
  const selectedPreset = presets.find((preset) => preset.id === effectivePresetId) ?? null;
  /** The last failure of this panel's own requests (an enqueue, a preset write), shown inside the dialog. */
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    const testSession = enqueue.session;
    if (sending.current || pending || settingsPending || !testSession) return;
    sending.current = true;
    setPending(true);
    setError(null);
    try {
      // The exact own claim, read now: a claim that cannot be read is never guessed, and nothing is sent.
      let reservationId: string | null;
      try { reservationId = await enqueue.reservation(projectId, worktreePath); } catch {
        setError(t("tests.reservationUnknown"));
        return;
      }
      await testSession.write("test_run.enqueue", {
        registrationId: projectId, worktreePath, presetId: effectivePresetId,
        ...(mappingVersion === null ? {} : { expectedMappingVersion: mappingVersion }),
        ...(reservationId === null ? {} : { reservationId }),
      }, t("tests.queuedNotice"));
      enqueue.onQueued?.();
      onQueued();
    } catch (cause) {
      setError(testRunFailureMessage(cause, t("projectManage.failure.failed")));
    } finally {
      sending.current = false;
      setPending(false);
    }
  };

  return (
    <section className="space-y-4" aria-label={t("tests.tab")}>
      {discoveryError ? <Alert variant="destructive" data-discovery-error><AlertTriangle aria-hidden /><AlertDescription>{discoveryError}</AlertDescription></Alert> : null}
      {discoveryWarning ? <Alert variant="warning" role="status" data-discovery-stale><AlertTriangle aria-hidden /><AlertTitle>{t("tests.discoveryStale")}</AlertTitle><AlertDescription>{discoveryWarning}</AlertDescription></Alert> : null}
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <div className="space-y-2">
          <Label htmlFor={`test-preset-${projectId}`}>{t("tests.preset")}</Label>
          <Select value={effectivePresetId} onValueChange={setPresetId} disabled={pending || settingsPending || presets.length === 0}>
            <SelectTrigger id={`test-preset-${projectId}`} className="w-full min-w-0 *:data-[slot=select-value]:min-w-0"><SelectValue placeholder={t("tests.noPresets")} /></SelectTrigger>
            <SelectContent position="popper" className="max-w-[calc(100vw-2rem)]">{presets.map((preset) => {
              const { name, adapter } = presetParts(preset.id);
              return <SelectItem key={preset.id} value={preset.id}><span className="truncate" title={preset.id}>{name} · {adapter}</span></SelectItem>;
            })}</SelectContent>
          </Select>
        </div>
        <Button onClick={() => void run()} disabled={pending || settingsPending || !effectivePresetId || !worktreePath || !enqueue.session}>
          {pending ? <LoaderCircle className="animate-spin" aria-hidden /> : <Play aria-hidden />}{t("tests.run")}
        </Button>
      </div>
      {selectedPreset && !selectedPreset.enqueueable && <p className="text-sm text-muted-foreground" data-preset-not-enqueueable>{t("tests.notEnqueueable")}</p>}
      {selectedPreset ? (
        <details className="space-y-2 rounded-md border bg-muted/50 p-3"><summary className="cursor-pointer text-sm">{t("testView.advanced")}</summary>
          <PresetSettings key={selectedPreset.id} registrationId={projectId} mappingVersion={mappingVersion} worktreePath={worktreePath} preset={selectedPreset}
            configuration={configuration} configurationFailure={configurationFailure} session={session} access={access} setError={setError}
            busy={pending} onPending={setSettingsPending} />
        </details>
      ) : null}
      {presets.length === 0 && !discoveryError ? <p className="text-sm text-muted-foreground">{t("tests.noPresets")}</p> : null}
      {error ? <Alert variant="destructive" role="alert" data-test-panel-error><AlertTriangle aria-hidden /><AlertDescription className="break-words">{error}</AlertDescription></Alert> : null}
    </section>
  );
}

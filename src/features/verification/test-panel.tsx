"use client";

import { Combobox } from "@/components/combobox";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { presetParts, type ConfigurationAccess, type DiscoveredPreset, type RegistrationConfiguration } from "@/features/configuration/configuration-model";
import { PresetSettings } from "@/features/configuration/preset-settings";
import type { ConfigurationSession } from "@/features/configuration/use-configuration-session";
import { useI18n } from "@/i18n/provider";
import { AlertTriangle, LoaderCircle, Play } from "lucide-react";
import { type KeyboardEvent, type RefObject, useRef, useState } from "react";

import { enqueueTest, type EnqueueControls } from "./enqueue-test";
import { lastTestChoice, rememberTestChoice } from "./test-choice";

export type { EnqueueControls };

/** Enter on a closed list of a test's choice starts the test; Space opens the list. */
export function startOnEnter(event: KeyboardEvent<HTMLElement>, start: HTMLButtonElement | null) {
  // React also hands over what happens in the open list, which stands outside this element.
  if (event.key !== "Enter" || !event.currentTarget.contains(event.target as Node)) return;
  event.preventDefault();
  // The Enter that chose an item may still be held down when its list has closed.
  if (!event.repeat) start?.click();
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
  startRef,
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
  /** The button that starts the test, for the choices above this panel. */
  startRef: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useI18n();
  const [presetId, setPresetId] = useState(() => lastTestChoice(enqueue.session?.owner, projectId)?.presetId ?? "");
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
    if (sending.current || pending || settingsPending || !enqueue.session) return;
    sending.current = true;
    setPending(true);
    setError(null);
    const failure = await enqueueTest(enqueue, { registrationId: projectId, worktreePath, presetId: effectivePresetId, mappingVersion }, t);
    sending.current = false;
    setPending(false);
    if (failure !== null) return setError(failure);
    rememberTestChoice(enqueue.session.owner, projectId, { worktreePath, presetId: effectivePresetId });
    onQueued();
  };

  return (
    <section className="space-y-4" aria-label={t("tests.tab")}>
      {discoveryError ? <Alert variant="destructive" data-discovery-error><AlertTriangle aria-hidden /><AlertDescription>{discoveryError}</AlertDescription></Alert> : null}
      {discoveryWarning ? <Alert variant="warning" role="status" data-discovery-stale><AlertTriangle aria-hidden /><AlertTitle>{t("tests.discoveryStale")}</AlertTitle><AlertDescription>{discoveryWarning}</AlertDescription></Alert> : null}
      <div onKeyDown={(event) => startOnEnter(event, startRef.current)}>
        <Combobox label={t("tests.preset")} value={selectedPreset?.id ?? null} onValueChange={setPresetId} placeholder={t("tests.noPreset")}
          disabled={pending || settingsPending || presets.length === 0} className="w-full sm:w-full sm:max-w-none"
          items={presets.map(({ id }) => {
            const { name, adapter } = presetParts(id);
            return { value: id, label: adapter ? `${name} · ${adapter}` : name };
          })} />
      </div>
      {selectedPreset && !selectedPreset.enqueueable && <p className="text-sm text-muted-foreground" data-preset-not-enqueueable>{t("tests.notEnqueueable")}</p>}
      {selectedPreset ? (
        <details className="space-y-2"><summary className="cursor-pointer text-sm text-muted-foreground">{t("testView.advanced")}</summary>
          <PresetSettings key={selectedPreset.id} registrationId={projectId} mappingVersion={mappingVersion} worktreePath={worktreePath} preset={selectedPreset}
            configuration={configuration} configurationFailure={configurationFailure} session={session} access={access} setError={setError}
            busy={pending} onPending={setSettingsPending} />
        </details>
      ) : null}
      {presets.length === 0 && !discoveryError ? <p className="text-sm text-muted-foreground">{t("tests.noPresets")}</p> : null}
      {error ? <Alert variant="destructive" role="alert" data-test-panel-error><AlertTriangle aria-hidden /><AlertDescription className="break-words">{error}</AlertDescription></Alert> : null}
      <div className="flex items-center justify-end gap-3">
        <p className="text-xs text-muted-foreground max-sm:hidden"><Kbd>Enter</Kbd> {t("tests.enterStarts")}</p>
        <Button ref={startRef} onClick={() => void run()} disabled={pending || settingsPending || !effectivePresetId || !worktreePath || !enqueue.session}>
          {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <Play aria-hidden />}{t("tests.run")}
        </Button>
      </div>
    </section>
  );
}

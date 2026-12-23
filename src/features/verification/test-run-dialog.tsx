"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Play } from "lucide-react";
import type { Mutate } from "@/features/control-client";
import { useI18n } from "@/i18n/provider";
import type { TranslationKey } from "@/i18n/messages";
import type { ReadFailure } from "@/features/projects/project-management-model";
import { presetsIn, readFailureText, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { ConfigurationControls } from "@/features/configuration/use-configuration-session";
import { TestPanel } from "./test-panel";

/** What a failed `test_preset.list` says: discovery runs on its own triggers, so the configuration-read text would mislead. */
const DISCOVERY_KEYS: Readonly<Record<ReadFailure, TranslationKey>> = Object.freeze({
  access: "tests.discovery.access",
  busy: "tests.discovery.busy",
  unavailable: "tests.discovery.unavailable",
  failed: "tests.discovery.failed",
});

/**
 * Queues a test from the installation dashboard. A failed enqueue or preset write is shown inside the dialog by
 * `TestPanel`, never through the dashboard's error line behind the modal; `setError` is accepted for the caller's
 * sake and not used.
 */
export function TestRunDialog({ snapshots, configuration, mutate }: {
  snapshots: ConfiguredSnapshot[]; configuration: ConfigurationControls; mutate: Mutate; setError?: (message: string | null) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><Button disabled={!snapshots.length}><Play aria-hidden />{t("tests.run")}</Button></DialogTrigger>
    <DialogContent closeLabel={t("common.close")} className="sm:max-w-lg">
      <DialogHeader><DialogTitle>{t("tests.run")}</DialogTitle><DialogDescription>{t("testView.runDescription")}</DialogDescription></DialogHeader>
      {open ? <RunForm snapshots={snapshots} configuration={configuration} mutate={mutate} onQueued={() => setOpen(false)} /> : null}
    </DialogContent>
  </Dialog>;
}

function RunForm({ snapshots, configuration, mutate, onQueued }: {
  snapshots: ConfiguredSnapshot[]; configuration: ConfigurationControls; mutate: Mutate; onQueued: () => void;
}) {
  const { t } = useI18n();
  const [projectId, setProjectId] = useState(snapshots[0]?.project.id ?? "");
  const snapshot = snapshots.find((s) => s.project.id === projectId) ?? snapshots[0];
  const [path, setPath] = useState("");
  const candidates = snapshot.worktrees.filter((w) => !w.prunable);
  const selected = candidates.find((w) => w.path === path) ?? candidates.find((w) => w.path === snapshot.project.selectedWorktreePath) ?? candidates[0];
  const presets = selected ? presetsIn(snapshot.presets, selected.path) : null;
  // Presets not discovered yet, refused or failed with nothing kept leave none to offer, and say why. A failure that
  // kept the last discovery leaves its presets usable and marks them as possibly stale. A worktree the discovery
  // does not cover is not yet discovered, not empty. A Git discovery error of the snapshot is always shown.
  const presetsFailure = snapshot.presetsFailure ? t(DISCOVERY_KEYS[snapshot.presetsFailure]) : null;
  const presetsProblem = snapshot.presets === null
    ? presetsFailure ?? t("tests.discoveryPending")
    : selected && presets === null ? t("tests.worktreeNotDiscovered") : null;
  const discoveryError = [presetsProblem, snapshot.discoveryError ?? null].filter((part): part is string => !!part).join(" ") || null;
  const discoveryWarning = snapshot.presets !== null ? presetsFailure : null;
  // A configuration kept beside a failed read is possibly stale; none at all is unknown (`PresetSettings` says which).
  const configurationFailure = snapshot.configurationFailure ? readFailureText(snapshot.configurationFailure, t) : null;
  return <div className="min-w-0 space-y-4">
    <div className="space-y-2"><Label htmlFor="run-project">{t("aggregate.project")}</Label>
      <Select value={snapshot.project.id} onValueChange={(id) => { setProjectId(id); setPath(""); }}>
        <SelectTrigger id="run-project" className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>{snapshots.map((s) => <SelectItem key={s.project.id} value={s.project.id}>{s.project.name}</SelectItem>)}</SelectContent>
      </Select>
    </div>
    <div className="space-y-2"><Label htmlFor="run-worktree">{t("testView.worktree")}</Label>
      <Select value={selected?.path ?? ""} onValueChange={setPath} disabled={!candidates.length}>
        <SelectTrigger id="run-worktree" className="w-full min-w-0 *:data-[slot=select-value]:min-w-0"><SelectValue placeholder={t("project.noWorktree")} /></SelectTrigger>
        <SelectContent position="popper" className="max-w-[calc(100vw-2rem)]">{candidates.map((w) => <SelectItem key={w.path} value={w.path}><span className="truncate" title={w.path}>{w.branch ?? "detached HEAD"} · {w.shortHead}</span></SelectItem>)}</SelectContent>
      </Select>
    </div>
    <TestPanel key={JSON.stringify([snapshot.project.id, selected?.path])} projectId={snapshot.project.id} worktreePath={selected?.path ?? ""} presets={presets?.presets ?? []}
      discoveryError={discoveryError} discoveryWarning={discoveryWarning}
      configuration={snapshot.configuration} configurationFailure={configurationFailure} session={configuration.session} access={configuration.access} mappingVersion={configuration.mappingVersion(snapshot.project.id)}
      mutate={mutate} onQueued={onQueued} />
  </div>;
}

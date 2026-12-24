"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { registrationTarget } from "@/features/system/system-model";
import { systemFailureMessage, type SystemSession } from "@/features/system/system-session";
import type { DiffRecord } from "@/lib/diff";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import type { RuntimePhase } from "@/shared/contracts";
import { DEFAULT_GODOT_WEB_CONFIG, type GodotWebConfig } from "@/shared/contracts/godot-web";
import { serverActive } from "./configuration-model";
import { Busy, ChangePreview, DraftConflict, FailureNotice, FormActions } from "./section-parts";
import { useSavedDraft } from "./use-saved-draft";

const lines = (value: string) => value.split("\n").map(line => line.trim()).filter(Boolean);

interface Draft {
  kind: GodotWebConfig["exporter"]["kind"];
  preset: string;
  godotExecutable: string;
  command: string;
  outputDirectory: string;
  paths: string;
  ignore: string;
  debounceMs: string;
  liveReload: boolean;
  crossOriginIsolation: boolean;
}

function draftFrom(config: GodotWebConfig | null): Draft {
  const value = config ?? DEFAULT_GODOT_WEB_CONFIG;
  return {
    kind: value.exporter.kind,
    preset: value.exporter.kind === "preset" ? value.exporter.preset : "Web",
    godotExecutable: value.exporter.kind === "preset" ? value.exporter.godotExecutable : "godot",
    command: value.exporter.kind === "command" ? value.exporter.command.join("\n") : "",
    outputDirectory: value.exporter.kind === "command" ? value.exporter.outputDirectory : "",
    paths: value.watch.paths.join("\n"),
    ignore: value.watch.ignore.join("\n"),
    debounceMs: String(value.watch.debounceMs),
    liveReload: value.liveReload,
    crossOriginIsolation: value.crossOriginIsolation,
  };
}

const watchedPaths = (draft: Draft) => { const paths = lines(draft.paths); return paths.length ? paths : ["."]; };

const FIELDS: Readonly<Record<keyof Draft, TranslationKey>> = {
  kind: "godotWeb.exporter", preset: "godotWeb.field.preset", godotExecutable: "godotWeb.field.godot", command: "godotWeb.field.command",
  outputDirectory: "godotWeb.outputDirectory", paths: "godotWeb.field.paths", ignore: "godotWeb.field.ignore", debounceMs: "godotWeb.debounce",
  liveReload: "godotWeb.liveReload", crossOriginIsolation: "godotWeb.isolation",
};

/** The Godot Web preview of one registration (`godot_web.configure`): an explicit choice for a stopped Godot project; the server validates every field. */
export function GodotWebSection({ name, registrationId, mappingVersion, configured, config, phase, session, writable = true, onSaved, onCancel }: {
  name: string;
  registrationId: string;
  mappingVersion: number | null;
  /** The registration uses the `godot-web` launch preset. */
  configured: boolean;
  /** The saved configuration; undefined when it was not released, so saving replaces what this form cannot show. */
  config: GodotWebConfig | null | undefined;
  phase: RuntimePhase;
  session: SystemSession | null;
  /** False when the permissions deny `config:write`: the form then only shows. */
  writable?: boolean;
  onSaved?: () => void;
  /** A dialog's way out; without it the section offers to discard its changes. */
  onCancel?: () => void;
}) {
  const { t } = useI18n();
  const [pending, setPending] = useState<"save" | "disable" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  /** False once closed: a late answer must not close a dialog opened again. */
  const shown = useRef(true);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  const { draft, before, after, changed, theirs, update, reset, keep } = useSavedDraft(draftFrom(config ?? null), (settings): DiffRecord => {
    const preset = settings.kind === "preset";
    const flag = (on: boolean) => t(on ? "configuration.on" : "configuration.off");
    return {
      kind: t(preset ? "godotWeb.exporterPreset" : "godotWeb.exporterCommand"),
      preset: preset ? settings.preset.trim() : null,
      godotExecutable: preset ? settings.godotExecutable.trim() || "godot" : null,
      command: preset ? null : lines(settings.command).join("\n"),
      outputDirectory: preset ? null : settings.outputDirectory.trim(),
      paths: watchedPaths(settings).join("\n"),
      ignore: lines(settings.ignore).join("\n") || null,
      debounceMs: settings.debounceMs.trim(),
      liveReload: flag(settings.liveReload),
      crossOriginIsolation: flag(settings.crossOriginIsolation),
    };
  });
  const active = serverActive(phase);
  const hidden = configured && config === undefined;
  // Without a saved configuration, or with one nobody may read, the form as it stands is the change.
  const savable = !configured || hidden || changed;
  const id = (part: string) => `godot-web-${part}-${registrationId}`;
  const fieldLabel = (field: string) => t(FIELDS[field as keyof Draft]);

  const submit = async (next: unknown, kind: "save" | "disable", message: string) => {
    if (!session) { setFailure(t("dashboard.sessionPending")); return; }
    setPending(kind);
    setFailure(null);
    try {
      await session.write("godot_web.configure", { ...registrationTarget(registrationId, mappingVersion), config: next }, message);
      if (shown.current) onSaved?.();
    } catch (cause) {
      setFailure(systemFailureMessage(cause, t("projectManage.failure.failed")));
    } finally {
      setPending(null);
    }
  };

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (active || pending !== null || !writable || !savable || theirs) return;
    const debounceMs = Number(draft.debounceMs);
    if (!Number.isInteger(debounceMs) || debounceMs < 100 || debounceMs > 10_000) { setFailure(t("godotWeb.invalidNumber")); return; }
    const exporter = draft.kind === "preset"
      ? { kind: "preset", preset: draft.preset.trim(), godotExecutable: draft.godotExecutable.trim() || "godot" }
      : { kind: "command", command: lines(draft.command), outputDirectory: draft.outputDirectory.trim() };
    void submit({
      exporter,
      watch: { paths: watchedPaths(draft), ignore: lines(draft.ignore), debounceMs },
      liveReload: draft.liveReload,
      crossOriginIsolation: draft.crossOriginIsolation,
    }, "save", t("godotWeb.saved", { name }));
  };

  return (
    <form className="grid min-w-0 gap-4" onSubmit={save} data-godot-web-section>
      {hidden && <p className="rounded-lg border border-warning-foreground/25 bg-warning px-3 py-2 text-sm text-warning-foreground" data-godot-config-hidden>{t("godotWeb.configHidden")}</p>}
      <fieldset className="grid min-w-0 gap-4" disabled={!writable}>
        <div className="grid gap-2">
          <Label htmlFor={id("exporter")}>{t("godotWeb.exporter")}</Label>
          <Select value={draft.kind} onValueChange={value => update({ kind: value as Draft["kind"] })} disabled={!writable}>
            <SelectTrigger id={id("exporter")} className="w-full max-w-md"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="preset">{t("godotWeb.exporterPreset")}</SelectItem>
              <SelectItem value="command">{t("godotWeb.exporterCommand")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {draft.kind === "preset" ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid content-start gap-2">
              <Label htmlFor={id("preset")}>{t("godotWeb.presetName")}</Label>
              <Input id={id("preset")} value={draft.preset} onChange={event => update({ preset: event.target.value })} required maxLength={80} />
            </div>
            <div className="grid content-start gap-2">
              <Label htmlFor={id("godot")}>{t("godotWeb.godotExecutable")}</Label>
              <Input id={id("godot")} className="font-mono" value={draft.godotExecutable} onChange={event => update({ godotExecutable: event.target.value })} maxLength={255} />
            </div>
          </div>
        ) : (
          <>
            <div className="grid gap-2">
              <Label htmlFor={id("command")}>{t("godotWeb.command")}</Label>
              <Textarea id={id("command")} className="min-h-20 font-mono" value={draft.command} onChange={event => update({ command: event.target.value })} required aria-describedby={id("command-hint")} spellCheck={false} />
              <p id={id("command-hint")} className="max-w-prose text-xs text-muted-foreground">{t("godotWeb.commandHint")}</p>
            </div>
            <div className="grid gap-2">
              <Label htmlFor={id("output")}>{t("godotWeb.outputDirectory")}</Label>
              <Input id={id("output")} className="font-mono" value={draft.outputDirectory} onChange={event => update({ outputDirectory: event.target.value })} required maxLength={240} placeholder="exports/web" />
            </div>
          </>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="grid content-start gap-2">
            <Label htmlFor={id("paths")}>{t("godotWeb.watchPaths")}</Label>
            <Textarea id={id("paths")} className="font-mono" value={draft.paths} onChange={event => update({ paths: event.target.value })} aria-describedby={id("watch-hint")} spellCheck={false} />
          </div>
          <div className="grid content-start gap-2">
            <Label htmlFor={id("ignore")}>{t("godotWeb.watchIgnore")}</Label>
            <Textarea id={id("ignore")} className="font-mono" value={draft.ignore} onChange={event => update({ ignore: event.target.value })} aria-describedby={id("watch-hint")} spellCheck={false} />
          </div>
          <p id={id("watch-hint")} className="max-w-prose text-xs text-muted-foreground sm:col-span-2">{t("godotWeb.watchHint")}</p>
        </div>
        <div className="grid gap-2 sm:w-48">
          <Label htmlFor={id("debounce")}>{t("godotWeb.debounce")}</Label>
          <Input id={id("debounce")} type="number" min={100} max={10000} value={draft.debounceMs} onChange={event => update({ debounceMs: event.target.value })} />
        </div>
        <div className="flex items-center gap-3">
          <Switch id={id("reload")} checked={draft.liveReload} onCheckedChange={liveReload => update({ liveReload })} />
          <Label htmlFor={id("reload")}>{t("godotWeb.liveReload")}</Label>
        </div>
        <div className="grid gap-1">
          <div className="flex items-center gap-3">
            <Switch id={id("isolation")} checked={draft.crossOriginIsolation} onCheckedChange={crossOriginIsolation => update({ crossOriginIsolation })} aria-describedby={id("isolation-hint")} />
            <Label htmlFor={id("isolation")}>{t("godotWeb.isolation")}</Label>
          </div>
          <p id={id("isolation-hint")} className="max-w-prose text-xs text-muted-foreground">{t("godotWeb.isolationHint")}</p>
        </div>
      </fieldset>
      {!writable && <p className="text-sm text-muted-foreground" data-configuration-denied="godot">{t("configuration.writeDenied")}</p>}
      {theirs
        ? <DraftConflict theirs={theirs} mine={after} fieldLabel={fieldLabel} onTakeTheirs={reset} onKeepMine={keep} />
        : writable && !hidden && savable && (
          <ChangePreview before={configured ? before : {}} after={after} fieldLabel={fieldLabel} note={active ? null : t("configuration.nextStart")} />
        )}
      {active && <p className="text-sm text-warning-foreground" role="status">{t("godotWeb.stopFirst")}</p>}
      <FailureNotice message={failure} />
      {writable && (
        <FormActions>
          {configured && (
            <Button type="button" variant="outline" className="mr-auto" disabled={active || pending !== null}
              onClick={() => void submit(null, "disable", t("godotWeb.disabled", { name }))}>
              {pending === "disable" && <Busy />}{t("godotWeb.disable")}
            </Button>
          )}
          {onCancel
            ? <Button type="button" variant="ghost" onClick={onCancel}>{t("common.cancel")}</Button>
            : changed && <Button type="button" variant="ghost" onClick={reset} disabled={pending !== null}>{t("configuration.discard")}</Button>}
          <Button type="submit" disabled={active || pending !== null || !savable || theirs !== null}>{pending === "save" && <Busy />}{t("godotWeb.save")}</Button>
        </FormActions>
      )}
      {writable && configured && <p className="text-xs text-muted-foreground">{t("godotWeb.disableHint")}</p>}
    </form>
  );
}

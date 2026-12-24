"use client";

import { useId, useState } from "react";
import { AlertTriangle, LoaderCircle } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useI18n } from "@/i18n/provider";
import {
  assignedTestProfile, offered, timeoutOverride,
  type ConfigurationAccess, type DiscoveredPreset, type RegistrationConfiguration,
} from "./configuration-model";
import type { ConfigurationSession } from "./use-configuration-session";

/** The select value of "no assignment": the controller chooses the profile for the preset. */
const AUTOMATIC = "__automatic";
/** The contract's bounds of a timeout override (`configuration-fields.ts`): whole milliseconds. */
const MAX_TIMEOUT_MS = 86_400_000;
/** Seconds with at most three decimals (a point or a comma), so every millisecond can be typed. */
const SECONDS_DRAFT = /^(\d{1,5})(?:[.,](\d{1,3}))?$/;

/** The exact draft text of a timeout in whole milliseconds: `400` is `0.4`, `120000` is `120`. */
function draftOf(ms: number | null): string {
  if (ms === null) return "";
  const fraction = ms % 1000;
  return `${Math.trunc(ms / 1000)}${fraction === 0 ? "" : `.${String(fraction).padStart(3, "0").replace(/0+$/, "")}`}`;
}

/** The milliseconds a draft names, null for an empty draft, or "invalid" for anything the contract would refuse. */
function draftMs(text: string): number | null | "invalid" {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const match = SECONDS_DRAFT.exec(trimmed);
  if (!match) return "invalid";
  const ms = Number(match[1]) * 1000 + Number((match[2] ?? "").padEnd(3, "0"));
  return ms >= 1 && ms <= MAX_TIMEOUT_MS ? ms : "invalid";
}

/**
 * One discovered preset's settings (D3-6): its test environment profile (`test_preset.assign_profile`, a profile
 * name or none for the controller's own choice) and its timeout override (`preset.timeout_set` with the revision it
 * was decided on, for a preset discovered in this worktree; none removes the override). Both are structure,
 * `config:write`; neither touches a literal value or enqueues anything. The values shown come from `config.read`.
 *
 * `busy` is another request of the same panel in flight (an enqueue, another preset's write): the controls wait for
 * it, and `onPending` tells the panel while a write of this preset runs, so nothing is queued against the
 * configuration it is changing. The timeout draft follows the saved override whenever that changes. A failed write
 * reports its text through `setError`; a new write first clears it with null.
 *
 * `configuration` null means the settings are unknown (not read yet, or refused), never "automatic" or "no
 * override": the controls then say so and offer nothing. `configurationFailure` is the fixed text of the last failed
 * read; beside a configuration it marks that configuration as possibly stale. Timeouts are whole milliseconds and
 * shown exactly in seconds with up to three decimals, never rounded.
 */
export function PresetSettings({
  registrationId, mappingVersion, worktreePath, preset, configuration, configurationFailure = null, session, access, setError, busy = false, onPending,
}: {
  registrationId: string;
  mappingVersion: number | null;
  worktreePath: string;
  preset: DiscoveredPreset;
  configuration: RegistrationConfiguration | null;
  /** The fixed text of the last failed configuration read, if any. */
  configurationFailure?: string | null;
  session: ConfigurationSession | null;
  access: ConfigurationAccess;
  setError: (message: string | null) => void;
  busy?: boolean;
  onPending?: (pending: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const known = configuration !== null;
  const assigned = assignedTestProfile(configuration, preset.id);
  const override = timeoutOverride(configuration, preset.id);
  /** Exact seconds for text: up to three decimals, no grouping, so `0.4` and `86400` read as they are typed. */
  const secondsText = (ms: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 3, useGrouping: false }).format(ms / 1000);
  const [seconds, setSeconds] = useState(draftOf(override));
  // The draft follows the saved override (a write here or elsewhere), never a stale one.
  const [shownOverride, setShownOverride] = useState(override);
  if (shownOverride !== override) {
    setShownOverride(override);
    setSeconds(draftOf(override));
  }
  const [pending, setPending] = useState<"profile" | "timeout" | null>(null);
  const writable = offered(access.write) && known && session !== null;
  const locked = pending !== null || busy;
  const uid = useId();
  const profiles = configuration?.testEnvironmentProfiles ?? [];
  const profile = profiles.find(candidate => candidate.name === assigned) ?? null;
  const mapping = mappingVersion === null ? {} : { expectedMappingVersion: mappingVersion };
  // Unique per mounted control, so the same preset in two worktrees never shares a label or description.
  const id = (part: string) => `preset-${part}-${uid}`;
  const draft = draftMs(seconds);
  const timeoutValid = draft !== "invalid";
  const parsedMs = draft === "invalid" ? null : draft;

  const run = async (kind: "profile" | "timeout", work: (current: ConfigurationSession, from: RegistrationConfiguration) => Promise<unknown>) => {
    if (!session || !configuration) return setError(t("dashboard.sessionPending"));
    if (locked) return;
    setError(null);
    setPending(kind);
    onPending?.(true);
    try { await work(session, configuration); } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setPending(null); onPending?.(false); }
  };

  const assign = (value: string) => {
    const name = value === AUTOMATIC ? null : value;
    void run("profile", current => current.write("test_preset.assign_profile", { registrationId, ...mapping, presetId: preset.id, name },
      name === null ? t("testProfile.automaticAssigned") : t("testProfile.assigned", { profile: name })));
  };

  const saveTimeout = (timeoutMs: number | null) => {
    void run("timeout", (current, from) => current.write("preset.timeout_set", {
      registrationId, ...mapping, worktreePath, presetId: preset.id, timeoutMs, expectedRevision: from.revision,
    }, timeoutMs === null ? t("presetTimeout.cleared") : t("presetTimeout.saved", { seconds: secondsText(timeoutMs) })));
  };

  return (
    <div className="space-y-3" data-preset-settings={preset.id} data-preset-configuration={known ? (configurationFailure ? "stale" : "current") : "unknown"}>
      {!known && (
        <Alert variant="warning" role="status">
          <AlertTriangle aria-hidden />
          <AlertTitle>{t("presetSettings.unknownTitle")}</AlertTitle>
          <AlertDescription>{configurationFailure ?? t("presetSettings.notRead")}</AlertDescription>
        </Alert>
      )}
      {known && configurationFailure && (
        <Alert variant="warning" role="status">
          <AlertTriangle aria-hidden />
          <AlertTitle>{t("configuration.stale")}</AlertTitle>
          <AlertDescription>{configurationFailure}</AlertDescription>
        </Alert>
      )}
      <div className="space-y-2">
        <Label htmlFor={id("profile")}>{t("testProfile.label")}</Label>
        {/* An unknown configuration has no value: the placeholder says unknown, never "automatic". */}
        <Select value={known ? (assigned ?? AUTOMATIC) : ""} onValueChange={assign} disabled={!writable || locked}>
          <SelectTrigger id={id("profile")} className="w-full sm:w-72" aria-describedby={id("profile-hint")}>
            <SelectValue placeholder={t("presetSettings.unknownValue")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={AUTOMATIC}>{t("testProfile.automatic")}</SelectItem>
            {profiles.map(candidate => <SelectItem key={candidate.name} value={candidate.name}>{candidate.name}</SelectItem>)}
            {assigned !== null && profile === null && <SelectItem value={assigned}>{assigned}</SelectItem>}
          </SelectContent>
        </Select>
        <p id={id("profile-hint")} className="text-xs text-muted-foreground">
          {!known
            ? t("presetSettings.unknownHint")
            : profile === null
            ? t(assigned === null ? "testProfile.automaticHint" : "testProfile.unknown")
            : <>
                {profile.policy.mode === "inherit-server-profile" ? t("testProfile.inherits", { profile: profile.policy.serverProfile ?? "" }) : t("testProfile.clean")}
                {" · "}{t("testProfile.nodeEnv", { value: profile.nodeEnv ?? "—" })}
                {profile.requiredVariables.length > 0 ? ` · ${t("testProfile.required", { names: profile.requiredVariables.join(", ") })}` : ""}
              </>}
        </p>
      </div>
      <form className="space-y-2" onSubmit={event => { event.preventDefault(); if (writable && parsedMs !== null && parsedMs !== override) saveTimeout(parsedMs); }}>
        <Label htmlFor={id("timeout")}>{t("presetTimeout.label")}</Label>
        <div className="flex flex-wrap items-center gap-2">
          <Input id={id("timeout")} className="w-32" inputMode="decimal" value={seconds} onChange={event => setSeconds(event.target.value)}
            placeholder={known ? draftOf(override ?? preset.timeoutMs) : ""} readOnly={!writable} aria-invalid={!timeoutValid}
            aria-describedby={id("timeout-hint")} />
          {writable && <>
            <Button type="submit" size="sm" variant="secondary" disabled={locked || parsedMs === null || parsedMs === override}>
              {pending === "timeout" && <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />}{t("common.save")}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={locked || override === null} onClick={() => saveTimeout(null)}>
              {t("presetTimeout.useDefault")}
            </Button>
          </>}
        </div>
        <p id={id("timeout-hint")} className="text-xs text-muted-foreground">
          {!known
            ? t("presetTimeout.unknownHint", { seconds: secondsText(preset.timeoutMs) })
            : override === null
            ? t("presetTimeout.defaultHint", { seconds: secondsText(preset.timeoutMs) })
            : t("presetTimeout.overrideHint", { seconds: secondsText(override) })}
          {!timeoutValid ? ` ${t("presetTimeout.invalid", { max: secondsText(MAX_TIMEOUT_MS) })}` : ""}
        </p>
      </form>
      {!offered(access.write) && <p className="text-sm text-muted-foreground" data-configuration-denied="preset">{t("configuration.writeDenied")}</p>}
    </div>
  );
}

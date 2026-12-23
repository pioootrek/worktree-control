"use client";

import { useId, useState } from "react";
import { LoaderCircle } from "lucide-react";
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
const MAX_TIMEOUT_SECONDS = 86_400;

/**
 * One discovered preset's settings (D3-6): its test environment profile (`test_preset.assign_profile`, a profile
 * name or none for the controller's own choice) and its timeout override (`preset.timeout_set` with the revision it
 * was decided on, for a preset discovered in this worktree; none removes the override). Both are structure,
 * `config:write`; neither touches a literal value or enqueues anything. The values shown come from `config.read`.
 *
 * `busy` is another request of the same panel in flight (an enqueue, another preset's write): the controls wait for
 * it, and `onPending` tells the panel while a write of this preset runs, so nothing is queued against the
 * configuration it is changing. The timeout draft follows the saved override whenever that changes.
 */
export function PresetSettings({ registrationId, mappingVersion, worktreePath, preset, configuration, session, access, setError, busy = false, onPending }: {
  registrationId: string;
  mappingVersion: number | null;
  worktreePath: string;
  preset: DiscoveredPreset;
  configuration: RegistrationConfiguration | null;
  session: ConfigurationSession | null;
  access: ConfigurationAccess;
  setError: (message: string | null) => void;
  busy?: boolean;
  onPending?: (pending: boolean) => void;
}) {
  const { t } = useI18n();
  const assigned = assignedTestProfile(configuration, preset.id);
  const override = timeoutOverride(configuration, preset.id);
  const draftOf = (value: number | null) => (value === null ? "" : String(Math.round(value / 1000)));
  const [seconds, setSeconds] = useState(draftOf(override));
  // The draft follows the saved override (a write here or elsewhere), never a stale one.
  const [shownOverride, setShownOverride] = useState(override);
  if (shownOverride !== override) {
    setShownOverride(override);
    setSeconds(draftOf(override));
  }
  const [pending, setPending] = useState<"profile" | "timeout" | null>(null);
  const writable = offered(access.write) && configuration !== null && session !== null;
  const locked = pending !== null || busy;
  const uid = useId();
  const profiles = configuration?.testEnvironmentProfiles ?? [];
  const profile = profiles.find(candidate => candidate.name === assigned) ?? null;
  const mapping = mappingVersion === null ? {} : { expectedMappingVersion: mappingVersion };
  // Unique per mounted control, so the same preset in two worktrees never shares a label or description.
  const id = (part: string) => `preset-${part}-${uid}`;
  const parsed = seconds.trim() === "" ? null : Number(seconds);
  const timeoutValid = parsed === null || (Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_TIMEOUT_SECONDS);

  const run = async (kind: "profile" | "timeout", work: (current: ConfigurationSession, from: RegistrationConfiguration) => Promise<unknown>) => {
    if (!session || !configuration) return setError(t("dashboard.sessionPending"));
    if (locked) return;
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
    }, timeoutMs === null ? t("presetTimeout.cleared") : t("presetTimeout.saved", { seconds: timeoutMs / 1000 })));
  };

  return (
    <div className="space-y-3" data-preset-settings={preset.id}>
      <div className="space-y-2">
        <Label htmlFor={id("profile")}>{t("testProfile.label")}</Label>
        <Select value={assigned ?? AUTOMATIC} onValueChange={assign} disabled={!writable || locked}>
          <SelectTrigger id={id("profile")} className="w-full sm:w-72"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value={AUTOMATIC}>{t("testProfile.automatic")}</SelectItem>
            {profiles.map(candidate => <SelectItem key={candidate.name} value={candidate.name}>{candidate.name}</SelectItem>)}
            {assigned !== null && profile === null && <SelectItem value={assigned}>{assigned}</SelectItem>}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          {profile === null
            ? t(assigned === null ? "testProfile.automaticHint" : "testProfile.unknown")
            : <>
                {profile.policy.mode === "inherit-server-profile" ? t("testProfile.inherits", { profile: profile.policy.serverProfile ?? "" }) : t("testProfile.clean")}
                {" · "}{t("testProfile.nodeEnv", { value: profile.nodeEnv ?? "—" })}
                {profile.requiredVariables.length > 0 ? ` · ${t("testProfile.required", { names: profile.requiredVariables.join(", ") })}` : ""}
              </>}
        </p>
      </div>
      <form className="space-y-2" onSubmit={event => { event.preventDefault(); if (timeoutValid && parsed !== null) saveTimeout(parsed * 1000); }}>
        <Label htmlFor={id("timeout")}>{t("presetTimeout.label")}</Label>
        <div className="flex flex-wrap items-center gap-2">
          <Input id={id("timeout")} className="w-32" inputMode="numeric" value={seconds} onChange={event => setSeconds(event.target.value)}
            placeholder={String(Math.round((override ?? preset.timeoutMs) / 1000))} readOnly={!writable} aria-invalid={!timeoutValid}
            aria-describedby={id("timeout-hint")} />
          {writable && <>
            <Button type="submit" size="sm" variant="secondary" disabled={locked || !timeoutValid || parsed === null || parsed * 1000 === override}>
              {pending === "timeout" && <LoaderCircle className="animate-spin" aria-hidden />}{t("common.save")}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={locked || override === null} onClick={() => saveTimeout(null)}>
              {t("presetTimeout.useDefault")}
            </Button>
          </>}
        </div>
        <p id={id("timeout-hint")} className="text-xs text-muted-foreground">
          {override === null
            ? t("presetTimeout.defaultHint", { seconds: Math.round(preset.timeoutMs / 1000) })
            : t("presetTimeout.overrideHint", { seconds: Math.round(override / 1000) })}
          {!timeoutValid ? ` ${t("presetTimeout.invalid", { max: MAX_TIMEOUT_SECONDS })}` : ""}
        </p>
      </form>
      {!offered(access.write) && <p className="text-sm text-muted-foreground" data-configuration-denied="preset">{t("configuration.writeDenied")}</p>}
    </div>
  );
}

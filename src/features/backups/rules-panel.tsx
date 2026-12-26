"use client";

import { cadence } from "@/features/exports/exports-model";
import { Disclosure, Figures } from "@/features/system/disclosure";
import { formatBytes } from "@/features/telemetry/telemetry-model";
import { useI18n } from "@/i18n/provider";
import { countForm, formatInterval, policyOptions, type BackupOverview } from "./backup-model";
import { Command } from "./parts";

/** What the operator of the host has set, and how they change it: nothing here can be changed from the browser. */
export function RulesPanel({ overview: { policy, schedule } }: { overview: BackupOverview }) {
  const { t, locale } = useI18n();
  const { intervalSeconds, retainCount, retainDays, maxBytes, timeoutSeconds, queueLimit, networkActions } = policy;
  return (
    <div className="grid min-w-0 gap-5" data-backup-rules>
      <Figures items={[
        { label: t("backups.layer.schedule"), value: intervalSeconds === null ? t("backups.rules.off") : <span className="inline-block first-letter:uppercase">{cadence(intervalSeconds, t, locale)}</span> },
        { label: t("backups.rules.keeps"), value: t(`backups.rules.keepsValue.${countForm(locale, retainDays)}`, { count: retainCount.toLocaleString(locale), days: retainDays.toLocaleString(locale) }), note: t(intervalSeconds === null ? "backups.rules.keepsOff" : `backups.rules.clean.${schedule.retention}`) },
        { label: t("backups.rules.space"), value: formatBytes(maxBytes) ?? "" },
        { label: t("backups.rules.time"), value: formatInterval(locale, timeoutSeconds, "long") },
        { label: t("backups.rules.queue"), value: queueLimit.toLocaleString(locale), note: t("backups.rules.queueNote") },
        { label: t("backups.rules.browser"), value: t(networkActions.length === 0 ? "backups.rules.browser.none" : networkActions.length === 2 ? "backups.rules.browser.both" : `backups.rules.browser.${networkActions[0]}`) },
      ]} />
      <p className="max-w-prose text-sm text-muted-foreground">{t("backups.rules.manual")}</p>
      <section aria-labelledby="backup-rules-change" className="grid min-w-0 gap-2">
        <h3 id="backup-rules-change" className="text-sm font-medium">{t("backups.rules.change")}</h3>
        <p className="max-w-prose text-sm">{t("backups.rules.changeHow")}</p>
        <Command className="max-w-3xl" value={`worktree-control service install --refresh ${policyOptions(policy)}`} />
        <p className="max-w-prose text-xs text-muted-foreground">{t("backups.rules.changeNote")}</p>
      </section>
      <Disclosure title={t("backups.monitor")} className="border-b">
        <p className="max-w-prose text-sm">{t("backups.monitor.what")}</p>
        <Command className="max-w-3xl" value={`worktree-control backup monitor --enabled${intervalSeconds === null ? "" : ` --warn-after-seconds ${intervalSeconds * 2} --critical-after-seconds ${intervalSeconds * 4}`}`} />
      </Disclosure>
    </div>
  );
}

/** Nothing is configured: what copies are for and how the operator turns them on. */
export function Setup() {
  const { t } = useI18n();
  return (
    <section aria-labelledby="backup-setup" className="grid min-w-0 gap-3 rounded-xl border p-4 sm:p-6" data-backup-setup>
      <div className="grid gap-1">
        <h2 id="backup-setup" className="text-lg font-semibold">{t("backups.setup.title")}</h2>
        <p className="max-w-prose text-sm text-muted-foreground">{t("backups.setup.what")}</p>
      </div>
      <p className="max-w-prose text-sm">{t("backups.setup.how")}</p>
      <Command className="max-w-3xl" value="worktree-control service install --refresh --backup-dir /DIRECTORY --backup-interval-seconds 21600 --backup-ui-actions create,restore" />
      <p className="max-w-prose text-xs text-muted-foreground">{t("backups.setup.note")}</p>
    </section>
  );
}

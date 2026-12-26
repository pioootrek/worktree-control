"use client";

import { Terminal } from "lucide-react";

import { CopyButton } from "@/components/copy-button";
import { useI18n } from "@/i18n/provider";
import { wayBack, type SessionMode } from "./backup-model";
import { Command } from "./parts";

/** The operator's commands after a restore: readable and copyable before it is confirmed, and still here once the controller is gone. */
export function WayBack({ mode, accountId }: { mode: SessionMode; accountId: string | null }) {
  const { t } = useI18n();
  const steps = wayBack(mode, accountId);
  const all = [`# ${t("backups.way.dirs")}`, ...steps.map(({ id, command }) => `# ${t(`backups.way.${id}`)}\n${command}`)].join("\n\n");
  return (
    <section aria-labelledby="backup-way" className="grid min-w-0 gap-3" data-backup-way>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="grid min-w-0 grow basis-64 gap-1">
          <h3 id="backup-way" className="flex items-center gap-2 font-semibold"><Terminal aria-hidden className="size-4 text-muted-foreground" />{t("backups.way")}</h3>
          <p className="max-w-prose text-sm text-muted-foreground">{t("backups.way.what")}</p>
          <p className="max-w-prose text-sm" data-way-directories>{t("backups.way.dirs")}</p>
        </div>
        <CopyButton value={all} label={t("backups.way.copyAll")} text={t("backups.way.copyAll")} />
      </div>
      <ol className="grid min-w-0 gap-3">
        {steps.map(({ id, command }, index) => (
          <li key={id} className="grid min-w-0 grid-cols-[1.5rem_minmax(0,1fr)] gap-x-2 gap-y-1" data-way-step={id}>
            <span aria-hidden className="grid size-5 place-items-center rounded-full bg-muted text-xs font-medium tabular-nums">{index + 1}</span>
            <p className="max-w-prose text-sm">{t(`backups.way.${id}`)}</p>
            <Command className="col-start-2 max-w-3xl" value={command} />
          </li>
        ))}
      </ol>
    </section>
  );
}

"use client";

import { GitBranch, Languages, Moon, Sun } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ViewLoading } from "@/components/view-state";
import { UserSchedulesDialog } from "@/features/backups/user-schedules-dialog";
import { AccessTokenForm } from "@/features/dashboard/access-token-form";
import { useTheme } from "@/features/dashboard/theme-toggle";
import { useI18n } from "@/i18n/provider";

/** The page without a session: `required` is null until the first probe of the installation decided. */
export function SignInScreen({ required, onSubmit, userBackupsSession }: {
  required: "missing" | "invalid" | null;
  onSubmit: (token: string) => void;
  userBackupsSession: number;
}) {
  const { locale, setLocale, t } = useI18n();
  const { dark, toggle } = useTheme();
  const [schedules, setSchedules] = useState(false);
  const schedulesTrigger = useRef<HTMLButtonElement>(null);
  return (
    <main className="flex min-h-dvh flex-col">
      <header className="flex min-h-14 items-center gap-2 border-b px-3 sm:px-4">
        <GitBranch className="size-4 shrink-0 text-primary" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">Worktree Control</span>
        <Button variant="ghost" size="icon" aria-label={t("language.label")} onClick={() => setLocale(locale === "pl" ? "en" : "pl")}><Languages aria-hidden /></Button>
        <Button variant="ghost" size="icon" aria-label={t(dark ? "theme.light" : "theme.dark")} onClick={toggle}>{dark ? <Sun aria-hidden /> : <Moon aria-hidden />}</Button>
      </header>
      <div className="mx-auto w-full max-w-xl px-3 py-10 sm:py-20">
        {required === null ? <ViewLoading shape="text" label={t("dashboard.connecting")} /> : <>
          <AccessTokenForm invalid={required === "invalid"} onSubmit={onSubmit} />
          <Button ref={schedulesTrigger} variant="link" className="mt-6 h-auto px-0 text-muted-foreground" onClick={() => setSchedules(true)}>{t("userBackups.title")}</Button>
        </>}
      </div>
      {/* Export schedules have a credential of their own. Without a session none is restored; one can still be typed. */}
      {schedules && <UserSchedulesDialog key={userBackupsSession} token="" restore={false} onOpenChange={setSchedules} returnFocus={() => schedulesTrigger.current?.focus()} />}
    </main>
  );
}

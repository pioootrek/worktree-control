"use client";

import { GitBranch, Languages, Moon, Sun } from "lucide-react";

import { Button } from "@/components/ui/button";
import { ViewLoading } from "@/components/view-state";
import { AccessTokenForm } from "@/features/dashboard/access-token-form";
import { useTheme } from "@/features/dashboard/theme-toggle";
import { useI18n } from "@/i18n/provider";

/** The page without a session: `required` is null until the first probe of the installation decided. */
export function SignInScreen({ required, retiredLink, onSubmit }: {
  required: "missing" | "invalid" | "unavailable" | null;
  /** The address was a sign-in link of an earlier version, which signs nobody in. */
  retiredLink: boolean;
  onSubmit: (token: string) => void;
}) {
  const { locale, setLocale, t } = useI18n();
  const { dark, toggle } = useTheme();
  return (
    <main className="flex min-h-dvh flex-col">
      <header className="flex min-h-14 items-center gap-2 border-b px-3 sm:px-4">
        <GitBranch className="size-4 shrink-0 text-primary" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">Worktree Control</span>
        <Button variant="ghost" size="icon" aria-label={t("language.label")} onClick={() => setLocale(locale === "pl" ? "en" : "pl")}><Languages aria-hidden /></Button>
        <Button variant="ghost" size="icon" aria-label={t(dark ? "theme.light" : "theme.dark")} onClick={toggle}>{dark ? <Sun aria-hidden /> : <Moon aria-hidden />}</Button>
      </header>
      <div className="mx-auto w-full max-w-xl px-3 py-10 sm:py-20">
        {required === null ? <ViewLoading shape="text" label={t("dashboard.connecting")} /> : <AccessTokenForm problem={required === "missing" ? null : required} retiredLink={retiredLink} onSubmit={onSubmit} />}
      </div>
    </main>
  );
}

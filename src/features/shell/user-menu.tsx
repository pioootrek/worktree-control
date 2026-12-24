"use client";

import { Languages, LogOut, Moon, ShieldCheck, Sun, UserRound } from "lucide-react";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useI18n } from "@/i18n/provider";

export interface ThemeControl { dark: boolean; toggle: () => void }

export function UserMenu({ who, summary, theme, onSecurity, onSignOut }: {
  /** Who is signed in, or how. */
  who: string;
  summary?: string;
  theme: ThemeControl;
  /** The sign-in methods of an account. */
  onSecurity?: () => void;
  /** Left out where there is nothing to sign out of. */
  onSignOut?: () => void;
}) {
  const { locale, setLocale, t } = useI18n();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label={t("layout.preferences")}><UserRound aria-hidden /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel>
          <span className="block break-words">{who}</span>
          {summary && <span className="block text-xs font-normal text-muted-foreground">{summary}</span>}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => setLocale(locale === "pl" ? "en" : "pl")}><Languages aria-hidden />{t("language.label")}</DropdownMenuItem>
        <DropdownMenuItem onSelect={theme.toggle}>{theme.dark ? <Sun aria-hidden /> : <Moon aria-hidden />}{t(theme.dark ? "theme.light" : "theme.dark")}</DropdownMenuItem>
        {onSecurity && <DropdownMenuItem onSelect={onSecurity}><ShieldCheck aria-hidden />{t("account.tab.security")}</DropdownMenuItem>}
        {onSignOut && <><DropdownMenuSeparator /><DropdownMenuItem onSelect={onSignOut}><LogOut aria-hidden />{t("access.signOut")}</DropdownMenuItem></>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

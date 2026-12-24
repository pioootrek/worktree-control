"use client";

import { Keyboard, Languages, LogOut, Moon, ShieldCheck, Sun, UserRound } from "lucide-react";
import { useRef } from "react";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useOpenShortcuts } from "@/features/commands";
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
  const openShortcuts = useOpenShortcuts();
  const trigger = useRef<HTMLButtonElement>(null);
  const shortcutsChosen = useRef(false);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button ref={trigger} variant="ghost" size="icon" aria-label={t("layout.preferences")}><UserRound aria-hidden /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60" onCloseAutoFocus={() => {
        // Radix focuses the trigger right after this handler; the dialog starts from there.
        if (shortcutsChosen.current) queueMicrotask(() => openShortcuts(trigger.current));
        shortcutsChosen.current = false;
      }}>
        <DropdownMenuLabel>
          <span className="block break-words">{who}</span>
          {summary && <span className="block text-xs font-normal text-muted-foreground">{summary}</span>}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => setLocale(locale === "pl" ? "en" : "pl")}><Languages aria-hidden />{t("language.label")}</DropdownMenuItem>
        <DropdownMenuItem onSelect={theme.toggle}>{theme.dark ? <Sun aria-hidden /> : <Moon aria-hidden />}{t(theme.dark ? "theme.light" : "theme.dark")}</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => { shortcutsChosen.current = true; }}><Keyboard aria-hidden />{t("shortcuts.title")}</DropdownMenuItem>
        {onSecurity && <DropdownMenuItem onSelect={onSecurity}><ShieldCheck aria-hidden />{t("account.tab.security")}</DropdownMenuItem>}
        {onSignOut && <><DropdownMenuSeparator /><DropdownMenuItem onSelect={onSignOut}><LogOut aria-hidden />{t("access.signOut")}</DropdownMenuItem></>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

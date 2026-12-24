"use client";

import { Fragment, useSyncExternalStore } from "react";

import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { useI18n } from "@/i18n/provider";

export const isApplePlatform = () => /Macintosh|iPhone|iPad/.test(navigator.userAgent);

const neverChanges = () => () => {};
export const useApplePlatform = () => useSyncExternalStore(neverChanges, isApplePlatform, () => false);

/** A shortcut as keys: `g w`, `?` or `mod+k`. */
export function ShortcutKeys({ shortcut, className }: { shortcut: string; className?: string }) {
  const { t } = useI18n();
  const apple = useApplePlatform();
  return (
    <KbdGroup className={className}>
      {shortcut.split(" ").map((step, index) => (
        <Fragment key={index}>
          {index > 0 && <span className="text-xs">{t("shortcuts.then")}</span>}
          {step.split("+").map((key) => <Kbd key={key}>{key === "mod" ? (apple ? "⌘" : "Ctrl") : key.toUpperCase()}</Kbd>)}
        </Fragment>
      ))}
    </KbdGroup>
  );
}

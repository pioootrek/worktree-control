"use client";

import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import { FolderCog, Plus } from "lucide-react";
import type { Ref } from "react";

/** `onManage`, when given, also offers project management: projects without a registration can be attached there. */
export function EmptyState({ onAdd, onManage, buttonRef }: { onAdd: (trigger: HTMLElement) => void; onManage?: (trigger: HTMLElement) => void; buttonRef?: Ref<HTMLButtonElement> }) {
  const { t } = useI18n();
  return (
    <div className="mx-auto grid max-w-md justify-items-center gap-2 py-16 text-center">
      <h2 className="text-base font-semibold">{t("empty.title")}</h2>
      <p className="text-sm text-muted-foreground">{t("empty.description")}</p>
      <div className="mt-3 flex flex-wrap justify-center gap-2">
        <Button ref={buttonRef} onClick={(event) => onAdd(event.currentTarget)}><Plus aria-hidden />{t("empty.action")}</Button>
        {onManage && <Button variant="outline" onClick={(event) => onManage(event.currentTarget)}><FolderCog aria-hidden />{t("project.manage")}</Button>}
      </div>
    </div>
  );
}

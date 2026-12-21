"use client";

import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useI18n } from "@/i18n/provider";
import { FolderCog, GitCommitHorizontal, Plus } from "lucide-react";
import type { Ref } from "react";

/** `onManage`, when given, also offers project management: projects without a registration can be attached there. */
export function EmptyState({ onAdd, onManage, buttonRef }: { onAdd: () => void; onManage?: (trigger: HTMLElement) => void; buttonRef?: Ref<HTMLButtonElement> }) {
  const { t } = useI18n();
  return (
    <Card className="mx-auto max-w-2xl border-dashed bg-card/45 py-10 text-center">
      <CardContent className="grid justify-items-center">
        <div className="mb-5 grid size-14 place-items-center rounded-2xl bg-muted"><GitCommitHorizontal className="size-6 text-muted-foreground" aria-hidden /></div>
        <h2 className="text-xl font-semibold">{t("empty.title")}</h2>
        <p className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">{t("empty.description")}</p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <Button ref={buttonRef} onClick={onAdd}><Plus aria-hidden />{t("empty.action")}</Button>
          {onManage && <Button variant="outline" onClick={(event) => onManage(event.currentTarget)}><FolderCog aria-hidden />{t("project.manage")}</Button>}
        </div>
      </CardContent>
    </Card>
  );
}

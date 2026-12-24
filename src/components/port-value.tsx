"use client";

import { CopyButton } from "@/components/copy-button";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";

/** "Port 3000" with its copy button, for a line of text; under a label of its own use `Value`. */
export function PortValue({ port, className }: { port: number; className?: string }) {
  const { t } = useI18n();
  return (
    <span className={cn("inline-flex items-center gap-1 text-xs tabular-nums", className)}>
      {t("projectManage.portValue", { port })}<CopyButton value={String(port)} label={t("copy.port")} />
    </span>
  );
}

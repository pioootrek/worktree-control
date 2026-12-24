"use client";

import { Radio } from "lucide-react";

import { Verdict } from "@/components/verdict";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useI18n } from "@/i18n/provider";
import type { McpDiagnosticsDto } from "@/shared/contracts/system-results";
import { McpServerFacts } from "./mcp-server-facts";

const TONES = { running: "good", stopped: "problem", disabled: "unknown", unknown: "unknown" } as const;
const DESCRIPTIONS = {
  running: "mcp.readyDescription", stopped: "mcp.stoppedDescription", disabled: "mcp.disabledDescription", unknown: "mcp.unknownDescription",
} as const;

export function McpStatusDialog({ status, open, onOpenChange, returnFocus }: { status: McpDiagnosticsDto["server"]; open?: boolean; onOpenChange?: (open: boolean) => void; returnFocus?: () => void }) {
  const { t } = useI18n();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open === undefined && <DialogTrigger asChild>
        <Button variant="outline" size="sm" className="gap-2" aria-label={t("mcp.openStatus")}>
          <Radio aria-hidden />
          MCP
          <span className={`size-2 rounded-full ${status.phase === "running" ? "bg-success-foreground" : "bg-muted-foreground"}`} aria-hidden />
        </Button>
      </DialogTrigger>}
      <DialogContent className="sm:max-w-lg" closeLabel={t("common.close")}
        // The first control is a copy button; its tooltip would open with the dialog and take the first Escape.
        onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); }}
        onCloseAutoFocus={returnFocus ? (event) => { event.preventDefault(); returnFocus(); } : undefined}>
        <DialogHeader>
          <DialogTitle>{t("mcp.title")}</DialogTitle>
          <DialogDescription>{t("mcp.description")}</DialogDescription>
        </DialogHeader>
        <Verdict tone={TONES[status.phase]} text={t(`mcp.phase.${status.phase}`)} figures={status.phase === "running" ? [{ label: t("mcp.sessions"), value: status.activeSessions }] : []} />
        <p className="text-muted-foreground">{t(DESCRIPTIONS[status.phase])}</p>
        <McpServerFacts server={status} />
      </DialogContent>
    </Dialog>
  );
}

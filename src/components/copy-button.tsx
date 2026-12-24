"use client";

import { Check, Copy } from "lucide-react";
import { Popover } from "radix-ui";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n/provider";
import { writeClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

/** Copies `value`. Without a usable clipboard it shows the text, selected, for the user to copy. */
export function CopyButton({ value, label, showValue = false, className }: {
  value: string;
  /** What the button does, for example `t("copy.path")`. */
  label: string;
  /** Adds the whole value to the tooltip, for a value the page shows shortened. */
  showValue?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<"idle" | "copied" | "manual">("idle");
  const button = useRef<HTMLButtonElement>(null);
  const text = useRef<HTMLTextAreaElement>(null);
  const helpId = useId();

  useEffect(() => {
    if (state !== "copied") return;
    const timer = window.setTimeout(() => setState("idle"), 2_000);
    return () => window.clearTimeout(timer);
  }, [state]);

  const copy = async () => setState(await writeClipboard(value) ? "copied" : "manual");

  return (
    <Popover.Root open={state === "manual"} onOpenChange={open => { if (!open) setState("idle"); }}>
      <Popover.Anchor asChild>
        <span className="relative inline-flex shrink-0">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button ref={button} type="button" variant="ghost" size="icon-xs" aria-label={label}
                data-copy={state === "idle" ? undefined : state}
                className={cn("text-muted-foreground motion-reduce:transition-none", className)}
                onClick={() => { void copy(); }}>
                {state === "copied" ? <Check aria-hidden className="text-success-foreground" /> : <Copy aria-hidden />}
              </Button>
            </TooltipTrigger>
            <TooltipContent className={showValue ? "max-w-[min(32rem,calc(100vw-1rem))]" : undefined}>
              {showValue ? <span className="grid gap-0.5">{label}<span className="font-mono break-all">{value}</span></span> : label}
            </TooltipContent>
          </Tooltip>
          <span aria-live="polite" className="sr-only select-none">{state === "copied" ? t("copy.done") : ""}</span>
        </span>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={4} collisionPadding={8} aria-label={label}
          className="z-50 grid w-80 max-w-[calc(100vw-1rem)] gap-2 rounded-lg border bg-popover p-3 text-xs text-popover-foreground shadow-md outline-none"
          onOpenAutoFocus={event => {
            event.preventDefault();
            text.current?.focus();
            text.current?.select();
          }}
          onCloseAutoFocus={event => {
            event.preventDefault();
            // Whatever the user moved to by closing keeps the focus.
            if (document.activeElement === document.body) button.current?.focus({ preventScroll: true });
          }}>
          <p id={helpId}>{t("copy.manual")}</p>
          <textarea ref={text} readOnly rows={3} value={value} aria-label={t("copy.manualText")} aria-describedby={helpId} spellCheck={false}
            className="w-full min-w-0 resize-none rounded-md border border-input bg-muted px-2 py-1.5 font-mono text-xs break-all outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50" />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

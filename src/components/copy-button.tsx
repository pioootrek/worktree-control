"use client";

import { Check, Copy, LoaderCircle } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n/provider";
import { writeClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

/** Copies `value`. Without a usable clipboard it shows the text, selected, for the user to copy. */
export function CopyButton({ value, label, showValue = false, text, dropOn, onCopied, className }: {
  /** The text, or a request for one the page does not hold; null when there is none, which the caller explains. */
  value: string | (() => Promise<string | null>);
  /** What the button does, for example `t("copy.path")`. */
  label: string;
  /** Adds the whole value to the tooltip, for a value the page shows shortened. */
  showValue?: boolean;
  /** Stands beside the icon. */
  text?: string;
  /** A change of it takes a text shown for manual copying off the page, for a value that may be shown only for a while. */
  dropOn?: unknown;
  onCopied?: () => void;
  className?: string;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<"idle" | "busy" | "copied" | "manual">("idle");
  const [manual, setManual] = useState("");
  const [kept, setKept] = useState(dropOn);
  if (kept !== dropOn) {
    setKept(dropOn);
    setManual("");
    if (state === "manual") setState("idle");
  }
  const latestDrop = useRef(dropOn);
  useEffect(() => { latestDrop.current = dropOn; }, [dropOn]);
  const button = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const helpId = useId();

  useEffect(() => {
    if (state !== "copied") return;
    const timer = window.setTimeout(() => setState("idle"), 2_000);
    return () => window.clearTimeout(timer);
  }, [state]);

  const copy = async () => {
    if (state === "busy") return;
    const from = dropOn;
    let content: string | null;
    if (typeof value === "string") content = value;
    else {
      setState("busy");
      content = await value();
    }
    if (content === null) { setState("idle"); return; }
    if (await writeClipboard(content)) {
      setState("copied");
      onCopied?.();
    } else if (latestDrop.current === from) {
      setManual(content);
      setState("manual");
    } else setState("idle");
  };
  const close = () => { setManual(""); setState("idle"); };
  const icon = state === "copied" ? <Check aria-hidden className="text-success-foreground" />
    : state === "busy" ? <LoaderCircle aria-hidden className="animate-spin motion-reduce:animate-none" /> : <Copy aria-hidden />;

  return (
    <Popover open={state === "manual"} onOpenChange={open => { if (!open) close(); }}>
      <PopoverAnchor asChild>
        <span className="relative inline-flex shrink-0">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button ref={button} type="button" variant={text === undefined ? "ghost" : "outline"} size={text === undefined ? "icon-xs" : "sm"} aria-label={label}
                aria-busy={state === "busy" || undefined} data-copy={state === "idle" ? undefined : state}
                className={cn("motion-reduce:transition-none", text === undefined && "text-muted-foreground", className)}
                onClick={() => { void copy(); }}>
                {icon}{text}
              </Button>
            </TooltipTrigger>
            <TooltipContent className={showValue ? "max-w-[min(32rem,calc(100vw-1rem))]" : undefined}>
              {showValue && typeof value === "string" ? <span className="grid gap-0.5">{label}<span className="font-mono break-all">{value}</span></span> : label}
            </TooltipContent>
          </Tooltip>
          <span aria-live="polite" className="sr-only select-none">{state === "copied" ? t("copy.done") : ""}</span>
        </span>
      </PopoverAnchor>
      <PopoverContent align="end" collisionPadding={8} aria-label={label}
        className="w-80 max-w-[calc(100vw-1rem)] gap-2 text-xs"
        onOpenAutoFocus={event => {
          event.preventDefault();
          field.current?.focus();
          field.current?.select();
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          // Whatever the user moved to by closing keeps the focus.
          if (document.activeElement === document.body) button.current?.focus({ preventScroll: true });
        }}>
        <p id={helpId}>{t("copy.manual")}</p>
        <textarea ref={field} readOnly rows={3} value={manual} aria-label={t("copy.manualText")} aria-describedby={helpId} spellCheck={false}
          className="w-full min-w-0 resize-none rounded-md border border-input bg-muted px-2 py-1.5 font-mono text-xs break-all outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50" />
      </PopoverContent>
    </Popover>
  );
}

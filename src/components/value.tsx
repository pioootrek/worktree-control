"use client";

import { useRef, useState } from "react";

import { CopyButton } from "@/components/copy-button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";

export type ValueKind = "path" | "branch" | "commit" | "url" | "port" | "id";

/** The last part of a path stays readable while the part before it is shortened. */
function splitPath(path: string): [head: string, tail: string] {
  const slash = path.lastIndexOf("/");
  return slash < 3 || slash === path.length - 1 ? [path, ""] : [path.slice(0, slash), path.slice(slash)];
}

/** A value people carry elsewhere: shortened to its place, whole on hover, tap or focus of its copy button. */
export function Value({ kind, value, label, hideLabel = false, className }: {
  kind: ValueKind;
  value: string;
  /** Replaces the name of the kind, for example "Claim ID". */
  label?: string;
  /** For a table column that already names the value; screen readers still hear the label. */
  hideLabel?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const text = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [head, tail] = kind === "path" ? splitPath(value) : [value, ""];

  const show = (next: boolean) => {
    const parts = [...(text.current?.children ?? [])];
    setOpen(next && parts.some(part => part.scrollWidth > part.clientWidth));
  };

  return (
    <span className={cn("group/value relative block min-w-0 text-xs", className)}
      onCopy={event => {
        // The browser puts a line break between the two halves of a shortened path.
        if (window.getSelection()?.toString().replaceAll("\n", "") !== value) return;
        event.preventDefault();
        event.clipboardData.setData("text/plain", value);
      }}>
      <span className={hideLabel ? "sr-only" : "block text-muted-foreground"}>{label ?? t(`copy.name.${kind}`)}</span>
      <span className="flex min-w-0 items-center gap-1">
        <Tooltip open={open} onOpenChange={show}>
          <TooltipTrigger asChild>
            {/* A touch screen has no hover, so a tap opens the tooltip; preventDefault keeps Radix from closing it. */}
            <span ref={text} className="flex min-w-0 font-mono" onClick={event => { event.preventDefault(); show(true); }}>
              <span className={cn("overflow-hidden text-ellipsis whitespace-pre", tail ? "min-w-[2ch]" : "min-w-0")}>{head}</span>
              {tail && <span className="max-w-[calc(100%-2ch)] shrink-0 overflow-hidden text-ellipsis whitespace-pre">{tail}</span>}
            </span>
          </TooltipTrigger>
          <TooltipContent className="max-w-[min(32rem,calc(100vw-1rem))] font-mono break-all">{value}</TooltipContent>
        </Tooltip>
        <CopyButton value={value} label={t(`copy.${kind}`)} showValue
          className="[@media(hover:hover)]:opacity-0 group-hover/value:opacity-100 focus-visible:opacity-100 data-copy:opacity-100" />
      </span>
    </span>
  );
}

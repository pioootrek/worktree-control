"use client";

import { Search } from "lucide-react";
import type { ComponentProps } from "react";

import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

import { ShortcutKeys } from "./shortcut-keys";
import { useSingleKeysEnabled } from "./shortcut-setting";
import { SEARCH_SHORTCUT } from "./shortcuts";

/** The main search field of a view, which `/` focuses; the key shows while the field is empty and without focus. */
export function ViewSearch({ className, ...props }: ComponentProps<typeof Input> & { placeholder: string }) {
  const singleKeys = useSingleKeysEnabled();
  return (
    <div className={cn("relative w-full min-w-0", className)}>
      <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input type="search" data-view-search className="peer pl-8 sm:placeholder-shown:pr-9" {...props} />
      {singleKeys && (
        <span aria-hidden className="pointer-events-none absolute top-1/2 right-2 hidden -translate-y-1/2 sm:peer-placeholder-shown:flex sm:peer-focus:hidden"><ShortcutKeys shortcut={SEARCH_SHORTCUT} /></span>
      )}
    </div>
  );
}

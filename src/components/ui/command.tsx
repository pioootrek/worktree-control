"use client"

import * as React from "react"
import { Command as CommandPrimitive, defaultFilter } from "cmdk"
import { Dialog as DialogPrimitive } from "radix-ui"
import { SearchIcon } from "lucide-react"

import { cn } from "@/lib/utils"
import { DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog"

/** Below this, letters are scattered inside words: at most one slip into the middle of a word still matches. */
const MIN_SCORE = 0.05
const SECONDARY_WEIGHT = 0.8

const fold = (text: string) =>
  text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replaceAll("ł", "l")

/** Every word of the query must match one of the texts; the first text (the title) weighs most. 0 is no match. */
function searchScore(query: string, texts: readonly string[]): number {
  const folded = texts.map(fold)
  let total = 1
  for (const word of fold(query).split(/\s+/).filter(Boolean)) {
    let best = 0
    folded.forEach((text, index) => {
      const score = defaultFilter(text, word)
      if (score >= MIN_SCORE) best = Math.max(best, index === 0 ? score : score * SECONDARY_WEIGHT)
    })
    total *= best
  }
  return total
}

/** The matching items, best first; an empty query keeps every item and the given order. */
function rankBySearch<Item>(items: readonly Item[], query: string, texts: (item: Item) => readonly string[]): readonly Item[] {
  if (!query.trim()) return items
  return items
    .map((item) => ({ item, score: searchScore(query, texts(item)) }))
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score)
    .map(({ item }) => item)
}

/** Callers filter with `rankBySearch`, so cmdk neither filters nor reorders what React rendered. */
function Command({
  className,
  ...props
}: Omit<React.ComponentProps<typeof CommandPrimitive>, "shouldFilter" | "filter" | "vimBindings">) {
  return (
    <CommandPrimitive
      data-slot="command"
      shouldFilter={false}
      vimBindings={false}
      className={cn(
        "flex min-h-0 w-full flex-col overflow-hidden bg-popover text-popover-foreground outline-none",
        className
      )}
      {...props}
    />
  )
}

/** Has no closing animation: what a command opens must find the dialog gone and the focus returned. */
function CommandDialog({
  title,
  children,
  onCloseAutoFocus,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root> & {
  title: string
  onCloseAutoFocus?: (event: Event) => void
}) {
  return (
    <DialogPrimitive.Root data-slot="command-dialog" {...props}>
      <DialogPortal>
        <DialogOverlay className="motion-reduce:animate-none!" />
        <DialogPrimitive.Content
          data-slot="command-dialog-content"
          aria-describedby={undefined}
          onCloseAutoFocus={onCloseAutoFocus}
          className="fixed top-4 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 flex-col overflow-hidden rounded-xl bg-popover text-sm text-popover-foreground shadow-lg ring-1 ring-foreground/10 outline-none duration-100 data-open:animate-in data-open:fade-in-0 motion-reduce:animate-none! sm:top-[12dvh] sm:max-h-[76dvh]"
        >
          <DialogTitle className="sr-only">{title}</DialogTitle>
          {children}
        </DialogPrimitive.Content>
      </DialogPortal>
    </DialogPrimitive.Root>
  )
}

function CommandInput({
  className,
  leading,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Input> & {
  leading?: React.ReactNode
}) {
  return (
    <div
      data-slot="command-input-wrapper"
      className="flex h-10 shrink-0 items-center gap-2 border-b px-3"
    >
      {leading ?? <SearchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
      <CommandPrimitive.Input
        data-slot="command-input"
        className={cn(
          "h-full w-full min-w-0 bg-transparent text-base outline-none placeholder:text-muted-foreground md:text-sm",
          className
        )}
        {...props}
      />
    </div>
  )
}

function CommandList({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.List>) {
  return (
    <CommandPrimitive.List
      data-slot="command-list"
      className={cn(
        "max-h-96 min-h-0 scroll-py-1 overflow-x-hidden overflow-y-auto overscroll-contain outline-none",
        className
      )}
      {...props}
    />
  )
}

/** A live region: keep it mounted beside the list and give it text only when the list is empty. */
function CommandEmpty({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      role="status"
      data-slot="command-empty"
      className={cn(
        "px-3 text-center text-sm wrap-anywhere text-muted-foreground not-empty:py-6",
        className
      )}
      {...props}
    />
  )
}

function CommandGroup({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Group>) {
  return (
    <CommandPrimitive.Group
      data-slot="command-group"
      className={cn(
        "overflow-hidden p-1 text-foreground **:[[cmdk-group-heading]]:px-2 **:[[cmdk-group-heading]]:py-1.5 **:[[cmdk-group-heading]]:text-xs **:[[cmdk-group-heading]]:font-medium **:[[cmdk-group-heading]]:text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

function CommandItem({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Item>) {
  return (
    <CommandPrimitive.Item
      data-slot="command-item"
      className={cn(
        "group/command-item relative flex min-h-8 cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none data-selected:bg-accent data-selected:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    />
  )
}

/** The quieter second line of an item: a path, a branch or a reason. Full contrast on the highlighted row. */
function CommandItemDetail({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="command-item-detail"
      className={cn(
        "block text-xs wrap-anywhere text-muted-foreground group-data-[selected=true]/command-item:text-accent-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandItemDetail,
  CommandList,
  rankBySearch,
  searchScore,
}

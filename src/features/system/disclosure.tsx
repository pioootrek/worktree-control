import { ChevronRight } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";

/** A part of a view kept closed: its title opens it, and `value` is its main figure, readable without opening. */
export function Disclosure({ title, value, defaultOpen = false, level: Title = "h3", children, className, ...props }: Omit<ComponentProps<"section">, "title"> & {
  title: string;
  value?: ReactNode;
  /** Open from the start, where the state of the view asks for it. */
  defaultOpen?: boolean;
  /** Its heading: "h2" where the part stands beside the main content and not under a title. */
  level?: "h2" | "h3";
}) {
  return (
    <section className={cn("min-w-0 border-t", className)} {...props}>
      <Collapsible defaultOpen={defaultOpen}>
        <div className="relative flex min-h-10 flex-wrap items-center justify-between gap-x-4 gap-y-0.5 py-2 text-sm">
          <Title className="min-w-0 font-medium">
            <CollapsibleTrigger className="group flex items-center gap-1.5 rounded-sm text-left outline-none after:absolute after:inset-0 after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-ring">
              <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-data-[state=open]:rotate-90 motion-reduce:transition-none" />
              {title}
            </CollapsibleTrigger>
          </Title>
          {value !== undefined && <span className="pl-5.5 font-mono text-xs tabular-nums">{value}</span>}
        </div>
        <CollapsibleContent className="grid gap-4 pt-1 pb-5 sm:pl-5.5">{children}</CollapsibleContent>
      </Collapsible>
    </section>
  );
}

/** Named figures in columns, as many as fit. */
export function Figures({ items }: { items: readonly { label: string; value: ReactNode; note?: string }[] }) {
  return (
    <dl className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-x-6 gap-y-3 text-sm">
      {items.map(({ label, value, note }) => (
        <div key={label} className="min-w-0">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="font-mono tabular-nums">{value}</dd>
          {note && <dd className="text-xs text-muted-foreground">{note}</dd>}
        </div>
      ))}
    </dl>
  );
}

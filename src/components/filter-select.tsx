"use client";

import type { LucideIcon } from "lucide-react";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

/** One filter of a view's toolbar: its name and choice on one line, marked while it narrows the list. */
export function FilterSelect({ label, value, options, onChange, icon: Icon, className }: {
  label: string;
  value: string;
  /** The first option is the one that filters nothing. */
  options: readonly (readonly [value: string, text: string])[];
  onChange: (value: string) => void;
  /** Stands for the visible label where the container is narrow, so that the choice itself stays readable. */
  icon?: LucideIcon;
  className?: string;
}) {
  const active = options.length > 0 && value !== options[0][0];
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} className={cn("max-w-full min-w-0", active && "border-primary", className)}>
        {Icon && <Icon aria-hidden className="@md:hidden" />}
        <span className="min-w-0 truncate"><span aria-hidden className={cn("text-muted-foreground", Icon && "@max-md:hidden")}>{label}: </span><SelectValue /></span>
      </SelectTrigger>
      <SelectContent>
        {options.map(([key, text]) => <SelectItem key={key} value={key}>{text}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

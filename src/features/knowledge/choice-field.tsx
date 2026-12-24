"use client";

import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

/** A labelled choice in a form. */
export function ChoiceField<T extends string>({ id, label, value, options, disabled, onChange }: {
  id: string; label: string; value: T; options: readonly (readonly [value: T, text: string])[]; disabled?: boolean; onChange: (value: T) => void;
}) {
  return <div className="min-w-0 space-y-1.5">
    <Label htmlFor={id}>{label}</Label>
    {/* Radix keeps a native select inside a form and may report it as emptied; no choice here is empty. */}
    <Select value={value} disabled={disabled} onValueChange={next => { if (next) onChange(next as T); }}>
      <SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger>
      <SelectContent>{options.map(([key, text]) => <SelectItem key={key} value={key}>{text}</SelectItem>)}</SelectContent>
    </Select>
  </div>;
}

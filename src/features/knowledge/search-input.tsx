import { Search } from "lucide-react";
import { Input } from "@/components/ui/input";

/** The main search of a collection; a line of its own on a narrow screen. */
export function SearchInput({ id, value, onChange, placeholder }: { id: string; value: string; onChange: (value: string) => void; placeholder?: string }) {
  return <div className="relative w-full min-w-0 sm:w-auto sm:flex-1">
    <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
    <Input id={id} data-view-search className="pl-8" maxLength={200} value={value} placeholder={placeholder} onChange={event => onChange(event.target.value)} />
  </div>;
}

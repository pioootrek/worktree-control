import { bytes } from "./resource-summary";

/** Named sizes with a bar each, as shares of `total` or of the largest one. */
export function SizeList({ items, total }: {
  items: readonly { name: string; bytes: number | null; className?: string; note?: string }[];
  total?: number;
}) {
  const whole = Math.max(1, total ?? Math.max(0, ...items.map(item => item.bytes ?? 0)));
  return (
    <ul className="grid gap-2 text-xs">
      {items.map(item => (
        <li key={item.name} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_4.5rem] items-center gap-x-3">
          <span className="truncate font-mono" title={item.name}>{item.name}</span>
          <span className="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
            <span className={`block h-full rounded-full ${item.className ?? "bg-primary/70"}`} style={{ width: `${(item.bytes ?? 0) / whole * 100}%` }} />
          </span>
          <span className="text-right font-mono tabular-nums">{bytes(item.bytes)}</span>
          {item.note && <span className="col-span-3 text-muted-foreground">{item.note}</span>}
        </li>
      ))}
    </ul>
  );
}

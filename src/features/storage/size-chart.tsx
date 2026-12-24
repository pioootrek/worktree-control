import { cn } from "@/lib/utils";

/** Values over time from a common zero. The dot marks the last one, and stands alone while there is only one. */
export function SizeChart({ label, series, className }: {
  label: string;
  /** `className` gives the line its colour. */
  series: readonly { name: string; values: readonly number[]; className: string }[];
  className?: string;
}) {
  const maximum = Math.max(1, ...series.flatMap(({ values }) => values));
  return (
    <svg className={cn("block w-full", className)} viewBox="0 0 100 36" preserveAspectRatio="none" role="img" aria-label={label}>
      {series.map(({ name, values, className: colour }) => {
        const points = values.map((value, index) => [
          values.length === 1 ? 50 : 2 + index / (values.length - 1) * 96, 32 - value / maximum * 28,
        ].map(position => position.toFixed(2)));
        const last = points.at(-1);
        return (
          <g key={name} className={colour} fill="none" stroke="currentColor">
            <polyline points={points.map(point => point.join(",")).join(" ")} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
            {/* The chart stretches to its box, a circle with it; the round cap of a point-long line does not. */}
            {last && <path data-chart-point d={`M${last.join(" ")}h.01`} strokeWidth="6" strokeLinecap="round" vectorEffect="non-scaling-stroke" />}
          </g>
        );
      })}
    </svg>
  );
}

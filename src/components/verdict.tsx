import { CircleAlert, CircleCheck, CircleHelp, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

/** "unknown" is for data that could not be read: it never looks like a good state. */
export type VerdictTone = "good" | "attention" | "problem" | "unknown";

const TONES = {
  good: { icon: CircleCheck, className: "text-success-foreground" },
  attention: { icon: TriangleAlert, className: "text-warning-foreground" },
  problem: { icon: CircleAlert, className: "text-destructive" },
  unknown: { icon: CircleHelp, className: "text-muted-foreground" },
} as const;

/** The state of a view in one sentence, and the few figures behind it. */
export function Verdict({ tone, text, action, figures = [], className }: {
  tone: VerdictTone;
  text: ReactNode;
  action?: ReactNode;
  figures?: readonly { label: string; value: ReactNode; hint?: ReactNode }[];
  className?: string;
}) {
  const { icon: Icon, className: colour } = TONES[tone];
  return (
    <div className={cn("grid gap-3", className)}>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <Icon aria-hidden className={cn("mt-0.5 size-5 shrink-0", colour)} />
        <p className="min-w-0 grow basis-48 text-base font-medium text-pretty">{text}</p>
        {action}
      </div>
      {figures.length > 0 && (
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:flex sm:flex-wrap sm:gap-x-8">
          {figures.map(({ label, value, hint }) => (
            <div key={label} className="min-w-0">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="font-mono text-lg leading-6 tabular-nums">{value}</dd>
              {hint && <dd className="text-xs text-muted-foreground">{hint}</dd>}
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

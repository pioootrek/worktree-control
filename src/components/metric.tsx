export function Metric({ label, value }: { label: string; value: string }) {
  return <div className="min-w-0"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="truncate pt-0.5 font-mono text-xs" title={value}>{value}</dd></div>;
}

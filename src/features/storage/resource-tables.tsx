import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { withoutServer, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { useRowKeys } from "@/features/projects/worktree-row-keys";
import { RuntimeBadge } from "@/features/runtime/runtime-badge";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { bytes, currentMetrics, overThreshold, runtimeActive, storageParts, type StorageRow } from "./resource-summary";

export type DetailKind = "storage" | "servers";
export type OpenDetail = (button: HTMLButtonElement, kind: DetailKind, key: string) => void;

export const worktreeName = ({ branch, shortHead }: StorageRow["worktree"]) => branch ?? `detached · ${shortHead}`;
export const serverBranch = ({ runtime: { worktreePath }, worktrees }: ConfiguredSnapshot) =>
  worktrees.find(({ path }) => path === worktreePath)?.branch ?? worktreePath;
export const percent = (value: number | null, locale: string) => value === null ? "—" : `${value.toLocaleString(locale, { maximumFractionDigits: 1 })}%`;

const MIDDLE = "hidden md:table-cell";
const WIDE = "hidden lg:table-cell";
const ROW_BUTTON = "[data-detail-identity]";

/** The row's name opens its details, and its hit area covers the whole row. */
function RowButton({ kind, id, name, children, onOpen }: { kind: DetailKind; id: string; name: string; children: ReactNode; onOpen: OpenDetail }) {
  const { t } = useI18n();
  return (
    <button type="button" data-detail-identity={JSON.stringify([kind, id])} aria-label={t("resourceView.detailsFor", { name })}
      className="block w-full truncate rounded-sm text-left font-medium outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
      onClick={event => onOpen(event.currentTarget, kind, id)}>
      {children}
    </button>
  );
}

function Bar({ share, className }: { share: number; className: string }) {
  return (
    <span aria-hidden className="mt-1 block h-1 overflow-hidden rounded-full bg-muted">
      <span className={cn("block h-full rounded-full", className)} style={{ width: `${Math.min(1, share) * 100}%` }} />
    </span>
  );
}

const Swatch = ({ className }: { className: string }) => <span aria-hidden className={cn("mr-1.5 inline-block size-2 rounded-full", className)} />;

/** One row per worktree; the bars share one scale, so the longest one takes the most space. */
export function StorageTable({ rows, largest, aggregate, onOpen }: { rows: StorageRow[]; largest: number; aggregate: boolean; onOpen: OpenDetail }) {
  const { t, locale } = useI18n();
  const onKeyDown = useRowKeys(ROW_BUTTON);
  return (
    <>
      <p className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span><Swatch className="bg-primary" />{t("resourceView.nextLegend")}</span>
        <span><Swatch className="bg-chart-2" />node_modules</span>
        <span><Swatch className="bg-muted-foreground/40" />{t("storage.other")}</span>
      </p>
      <div className="overflow-hidden rounded-lg border" onKeyDown={onKeyDown}>
        <Table className="table-fixed">
          <TableHeader>
            <TableRow>
              <TableHead>{t("storage.worktree")}</TableHead>
              <TableHead className="w-32 sm:w-52">{t("storage.total")}</TableHead>
              <TableHead className={cn("w-24 text-right", MIDDLE)}>.next</TableHead>
              <TableHead className={cn("w-32 text-right", WIDE)}>node_modules</TableHead>
              <TableHead className={cn("w-40", WIDE)}>{t("resourceView.measured")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map(({ key, snapshot: { project }, worktree, storage }) => (
              <TableRow key={key} data-resource-row className="relative">
                <TableCell>
                  <RowButton kind="storage" id={key} name={`${project.name} · ${worktree.branch ?? worktree.path}`} onOpen={onOpen}>{worktreeName(worktree)}</RowButton>
                  <p className="truncate text-xs text-muted-foreground">{aggregate && <>{project.name} · </>}<span className="font-mono">{worktree.path}</span></p>
                </TableCell>
                <TableCell>
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    {storage.totalBytes !== null && <span className="font-mono text-xs tabular-nums">{bytes(storage.totalBytes)}</span>}
                    {storage.status !== "available" && <Badge variant="outline">{t(`resourceView.status.${storage.status}`)}</Badge>}
                  </span>
                  {storage.totalBytes !== null && (
                    <span aria-hidden className="mt-1 block h-1.5 overflow-hidden rounded-full bg-muted">
                      <span className="flex h-full overflow-hidden rounded-full bg-muted-foreground/40" style={{ width: `${storage.totalBytes / largest * 100}%` }}>
                        {storageParts(storage).filter(({ id }) => id !== "other").map(part =>
                          <span key={part.id} className={part.className} style={{ width: `${part.bytes / Math.max(1, storage.totalBytes ?? 0) * 100}%` }} />)}
                      </span>
                    </span>
                  )}
                </TableCell>
                <TableCell className={cn("text-right font-mono text-xs tabular-nums", MIDDLE)}>{bytes(storage.nextBytes)}</TableCell>
                <TableCell className={cn("text-right font-mono text-xs tabular-nums", WIDE)}>{bytes(storage.nodeModulesBytes)}</TableCell>
                <TableCell className={cn("text-xs text-muted-foreground", WIDE)}>
                  {storage.measuredAt ? new Date(storage.measuredAt).toLocaleString(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—"}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </>
  );
}

/** One row per managed server; `scale` is what a full bar stands for. */
export function ServersTable({ rows, scale, onOpen }: { rows: ConfiguredSnapshot[]; scale: { memory: number; cpu: number }; onOpen: OpenDetail }) {
  const { t, locale } = useI18n();
  const onKeyDown = useRowKeys(ROW_BUTTON);
  return (
    <div className="overflow-hidden rounded-lg border" onKeyDown={onKeyDown}>
      <Table className="table-fixed">
        <TableHeader>
          <TableRow>
            <TableHead>{t("aggregate.project")}</TableHead>
            <TableHead className="w-22 sm:w-40">{t("resources.memoryNow")}</TableHead>
            <TableHead className="w-18 sm:w-40">{t("resources.cpu")}</TableHead>
            <TableHead className={cn("w-24 text-right", WIDE)}>{t("resources.processes")}</TableHead>
            <TableHead className={cn("w-56", WIDE)}>{t("resourceView.measured")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(snapshot => {
            const { project, runtime: { phase, resources } } = snapshot;
            const measured = currentMetrics(snapshot);
            const memory = measured ? resources.currentRssBytes : null;
            const cpu = measured ? resources.cpuPercent : null;
            return (
              <TableRow key={project.id} data-resource-row className="relative">
                <TableCell>
                  <RowButton kind="servers" id={project.id} name={project.name} onOpen={onOpen}>{project.name}</RowButton>
                  <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <RuntimeBadge phase={phase} noServer={withoutServer(snapshot)} />
                    {runtimeActive(snapshot) && <span className="max-w-full truncate font-mono">{serverBranch(snapshot)}</span>}
                  </p>
                </TableCell>
                <TableCell className="font-mono text-xs tabular-nums">
                  {bytes(memory)}
                  {memory !== null && <Bar share={memory / scale.memory} className={overThreshold(snapshot) ? "bg-warning-foreground" : "bg-primary"} />}
                </TableCell>
                <TableCell className="font-mono text-xs tabular-nums">
                  {percent(cpu, locale)}
                  {cpu !== null && <Bar share={cpu / scale.cpu} className="bg-primary" />}
                </TableCell>
                <TableCell className={cn("text-right font-mono text-xs tabular-nums", WIDE)}>{measured ? resources.processCount ?? "—" : "—"}</TableCell>
                <TableCell className={cn("truncate text-xs text-muted-foreground", WIDE)}>
                  {!runtimeActive(snapshot) ? "—" : measured && resources.sampleAgeSeconds !== null ? t("resources.sampleAge", { seconds: resources.sampleAgeSeconds }) : t(`resources.status.${resources.status}`)}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

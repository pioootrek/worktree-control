"use client";

import { ArrowLeft, CircleCheck, LoaderCircle, TriangleAlert, Unplug, UserCog, Users } from "lucide-react";
import { useId, type ReactNode } from "react";

import { CopyButton } from "@/components/copy-button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { formatAge } from "@/components/view-state";
import { Command } from "@/features/backups/parts";
import { useNow } from "@/features/exports/when";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { ProjectWorker } from "@/shared/contracts/remote-results";
import type { Agents } from "./use-agents";
import { BLANKS, standingOf, withBlanks, workerConfiguration, workerMapping, type SetupReason, type WorkerMode } from "./worker-model";
import { WRAPS_SMALL, type WorkerPlaces } from "./worker-parts";
import { hindranceText } from "./worker-texts";

/**
 * What is left to do on the other machine after a registration, until it reports for the first time. The page follows
 * that by itself. A token is described and never shown: this page has none.
 */
export function WorkerSetup({ worker, reason, current, project, mode, agents, places, onClose }: {
  /** Null while the list does not name it: the read after the registration is on its way, or somebody withdrew it. */
  worker: ProjectWorker | null;
  reason: SetupReason | null;
  /** The list is the answer to the last read. */
  current: boolean;
  project: { projectId: string; name: string };
  mode: WorkerMode;
  agents: Agents;
  places: WorkerPlaces;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const heading = <h2 id={`${id}-heading`} tabIndex={-1} className="text-lg font-semibold wrap-anywhere outline-none" data-worker-heading>{t("workers.setup.title", { name: worker?.name ?? "" })}</h2>;
  const back = <Button type="button" variant="ghost" size="sm" className={cn(WRAPS_SMALL, "-ml-2 w-fit")} onClick={onClose} data-worker-back><ArrowLeft aria-hidden />{t("workers.backToList")}</Button>;
  if (worker === null) {
    return (
      <section className="grid min-w-0 grid-cols-1 max-w-3xl content-start gap-3" data-worker-gone={current || undefined}>
        {back}
        <h2 tabIndex={-1} className="text-lg font-semibold outline-none" data-worker-heading>{t(current ? "workers.setup.gone" : "workers.setup.reading")}</h2>
        {current && <p className="max-w-prose text-sm text-muted-foreground">{t("workers.setup.goneHint")}</p>}
      </section>
    );
  }
  const { workerId, presetIds, accountId } = worker;
  // A machine that works for another project keeps its token and its file.
  const joined = reason === "joined";
  const configuration = joined ? workerMapping(worker, project.projectId) : workerConfiguration(worker, project.projectId, mode);
  const first = joined ? 1 : 2;
  const agent = typeof accountId === "string" ? agents.items.find(entry => entry.accountId === accountId) ?? null : null;
  const blanks = BLANKS.filter(blank => configuration.includes(blank));

  return (
    <section aria-labelledby={`${id}-heading`} className="grid min-w-0 grid-cols-1 max-w-3xl content-start gap-5" data-worker-guide={workerId}>
      <div className="grid gap-1">
        {back}
        {heading}
        <p className="max-w-prose text-sm text-muted-foreground">{t(joined ? "workers.setup.joined" : reason === "presets" ? "workers.setup.presets" : reason === "executor" ? "workers.setup.executor" : "workers.setup.explain")}</p>
      </div>
      <Contact worker={worker} joined={joined} mode={mode} places={places} />

      <ol className="grid min-w-0 grid-cols-1 gap-6">
        <Stage number={1} title={t("workers.setup.prepare")}>
          <p className="max-w-prose text-sm">{t(joined ? "workers.setup.prepareJoined" : "workers.setup.prepareHint")}</p>
        </Stage>
        {!joined && <Stage number={2} title={t("workers.setup.token")} name="token">
          {mode === "open" ? <p className="max-w-prose text-sm">{t("workers.setup.tokenOpen")}</p> : (
            <>
              <p className="max-w-prose text-sm wrap-anywhere">{mode === "token" ? t("workers.setup.tokenInstallation") : t("workers.setup.tokenAccount", { account: accountId ?? "" })}</p>
              {agent?.token === false && <Alert variant="warning" role="note" data-worker-no-token><TriangleAlert aria-hidden /><AlertDescription>{t("workers.setup.tokenMissing", { account: agent.accountId })}</AlertDescription></Alert>}
              {mode === "account" && places.accounts && <Button type="button" variant="outline" size="sm" className={cn(WRAPS_SMALL, "w-fit")} onClick={places.accounts}><Users aria-hidden />{t("workers.openAccounts")}</Button>}
              <p className="max-w-prose text-sm">{t("workers.setup.tokenFile")}</p>
              <Command value="install -m 600 /dev/null /TOKEN_FILE" />
            </>
          )}
        </Stage>}
        <Stage number={first + 1} title={t(joined ? "workers.setup.fileJoined" : "workers.setup.file")}>
          <p className="max-w-prose text-sm">{t(joined ? "workers.setup.fileJoinedHint" : "workers.setup.fileHint")}</p>
          <div className="grid min-w-0 overflow-hidden rounded-lg border">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/50 px-3 py-1.5">
              <span className="font-mono text-xs text-muted-foreground">{joined ? "mappings" : "worker.json"}</span>
              <CopyButton value={configuration} label={t("workers.setup.copy")} text={t("workers.setup.copyShort")} />
            </div>
            <pre tabIndex={0} aria-label={t("workers.setup.file")} className="min-w-0 overflow-x-auto p-3 text-xs leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset" data-worker-configuration>
              {withBlanks(configuration).map(({ text, blank }, index) => (blank === null ? text : <mark key={index} className="rounded-sm bg-warning px-0.5 font-semibold text-warning-foreground">{text}</mark>))}
            </pre>
          </div>
          <dl className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-0.5 text-sm @lg:gap-y-2 @lg:grid-cols-[auto_minmax(0,1fr)]" data-worker-blanks>
            {blanks.map(blank => (
              <div key={blank} className="contents">
                <dt className="font-mono text-xs leading-5 font-semibold wrap-anywhere text-warning-foreground @max-lg:mt-2">{blank}</dt>
                <dd className="max-w-prose min-w-0 text-muted-foreground">{t(`workers.blank.${blank}`)}</dd>
              </div>
            ))}
          </dl>
          {!joined && <p className="max-w-prose text-sm text-muted-foreground">{t("workers.setup.more")}</p>}
        </Stage>
        <Stage number={first + 2} title={t(joined ? "workers.setup.restart" : "workers.setup.start")}>
          <p className="max-w-prose text-sm">{t(joined ? "workers.setup.restartHint" : "workers.setup.startHint")}</p>
          <Command value="worktree-control start --remote-verification-config /DIRECTORY/worker.json" />
        </Stage>
        <Stage number={first + 3} title={t("workers.setup.try")}>
          <p className="max-w-prose text-sm">{t("workers.setup.tryHint")}</p>
          <Command value={`worktree-control remote-verification submit ${project.projectId} --worker ${workerId} --commit COMMIT_SHA --preset ${presetIds[0]!}`} />
        </Stage>
      </ol>
      <div className="flex justify-end"><Button type="button" onClick={onClose} data-worker-done>{t("workers.setup.done")}</Button></div>
    </section>
  );
}

/** Whether the other machine has reported, said again as soon as that changes. */
function Contact({ worker, joined, mode, places }: { worker: ProjectWorker; joined: boolean; mode: WorkerMode; places: WorkerPlaces }) {
  const { t, locale } = useI18n();
  const now = useNow();
  const standing = standingOf(worker, mode);
  const why = hindranceText(standing, worker.accountId, mode, t);
  const good = standing === "working", waiting = standing === "waiting";
  const Icon = good ? CircleCheck : waiting ? LoaderCircle : standing === "silent" ? Unplug : TriangleAlert;
  return (
    <div role="status" data-worker-contact={standing}
      className={cn("flex min-w-0 items-start gap-3 rounded-lg border px-4 py-3 text-sm", good ? "border-success-foreground/30 bg-success text-success-foreground" : !waiting && "border-warning-foreground/25 bg-warning text-warning-foreground")}>
      <Icon aria-hidden className={cn("mt-0.5 size-5 shrink-0", waiting && "animate-spin motion-reduce:animate-none")} />
      <div className="grid min-w-0 grid-cols-1 justify-items-start gap-1">
        <p className="font-medium">{t(good ? joined ? "workers.contact.joined" : "workers.contact.working" : waiting ? "workers.contact.waiting" : standing === "silent" ? "workers.contact.silent" : "workers.contact.stopped", { age: worker.lastContactAt === null ? "" : formatAge(locale, Date.parse(worker.lastContactAt), now) })}</p>
        <p className="max-w-prose wrap-anywhere">{why ?? t(good ? joined ? "workers.contact.joinedHint" : "workers.contact.workingHint" : waiting ? "workers.contact.waitingHint" : "workers.why.silent")}</p>
        {standing === "role" && places.roles && <Button type="button" variant="outline" size="sm" className={cn(WRAPS_SMALL, "mt-1 text-foreground")} onClick={places.roles}><UserCog aria-hidden />{t("workers.openRoles")}</Button>}
      </div>
    </div>
  );
}

function Stage({ number, title, name, children }: { number: number; title: string; name?: string; children: ReactNode }) {
  return (
    <li className="grid min-w-0 grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3" data-worker-stage={name}>
      <span aria-hidden className="grid size-7 place-content-center rounded-full border text-xs font-semibold tabular-nums">{number}</span>
      <div className="@container grid min-w-0 grid-cols-1 content-start gap-2.5 pt-0.5"><h3 className="font-medium">{title}</h3>{children}</div>
    </li>
  );
}

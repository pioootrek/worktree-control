"use client";

import { ArrowLeft, ChevronDown, CircleCheck, LoaderCircle, TriangleAlert, Unplug, UserCog, Users } from "lucide-react";
import { useId, type ReactNode } from "react";

import { CopyButton } from "@/components/copy-button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { formatAge } from "@/components/view-state";
import { Command } from "@/features/backups/parts";
import { useNow } from "@/features/exports/when";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { ProjectWorker } from "@/shared/contracts/remote-results";
import type { Agents } from "./use-agents";
import {
  BLANKS, DEPENDENCY_BLANKS, standingOf, withBlanks, workerConfiguration, workerDependencies, workerMapping, workerPresets, type Blank, type SetupReason, type WorkerMode,
} from "./worker-model";
import { WRAPS_SMALL, type WorkerPlaces } from "./worker-parts";
import { hindranceText } from "./worker-texts";

type StepName = "prepare" | "repository" | "token" | "newToken" | "file" | "mapping" | "dependencies" | "presets" | "start" | "restart" | "try";
const EVERY_STEP: readonly StepName[] = ["prepare", "token", "file", "dependencies", "start", "try"];
/** A machine that is set up already is told only what changes: the steps of a new one would replace its token and file. */
const STEPS: Readonly<Record<SetupReason | "known", readonly StepName[]>> = {
  new: EVERY_STEP, first: EVERY_STEP, known: ["try"], presets: ["presets", "restart"], executor: ["newToken"], renewed: ["newToken", "presets", "restart"],
  joined: ["repository", "mapping", "dependencies", "restart", "try"], taken: ["repository", "newToken", "mapping", "dependencies", "restart", "try"],
};
const INTRO = {
  new: "workers.setup.explain", first: "workers.setup.explain", joined: "workers.setup.joined", taken: "workers.setup.taken", presets: "workers.setup.presets", executor: "workers.setup.executor",
  renewed: "workers.setup.renewed",
} as const satisfies Record<SetupReason, TranslationKey>;
const BLANK_KEYS = {
  CONTROLLER_ADDRESS: "workers.blank.CONTROLLER_ADDRESS", "/TOKEN_FILE": "workers.blank.TOKEN_FILE", "/WORKSPACE_DIRECTORY": "workers.blank.WORKSPACE_DIRECTORY",
  LOCAL_PROJECT_ID: "workers.blank.LOCAL_PROJECT_ID", "/CLONE_DIRECTORY": "workers.blank.CLONE_DIRECTORY",
  "/NODE_PROGRAM": "workers.blank.NODE_PROGRAM", NODE_VERSION: "workers.blank.NODE_VERSION", "/PNPM_PROGRAM": "workers.blank.PNPM_PROGRAM", PNPM_VERSION: "workers.blank.PNPM_VERSION",
} as const satisfies Record<Blank, TranslationKey>;
const START = "worktree-control start --remote-verification-config /CONFIGURATION_FILE";

/**
 * What is left to do on the other machine after a registration, until it reports for the first time. The page follows
 * that by itself. A token is described and never shown: this page has none.
 */
export function WorkerSetup({ worker, reason, current, project, mode, agents, places, onClose }: {
  /** Null while the read after the registration is on its way, or once somebody withdrew it. */
  worker: ProjectWorker | null;
  reason: SetupReason | null;
  /** The list was asked for since the registration was accepted: an earlier one still says what the worker was. */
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
  const steps = STEPS[reason ?? "known"];
  const intro = reason === null ? "workers.setup.known" : INTRO[reason];
  const parts = { worker, project, mode, agents, places };

  return (
    <section aria-labelledby={`${id}-heading`} className="grid min-w-0 grid-cols-1 max-w-3xl content-start gap-5" data-worker-guide={worker.workerId} data-worker-reason={reason ?? "known"}>
      <div className="grid gap-1">
        {back}
        {heading}
        <p className="max-w-prose text-sm text-muted-foreground">{t(intro)}</p>
      </div>
      <Contact worker={worker} adds={steps.includes("mapping")} sends={steps.includes("try")} mode={mode} places={places} />
      <Steps steps={steps} {...parts} />
      {steps !== EVERY_STEP && (
        <Collapsible className="grid min-w-0 grid-cols-1 gap-5" data-worker-every-step>
          <CollapsibleTrigger asChild><Button type="button" variant="outline" size="sm" className={cn(WRAPS_SMALL, "group w-fit")}><ChevronDown aria-hidden className="group-data-[state=open]:rotate-180" />{t("workers.setup.all")}</Button></CollapsibleTrigger>
          <CollapsibleContent><Steps steps={EVERY_STEP} {...parts} /></CollapsibleContent>
        </Collapsible>
      )}
      <div className="flex justify-end"><Button type="button" onClick={onClose} data-worker-done>{t("workers.setup.done")}</Button></div>
    </section>
  );
}

/** The steps in their order, numbered unless there is only one. */
function Steps({ steps, worker, project, mode, agents, places }: { steps: readonly StepName[]; worker: ProjectWorker; project: { projectId: string }; mode: WorkerMode; agents: Agents; places: WorkerPlaces }) {
  const { t } = useI18n();
  const { projectId } = project;
  const { workerId, presetIds, accountId } = worker;
  const agent = typeof accountId === "string" ? agents.items.find(entry => entry.accountId === accountId) ?? null : null;
  const token = (
    <>
      <p className="max-w-prose text-sm wrap-anywhere">{mode === "token" ? t("workers.setup.tokenInstallation") : t("workers.setup.tokenAccount", { account: accountId ?? "" })}</p>
      {mode === "token" && <Warning text={t("workers.setup.tokenPower")} name="power" />}
      {agent?.token === false && <Warning text={t("workers.setup.tokenMissing", { account: agent.accountId })} name="none" />}
      {mode === "account" && places.accounts && <Button type="button" variant="outline" size="sm" className={cn(WRAPS_SMALL, "w-fit")} onClick={places.accounts}><Users aria-hidden />{t("workers.openAccounts")}</Button>}
    </>
  );
  const clone = <li>{t("workers.setup.clone")}</li>;
  const content: Readonly<Record<StepName, { title: TranslationKey; body: ReactNode }>> = {
    prepare: { title: "workers.setup.prepare", body: (
      <ul className="grid max-w-prose list-disc gap-1.5 pl-5 text-sm"><li>{t("workers.setup.listener")}</li><li>{t("workers.setup.prepareHint", { preset: t("preset.none") })}</li>{clone}</ul>
    ) },
    repository: { title: "workers.setup.prepareOther", body: (
      <ul className="grid max-w-prose list-disc gap-1.5 pl-5 text-sm"><li>{t("workers.setup.prepareJoined", { preset: t("preset.none") })}</li>{clone}</ul>
    ) },
    token: { title: "workers.setup.token", body: mode === "open" ? <p className="max-w-prose text-sm">{t("workers.setup.tokenOpen")}</p> : (
      <>{token}<p className="max-w-prose text-sm">{t("workers.setup.tokenFile")}</p><MarkedCommand value="install -m 600 /dev/null /TOKEN_FILE" /></>
    ) },
    newToken: { title: "workers.setup.tokenChange", body: mode === "open" ? <p className="max-w-prose text-sm">{t("workers.setup.tokenDrop")}</p> : (
      <>{token}<p className="max-w-prose text-sm">{t("workers.setup.tokenReplace")}</p></>
    ) },
    file: { title: "workers.setup.file", body: (
      <><p className="max-w-prose text-sm">{t("workers.setup.fileHint")}</p><Configuration name="worker.json" value={workerConfiguration(worker, projectId, mode)} /><p className="max-w-prose text-sm text-muted-foreground">{t("workers.setup.more")}</p></>
    ) },
    mapping: { title: "workers.setup.fileJoined", body: (
      <><p className="max-w-prose text-sm">{t("workers.setup.fileJoinedHint")}</p><Configuration name="mappings" value={workerMapping(worker, projectId)} /></>
    ) },
    dependencies: { title: "workers.setup.dependencies", body: (
      <>
        <p className="max-w-prose text-sm">{t("workers.setup.dependenciesHint")}</p>
        <Collapsible className="grid min-w-0 grid-cols-1 gap-2.5" data-worker-dependencies>
          <CollapsibleTrigger asChild><Button type="button" variant="outline" size="sm" className={cn(WRAPS_SMALL, "group w-fit")}><ChevronDown aria-hidden className="group-data-[state=open]:rotate-180" />{t("workers.setup.dependenciesShow")}</Button></CollapsibleTrigger>
          <CollapsibleContent className="grid min-w-0 grid-cols-1 gap-2.5">
            <p className="max-w-prose text-sm">{t("workers.setup.dependenciesWhere")}</p>
            <Configuration name="dependencySetup" value={workerDependencies} />
            <p className="max-w-prose text-sm text-muted-foreground">{t("workers.setup.dependenciesScripts")}</p>
          </CollapsibleContent>
        </Collapsible>
      </>
    ) },
    presets: { title: "workers.setup.filePresets", body: (
      <><p className="max-w-prose text-sm wrap-anywhere">{t("workers.setup.filePresetsHint", { project: projectId })}</p><Configuration name="presetIds" value={workerPresets(worker)} /></>
    ) },
    start: { title: "workers.setup.start", body: <><p className="max-w-prose text-sm">{t("workers.setup.startHint")}</p><MarkedCommand value={START} /></> },
    restart: { title: "workers.setup.restart", body: <><p className="max-w-prose text-sm">{t("workers.setup.restartHint")}</p><MarkedCommand value={START} /></> },
    try: { title: "workers.setup.try", body: (
      <><p className="max-w-prose text-sm">{t("workers.setup.tryHint")}</p><MarkedCommand value={`worktree-control remote-verification submit ${projectId} --worker ${workerId} --commit COMMIT_SHA --preset ${presetIds[0]!}`} /></>
    ) },
  };
  return (
    <ol className="grid min-w-0 grid-cols-1 gap-6">
      {steps.map((step, index) => <Stage key={step} number={steps.length > 1 ? index + 1 : null} title={t(content[step].title)} name={step}>{content[step].body}</Stage>)}
    </ol>
  );
}

function Warning({ text, name }: { text: string; name: string }) {
  return <Alert variant="warning" role="note" data-worker-token-note={name}><TriangleAlert aria-hidden /><AlertDescription>{text}</AlertDescription></Alert>;
}

/** The places to fill in stand out from the text around them. */
function Marked({ text }: { text: string }) {
  return withBlanks(text).map(({ text: piece, blank }, index) => (blank ? <mark key={index} className="rounded-sm bg-warning px-0.5 font-semibold text-warning-foreground">{piece}</mark> : piece));
}
const MarkedCommand = ({ value }: { value: string }) => <Command value={value}><Marked text={value} /></Command>;

/** A part of the worker's configuration to copy, and what goes into its marked places. */
function Configuration({ name, value }: { name: string; value: string }) {
  const { t } = useI18n();
  const blanks = [...BLANKS, ...DEPENDENCY_BLANKS].filter(blank => value.includes(blank));
  return (
    <>
      <div className="grid min-w-0 overflow-hidden rounded-lg border">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/50 px-3 py-1.5">
          <span className="font-mono text-xs text-muted-foreground">{name}</span>
          <CopyButton value={value} label={t("workers.setup.copy")} text={t("workers.setup.copyShort")} />
        </div>
        <pre tabIndex={0} aria-label={name} className="min-w-0 overflow-x-auto p-3 text-xs leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset" data-worker-configuration><Marked text={value} /></pre>
      </div>
      {blanks.length > 0 && (
        <dl className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-0.5 text-sm @lg:gap-y-2 @lg:grid-cols-[auto_minmax(0,1fr)]" data-worker-blanks>
          {blanks.map(blank => (
            <div key={blank} className="contents">
              <dt className="font-mono text-xs leading-5 font-semibold wrap-anywhere text-warning-foreground @max-lg:mt-2">{blank}</dt>
              <dd className="max-w-prose min-w-0 text-muted-foreground">{t(BLANK_KEYS[blank])}</dd>
            </div>
          ))}
        </dl>
      )}
    </>
  );
}

/** Whether the other machine has reported, said again as soon as that changes. */
function Contact({ worker, adds, sends, mode, places }: {
  worker: ProjectWorker;
  /** Its machine has yet to be told of this project. */
  adds: boolean;
  /** The page ends with the command that sends a test. */
  sends: boolean;
  mode: WorkerMode;
  places: WorkerPlaces;
}) {
  const { t, locale } = useI18n();
  const now = useNow();
  // Only a project that is not archived has this page.
  const standing = standingOf(worker, { mode, archived: false });
  const why = hindranceText(standing, worker.accountId, mode, t);
  const good = standing === "working", waiting = standing === "waiting";
  const hint = why ?? (good ? adds ? t("workers.contact.joinedHint") : sends ? t("workers.contact.workingHint") : null : t(waiting ? "workers.contact.waitingHint" : "workers.why.silent"));
  const Icon = good ? CircleCheck : waiting ? LoaderCircle : standing === "silent" ? Unplug : TriangleAlert;
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2">
      <div role="status" data-worker-contact={standing}
        className={cn("flex min-w-0 items-start gap-3 rounded-lg border px-4 py-3 text-sm", good ? "border-success-foreground/30 bg-success text-success-foreground" : !waiting && "border-warning-foreground/25 bg-warning text-warning-foreground")}>
        <Icon aria-hidden className={cn("mt-0.5 size-5 shrink-0", waiting && "animate-spin motion-reduce:animate-none")} />
        <div className="grid min-w-0 grid-cols-1 justify-items-start gap-1">
          <p className="font-medium">{t(good ? adds ? "workers.contact.joined" : "workers.contact.working" : waiting ? "workers.contact.waiting" : standing === "silent" ? "workers.contact.silent" : "workers.contact.stopped", { age: worker.lastContactAt === null ? "" : formatAge(locale, Date.parse(worker.lastContactAt), now) })}</p>
          {hint !== null && <p className="max-w-prose wrap-anywhere">{hint}</p>}
          {standing === "role" && places.roles && <Button type="button" variant="outline" size="sm" className={cn(WRAPS_SMALL, "mt-1 text-foreground")} onClick={places.roles}><UserCog aria-hidden />{t("workers.openRoles")}</Button>}
        </div>
      </div>
      {waiting && <NoContact mode={mode} />}
    </div>
  );
}

/** Where the other machine says why it does not come through. */
function NoContact({ mode }: { mode: WorkerMode }) {
  const { t } = useI18n();
  const entries = [["worker_exchange_unreachable", "workers.help.unreachable"], ...(mode === "open" ? [] : [["worker_credential_unusable", "workers.help.credential"] as const]), ["worker_exchange_refused", "workers.help.refused"]] as const;
  return (
    <Collapsible className="grid min-w-0 grid-cols-1 gap-2" data-worker-help>
      <CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm" className={cn(WRAPS_SMALL, "group -ml-2 w-fit")}><ChevronDown aria-hidden className="group-data-[state=open]:rotate-180" />{t("workers.help.title")}</Button></CollapsibleTrigger>
      <CollapsibleContent className="grid min-w-0 grid-cols-1 gap-2 text-sm">
        <p className="max-w-prose">{t("workers.help.log")}</p>
        <dl className="grid min-w-0 grid-cols-1 gap-2">
          {entries.map(([code, key]) => <div key={code}><dt className="font-mono text-xs font-semibold wrap-anywhere">{code}</dt><dd className="max-w-prose text-muted-foreground">{t(key)}</dd></div>)}
        </dl>
        <p className="max-w-prose text-muted-foreground">{t("workers.help.guide")}</p>
      </CollapsibleContent>
    </Collapsible>
  );
}

function Stage({ number, title, name, children }: { number: number | null; title: string; name: StepName; children: ReactNode }) {
  return (
    <li className={cn("grid min-w-0 gap-x-3", number === null ? "grid-cols-1" : "grid-cols-[1.75rem_minmax(0,1fr)]")} data-worker-stage={name}>
      {number !== null && <span aria-hidden className="grid size-7 place-content-center rounded-full border text-xs font-semibold tabular-nums">{number}</span>}
      <div className="@container grid min-w-0 grid-cols-1 content-start gap-2.5 pt-0.5"><h3 className="font-medium">{title}</h3>{children}</div>
    </li>
  );
}

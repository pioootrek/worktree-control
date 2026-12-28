"use client";

import { ArrowLeft, ChevronDown, CircleCheck, History, LoaderCircle, TriangleAlert, Unplug, UserCog, Users } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Label } from "@/components/ui/label";
import { Value } from "@/components/value";
import { formatAge } from "@/components/view-state";
import { useNow } from "@/features/exports/when";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { ProjectWorker, RemoteRequestItem } from "@/shared/contracts/remote-results";
import { namedAccount, type Agents } from "./use-agents";
import { endedAt } from "./request-model";
import { useRequests } from "./use-requests";
import type { WorkersSession } from "./use-workers-session";
import {
  COMMANDS, standingOf, workerConfiguration, workerMapping, workerPresets, type SetupReason, type WorkerMode,
} from "./worker-model";
import { WRAPS_SMALL, type WorkerPlaces } from "./worker-parts";
import { Configuration, FailureReasons, GuideLink, Listener, MarkedCommand, Text, Warning } from "./worker-setup-parts";
import { hindranceText } from "./worker-texts";

type StepName = "prepare" | "repository" | "token" | "newToken" | "file" | "mapping" | "presets" | "start" | "restart" | "try";
const EVERY_STEP: readonly StepName[] = ["prepare", "token", "file", "start", "try"];
/** A machine that is set up already is told only what changes: the steps of a new one would replace its token and file. */
const STEPS: Readonly<Record<SetupReason | "known", readonly StepName[]>> = {
  new: EVERY_STEP, first: EVERY_STEP, known: ["try"], presets: ["presets", "restart"], executor: ["newToken"], renewed: ["newToken", "presets", "restart"],
  joined: ["repository", "mapping", "restart", "try"], taken: ["repository", "newToken", "mapping", "restart", "try"],
};
const INTRO = {
  new: "workers.setup.explain", first: "workers.setup.explain", joined: "workers.setup.joined", taken: "workers.setup.taken", presets: "workers.setup.presets", executor: "workers.setup.executor",
  renewed: "workers.setup.renewed",
} as const satisfies Record<SetupReason, TranslationKey>;
/**
 * What is left to do on the other machine after a registration, until it reports for the first time. The page follows
 * that by itself. A token is described and never shown: this page has none.
 */
export function WorkerSetup({ worker, reason, current, session, reads, project, mode, agents, places, onClose }: {
  /** Null while the read after the registration is on its way, or once somebody withdrew it. */
  worker: ProjectWorker | null;
  reason: SetupReason | null;
  /** The list was asked for since the registration was accepted: an earlier one still says what the worker was. */
  current: boolean;
  session: WorkersSession;
  reads: number;
  project: { projectId: string; name: string };
  mode: WorkerMode;
  agents: Agents;
  places: WorkerPlaces;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const steps = STEPS[reason ?? "known"];
  // A worker that has never reported has run nothing. Asked for anew with every visit and once it reports
  // again, and dropped by a failed read or another account: a success says what happened then, and only the last answer
  // says that it did.
  const proof = worker !== null && worker.lastContactAt !== null && steps !== EVERY_STEP && steps.includes("try")
    ? { projectId: project.projectId, workerId: worker.workerId, succeeded: true } : null;
  const { page, failure } = useRequests(session, proof, reads, worker?.accountId ?? "");
  const success = failure === null ? page?.items[0] ?? null : null;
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
  const adds = steps.includes("mapping");
  const intro = reason === null ? "workers.setup.known" : adds && success ? "workers.setup.ran" : INTRO[reason];
  const parts = { worker, project, mode, agents, places };

  return (
    <section aria-labelledby={`${id}-heading`} className="grid min-w-0 grid-cols-1 max-w-3xl content-start gap-5" data-worker-guide={worker.workerId} data-worker-reason={reason ?? "known"}>
      <div className="grid gap-1">
        {back}
        {heading}
        <p className="max-w-prose text-sm text-muted-foreground">{t(intro)}</p>
      </div>
      <Contact worker={worker} adds={adds} ran={success !== null} sends={steps.includes("try")} mode={mode} agents={agents} places={places} />
      {success && <Success request={success} />}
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
function Steps({ steps, worker, project, mode, agents, places }: { steps: readonly StepName[]; worker: ProjectWorker; project: { projectId: string; name: string }; mode: WorkerMode; agents: Agents; places: WorkerPlaces }) {
  const { t } = useI18n();
  const id = useId();
  const { projectId } = project;
  const { accountId } = worker;
  // Most projects have some. Without the setting their first test fails, and so does one with it that has no lockfile.
  const [dependencies, setDependencies] = useState(true);
  const agent = typeof accountId === "string" ? agents.items.find(entry => entry.accountId === accountId) ?? null : null;
  const account = typeof accountId === "string" ? namedAccount(agents, accountId) : "";
  const token = (
    <>
      <Text>{mode === "token" ? t("workers.setup.tokenInstallation") : t("workers.setup.tokenAccount", { account })}</Text>
      {mode === "token" && <Warning text={t("workers.setup.tokenPower")} name="power" />}
      {agent?.token === false && <Warning text={t("workers.setup.tokenMissing", { account: agent.accountId })} name="none" />}
      {mode === "better-auth" && places.accounts && <Button type="button" variant="outline" size="sm" className={cn(WRAPS_SMALL, "w-fit")} onClick={places.accounts}><Users aria-hidden />{t("workers.openAccounts")}</Button>}
    </>
  );
  const repository = (
    <>
      <Text>{t("workers.setup.repository")}</Text>
      <MarkedCommand value={COMMANDS.repository} />
      <MarkedCommand value={COMMANDS.register(project.name)} />
      <Text>{t("workers.setup.clone")}</Text>
      <MarkedCommand value={COMMANDS.clone} />
      <Text muted>{t("workers.setup.closed")}</Text>
    </>
  );
  const choice = (
    <div className="flex min-w-0 items-start gap-2">
      <Checkbox id={`${id}-dependencies`} className="mt-0.5" checked={dependencies} onCheckedChange={checked => setDependencies(checked === true)} aria-describedby={`${id}-dependencies-note`} data-worker-dependencies />
      <div className="grid min-w-0 gap-1">
        <Label htmlFor={`${id}-dependencies`} className="leading-5">{t("workers.setup.dependencies")}</Label>
        <p id={`${id}-dependencies-note`} className="max-w-prose text-sm text-muted-foreground">{t("workers.setup.dependenciesHint")}</p>
      </div>
    </div>
  );
  const tools = dependencies && (
    <>
      <Text>{t("workers.setup.tools")}</Text>
      <MarkedCommand value={COMMANDS.pnpm} />
      <MarkedCommand value={COMMANDS.node} />
    </>
  );
  const notes = (
    <>
      <Text muted>{t("workers.setup.pathLength")}</Text>
      {dependencies && <><Text muted>{t("workers.setup.dependenciesScripts")}</Text><GuideLink section="worker-local-dependency-preparation" /></>}
    </>
  );
  const start = (
    <>
      <MarkedCommand value={COMMANDS.start} />
      <Text>{t("workers.setup.startTrusting")}</Text>
      <MarkedCommand value={COMMANDS.startTrusting} />
      <Text muted>{t("workers.setup.startCheck")}</Text>
    </>
  );
  const content: Readonly<Record<StepName, { title: TranslationKey; body: ReactNode }>> = {
    prepare: { title: "workers.setup.prepare", body: (
      <>
        <Part title={t("workers.setup.here")}><Text>{t("workers.setup.listener")}</Text><Listener mode={mode} /></Part>
        <Part title={t("workers.setup.there")}>
          <Text>{t("workers.setup.install")}</Text>
          <MarkedCommand value={COMMANDS.install} />
          <MarkedCommand value={COMMANDS.path} />
          {repository}
        </Part>
      </>
    ) },
    repository: { title: "workers.setup.prepareOther", body: <><Text>{t("workers.setup.pathAgain")}</Text><MarkedCommand value={COMMANDS.path} />{repository}</> },
    token: { title: "workers.setup.token", body: mode === "open" ? <Text>{t("workers.setup.tokenOpen")}</Text> : (
      <>{token}<Text>{t("workers.setup.tokenFile")}</Text><MarkedCommand value={COMMANDS.token} /></>
    ) },
    newToken: { title: "workers.setup.tokenChange", body: mode === "open" ? <Text>{t("workers.setup.tokenDrop")}</Text> : (
      <>{token}<Text>{t("workers.setup.tokenReplace")}</Text><MarkedCommand value={COMMANDS.token} /></>
    ) },
    file: { title: "workers.setup.file", body: (
      <>{choice}{tools}<Text>{t("workers.setup.fileHint")}</Text><Configuration name="worker.json" value={workerConfiguration(worker, projectId, mode, dependencies)} />{notes}<Text muted>{t("workers.setup.more")}</Text></>
    ) },
    mapping: { title: "workers.setup.fileJoined", body: (
      <>{choice}{tools}<Text>{t("workers.setup.fileJoinedHint")}</Text><Configuration name="mappings" value={workerMapping(worker, projectId, dependencies)} />{dependencies && <Text muted>{t("workers.setup.dependenciesScripts")}</Text>}</>
    ) },
    presets: { title: "workers.setup.filePresets", body: (
      <><Text>{t("workers.setup.filePresetsHint", { project: projectId })}</Text><Configuration name="presetIds" value={workerPresets(worker)} /></>
    ) },
    start: { title: "workers.setup.start", body: <><Text>{t("workers.setup.startHint")}</Text>{start}</> },
    restart: { title: "workers.setup.restart", body: <><Text>{t("workers.setup.restartHint")}</Text>{start}</> },
    try: { title: "workers.setup.try", body: (
      <>
        <Text>{t("workers.setup.tryHint")}</Text>
        <MarkedCommand value={COMMANDS.submit(worker, projectId)} />
        <Text>{t("workers.setup.result")}</Text>
        <MarkedCommand value={COMMANDS.status} />
        <MarkedCommand value={COMMANDS.logs} />
        <FailureReasons />
      </>
    ) },
  };
  return (
    <ol className="grid min-w-0 grid-cols-1 gap-6">
      {steps.map((step, index) => <Stage key={step} number={steps.length > 1 ? index + 1 : null} title={t(content[step].title)} name={step}>{content[step].body}</Stage>)}
    </ol>
  );
}

/** A test of this project that the worker once ran: a fact with a date, which says nothing of its configuration now. */
function Success({ request }: { request: RemoteRequestItem }) {
  const { t, locale } = useI18n();
  const now = useNow();
  const at = Date.parse(endedAt(request));
  return (
    <div role="note" className="flex min-w-0 items-start gap-3 text-sm" data-worker-success={request.requestId}>
      <History aria-hidden className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
      <div className="grid min-w-0 grid-cols-1 gap-1">
        <p className="max-w-prose font-medium wrap-anywhere">{t("workers.setup.success", { preset: request.presetId, date: new Date(at).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }), age: formatAge(locale, at, now) })}</p>
        <Value kind="commit" value={request.commitSha} />
        <p className="max-w-prose text-muted-foreground">{t("workers.setup.successHint")}</p>
      </div>
    </div>
  );
}

/** Whether the other machine has reported, said again as soon as that changes. */
function Contact({ worker, adds, ran, sends, mode, agents, places }: {
  worker: ProjectWorker;
  /** Its machine may have yet to be told of this project. */
  adds: boolean;
  /** It has run a test of this project before. */
  ran: boolean;
  /** The page ends with the command that sends a test. */
  sends: boolean;
  mode: WorkerMode;
  agents: Agents;
  places: WorkerPlaces;
}) {
  const { t, locale } = useI18n();
  const now = useNow();
  // Only a project that is not archived has this page.
  const standing = standingOf(worker, { mode, archived: false });
  const why = hindranceText(standing, typeof worker.accountId === "string" ? namedAccount(agents, worker.accountId) : worker.accountId, mode, t);
  const good = standing === "working", waiting = standing === "waiting";
  const hint = why ?? (good ? adds ? ran ? null : t("workers.contact.joinedHint") : sends ? t("workers.contact.workingHint") : null : t(waiting ? "workers.contact.waitingHint" : "workers.why.silent"));
  const Icon = good ? CircleCheck : waiting ? LoaderCircle : standing === "silent" ? Unplug : TriangleAlert;
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2">
      <div role="status" data-worker-contact={standing}
        className={cn("flex min-w-0 items-start gap-3 rounded-lg border px-4 py-3 text-sm", good ? "border-success-foreground/30 bg-success text-success-foreground" : !waiting && "border-warning-foreground/25 bg-warning text-warning-foreground")}>
        <Icon aria-hidden className={cn("mt-0.5 size-5 shrink-0", waiting && "animate-spin motion-reduce:animate-none")} />
        <div className="grid min-w-0 grid-cols-1 justify-items-start gap-1">
          <p className="font-medium">{t(good ? adds ? ran ? "workers.contact.connected" : "workers.contact.joined" : "workers.contact.working" : waiting ? "workers.contact.waiting" : standing === "silent" ? "workers.contact.silent" : "workers.contact.stopped", { age: worker.lastContactAt === null ? "" : formatAge(locale, Date.parse(worker.lastContactAt), now) })}</p>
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
  const entries = [["worker_setup_problem", "workers.help.setup"], ["worker_exchange_unreachable", "workers.help.unreachable"], ...(mode === "open" ? [] : [["worker_credential_unusable", "workers.help.credential"] as const]), ["worker_exchange_refused", "workers.help.refused"]] as const;
  return (
    <Collapsible className="grid min-w-0 grid-cols-1 gap-2" data-worker-help>
      <CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm" className={cn(WRAPS_SMALL, "group -ml-2 w-fit")}><ChevronDown aria-hidden className="group-data-[state=open]:rotate-180" />{t("workers.help.title")}</Button></CollapsibleTrigger>
      <CollapsibleContent className="grid min-w-0 grid-cols-1 gap-2 text-sm">
        <p className="max-w-prose">{t("workers.help.log")}</p>
        <dl className="grid min-w-0 grid-cols-1 gap-2">
          {entries.map(([code, key]) => <div key={code}><dt className="font-mono text-xs font-semibold wrap-anywhere">{code}</dt><dd className="max-w-prose text-muted-foreground">{t(key)}</dd></div>)}
        </dl>
        <GuideLink section="worker-log-codes" />
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The part of a step for one of the two machines. */
function Part({ title, children }: { title: string; children: ReactNode }) {
  return <section className="grid min-w-0 grid-cols-1 content-start gap-2.5"><h4 className="text-sm font-medium text-muted-foreground">{title}</h4>{children}</section>;
}

function Stage({ number, title, name, children }: { number: number | null; title: string; name: StepName; children: ReactNode }) {
  return (
    <li className={cn("grid min-w-0 gap-x-3", number === null ? "grid-cols-1" : "grid-cols-[1.75rem_minmax(0,1fr)]")} data-worker-stage={name}>
      {number !== null && <span aria-hidden className="grid size-7 place-content-center rounded-full border text-xs font-semibold tabular-nums">{number}</span>}
      <div className="@container grid min-w-0 grid-cols-1 content-start gap-2.5 pt-0.5"><h3 className="font-medium">{title}</h3>{children}</div>
    </li>
  );
}

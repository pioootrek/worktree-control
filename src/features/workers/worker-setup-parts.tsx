"use client";

import { ChevronDown, ExternalLink, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";

import { CopyButton } from "@/components/copy-button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Command } from "@/features/backups/parts";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { REMOTE_FAILURE_GROUPS, type RemoteFailureGroup } from "@/shared/contracts/remote-setup-failures";
import { BLANKS, COMMANDS, DEPENDENCY_BLANKS, listenerConfiguration, withBlanks, type Blank, type WorkerMode } from "./worker-model";
import { WRAPS_SMALL } from "./worker-parts";

const BLANK_KEYS = {
  CONTROLLER_ADDRESS: "workers.blank.CONTROLLER_ADDRESS", "/TOKEN_FILE": "workers.blank.TOKEN_FILE", "/WORKSPACE_DIRECTORY": "workers.blank.WORKSPACE_DIRECTORY",
  LOCAL_PROJECT_ID: "workers.blank.LOCAL_PROJECT_ID", "/CLONE_DIRECTORY": "workers.blank.CLONE_DIRECTORY",
  "/NODE_PROGRAM": "workers.blank.NODE_PROGRAM", NODE_VERSION: "workers.blank.NODE_VERSION", "/PNPM_DIRECTORY": "workers.blank.PNPM_DIRECTORY", PNPM_VERSION: "workers.blank.PNPM_VERSION",
} as const satisfies Record<Blank, TranslationKey>;
const GUIDE = "https://github.com/pioootrek/worktree-control/blob/main/docs/remote-verification-plan.md";

export const Text = ({ children, muted = false }: { children: ReactNode; muted?: boolean }) => <p className={cn("max-w-prose text-sm wrap-anywhere", muted && "text-muted-foreground")}>{children}</p>;

export function Warning({ text, name }: { text: string; name: string }) {
  return <Alert variant="warning" role="note" data-worker-token-note={name}><TriangleAlert aria-hidden /><AlertDescription>{text}</AlertDescription></Alert>;
}

/** The package does not carry this guide, so it is a link and not a file name. */
export function GuideLink({ section }: { section: "configure-the-broker" | "worker-log-codes" | "worker-local-dependency-preparation" }) {
  const { t } = useI18n();
  return <a href={`${GUIDE}#${section}`} target="_blank" rel="noopener noreferrer" className="inline-flex w-fit items-center gap-1 text-sm underline underline-offset-2"><ExternalLink aria-hidden className="size-3.5 shrink-0" />{t("workers.setup.guide")}</a>;
}

/** What only some need, behind a button that says what it is. */
export function Disclosure({ title, name, children }: { title: string; name: string; children: ReactNode }) {
  return (
    <Collapsible className="grid min-w-0 grid-cols-1 gap-2.5" data-worker-disclosure={name}>
      <CollapsibleTrigger asChild><Button type="button" variant="outline" size="sm" className={cn(WRAPS_SMALL, "group w-fit text-left")}><ChevronDown aria-hidden className="group-data-[state=open]:rotate-180" />{title}</Button></CollapsibleTrigger>
      <CollapsibleContent className="grid min-w-0 grid-cols-1 gap-2.5">{children}</CollapsibleContent>
    </Collapsible>
  );
}

/** The places to fill in stand out from the text around them. */
function Marked({ text }: { text: string }) {
  return withBlanks(text).map(({ text: piece, blank }, index) => (blank ? <mark key={index} className="rounded-sm bg-warning px-0.5 font-semibold text-warning-foreground">{piece}</mark> : piece));
}
export const MarkedCommand = ({ value }: { value: string }) => <Command value={value}><Marked text={value} /></Command>;

/** A file or a part of one to copy, and what goes into its marked places. */
export function Configuration({ name, value }: { name: string; value: string }) {
  const { t } = useI18n();
  const blanks = [...BLANKS, ...DEPENDENCY_BLANKS].filter(blank => value.includes(blank));
  return (
    <>
      <div className="grid min-w-0 overflow-hidden rounded-lg border">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/50 px-3 py-1.5">
          <span className="font-mono text-xs text-muted-foreground">{name}</span>
          <CopyButton value={value} label={t("workers.setup.copyFile", { name })} text={t("workers.setup.copyShort")} />
        </div>
        <pre tabIndex={0} aria-label={name} className="min-w-0 overflow-x-auto p-3 text-xs leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset" data-worker-configuration={name}><Marked text={value} /></pre>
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

/** The port on which this controller waits for workers: once for the installation, on its own machine. */
export function Listener({ mode }: { mode: WorkerMode }) {
  const { t } = useI18n();
  return (
    <Disclosure title={t("workers.setup.listenerShow")} name="listener">
      <Text>{t("workers.setup.certificate")}</Text>
      <MarkedCommand value={COMMANDS.certificate} />
      <Text>{t("workers.setup.listenerFile")}</Text>
      {mode === "open" && <Warning text={t("workers.setup.listenerOpen")} name="open" />}
      <Configuration name="listener.json" value={listenerConfiguration(mode)} />
      <Text>{t("workers.setup.listenerStart")}</Text>
      <MarkedCommand value={COMMANDS.listen} />
      <Text muted>{t("workers.setup.listenerCopy")}</Text>
      <GuideLink section="configure-the-broker" />
    </Disclosure>
  );
}

const GROUP_KEYS = {
  machine: "workers.failures.machine", source: "workers.failures.source", project: "workers.failures.project", dependencies: "workers.failures.dependencies", run: "workers.failures.run",
} as const satisfies Record<RemoteFailureGroup, TranslationKey>;
const GROUPS = Object.keys(GROUP_KEYS) as RemoteFailureGroup[];

/** A sentence for every code that a result can carry: what to correct, and on which machine. */
export function FailureReasons() {
  const { t } = useI18n();
  return (
    <Disclosure title={t("workers.failures.show")} name="failures">
      <Text>{t("workers.failures.explain")}</Text>
      {GROUPS.map(group => (
        <section key={group} className="grid min-w-0 grid-cols-1 gap-2">
          <h4 className="text-sm font-medium">{t(GROUP_KEYS[group])}</h4>
          <dl className="grid min-w-0 grid-cols-1 gap-2 text-sm">
            {REMOTE_FAILURE_GROUPS[group].map(code => <div key={code}><dt className="font-mono text-xs font-semibold wrap-anywhere">{code}</dt><dd className="max-w-prose text-muted-foreground">{t(`workers.failure.${code}`)}</dd></div>)}
          </dl>
        </section>
      ))}
    </Disclosure>
  );
}

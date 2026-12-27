import { systemLocale, translate } from "../i18n/messages";
import type { WorkerSetupProblem } from "../server/infrastructure/git";
import type { RemoteWorkerExchangeEvent } from "../server/modules/remote-verification";
import { visible } from "./visible-text";

/** `refused`: the process ends. `delivers`: it only sends saved results. `partial`: some projects work, or it is a broker too. */
const OUTCOMES = {
  refused: { heading: "cli.workerSetupRefused", next: "cli.workerSetupRestart" },
  delivers: { heading: "cli.workerSetupDelivers", next: "cli.workerSetupWaits" },
  partial: { heading: "cli.workerSetupPartial", next: "cli.workerSetupContinues" },
} as const;

/** What is wrong on this machine and what corrects it, for the terminal that started the worker. */
export function workerSetupReport(workerId: string, problems: readonly WorkerSetupProblem[], outcome: keyof typeof OUTCOMES): string {
  const locale = systemLocale(process.env);
  const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate(locale, key, values);
  return [
    t(OUTCOMES[outcome].heading, { worker: workerId }),
    ...problems.flatMap(({ code, projectId, path, correction }, index) => [
      `${index + 1}. ${t(`workers.failure.${code}`)} [${code}]`,
      ...(projectId === null ? [] : [`   ${t("cli.workerSetupProject", { project: projectId })}`]),
      ...(path === null ? [] : [`   ${t("cli.workerSetupPath", { path: visible(path) })}`]),
      ...(correction === null ? [] : [`   ${"use" in correction ? t("cli.workerSetupUse", { value: visible(correction.use) }) : t("cli.workerSetupCommand", { command: visible(correction.command) })}`]),
      ...(correction && "command" in correction ? (/\/?(?:REPOSITORY_ADDRESS|PNPM_DIRECTORY)/.exec(correction.command) ?? []).map(blank => `   ${t("cli.workerSetupFill", { blank })}`) : []),
    ]),
    t(OUTCOMES[outcome].next),
  ].join("\n");
}

/** Whether this worker reaches its broker, for the terminal that started it. Null for what concerns one test only. */
export function workerExchangeReport({ workerId, origin }: { workerId: string; origin: string }, event: RemoteWorkerExchangeEvent): string | null {
  const locale = systemLocale(process.env), values = { worker: workerId, origin: visible(origin) };
  switch (event.state) {
    case "unreachable": return translate(locale, event.reason ? "cli.workerCertificate" : "cli.workerUnreachable", values);
    case "refused": return translate(locale, "cli.workerRefused", { ...values, reason: visible(event.reason ?? String(event.status)) });
    case "credential_unusable": return translate(locale, "cli.workerCredential", values);
    case "restored": return translate(locale, "cli.workerConnected", values);
    default: return null;
  }
}

import { systemLocale, translate } from "../i18n/messages";
import type { WorkerSetupProblem } from "../server/infrastructure/git";
import { visible } from "./visible-text";

/** What is wrong on this machine and what corrects it, for the terminal that started the worker. */
export function workerSetupReport(workerId: string, problems: readonly WorkerSetupProblem[], refused: boolean): string {
  const locale = systemLocale(process.env);
  const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate(locale, key, values);
  return [
    t(refused ? "cli.workerSetupRefused" : "cli.workerSetupPartial", { worker: workerId }),
    ...problems.flatMap(({ code, projectId, path, correction }, index) => [
      `${index + 1}. ${t(`workers.failure.${code}`)} [${code}]`,
      ...(projectId === null ? [] : [`   ${t("cli.workerSetupProject", { project: projectId })}`]),
      ...(path === null ? [] : [`   ${t("cli.workerSetupPath", { path: visible(path) })}`]),
      ...(correction === null ? [] : [`   ${"use" in correction ? t("cli.workerSetupUse", { value: visible(correction.use) }) : t("cli.workerSetupCommand", { command: visible(correction.command) })}`]),
    ]),
    t(refused ? "cli.workerSetupRestart" : "cli.workerSetupContinues"),
  ].join("\n");
}

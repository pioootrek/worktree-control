import { accounts } from "./messages/accounts";
import { analysis } from "./messages/analysis";
import { backups } from "./messages/backups";
import { cli } from "./messages/cli";
import { common } from "./messages/common";
import { configuration } from "./messages/configuration";
import { userExports } from "./messages/exports";
import { knowledge } from "./messages/knowledge";
import { projects } from "./messages/projects";
import { resources } from "./messages/resources";
import { shell } from "./messages/shell";
import { system } from "./messages/system";
import { tests } from "./messages/tests";
import { vault } from "./messages/vault";
import { workers } from "./messages/workers";
import { worktrees } from "./messages/worktrees";

export type Locale = "pl" | "en";
export type TranslationValues = Record<string, string | number>;

// One part per area, each with both languages; a key belongs to exactly one part.
const pl = {
  ...accounts.pl,
  ...analysis.pl,
  ...backups.pl,
  ...cli.pl,
  ...common.pl,
  ...configuration.pl,
  ...userExports.pl,
  ...knowledge.pl,
  ...projects.pl,
  ...resources.pl,
  ...shell.pl,
  ...system.pl,
  ...tests.pl,
  ...vault.pl,
  ...workers.pl,
  ...worktrees.pl,
} as const;

const en: Record<keyof typeof pl, string> = {
  ...accounts.en,
  ...analysis.en,
  ...backups.en,
  ...cli.en,
  ...common.en,
  ...configuration.en,
  ...userExports.en,
  ...knowledge.en,
  ...projects.en,
  ...resources.en,
  ...shell.en,
  ...system.en,
  ...tests.en,
  ...vault.en,
  ...workers.en,
  ...worktrees.en,
};

const messages = { pl, en };
export type TranslationKey = keyof typeof pl;
export type Translate = (key: TranslationKey, values?: TranslationValues) => string;

export function translate(locale: Locale, key: TranslationKey, values: TranslationValues = {}): string {
  return Object.entries(values).reduce(
    (message, [name, value]) => message.replaceAll(`{${name}}`, String(value)),
    messages[locale][key],
  );
}

export function localeFrom(value: string | null | undefined): Locale {
  return value?.toLowerCase().startsWith("pl") ? "pl" : "en";
}

export function systemLocale(environment: Readonly<Record<string, string | undefined>>): Locale {
  return localeFrom(environment.LC_ALL ?? environment.LC_MESSAGES ?? environment.LANG);
}

export function dashboardSummary(locale: Locale, running: number, projects: number): string {
  if (locale === "en") {
    return `${running} active · ${projects} ${projects === 1 ? "project" : "projects"}`;
  }

  const usesPaucal = (count: number) => (
    count % 10 >= 2 && count % 10 <= 4 && (count % 100 < 12 || count % 100 > 14)
  );
  const active = running === 1 ? "aktywny" : usesPaucal(running) ? "aktywne" : "aktywnych";
  const project = projects === 1 ? "projekt" : usesPaucal(projects) ? "projekty" : "projektów";
  return `${running} ${active} · ${projects} ${project}`;
}

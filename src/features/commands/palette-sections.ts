import { rankBySearch } from "@/components/ui/command";

import { type Command, COMMAND_GROUPS, type CommandGroup, type RegisteredCommand } from "./registry";

const RECENT_LIMIT = 5;

export interface PaletteSection {
  group: CommandGroup | "recent";
  /** What every command here acts on, for the heading; undefined where they differ or have none. */
  target?: string;
  commands: readonly RegisteredCommand[];
}

const commandTexts = (command: Command & { target?: string }) => [command.title, ...[...(command.keywords ?? []), command.hint, command.target].filter((text) => text !== undefined)];

export function matchCommands<Item extends Command>(commands: readonly Item[], query: string): readonly Item[] {
  return rankBySearch(commands, query, commandTexts);
}

/** Groups in their fixed order. Without a query the recent commands come first and leave their own group. */
export function paletteSections(commands: readonly RegisteredCommand[], query: string, recent: readonly string[]): PaletteSection[] {
  const recentCommands = query.trim() ? [] : recent.flatMap((id) => commands.find((command) => command.id === id) ?? []);
  const rest = matchCommands(commands.filter((command) => !recentCommands.includes(command)), query);
  const sections: PaletteSection[] = [
    { group: "recent", commands: recentCommands },
    ...COMMAND_GROUPS.map((group) => {
      const own = rest.filter((command) => command.group === group);
      return { group, target: own.every(({ target }) => target === own[0].target) ? own[0]?.target : undefined, commands: own };
    }),
  ];
  return sections.filter((section) => section.commands.length > 0);
}

export function rememberCommand(recent: readonly string[], id: string): readonly string[] {
  return [id, ...recent.filter((other) => other !== id)].slice(0, RECENT_LIMIT);
}

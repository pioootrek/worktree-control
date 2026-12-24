import type { LucideIcon } from "lucide-react";

/** The groups in the order the palette and the shortcut list show them. */
export const COMMAND_GROUPS = ["view", "worktree", "navigation", "projects", "worktrees", "knowledge", "preferences"] as const;
export type CommandGroup = (typeof COMMAND_GROUPS)[number];

interface CommandEntry {
  id: string;
  /** Already translated. */
  title: string;
  keywords?: readonly string[];
  icon?: LucideIcon;
  /** A value that tells similar entries apart, such as a branch or a path. */
  hint?: string;
  /** Why the command cannot run now, already translated. */
  disabled?: string;
}

export interface CommandChoice extends CommandEntry {
  run: () => void;
}

/** Runs at once, or offers `choices` on a second level of the palette. */
export type Command = CommandEntry & {
  /** One lower-case key (`s`, `?`) or a sequence of two (`g w`). A key that starts a sequence is no shortcut itself. */
  shortcut?: string;
} & (
  | { run: () => void; choices?: undefined }
  | { choices: readonly CommandChoice[]; run?: undefined }
);

export type RegisteredCommand = Command & {
  group: CommandGroup;
  /** What every command of its registration acts on, already translated. The group's heading names it once. */
  target?: string;
};

export interface CommandRegistry {
  /** The place of a registration. Taken while rendering, so a view is newer than the shell around it. */
  nextOrder: () => number;
  set: (order: number, group: CommandGroup, commands: readonly Command[], target?: string) => void;
  remove: (order: number) => void;
  /** One command per ID: the one of the newest registration. */
  getSnapshot: () => readonly RegisteredCommand[];
  subscribe: (notify: () => void) => () => void;
}

export function createCommandRegistry(): CommandRegistry {
  const registrations = new Map<number, readonly RegisteredCommand[]>();
  const listeners = new Set<() => void>();
  let lastOrder = 0;
  let snapshot: readonly RegisteredCommand[] = [];

  const publish = () => {
    const byId = new Map<string, RegisteredCommand>();
    for (const [, commands] of [...registrations].sort(([left], [right]) => left - right)) {
      for (const command of commands) byId.set(command.id, command);
    }
    snapshot = [...byId.values()];
    listeners.forEach((notify) => notify());
  };

  return {
    nextOrder: () => ++lastOrder,
    set(order, group, commands, target) {
      registrations.set(order, commands.map((command) => ({ ...command, group, target })));
      publish();
    },
    remove(order) {
      if (registrations.delete(order)) publish();
    },
    getSnapshot: () => snapshot,
    subscribe(notify) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
  };
}

/** Of several commands with one shortcut the last registered has it. */
export function commandForShortcut(commands: readonly RegisteredCommand[], shortcut: string): RegisteredCommand | undefined {
  return commands.findLast((command) => command.shortcut === shortcut);
}

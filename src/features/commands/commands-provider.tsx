"use client";

import { Keyboard, Search } from "lucide-react";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";

import { CommandPalette } from "./command-palette";
import { focusIfVisible, overlayOpen, returnFocusAfterDialogs } from "./focus-return";
import { rememberCommand } from "./palette-sections";
import { type Command, type CommandGroup, commandForShortcut, type CommandRegistry, createCommandRegistry } from "./registry";
import { isApplePlatform, ShortcutKeys, useApplePlatform } from "./shortcut-keys";
import { singleKeysEnabled } from "./shortcut-setting";
import { ShortcutsDialog } from "./shortcuts-dialog";
import { acceptsTyping, createShortcutSequence, isModifierKey, isPaletteKey, PALETTE_SHORTCUT, SEARCH_SHORTCUT } from "./shortcuts";

interface CommandsContextValue {
  registry: CommandRegistry;
  openPalette: (origin: HTMLElement | null) => void;
  openShortcuts: () => void;
  /** The same for a control: focus returns to `origin`. */
  openShortcutsFrom: (origin: HTMLElement | null) => void;
}

const CommandsContext = createContext<CommandsContextValue | null>(null);

function useCommandsContext(): CommandsContextValue {
  const context = useContext(CommandsContext);
  if (!context) throw new Error("Commands must be used inside CommandsProvider");
  return context;
}

type OpenDialog = { kind: "palette"; commandId: string | null } | { kind: "shortcuts" };

const focusedElement = () => document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;

function visibleSearchField() {
  return [...document.querySelectorAll<HTMLElement>("[data-view-search]")].find((field) => field.checkVisibility({ checkVisibilityCSS: true }));
}

/** Holds the commands of the mounted views, the palette, the shortcut list and the one shortcut listener. */
export function CommandsProvider({ children }: { children: ReactNode }) {
  const [registry] = useState(createCommandRegistry);
  const [sequence] = useState(createShortcutSequence);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [recent, setRecent] = useState<readonly string[]>([]);
  const commands = useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
  const paletteOrigin = useRef<HTMLElement | null>(null);
  const chosenRun = useRef<(() => void) | null>(null);
  const stopFocusReturn = useRef<(() => void) | null>(null);

  const showPalette = useCallback((origin: HTMLElement | null, commandId: string | null) => {
    paletteOrigin.current = origin;
    setDialog({ kind: "palette", commandId });
  }, []);

  const showShortcuts = useCallback(() => setDialog({ kind: "shortcuts" }), []);

  const runFrom = useCallback((origin: HTMLElement | null, run: () => void) => {
    stopFocusReturn.current?.();
    stopFocusReturn.current = returnFocusAfterDialogs(origin);
    run();
  }, []);

  useEffect(() => () => stopFocusReturn.current?.(), []);

  const paletteOpen = dialog?.kind === "palette";
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;

      if (isPaletteKey(event, isApplePlatform())) {
        if (!paletteOpen && overlayOpen()) return;
        event.preventDefault();
        if (event.repeat) return;
        if (paletteOpen) setDialog(null);
        else showPalette(focusedElement(), null);
        return;
      }

      if (event.repeat || isModifierKey(event.key)) return;
      if (!singleKeysEnabled() || overlayOpen() || (event.target instanceof HTMLElement && acceptsTyping(event.target))) {
        sequence.reset();
        return;
      }

      const available = registry.getSnapshot();
      const shortcuts = available.flatMap((command) => command.shortcut ?? []);
      const result = sequence.press(event, [...shortcuts, SEARCH_SHORTCUT], event.timeStamp);
      if (result.state === "none") return;
      if (result.state === "pending") { event.preventDefault(); return; }

      if (result.shortcut === SEARCH_SHORTCUT) {
        const field = visibleSearchField();
        if (!field) return;
        event.preventDefault();
        field.focus();
        if (field instanceof HTMLInputElement) field.select();
        return;
      }
      event.preventDefault();
      const command = commandForShortcut(available, result.shortcut);
      if (!command || command.disabled) return;
      if (command.choices) { showPalette(focusedElement(), command.id); return; }
      setRecent((current) => rememberCommand(current, command.id));
      runFrom(focusedElement(), command.run);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [paletteOpen, registry, runFrom, sequence, showPalette]);

  const value = useMemo<CommandsContextValue>(() => ({
    registry,
    openPalette: (origin) => showPalette(origin, null),
    openShortcuts: showShortcuts,
    openShortcutsFrom: (origin) => runFrom(origin, showShortcuts),
  }), [registry, runFrom, showPalette, showShortcuts]);

  return (
    <CommandsContext.Provider value={value}>
      <OwnCommands />
      {children}
      <CommandPalette
        open={paletteOpen}
        commands={commands}
        recent={recent}
        initialCommandId={paletteOpen ? dialog.commandId : null}
        onClose={() => setDialog(null)}
        onRun={(commandId, run) => {
          setRecent((current) => rememberCommand(current, commandId));
          chosenRun.current = run;
          setDialog(null);
        }}
        onCloseAutoFocus={(event) => {
          // The palette is gone by now, so what the command opens starts from the element the user left.
          event.preventDefault();
          focusIfVisible(paletteOrigin.current);
          const run = chosenRun.current;
          chosenRun.current = null;
          if (run) runFrom(paletteOrigin.current, run);
        }}
      />
      <ShortcutsDialog open={dialog?.kind === "shortcuts"} commands={commands} onClose={() => setDialog(null)} />
    </CommandsContext.Provider>
  );
}

function OwnCommands() {
  const { t } = useI18n();
  const { openShortcuts } = useCommandsContext();
  const commands = useMemo<Command[]>(
    () => [{ id: "shortcuts.show", title: t("shortcuts.title"), icon: Keyboard, shortcut: "?", run: openShortcuts }],
    [openShortcuts, t],
  );
  useCommands("preferences", commands);
  return null;
}

/**
 * Offers `commands` in the palette and by shortcut while the calling component is mounted. Pass a memoized array:
 * every new one is published to the palette. `target` names what all of them act on, where the group alone does not.
 */
export function useCommands(group: CommandGroup, commands: readonly Command[], target?: string) {
  const { registry } = useCommandsContext();
  const [order] = useState(registry.nextOrder);
  useEffect(() => { registry.set(order, group, commands, target); }, [commands, group, order, registry, target]);
  useEffect(() => () => registry.remove(order), [order, registry]);
}

/** Opens the shortcut list for a control; call it once no other overlay holds the focus. */
export const useOpenShortcuts = () => useCommandsContext().openShortcutsFrom;

/** The visible way to the palette. On a narrow screen only its icon shows. */
export function CommandPaletteButton() {
  const { t } = useI18n();
  const { openPalette } = useCommandsContext();
  const apple = useApplePlatform();
  return (
    <Button
      variant="outline"
      size="sm"
      className="text-muted-foreground"
      aria-haspopup="dialog"
      aria-keyshortcuts={apple ? "Meta+K" : "Control+K"}
      onClick={(event) => openPalette(event.currentTarget)}
    >
      <Search aria-hidden />
      <span className="max-sm:sr-only">{t("commands.open")}</span>
      <span className="max-sm:hidden" aria-hidden><ShortcutKeys shortcut={PALETTE_SHORTCUT} /></span>
    </Button>
  );
}

import { describe, expect, it, vi } from "vitest";

import { type Command, commandForShortcut, createCommandRegistry } from "./registry";

const command = (id: string, title = id, shortcut?: string): Command => ({ id, title, shortcut, run: () => {} });
const titles = (registry: ReturnType<typeof createCommandRegistry>) => registry.getSnapshot().map(({ title }) => title);

describe("command registry", () => {
  it("drops the commands of a view that is gone", () => {
    const registry = createCommandRegistry();
    const shell = registry.nextOrder();
    const view = registry.nextOrder();
    registry.set(shell, "navigation", [command("go.tests")]);
    registry.set(view, "worktree", [command("start"), command("stop")]);
    expect(registry.getSnapshot().map(({ id, group }) => [id, group])).toEqual([["go.tests", "navigation"], ["start", "worktree"], ["stop", "worktree"]]);
    registry.remove(view);
    expect(titles(registry)).toEqual(["go.tests"]);
  });

  it("lets the newest registration of an ID win and brings the older one back", () => {
    const registry = createCommandRegistry();
    const shell = registry.nextOrder();
    const view = registry.nextOrder();
    // Effects of the inner view run first; the order taken while rendering decides, not the order of `set`.
    registry.set(view, "worktree", [command("start", "Start feature-a")]);
    registry.set(shell, "worktree", [command("start", "Start")]);
    expect(titles(registry)).toEqual(["Start feature-a"]);
    registry.set(shell, "worktree", [command("start", "Start server")]);
    expect(titles(registry)).toEqual(["Start feature-a"]);
    registry.remove(view);
    expect(titles(registry)).toEqual(["Start server"]);
  });

  it("replaces the commands of one registration and keeps the snapshot between changes", () => {
    const registry = createCommandRegistry();
    const notify = vi.fn();
    const unsubscribe = registry.subscribe(notify);
    const order = registry.nextOrder();
    registry.set(order, "projects", [command("a"), command("b")]);
    registry.set(order, "projects", [command("b", "B")]);
    expect(titles(registry)).toEqual(["B"]);
    expect(registry.getSnapshot()).toBe(registry.getSnapshot());
    expect(notify).toHaveBeenCalledTimes(2);
    unsubscribe();
    registry.remove(order);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("gives every command of a registration what it acts on", () => {
    const registry = createCommandRegistry();
    registry.set(registry.nextOrder(), "worktree", [command("start"), command("stop")], "web · main");
    registry.set(registry.nextOrder(), "navigation", [command("go.tests")]);
    expect(registry.getSnapshot().map(({ target }) => target)).toEqual(["web · main", "web · main", undefined]);
  });

  it("gives a shortcut to the last command that asks for it", () => {
    const registry = createCommandRegistry();
    registry.set(registry.nextOrder(), "navigation", [command("old", "Old", "g w"), command("other", "Other", "g t")]);
    registry.set(registry.nextOrder(), "navigation", [command("new", "New", "g w")]);
    expect(commandForShortcut(registry.getSnapshot(), "g w")?.id).toBe("new");
    expect(commandForShortcut(registry.getSnapshot(), "g x")).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";

import { searchScore } from "@/components/ui/command";

import { matchCommands, paletteSections, rememberCommand } from "./palette-sections";
import type { CommandGroup, RegisteredCommand } from "./registry";

const command = (group: CommandGroup, id: string, title: string, more: { keywords?: string[]; hint?: string; target?: string } = {}): RegisteredCommand =>
  ({ id, title, group, run: () => {}, ...more });

const commands = [
  command("preferences", "theme", "Use light theme"),
  command("projects", "project.web", "web", { hint: "/srv/web" }),
  command("worktree", "stop", "Stop server", { keywords: ["halt"] }),
  command("worktree", "start", "Start server"),
  command("navigation", "go.tests", "Tests"),
];
const ids = (query: string, recent: string[] = []) => paletteSections(commands, query, recent)
  .map((section) => [section.group, ...section.commands.map(({ id }) => id)]);

describe("search", () => {
  it("matches words, beginnings of words and values, whatever their case and accents", () => {
    expect(searchScore("server STOP", ["Stop server"])).toBeGreaterThan(0);
    expect(searchScore("ss", ["Stop server"])).toBeGreaterThan(0);
    expect(searchScore("przelacz", ["Przełącz na worktree…"])).toBeGreaterThan(0);
    expect(searchScore("d3-8", ["Switch", "auth/d3-8c-commands"])).toBeGreaterThan(0);
  });

  it("refuses letters scattered inside words and a query with one word too many", () => {
    expect(searchScore("cnrt", ["Contract"])).toBe(0);
    expect(searchScore("stop everything", ["Stop server"])).toBe(0);
  });

  it("prefers the title to a keyword and a whole word to a part of one", () => {
    expect(searchScore("halt", ["Halt"])).toBeGreaterThan(searchScore("halt", ["Stop", "halt"]));
    const found = matchCommands([command("projects", "part", "forestry"), command("projects", "whole", "rest api")], "rest");
    expect(found.map(({ id }) => id)).toEqual(["whole", "part"]);
  });
});

describe("palette sections", () => {
  it("shows the groups in their fixed order and keeps the order of registration", () => {
    expect(ids("")).toEqual([["worktree", "stop", "start"], ["navigation", "go.tests"], ["projects", "project.web"], ["preferences", "theme"]]);
  });

  it("puts recent commands first, once, and leaves out those that are gone", () => {
    expect(ids("", ["theme", "gone", "start"])).toEqual([["recent", "theme", "start"], ["worktree", "stop"], ["navigation", "go.tests"], ["projects", "project.web"]]);
  });

  it("searches titles, keywords and hints without a recent section", () => {
    expect(ids("server", ["start"])).toEqual([["worktree", "stop", "start"]]);
    expect(ids("halt")).toEqual([["worktree", "stop"]]);
    expect(ids("/srv/web")).toEqual([["projects", "project.web"]]);
    expect(ids("zzz")).toEqual([]);
  });

  it("names what a group acts on once, finds its commands by it, and names nothing where they differ", () => {
    const own = [command("worktree", "stop", "Stop", { target: "web · main" }), command("worktree", "copy", "Copy path", { target: "web · main" })];
    const targets = (list: RegisteredCommand[], query = "", recent: string[] = []) => paletteSections(list, query, recent).map(({ group, target }) => [group, target]);
    expect(targets(own)).toEqual([["worktree", "web · main"]]);
    expect(paletteSections(own, "main stop", []).map((section) => section.commands.map(({ id }) => id))).toEqual([["stop"]]);
    expect(targets(own, "", ["stop"])).toEqual([["recent", undefined], ["worktree", "web · main"]]);
    expect(targets([...own, command("worktree", "other", "Other")])).toEqual([["worktree", undefined]]);
  });

  it("remembers the last five commands, newest first", () => {
    const recent = ["a", "b", "c", "d", "e", "f", "c"].reduce<readonly string[]>(rememberCommand, []);
    expect(recent).toEqual(["c", "f", "e", "d", "b"]);
  });
});

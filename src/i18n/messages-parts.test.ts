import { readdirSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { type Locale, translate, type TranslationKey } from "./messages";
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

type Part = Record<Locale, Record<string, string>>;

const PARTS: Readonly<Record<string, Part>> = { accounts, analysis, backups, cli, common, configuration, exports: userExports, knowledge, projects, resources, shell, system, tests, vault, workers, worktrees };
const parts = Object.entries(PARTS);

const placeholders = (message: string) => [...new Set(message.match(/\{[^{}]*\}/g))].sort();

describe("i18n message parts", () => {
  it("checks every file of messages/", () => {
    expect(Object.keys(PARTS)).toEqual(readdirSync(resolve("src/i18n/messages")).map((file) => file.replace(/\.ts$/, "")).sort());
  });

  it("defines every key in one part only", () => {
    const owners = new Map<string, string[]>();
    for (const [name, part] of parts) {
      for (const key of Object.keys(part.pl)) owners.set(key, [...owners.get(key) ?? [], name]);
    }
    expect(owners.size).toBeGreaterThan(0);
    expect([...owners].filter(([, names]) => names.length > 1)).toEqual([]);
  });

  it("has the same keys and placeholders in both languages", () => {
    const violations: string[] = [];
    for (const [name, { pl, en }] of parts) {
      for (const key of new Set([...Object.keys(pl), ...Object.keys(en)])) {
        if (!Object.hasOwn(pl, key) || !Object.hasOwn(en, key)) violations.push(`${name}: ${key} lacks a language`);
        else if (placeholders(pl[key]).join() !== placeholders(en[key]).join()) violations.push(`${name}: ${key} placeholders differ`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("joins every part into the messages", () => {
    const missing: string[] = [];
    for (const [name, part] of parts) {
      for (const locale of ["pl", "en"] as const) {
        for (const [key, message] of Object.entries(part[locale])) {
          if (translate(locale, key as TranslationKey) !== message) missing.push(`${name}: ${locale} ${key}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

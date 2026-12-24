import { readdirSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { type Locale, translate, type TranslationKey } from "./messages";

type Part = Record<Locale, Record<string, string>>;

/** Every file in messages/, so that a new part cannot skip these checks. */
async function loadParts(): Promise<[string, Part][]> {
  const files = readdirSync(resolve("src/i18n/messages")).filter((file) => file.endsWith(".ts"));
  return Promise.all(files.map(async (file): Promise<[string, Part]> => {
    const name = file.slice(0, -".ts".length);
    const exported = await import(`./messages/${name}.ts`) as Record<string, Part>;
    return [name, exported[name]];
  }));
}

const placeholders = (message: string) => [...new Set(message.match(/\{[^{}]*\}/g))].sort();

describe("i18n message parts", () => {
  it("defines every key in one part only", async () => {
    const owners = new Map<string, string[]>();
    for (const [name, part] of await loadParts()) {
      for (const key of Object.keys(part.pl)) owners.set(key, [...owners.get(key) ?? [], name]);
    }
    expect(owners.size).toBeGreaterThan(0);
    expect([...owners].filter(([, names]) => names.length > 1)).toEqual([]);
  });

  it("has the same keys and placeholders in both languages", async () => {
    const violations: string[] = [];
    for (const [name, { pl, en }] of await loadParts()) {
      for (const key of new Set([...Object.keys(pl), ...Object.keys(en)])) {
        if (!Object.hasOwn(pl, key) || !Object.hasOwn(en, key)) violations.push(`${name}: ${key} lacks a language`);
        else if (placeholders(pl[key]).join() !== placeholders(en[key]).join()) violations.push(`${name}: ${key} placeholders differ`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("joins every part into the messages", async () => {
    const missing: string[] = [];
    for (const [name, part] of await loadParts()) {
      for (const locale of ["pl", "en"] as const) {
        for (const [key, message] of Object.entries(part[locale])) {
          if (translate(locale, key as TranslationKey) !== message) missing.push(`${name}: ${locale} ${key}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";

import type { TestPresetArgumentRule, TestPresetArguments } from "@/shared/contracts";

/**
 * Repository-local declaration of extra verification presets, read from an exact
 * worktree. The file is optional; every present file is validated completely and
 * any defect refuses discovery instead of silently restoring defaults.
 */
export const PRESET_MANIFEST = "scripts/worktree-control-presets.json";
export const PRESET_MANIFEST_MAX_BYTES = 16 * 1024;
export const GODOT_BUILTIN_PRESETS = ["check", "export-macos"];

type PresetManifestReason = "io_error" | "outside_worktree" | "not_regular_file" | "too_large" | "invalid_utf8" | "invalid_json"
  | "invalid_schema" | "unknown_script" | "watch_script";

export class PresetManifestError extends Error {
  constructor(readonly reason: PresetManifestReason) {
    super(`Nie można wczytać ${PRESET_MANIFEST} (${reason}).`);
  }
}

type PresetArgumentsReason = "not_allowed" | "too_many" | "unknown_flag" | "repeated_flag" | "missing_value" | "invalid_value"
  | "unsupported_package_manager";

/** Never carries the rejected values: they come from an untrusted caller. */
export class PresetArgumentsError extends Error {
  constructor(readonly reason: PresetArgumentsReason) {
    super(`Argumenty presetu testowego są niedozwolone (${reason}).`);
  }
}

// `(?![\s\S])` anchors at the true end of input, like the existing Godot names.
const FLAG_NAME = /^--[a-z0-9][a-z0-9-]{0,40}(?![\s\S])/;
// Fixed, WTC-owned character set: no whitespace, quotes, globs, shell or escape
// characters. Arguments never pass through a shell; this keeps values inert for
// scripts that might forward them further.
const VALUE_CHARACTERS = /^[A-Za-z0-9._/:@,+=-]+(?![\s\S])/;
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}(?![\s\S])/;
export const WATCH_SCRIPT = /(?:^|:)(?:watch|dev)$/;

function inertValue(value: string, leadingSlash: boolean): boolean {
  return VALUE_CHARACTERS.test(value) && !value.startsWith("-") && (leadingSlash || !value.startsWith("/"))
    && !value.includes("//") && !value.split("/").includes("..");
}

const unique = (values: string[]) => new Set(values).size === values.length;
const repeatable = z.boolean().optional();
const flagRuleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("switch"), repeatable }).strict(),
  z.object({
    kind: z.literal("enum"),
    values: z.array(z.string().max(64).refine(value => inertValue(value, false))).min(1).max(32).refine(unique),
    repeatable,
  }).strict(),
  z.object({ kind: z.literal("text"), maxLength: z.number().int().min(1).max(256).optional(), leadingSlash: z.boolean().optional(), repeatable }).strict(),
]);
const argumentsSchema = z.object({
  maxCount: z.number().int().min(1).max(32).optional(),
  flags: z.record(z.string().regex(FLAG_NAME), flagRuleSchema)
    .refine(flags => { const count = Object.keys(flags).length; return count >= 1 && count <= 16; }),
}).strict();

const manifestSchema = z.object({
  version: z.literal(1),
  godot: z.object({
    presets: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,62}(?![\s\S])/)
      .refine((name) => !GODOT_BUILTIN_PRESETS.includes(name))).max(16)
      .refine(unique),
  }).strict().optional(),
  node: z.object({
    presets: z.array(z.object({ script: z.string().regex(SCRIPT_NAME), args: argumentsSchema.optional() }).strict()).max(32)
      .refine(presets => unique(presets.map(({ script }) => script))),
  }).strict().optional(),
}).strict();

export type PresetManifest = z.infer<typeof manifestSchema>;

/** Returns null only when the directory entry is absent. */
export function readPresetManifest(worktreePath: string): PresetManifest | null {
  const path = join(worktreePath, PRESET_MANIFEST);
  // Only an absent directory entry means no configuration. A dangling link,
  // unreadable file or invalid document must not silently restore defaults.
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new PresetManifestError("io_error");
  }
  let descriptor: number | undefined;
  try {
    const root = realpathSync(worktreePath);
    const file = realpathSync(path);
    const localPath = relative(root, file);
    if (localPath === ".." || localPath.startsWith("../") || isAbsolute(localPath)) throw new PresetManifestError("outside_worktree");
    if (!statSync(file).isFile()) throw new PresetManifestError("not_regular_file");
    // NONBLOCK avoids hanging if the file is replaced by a FIFO before open;
    // NOFOLLOW prevents following a replacement of the resolved final entry.
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new PresetManifestError("not_regular_file");
    if (stat.size > PRESET_MANIFEST_MAX_BYTES) throw new PresetManifestError("too_large");
    // Bound the read even when the file grows after fstat.
    const buffer = Buffer.alloc(PRESET_MANIFEST_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > PRESET_MANIFEST_MAX_BYTES) throw new PresetManifestError("too_large");
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)); }
    catch { throw new PresetManifestError("invalid_utf8"); }
    let document: unknown;
    try { document = JSON.parse(text); }
    catch { throw new PresetManifestError("invalid_json"); }
    const parsed = manifestSchema.safeParse(document);
    if (!parsed.success) throw new PresetManifestError("invalid_schema");
    return parsed.data;
  } catch (error) {
    if (error instanceof PresetManifestError) throw error;
    throw new PresetManifestError("io_error");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

type DeclaredArguments = z.infer<typeof argumentsSchema>;

function normalizeArguments(declared: DeclaredArguments): TestPresetArguments {
  const flags: Record<string, TestPresetArgumentRule> = {};
  for (const [name, rule] of Object.entries(declared.flags)) {
    const repeatable = rule.repeatable ?? false;
    flags[name] = rule.kind === "switch" ? { kind: "switch", repeatable }
      : rule.kind === "enum" ? { kind: "enum", values: [...rule.values], repeatable }
        : { kind: "text", maxLength: rule.maxLength ?? 128, leadingSlash: rule.leadingSlash ?? false, repeatable };
  }
  return { maxCount: declared.maxCount ?? 16, flags };
}

/**
 * Node.js scripts the manifest adds to discovery, with their normalized
 * argument allowlists. Every declared script must be a finite `package.json`
 * script of this worktree.
 */
export function declaredNodePresets(worktreePath: string, scripts: Record<string, unknown>): Map<string, TestPresetArguments | undefined> {
  const declared = new Map<string, TestPresetArguments | undefined>();
  for (const preset of readPresetManifest(worktreePath)?.node?.presets ?? []) {
    if (!Object.hasOwn(scripts, preset.script) || typeof scripts[preset.script] !== "string") throw new PresetManifestError("unknown_script");
    if (WATCH_SCRIPT.test(preset.script)) throw new PresetManifestError("watch_script");
    declared.set(preset.script, preset.args ? normalizeArguments(preset.args) : undefined);
  }
  return declared;
}

/** Validates caller arguments against a preset allowlist and returns an owned copy. */
export function validatePresetArguments(policy: TestPresetArguments | undefined, args: readonly string[]): string[] {
  if (args.length === 0) return [];
  if (!policy) throw new PresetArgumentsError("not_allowed");
  if (args.length > policy.maxCount) throw new PresetArgumentsError("too_many");
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const name = args[index];
    if (!Object.hasOwn(policy.flags, name)) throw new PresetArgumentsError("unknown_flag");
    const rule = policy.flags[name];
    if (seen.has(name) && !rule.repeatable) throw new PresetArgumentsError("repeated_flag");
    seen.add(name);
    if (rule.kind === "switch") continue;
    index++;
    if (index >= args.length) throw new PresetArgumentsError("missing_value");
    const value = args[index];
    const valid = rule.kind === "enum" ? rule.values.includes(value)
      : value.length <= rule.maxLength && inertValue(value, rule.leadingSlash);
    if (!valid) throw new PresetArgumentsError("invalid_value");
  }
  return [...args];
}

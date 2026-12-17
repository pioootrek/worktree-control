import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import type { TestAdapterKind, TestPreset } from "@/shared/contracts";
import { detectPackageManager } from "./launch-command";
import { declaredNodePresets, GODOT_BUILTIN_PRESETS, PresetArgumentsError, readPresetManifest, validatePresetArguments, WATCH_SCRIPT } from "./test-preset-manifest";

export { PresetArgumentsError, PresetManifestError } from "./test-preset-manifest";

export interface TestCommand {
  preset: TestPreset;
  executable: string;
  args: string[];
  cwd: string;
}

export interface TestCommandAdapter {
  readonly kind: TestAdapterKind;
  discover(worktreePath: string): TestPreset[];
  /** `args` are caller arguments; an adapter without an allowlist refuses any. */
  resolve(worktreePath: string, presetId: string, args?: readonly string[]): TestCommand;
}

type PackageJson = {
  packageManager?: unknown;
  scripts?: Record<string, unknown>;
};

const NODE_SCRIPT = /^(?:test(?::[A-Za-z0-9._-]+)*|check|lint|typecheck|build)$/;

function refuseArguments(args: readonly string[]): void {
  if (args.length) throw new PresetArgumentsError("not_allowed");
}

/**
 * Caller arguments as argv after the script name. npm consumes a `--`
 * separator; pnpm 7+ forwards everything after the script name, including a
 * literal `--`, which many parsers read as "end of options". yarn and bun are
 * not verified, so they refuse arguments instead of guessing.
 */
function nodeScriptArgv(packageManager: string, declared: unknown, script: string, args: readonly string[]): string[] {
  if (!args.length) return ["run", script];
  if (packageManager === "npm") return ["run", script, "--", ...args];
  const major = typeof declared === "string" ? /^pnpm@(\d+)\./.exec(declared)?.[1] : undefined;
  if (packageManager === "pnpm" && (major === undefined || Number(major) >= 7)) return ["run", script, ...args];
  throw new PresetArgumentsError("unsupported_package_manager");
}

/**
 * Recovers the caller arguments of a stored run so a retry or the preflight
 * check can re-resolve the same request. It never authorizes anything: callers
 * re-resolve with the result and compare the full argv, so an unrecognized
 * encoding fails closed.
 */
export function presetArgumentsOf(run: { presetId: string; executable: string; args: readonly string[] }): string[] {
  if (!run.presetId.startsWith("node:") || run.args[0] !== "run" || run.args[1] !== run.presetId.slice("node:".length)) return [];
  if (run.executable === "npm") return run.args[2] === "--" ? run.args.slice(3) : run.args.slice(2);
  if (run.executable === "pnpm") return run.args.slice(2);
  return [];
}

function packageJson(worktreePath: string): PackageJson | null {
  const path = join(worktreePath, "package.json");
  if (!existsSync(path) || !statSync(path).isFile()) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PackageJson;
  } catch {
    throw new Error("Nie udało się odczytać package.json podczas wykrywania testów.");
  }
}

export class NodeTestCommandAdapter implements TestCommandAdapter {
  readonly kind = "node" as const;

  discover(worktreePath: string): TestPreset[] {
    const manifest = packageJson(worktreePath);
    if (!manifest) return [];
    const scripts = manifest.scripts && typeof manifest.scripts === "object" ? manifest.scripts : {};
    // Package.json order; the repository manifest adds scripts and allowlists.
    const declared = declaredNodePresets(worktreePath, scripts);
    return Object.entries(scripts)
      .filter(([name, value]) => typeof value === "string" && !WATCH_SCRIPT.test(name) && (NODE_SCRIPT.test(name) || declared.has(name)))
      .map(([name]) => {
        const args = declared.get(name);
        return { id: `node:${name}`, name, adapter: this.kind, timeoutMs: 15 * 60_000, ...(args ? { args } : {}) };
      });
  }

  resolve(worktreePath: string, presetId: string, args: readonly string[] = []): TestCommand {
    const preset = this.discover(worktreePath).find(({ id }) => id === presetId);
    if (!preset) throw new Error("Wybrany preset testowy Node.js nie istnieje już w tym worktree.");
    const validated = validatePresetArguments(preset.args, args);
    const manifest = packageJson(worktreePath)!;
    const executable = detectPackageManager(worktreePath, manifest);
    return { preset, executable, args: nodeScriptArgv(executable, manifest.packageManager, preset.name, validated), cwd: worktreePath };
  }
}

function djangoPython(worktreePath: string): string {
  for (const candidate of [".venv/bin/python", "venv/bin/python"]) {
    const absolute = join(worktreePath, candidate);
    if (!existsSync(absolute) || !statSync(absolute).isFile()) continue;
    try {
      accessSync(absolute, constants.X_OK);
      return `./${candidate}`;
    } catch {
      // Continue to the next explicitly supported interpreter.
    }
  }
  return "python3";
}

export class DjangoTestCommandAdapter implements TestCommandAdapter {
  readonly kind = "django" as const;

  discover(worktreePath: string): TestPreset[] {
    const path = join(worktreePath, "manage.py");
    return existsSync(path) && statSync(path).isFile()
      ? [{ id: "django:test", name: "Django tests", adapter: this.kind, timeoutMs: 15 * 60_000 }]
      : [];
  }

  resolve(worktreePath: string, presetId: string, args: readonly string[] = []): TestCommand {
    const preset = this.discover(worktreePath).find(({ id }) => id === presetId);
    if (!preset) throw new Error("Wybrany preset testowy Django nie istnieje już w tym worktree.");
    refuseArguments(args);
    return { preset, executable: djangoPython(worktreePath), args: ["manage.py", "test"], cwd: worktreePath };
  }
}

function worktreeFile(worktreePath: string, filename: string): boolean {
  try {
    const root = realpathSync(worktreePath);
    const file = realpathSync(join(root, filename));
    const path = relative(root, file);
    return path !== ".." && !path.startsWith("../") && !isAbsolute(path) && statSync(file).isFile();
  } catch { return false; }
}

export class GodotTestCommandAdapter implements TestCommandAdapter {
  readonly kind = "godot" as const;

  discover(worktreePath: string): TestPreset[] {
    if (!worktreeFile(worktreePath, "project.godot") || !worktreeFile(worktreePath, "scripts/project.sh")) return [];
    return [...GODOT_BUILTIN_PRESETS, ...(readPresetManifest(worktreePath)?.godot?.presets ?? [])]
      .map((name) => ({ id: `godot:${name}`, name, adapter: this.kind, timeoutMs: 15 * 60_000 }));
  }

  resolve(worktreePath: string, presetId: string, args: readonly string[] = []): TestCommand {
    const preset = this.discover(worktreePath).find(({ id }) => id === presetId);
    if (!preset) throw new Error("Wybrany preset testowy Godot nie istnieje już w tym worktree.");
    refuseArguments(args);
    return { preset, executable: "bash", args: ["scripts/project.sh", preset.name], cwd: worktreePath };
  }
}

export class ProjectTestCommandResolver {
  constructor(private readonly adapters: TestCommandAdapter[] = [new NodeTestCommandAdapter(), new DjangoTestCommandAdapter(), new GodotTestCommandAdapter()]) {}

  discover(worktreePath: string): TestPreset[] {
    return this.adapters.flatMap((adapter) => adapter.discover(worktreePath));
  }

  resolve(worktreePath: string, presetId: string, args: readonly string[] = []): TestCommand {
    const kind = presetId.split(":", 1)[0];
    const adapter = this.adapters.find((candidate) => candidate.kind === kind);
    if (!adapter) throw new Error("Nieobsługiwany adapter testów.");
    return adapter.resolve(worktreePath, presetId, args);
  }
}

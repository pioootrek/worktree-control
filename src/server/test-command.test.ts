import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { presetArgumentsOf, ProjectTestCommandResolver } from "./test-command";

const directories: string[] = [];
vi.mock("node:fs", async importOriginal => ({ ...await importOriginal<typeof import("node:fs")>() }));

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-tests-"));
  directories.push(directory);
  return directory;
}

describe("ProjectTestCommandResolver", () => {
  it("discovers finite Node.js verification scripts and preserves the package manager", () => {
    const directory = fixture();
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      packageManager: "pnpm@11.22.0",
      scripts: { test: "vitest run", "test:e2e": "playwright test", build: "ng build", watch: "ng build --watch", dev: "ng serve" },
    }));
    const resolver = new ProjectTestCommandResolver();

    expect(resolver.discover(directory).map(({ id }) => id)).toEqual(["node:test", "node:test:e2e", "node:build"]);
    expect(resolver.resolve(directory, "node:build")).toMatchObject({ executable: "pnpm", args: ["run", "build"], cwd: directory });
  });

  it("discovers Django and resolves the interpreter inside the exact worktree", () => {
    const directory = fixture();
    writeFileSync(join(directory, "manage.py"), "# fixture");
    mkdirSync(join(directory, ".venv", "bin"), { recursive: true });
    writeFileSync(join(directory, ".venv", "bin", "python"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(directory, ".venv", "bin", "python"), 0o755);
    const resolver = new ProjectTestCommandResolver();

    expect(resolver.discover(directory)).toEqual([
      { id: "django:test", name: "Django tests", adapter: "django", timeoutMs: 900_000 },
    ]);
    expect(resolver.resolve(directory, "django:test")).toMatchObject({
      executable: "./.venv/bin/python", args: ["manage.py", "test"], cwd: directory,
    });
  });

  it("rejects stale and unknown presets before spawning a process", () => {
    const directory = fixture();
    writeFileSync(join(directory, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    const resolver = new ProjectTestCommandResolver();
    expect(() => resolver.resolve(directory, "node:removed")).toThrow("nie istnieje");
    expect(() => resolver.resolve(directory, "shell:anything")).toThrow("adapter");
  });
});

describe("Godot public verification entrypoint", () => {
  it("defaults to the built-in finite script operations and revalidates removal", () => {
    const directory = fixture();
    writeFileSync(join(directory, "project.godot"), "config_version=5\n");
    const resolver = new ProjectTestCommandResolver();
    expect(resolver.discover(directory)).toEqual([]);
    mkdirSync(join(directory, "scripts"));
    writeFileSync(join(directory, "scripts/project.sh"), "# public project script\n");
    expect(resolver.discover(directory).map(p => [p.id, p.adapter])).toEqual([["godot:check", "godot"], ["godot:export-macos", "godot"]]);
    for (const name of ["check", "export-macos"]) {
      expect(resolver.resolve(directory, `godot:${name}`)).toMatchObject({ executable: "bash", args: ["scripts/project.sh", name], cwd: directory });
    }
    expect(() => resolver.resolve(directory, "godot:editor")).toThrow("nie istnieje");
    rmSync(join(directory, "scripts/project.sh"));
    expect(() => resolver.resolve(directory, "godot:check")).toThrow("nie istnieje");
  });

  it("does not follow project script symlinks outside the discovered worktree", async () => {
    const { symlinkSync } = await import("node:fs");
    const directory = fixture(), outside = fixture();
    writeFileSync(join(directory, "project.godot"), "fixture");
    writeFileSync(join(outside, "project.sh"), "exit 0\n");
    mkdirSync(join(directory, "scripts"));
    symlinkSync(join(outside, "project.sh"), join(directory, "scripts/project.sh"));
    expect(new ProjectTestCommandResolver().discover(directory)).toEqual([]);
  });
});

describe("Godot project preset manifest", () => {
  const manifestPath = "scripts/worktree-control-presets.json";
  const builtins = ["godot:check", "godot:export-macos"];
  const resolver = new ProjectTestCommandResolver();
  function project(): string {
    const directory = fixture();
    writeFileSync(join(directory, "project.godot"), "config_version=5\n");
    mkdirSync(join(directory, "scripts"));
    writeFileSync(join(directory, "scripts/project.sh"), "# public script\n");
    return directory;
  }
  function manifest(directory: string, presets: unknown): void {
    writeFileSync(join(directory, manifestPath), JSON.stringify({ version: 1, godot: { presets } }));
  }

  it("appends project names in order and resolves them through the public wrapper", () => {
    const directory = project();
    const names = ["suite-python", "suite-game", "suite-ai-decision", "suite-ai-runtime"];
    manifest(directory, names);
    expect(resolver.discover(directory).map(({ id }) => id)).toEqual([...builtins, ...names.map(name => `godot:${name}`)]);
    for (const name of names) {
      expect(resolver.resolve(directory, `godot:${name}`)).toEqual({
        preset: { id: `godot:${name}`, name, adapter: "godot", timeoutMs: 900_000 },
        executable: "bash", args: ["scripts/project.sh", name], cwd: directory,
      });
    }
  });

  it("accepts an empty list and revalidates a removed or malformed manifest at resolution", () => {
    const directory = project();
    manifest(directory, ["suite-game"]);
    resolver.discover(directory);
    manifest(directory, []);
    expect(resolver.discover(directory).map(({ id }) => id)).toEqual(builtins);
    expect(() => resolver.resolve(directory, "godot:suite-game")).toThrow("nie istnieje");
    writeFileSync(join(directory, manifestPath), "{");
    expect(() => resolver.resolve(directory, "godot:check")).toThrow("worktree-control-presets.json");
    rmSync(join(directory, manifestPath));
    expect(resolver.discover(directory).map(({ id }) => id)).toEqual(builtins);
  });

  it.each([
    "", "{", "null", "[]", "{}",
    JSON.stringify({ version: 1, godot: {} }),
    JSON.stringify({ version: 1, godot: { presets: [] }, node: {} }),
    JSON.stringify({ version: 2, godot: { presets: [] } }),
    JSON.stringify({ version: "1", godot: { presets: [] } }),
    JSON.stringify({ version: 1, godot: [] }),
    JSON.stringify({ version: 1, godot: { presets: [], timeoutMs: 1000 } }),
    JSON.stringify({ version: 1, godot: { presets: [] }, command: "sh" }),
  ])("rejects invalid JSON/schema without falling back to builtins: %s", (document) => {
    const directory = project();
    writeFileSync(join(directory, manifestPath), document);
    expect(() => resolver.discover(directory)).toThrow("worktree-control-presets.json");
  });

  it.each([
    null, "suite", {}, [null], [1], [""], ["check"], ["export-macos"], ["same", "same"],
    ["../escape"], ["suite;id"], ["suite\n"], ["a b"], ["--help"], ["Suite"], ["a_b"],
    ["a:b"], ["a".repeat(64)], Array.from({ length: 17 }, (_, i) => `suite-${i}`),
  ].map((names) => [names]))("rejects invalid preset lists: %j", (names) => {
    const directory = project();
    manifest(directory, names);
    expect(() => resolver.discover(directory)).toThrow("worktree-control-presets.json");
  });

  it("accepts the name/count/byte boundaries and rejects oversized files", () => {
    const directory = project();
    const names = ["a".repeat(63), ...Array.from({ length: 15 }, (_, i) => `suite-${i}`)];
    const document = JSON.stringify({ version: 1, godot: { presets: names } });
    writeFileSync(join(directory, manifestPath), document.padEnd(16 * 1024, " "));
    expect(resolver.discover(directory)).toHaveLength(18);
    writeFileSync(join(directory, manifestPath), document.padEnd(16 * 1024 + 1, " "));
    expect(() => resolver.discover(directory)).toThrow("worktree-control-presets.json");
  });

  it("rejects invalid UTF-8 instead of repairing the document", () => {
    const directory = project();
    writeFileSync(join(directory, manifestPath), Buffer.from([0xff, 0xfe]));
    expect(() => resolver.discover(directory)).toThrow("worktree-control-presets.json");
  });

  it("rejects directories and dangling or escaping manifest links", () => {
    const directory = project(), outside = fixture();
    const path = join(directory, manifestPath);
    mkdirSync(path);
    expect(() => resolver.discover(directory)).toThrow("worktree-control-presets.json");
    rmSync(path, { recursive: true });
    symlinkSync(join(directory, "missing.json"), path);
    expect(() => resolver.discover(directory)).toThrow("worktree-control-presets.json");
    rmSync(path);
    writeFileSync(join(outside, "manifest.json"), JSON.stringify({ version: 1, godot: { presets: [] } }));
    symlinkSync(join(outside, "manifest.json"), path);
    expect(() => resolver.discover(directory)).toThrow("worktree-control-presets.json");
  });

  it.skipIf(process.platform === "win32")("rejects a FIFO without opening a blocking reader", () => {
    const directory = project();
    execFileSync("mkfifo", [join(directory, manifestPath)]);
    expect(() => resolver.discover(directory)).toThrow("worktree-control-presets.json");
  });

  it("accepts contained manifest links but rechecks replacement targets", () => {
    const directory = project();
    const path = join(directory, manifestPath);
    writeFileSync(join(directory, "presets.json"), JSON.stringify({ version: 1, godot: { presets: ["suite"] } }));
    symlinkSync(join(directory, "presets.json"), path);
    expect(resolver.resolve(directory, "godot:suite").args).toEqual(["scripts/project.sh", "suite"]);
    rmSync(join(directory, "presets.json"));
    expect(() => resolver.resolve(directory, "godot:suite")).toThrow("worktree-control-presets.json");
  });

  it("does not apply Godot manifests to Node or Django projects", () => {
    const directory = project();
    rmSync(join(directory, "project.godot"));
    manifest(directory, ["suite-game"]);
    writeFileSync(join(directory, "package.json"), JSON.stringify({ scripts: { check: "tsc" } }));
    writeFileSync(join(directory, "manage.py"), "# django");
    expect(resolver.discover(directory).map(({ id }) => id)).toEqual(["node:check", "django:test"]);
  });

  it("refuses Node discovery with a malformed manifest instead of ignoring it", () => {
    const directory = project();
    rmSync(join(directory, "project.godot"));
    writeFileSync(join(directory, manifestPath), "malformed");
    writeFileSync(join(directory, "package.json"), JSON.stringify({ scripts: { check: "tsc" } }));
    expect(() => resolver.discover(directory)).toThrow("(invalid_json)");
    rmSync(join(directory, "package.json"));
    writeFileSync(join(directory, "manage.py"), "# django");
    expect(resolver.discover(directory).map(({ id }) => id)).toEqual(["django:test"]);
  });

  it("keeps Godot presets when the manifest also declares a Node section", () => {
    const directory = project();
    writeFileSync(join(directory, manifestPath), JSON.stringify({ version: 1, godot: { presets: ["suite"] }, node: { presets: [] } }));
    expect(resolver.discover(directory).map(({ id }) => id)).toEqual([...builtins, "godot:suite"]);
    writeFileSync(join(directory, manifestPath), JSON.stringify({ version: 1 }));
    expect(resolver.discover(directory).map(({ id }) => id)).toEqual(builtins);
    expect(() => resolver.resolve(directory, "godot:check", ["--diff"])).toThrow("(not_allowed)");
  });

  it("does not expose Godot presets without the public script, even with a malformed manifest", () => {
    const directory = project();
    rmSync(join(directory, "scripts/project.sh"));
    manifest(directory, ["suite"]);
    expect(resolver.discover(directory)).toEqual([]);
    writeFileSync(join(directory, manifestPath), "malformed");
    expect(resolver.discover(directory)).toEqual([]);
  });

  it("bounds reads when a manifest grows after its size was checked", () => {
    const directory = project();
    manifest(directory, []);
    const stat = fs.fstatSync;
    vi.spyOn(fs, "fstatSync").mockImplementationOnce((fd) => {
      const before = stat(fd);
      writeFileSync(join(directory, manifestPath), " ".repeat(32 * 1024));
      return before;
    });
    const read = vi.spyOn(fs, "readSync");
    const close = vi.spyOn(fs, "closeSync");
    expect(() => resolver.discover(directory)).toThrow("(too_large)");
    expect(read.mock.results.reduce((bytes, result) => bytes + (result.value as number), 0)).toBe(16 * 1024 + 1);
    expect(close).toHaveBeenCalledOnce();
  });

  it.skipIf(process.platform === "win32")("rejects a file replaced by a FIFO immediately before open", () => {
    const directory = project();
    manifest(directory, []);
    const open = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementationOnce((path, flags, mode) => {
      // Check the flag before opening: a regression must fail, not hang the test.
      expect(typeof flags).toBe("number");
      expect((flags as number) & fs.constants.O_NONBLOCK).not.toBe(0);
      rmSync(join(directory, manifestPath));
      execFileSync("mkfifo", [join(directory, manifestPath)]);
      return open(path, flags, mode);
    });
    expect(() => resolver.discover(directory)).toThrow("(not_regular_file)");
  });

  it("distinguishes I/O errors from invalid documents without leaking contents or paths", () => {
    const directory = project();
    manifest(directory, []);
    const failure = Object.assign(new Error("private/path and file contents"), { code: "EMFILE" });
    vi.spyOn(fs, "openSync").mockImplementationOnce(() => { throw failure; });
    expect(() => resolver.discover(directory)).toThrow("Nie można wczytać scripts/worktree-control-presets.json (io_error).");
    vi.spyOn(fs, "lstatSync").mockImplementationOnce(() => { throw failure; });
    expect(() => resolver.discover(directory)).toThrow("Nie można wczytać scripts/worktree-control-presets.json (io_error).");
    writeFileSync(join(directory, manifestPath), "{private");
    expect(() => resolver.discover(directory)).toThrow("(invalid_json)");
    manifest(directory, ["private-invalid-name;id"]);
    expect(() => resolver.discover(directory)).toThrow("(invalid_schema)");
  });
});

describe("Node.js project preset manifest", () => {
  const manifestPath = "scripts/worktree-control-presets.json";
  const resolver = new ProjectTestCommandResolver();
  const qaArguments = {
    maxCount: 8,
    flags: {
      "--path": { kind: "text", maxLength: 40, leadingSlash: true, repeatable: true },
      "--viewport": { kind: "enum", values: ["mobile", "desktop"] },
      "--against": { kind: "text" },
      "--diff": { kind: "switch" },
    },
  };
  function project(packageManager = "pnpm@11.22.0", scripts: Record<string, string> = {}): string {
    const directory = fixture();
    mkdirSync(join(directory, "scripts"));
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      packageManager,
      scripts: { test: "vitest run", "qa:shots": "node qa.mjs", "qa:shots:manifest": "node qa.mjs --manifest", "qa:serve": "node serve.mjs", "qa:watch": "node qa.mjs --watch", ...scripts },
    }));
    return directory;
  }
  function manifest(directory: string, node: unknown, extra: Record<string, unknown> = {}): void {
    writeFileSync(join(directory, manifestPath), JSON.stringify({ version: 1, ...extra, node }));
  }

  it("keeps plain Node discovery and refuses arguments without a manifest", () => {
    const directory = project();
    expect(resolver.discover(directory)).toEqual([{ id: "node:test", name: "test", adapter: "node", timeoutMs: 900_000 }]);
    expect(resolver.resolve(directory, "node:test").args).toEqual(["run", "test"]);
    expect(() => resolver.resolve(directory, "node:test", ["--diff"])).toThrow("Argumenty presetu testowego są niedozwolone (not_allowed).");
    expect(() => resolver.resolve(directory, "node:qa:shots")).toThrow("nie istnieje");
  });

  it("adds declared scripts in package.json order with normalized allowlists", () => {
    const directory = project();
    manifest(directory, { presets: [{ script: "qa:shots:manifest", args: qaArguments }, { script: "qa:shots" }, { script: "test", args: { flags: { "--diff": { kind: "switch" } } } }] });
    expect(resolver.discover(directory)).toEqual([
      { id: "node:test", name: "test", adapter: "node", timeoutMs: 900_000, args: { maxCount: 16, flags: { "--diff": { kind: "switch", repeatable: false } } } },
      { id: "node:qa:shots", name: "qa:shots", adapter: "node", timeoutMs: 900_000 },
      { id: "node:qa:shots:manifest", name: "qa:shots:manifest", adapter: "node", timeoutMs: 900_000, args: { maxCount: 8, flags: {
        "--path": { kind: "text", maxLength: 40, leadingSlash: true, repeatable: true },
        "--viewport": { kind: "enum", values: ["mobile", "desktop"], repeatable: false },
        "--against": { kind: "text", maxLength: 128, leadingSlash: false, repeatable: false },
        "--diff": { kind: "switch", repeatable: false },
      } } },
    ]);
    expect(resolver.resolve(directory, "node:qa:shots")).toMatchObject({ executable: "pnpm", args: ["run", "qa:shots"], cwd: directory });
    expect(() => resolver.resolve(directory, "node:qa:shots", ["--diff"])).toThrow("(not_allowed)");
  });

  it("passes validated arguments as separate argv elements without a separator for pnpm", () => {
    const directory = project();
    manifest(directory, { presets: [{ script: "qa:shots:manifest", args: qaArguments }] });
    const args = ["--path", "/pl/dashboard", "--viewport", "mobile", "--diff", "--path", "/en"];
    expect(resolver.resolve(directory, "node:qa:shots:manifest", args)).toMatchObject({
      executable: "pnpm", args: ["run", "qa:shots:manifest", ...args], cwd: directory,
    });
    expect(resolver.resolve(directory, "node:qa:shots:manifest").args).toEqual(["run", "qa:shots:manifest"]);
  });

  it("uses the npm separator and refuses arguments for unverified package managers", () => {
    const npm = project("npm@11.17.0");
    manifest(npm, { presets: [{ script: "qa:shots", args: qaArguments }] });
    expect(resolver.resolve(npm, "node:qa:shots", ["--diff"])).toMatchObject({ executable: "npm", args: ["run", "qa:shots", "--", "--diff"] });
    for (const packageManager of ["yarn@4.5.0", "bun@1.2.0", "pnpm@6.35.1"]) {
      const directory = project(packageManager);
      manifest(directory, { presets: [{ script: "qa:shots", args: qaArguments }] });
      expect(resolver.resolve(directory, "node:qa:shots").args).toEqual(["run", "qa:shots"]);
      expect(() => resolver.resolve(directory, "node:qa:shots", ["--diff"])).toThrow("(unsupported_package_manager)");
    }
  });

  it.each([
    [["--unknown"], "unknown_flag"],
    [["--diff=1"], "unknown_flag"],
    [["mobile"], "unknown_flag"],
    [["--diff", "--diff"], "repeated_flag"],
    [["--viewport", "mobile", "--viewport", "desktop"], "repeated_flag"],
    [["--viewport"], "missing_value"],
    [["--viewport", "tablet"], "invalid_value"],
    [["--against", "/etc/passwd"], "invalid_value"],
    [["--against", "../outside"], "invalid_value"],
    [["--against", "a/../../b"], "invalid_value"],
    [["--against", "--diff"], "invalid_value"],
    [["--against", "-x"], "invalid_value"],
    [["--path", "/a//b"], "invalid_value"],
    [["--path", "/a b"], "invalid_value"],
    [["--path", "$(id)"], "invalid_value"],
    [["--path", "/a;rm"], "invalid_value"],
    [["--path", "/a*"], "invalid_value"],
    [["--path", "/a\nb"], "invalid_value"],
    [["--path", `/${"a".repeat(40)}`], "invalid_value"],
    [["--path", "/a", "--path", "/b", "--path", "/c", "--path", "/d", "--diff"], "too_many"],
  ])("refuses %j (%s) before any process is described", (args, reason) => {
    const directory = project();
    manifest(directory, { presets: [{ script: "qa:shots", args: qaArguments }] });
    expect(() => resolver.resolve(directory, "node:qa:shots", args)).toThrow(`(${reason})`);
  });

  it("accepts boundary values of the declared rules", () => {
    const directory = project();
    manifest(directory, { presets: [{ script: "qa:shots", args: qaArguments }] });
    const args = ["--against", "main@origin:v1.2,x+y=z", "--path", `/${"a".repeat(39)}`, "--path", "./a.b_c-d", "--viewport", "desktop"];
    expect(resolver.resolve(directory, "node:qa:shots", args).args).toEqual(["run", "qa:shots", ...args]);
  });

  it("refuses manifests that name missing, non-string or watch scripts", () => {
    const directory = project("pnpm@11.22.0", { "qa:object": "x" });
    manifest(directory, { presets: [{ script: "qa:missing" }] });
    expect(() => resolver.discover(directory)).toThrow("(unknown_script)");
    writeFileSync(join(directory, "package.json"), JSON.stringify({ scripts: { "qa:shots": ["node"] } }));
    manifest(directory, { presets: [{ script: "qa:shots" }] });
    expect(() => resolver.discover(directory)).toThrow("(unknown_script)");
    writeFileSync(join(directory, "package.json"), JSON.stringify({ scripts: { "qa:watch": "x", dev: "x" } }));
    manifest(directory, { presets: [{ script: "qa:watch" }] });
    expect(() => resolver.discover(directory)).toThrow("(watch_script)");
    manifest(directory, { presets: [{ script: "dev" }] });
    expect(() => resolver.discover(directory)).toThrow("(watch_script)");
    writeFileSync(join(directory, "package.json"), JSON.stringify({ scripts: { "__proto__": "x" } }));
    manifest(directory, { presets: [{ script: "constructor" }] });
    expect(() => resolver.discover(directory)).toThrow("(unknown_script)");
  });

  it.each([
    ["an unknown top-level section", { version: 1, node: { presets: [] }, shell: {} }],
    ["an unknown version", { version: 2, node: { presets: [] } }],
    ["a duplicate script", { version: 1, node: { presets: [{ script: "qa:shots" }, { script: "qa:shots" }] } }],
    ["a script name with shell characters", { version: 1, node: { presets: [{ script: "qa;id" }] } }],
    ["a script entry with extra keys", { version: 1, node: { presets: [{ script: "qa:shots", command: "rm" }] } }],
    ["too many scripts", { version: 1, node: { presets: Array.from({ length: 33 }, (_, index) => ({ script: `qa:${index}` })) } }],
    ["an empty flag set", { version: 1, node: { presets: [{ script: "qa:shots", args: { flags: {} } }] } }],
    ["too many flags", { version: 1, node: { presets: [{ script: "qa:shots", args: { flags: Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`--f${index}`, { kind: "switch" }])) } }] } }],
    ["a short flag", { version: 1, node: { presets: [{ script: "qa:shots", args: { flags: { "-d": { kind: "switch" } } } }] } }],
    ["a flag with a value suffix", { version: 1, node: { presets: [{ script: "qa:shots", args: { flags: { "--d=1": { kind: "switch" } } } }] } }],
    ["a prototype key", { version: 1, node: { presets: [{ script: "qa:shots", args: { flags: JSON.parse('{"__proto__":{"kind":"switch"}}') } }] } }],
    ["an unknown kind", { version: 1, node: { presets: [{ script: "qa:shots", args: { flags: { "--x": { kind: "regex", pattern: "(a+)+$" } } } }] } }],
    ["an enum value with shell characters", { version: 1, node: { presets: [{ script: "qa:shots", args: { flags: { "--x": { kind: "enum", values: ["a;b"] } } } }] } }],
    ["an enum value that looks like a flag", { version: 1, node: { presets: [{ script: "qa:shots", args: { flags: { "--x": { kind: "enum", values: ["--diff"] } } } }] } }],
    ["an empty enum", { version: 1, node: { presets: [{ script: "qa:shots", args: { flags: { "--x": { kind: "enum", values: [] } } } }] } }],
    ["a duplicate enum value", { version: 1, node: { presets: [{ script: "qa:shots", args: { flags: { "--x": { kind: "enum", values: ["a", "a"] } } } }] } }],
    ["an oversized text limit", { version: 1, node: { presets: [{ script: "qa:shots", args: { flags: { "--x": { kind: "text", maxLength: 257 } } } }] } }],
    ["an oversized count", { version: 1, node: { presets: [{ script: "qa:shots", args: { maxCount: 33, flags: { "--x": { kind: "switch" } } } }] } }],
    ["a rule with extra keys", { version: 1, node: { presets: [{ script: "qa:shots", args: { flags: { "--x": { kind: "switch", value: "a" } } } }] } }],
  ])("refuses %s as an invalid schema", (_name, document) => {
    const directory = project();
    writeFileSync(join(directory, manifestPath), JSON.stringify(document));
    expect(() => resolver.discover(directory)).toThrow("(invalid_schema)");
    expect(() => resolver.resolve(directory, "node:test")).toThrow("(invalid_schema)");
  });

  it("refuses symlinked, escaping, oversized and non-JSON manifests for Node projects", () => {
    const directory = project();
    const outside = fixture();
    writeFileSync(join(outside, "presets.json"), JSON.stringify({ version: 1, node: { presets: [{ script: "qa:shots" }] } }));
    symlinkSync(join(outside, "presets.json"), join(directory, manifestPath));
    expect(() => resolver.discover(directory)).toThrow("(outside_worktree)");
    rmSync(join(directory, manifestPath));
    symlinkSync(join(directory, "missing.json"), join(directory, manifestPath));
    expect(() => resolver.discover(directory)).toThrow("(io_error)");
    rmSync(join(directory, manifestPath));
    mkdirSync(join(directory, manifestPath));
    expect(() => resolver.discover(directory)).toThrow("(not_regular_file)");
    rmSync(join(directory, manifestPath), { recursive: true });
    writeFileSync(join(directory, manifestPath), " ".repeat(16 * 1024 + 1));
    expect(() => resolver.discover(directory)).toThrow("(too_large)");
    writeFileSync(join(directory, manifestPath), "{\"version\":1,");
    expect(() => resolver.discover(directory)).toThrow("(invalid_json)");
    writeFileSync(join(directory, manifestPath), JSON.stringify({ version: 1, node: { presets: [{ script: "qa:shots" }] } }));
    expect(resolver.discover(directory).map(({ id }) => id)).toEqual(["node:test", "node:qa:shots"]);
  });

  it("revalidates the allowlist at resolution after the manifest changes", () => {
    const directory = project();
    manifest(directory, { presets: [{ script: "qa:shots", args: qaArguments }] });
    expect(resolver.resolve(directory, "node:qa:shots", ["--diff"]).args).toEqual(["run", "qa:shots", "--diff"]);
    manifest(directory, { presets: [{ script: "qa:shots", args: { flags: { "--viewport": { kind: "enum", values: ["mobile"] } } } }] });
    expect(() => resolver.resolve(directory, "node:qa:shots", ["--diff"])).toThrow("(unknown_flag)");
    manifest(directory, { presets: [] });
    expect(() => resolver.resolve(directory, "node:qa:shots")).toThrow("nie istnieje");
  });

  it("recovers stored caller arguments only from the encodings it produces", () => {
    const directory = project();
    manifest(directory, { presets: [{ script: "qa:shots", args: qaArguments }] });
    const pnpm = resolver.resolve(directory, "node:qa:shots", ["--viewport", "mobile"]);
    expect(presetArgumentsOf({ presetId: "node:qa:shots", ...pnpm })).toEqual(["--viewport", "mobile"]);
    expect(presetArgumentsOf({ presetId: "node:qa:shots", executable: "npm", args: ["run", "qa:shots", "--", "--diff"] })).toEqual(["--diff"]);
    expect(presetArgumentsOf({ presetId: "node:qa:shots", executable: "npm", args: ["run", "qa:shots"] })).toEqual([]);
    expect(presetArgumentsOf({ presetId: "node:test", executable: "pnpm", args: ["run", "test"] })).toEqual([]);
    expect(presetArgumentsOf({ presetId: "node:test", executable: "/opt/pnpm", args: ["run", "test", "--x"] })).toEqual([]);
    expect(presetArgumentsOf({ presetId: "node:test", executable: "pnpm", args: ["run", "other", "--x"] })).toEqual([]);
    expect(presetArgumentsOf({ presetId: "godot:check", executable: "bash", args: ["scripts/project.sh", "check"] })).toEqual([]);
    expect(presetArgumentsOf({ presetId: "django:test", executable: "python3", args: ["manage.py", "test"] })).toEqual([]);
  });
});

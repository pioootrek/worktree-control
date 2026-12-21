import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppPaths } from "../server/paths";
import type { ProjectMutationRequest } from "../shared/contracts/project-mutations";
import {
  GODOT_WEB_CONFIG_FILE_BYTES, isProjectsMutation, parseProjectsMutationCommand, prepareProjectsMutation, PROJECTS_MUTATION_USAGE,
  runProjectsMutationCommand,
} from "./project-mutations";
import { SessionDescribeError } from "./session-describe";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "wtc-projects-mutation-"));
  directories.push(directory);
  return directory;
}

const godotWeb = { exporter: { kind: "command", command: ["bash", "scripts/project.sh", "export-web"], outputDirectory: "exports/web" }, liveReload: false };

type Submitted = { request: ProjectMutationRequest & { idempotencyKey?: string }; paths: AppPaths; timeout?: number };

/** Runs the command with a recording runner in place of the lock-first one: nothing reaches a lock, socket or store. */
async function submit(args: string[], options: { cwd?: string; socketTimeoutMs?: number } = {}) {
  const submitted: Submitted[] = [];
  const output = { write: vi.fn(), reportError: vi.fn() };
  const run = vi.fn(async (request: Submitted["request"], paths: AppPaths, _output: unknown, timeout?: number) => {
    submitted.push({ request, paths, ...(timeout !== undefined ? { timeout } : {}) });
  });
  const failure = await runProjectsMutationCommand(args, output, { cwd: options.cwd ?? "/work", run,
    ...(options.socketTimeoutMs !== undefined ? { socketTimeoutMs: options.socketTimeoutMs } : {}) })
    .then(() => null, (error: unknown) => error);
  return { submitted, failure, output, run };
}

const reasonOf = (failure: unknown) => (failure as SessionDescribeError).error;

describe("projects write parser (D3-3b)", () => {
  it("routes exactly the six write verbs", () => {
    for (const verb of ["create", "attach", "archive", "restore", "move", "detach"]) expect(isProjectsMutation([verb, "x"])).toBe(true);
    for (const args of [[], ["list"], ["status", "p"], ["worktrees", "p"], ["add"], ["remove"], ["--data-dir", "d", "create"], ["Create"]]) {
      expect(isProjectsMutation(args), args.join(" ")).toBe(false);
    }
  });

  it("builds each operation's input exactly as the contract names it", () => {
    expect(parseProjectsMutationCommand(["create", "--name", "App"], "/work")).toEqual({ operation: "project.create", input: { name: "App" } });
    expect(parseProjectsMutationCommand(["create", "--name", "App", "--repository", "/srv/app", "--port", "3000", "--preset", "node"], "/work"))
      .toEqual({ operation: "project.create", input: { name: "App", registration: { repositoryPath: "/srv/app", port: 3000, launchPreset: "node" } } });
    expect(parseProjectsMutationCommand(["attach", "project-1", "--repository", "/srv/b", "--name", "B"], "/work"))
      .toEqual({ operation: "registration.attach", input: { projectId: "project-1", name: "B", repositoryPath: "/srv/b" } });
    expect(parseProjectsMutationCommand(["archive", "project-1", "--expected-revision", "3"], "/work"))
      .toEqual({ operation: "project.archive", input: { projectId: "project-1", expectedRevision: 3 } });
    expect(parseProjectsMutationCommand(["restore", "project-1", "--expected-revision", "4"], "/work"))
      .toEqual({ operation: "project.restore", input: { projectId: "project-1", expectedRevision: 4 } });
    expect(parseProjectsMutationCommand(["move", "registration-1", "--expected-mapping-version", "2", "--destination-project", "project-2"], "/work"))
      .toEqual({ operation: "registration.move", input: { registrationId: "registration-1", expectedMappingVersion: 2, destinationProjectId: "project-2" } });
    expect(parseProjectsMutationCommand(["detach", "registration-1", "--expected-mapping-version", "5"], "/work"))
      .toEqual({ operation: "registration.detach", input: { registrationId: "registration-1", expectedMappingVersion: 5 } });
  });

  it("keeps the key and the path options beside the input, verbatim, never inside it", () => {
    const parsed = parseProjectsMutationCommand(["detach", "r", "--expected-mapping-version", "1", "--idempotency-key", "--key--",
      "--data-dir", "--d", "--state-dir", "s"], "/work");
    expect(parsed).toEqual({ operation: "registration.detach", input: { registrationId: "r", expectedMappingVersion: 1 },
      idempotencyKey: "--key--", dataDir: "--d", stateDir: "s" });
  });

  it("refuses every malformed form with the usage, before any file is read", () => {
    const refused = [
      [], ["create"], ["create", "--name"], ["create", "--name", "a", "--name", "b"], ["create", "--name", "a", "extra"],
      ["create", "--name", "a", "--port", "3000"], ["create", "--name", "a", "--preset", "node"], ["create", "--name", "a", "--godot-web-config", "/c"],
      ["create", "--name", "a", "--repository", ""], ["create", "--name", "a", "--repository", "/r", "--godot-web-config", ""],
      ["create", "--name", "a", "--expected-revision", "1"], ["create", "project-1", "--name", "a"],
      ["attach", "--name", "a", "--repository", "/r"], ["attach", "p", "--name", "a"], ["attach", "p", "--repository", "/r"],
      ["archive", "p"], ["archive", "--expected-revision", "1"], ["archive", "p", "--expected-revision", "1", "--name", "x"],
      ["restore", "p", "--expected-mapping-version", "1"], ["archive", "p", "--expected-revision", "01"], ["archive", "p", "--expected-revision", "-1"],
      ["archive", "p", "--expected-revision", "1.0"], ["archive", "p", "--expected-revision", "1e3"], ["archive", "p", "--expected-revision", "12345678901234567"],
      ["move", "r", "--expected-mapping-version", "1"], ["move", "r", "--destination-project", "p"],
      ["detach", "r"], ["detach", "r", "--expected-mapping-version", "1", "--destination-project", "p"], ["detach", "r", "s", "--expected-mapping-version", "1"],
      ["create", "--name", "a", "--repository", "/r", "--port", "port"], ["detach", "r", "--expected-mapping-version", "1", "--idempotency-key"],
    ];
    for (const args of refused) expect(() => parseProjectsMutationCommand(args, "/work"), args.join(" ")).toThrow(PROJECTS_MUTATION_USAGE);
  });

  it("resolves a relative repository against the working directory and sends an absolute one as given, without Git", () => {
    const repository = (args: string[]) => {
      const { input } = parseProjectsMutationCommand(args, "/work/dir");
      return ((input.registration as Record<string, unknown> | undefined) ?? input).repositoryPath;
    };
    expect(repository(["create", "--name", "a", "--repository", "app"])).toBe("/work/dir/app");
    expect(repository(["create", "--name", "a", "--repository", "../app/"])).toBe("/work/app");
    expect(repository(["attach", "p", "--name", "a", "--repository", "."])).toBe("/work/dir");
    // A path that exists nowhere: no discovery runs here, the operation canonicalizes it.
    expect(repository(["create", "--name", "a", "--repository", "/missing/../spelled//as/given/"])).toBe("/missing/../spelled//as/given/");
  });

  it("validates with the shared parse and refuses as not started, with a reason only", async () => {
    for (const args of [
      ["create", "--name", " "], ["create", "--name", "x".repeat(121)], ["create", "--name", "x".repeat(81), "--repository", "/r"],
      ["create", "--name", "a", "--repository", "/r", "--port", "80"], ["create", "--name", "a", "--repository", "/r", "--port", "65536"],
      ["create", "--name", "a", "--repository", "/r", "--preset", "rails"], ["archive", "p", "--expected-revision", "0"],
      ["archive", "bad id", "--expected-revision", "1"], ["move", "r", "--expected-mapping-version", "1", "--destination-project", "-p"],
      ["create", "--name", "a", "--repository", "/r\u0007"],
    ]) {
      const { failure, run } = await submit(args);
      expect(failure, args.join(" ")).toBeInstanceOf(SessionDescribeError);
      expect(reasonOf(failure), args.join(" ")).toMatchObject({ category: "invalid_request", reason: "invalid_project_mutation", effect: "not_started" });
      expect(JSON.stringify(reasonOf(failure))).not.toContain("/r");
      expect(run).not.toHaveBeenCalled();
    }
  });

  it("submits the parsed request once, with the key beside it and the paths of its own options", async () => {
    const root = temporaryDirectory();
    const { submitted, failure, output } = await submit(["create", "--name", " App ", "--repository", "app", "--idempotency-key", "k-1",
      "--data-dir", join(root, "data"), "--state-dir", join(root, "state")], { cwd: "/work", socketTimeoutMs: 1234 });
    expect(failure).toBeNull();
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.request).toEqual({ operation: "project.create", idempotencyKey: "k-1",
      input: { name: "App", registration: { repositoryPath: "/work/app", launchPreset: "auto" } } });
    expect(submitted[0]!.paths.dataDirectory).toBe(join(root, "data"));
    expect(submitted[0]!.paths.stateDirectory).toBe(join(root, "state"));
    expect(submitted[0]!.timeout).toBe(1234);
    // The runner writes the one answer; the command itself writes nothing.
    expect(output.write).not.toHaveBeenCalled();
    expect(output.reportError).not.toHaveBeenCalled();
    const unkeyed = await submit(["detach", "registration-1", "--expected-mapping-version", "7"]);
    expect(unkeyed.submitted.map(({ request }) => request)).toEqual([{ operation: "registration.detach",
      input: { registrationId: "registration-1", expectedMappingVersion: 7 } }]);
    expect(unkeyed.submitted[0]!.timeout).toBeUndefined();
  });

  it("reads a bounded, strict Godot Web configuration into the registration before submitting", async () => {
    const directory = temporaryDirectory();
    const config = join(directory, "godot-web.json");
    writeFileSync(config, JSON.stringify(godotWeb));
    const created = await submit(["create", "--name", "Game", "--repository", "/srv/game", "--preset", "godot-web", "--godot-web-config", "godot-web.json"],
      { cwd: directory });
    expect(created.failure).toBeNull();
    expect(created.submitted[0]!.request).toMatchObject({ operation: "project.create",
      input: { name: "Game", registration: { repositoryPath: "/srv/game", launchPreset: "godot-web", godotWeb: { liveReload: false,
        exporter: { kind: "command", command: ["bash", "scripts/project.sh", "export-web"], outputDirectory: "exports/web" } } } } });
    const attached = await submit(["attach", "project-1", "--name", "Game", "--repository", "/srv/game", "--preset", "godot-web", "--godot-web-config", config]);
    expect(attached.submitted[0]!.request).toMatchObject({ operation: "registration.attach",
      input: { projectId: "project-1", launchPreset: "godot-web", godotWeb: { liveReload: false } } });

    // Only beside the explicit preset, which `auto` never is.
    for (const preset of [[], ["--preset", "auto"], ["--preset", "none"]]) {
      const { failure, run } = await submit(["create", "--name", "Game", "--repository", "/srv/game", ...preset, "--godot-web-config", config]);
      expect(reasonOf(failure), preset.join(" ")).toMatchObject({ reason: "invalid_project_mutation", effect: "not_started" });
      expect(run).not.toHaveBeenCalled();
    }
  });

  it("refuses an oversized, unreadable, ill-formed or repeated-field configuration without echoing it", async () => {
    const directory = temporaryDirectory();
    const write = (name: string, content: string | Buffer) => { const path = join(directory, name); writeFileSync(path, content); return path; };
    const cases: Array<[string, string, string]> = [
      [write("large.json", JSON.stringify({ ...godotWeb, padding: "x".repeat(GODOT_WEB_CONFIG_FILE_BYTES) })), "payload_too_large", "godot_web_config_too_large"],
      [join(directory, "missing.json"), "invalid_request", "godot_web_config_unreadable"],
      [directory, "invalid_request", "godot_web_config_unreadable"],
      [write("latin1.json", Buffer.from([0x7b, 0x22, 0xe9, 0x22, 0x3a, 0x31, 0x7d])), "invalid_request", "godot_web_config_invalid"],
      [write("syntax.json", "{ secret-value"), "invalid_request", "godot_web_config_invalid"],
      [write("repeated.json", '{"liveReload":false,"liveReload":true}'), "invalid_request", "godot_web_config_invalid"],
      [write("unknown.json", JSON.stringify({ ...godotWeb, unexpected: true })), "invalid_request", "invalid_project_mutation"],
    ];
    for (const [path, category, reason] of cases) {
      const { failure, run } = await submit(["create", "--name", "Game", "--repository", "/srv/game", "--preset", "godot-web", "--godot-web-config", path]);
      expect(reasonOf(failure), path).toMatchObject({ category, reason, effect: "not_started" });
      expect(JSON.stringify(reasonOf(failure))).not.toMatch(/secret-value|missing\.json|latin1/);
      expect(run).not.toHaveBeenCalled();
    }
  });

  it("prepares a request without touching paths", async () => {
    await expect(prepareProjectsMutation({ operation: "project.archive", input: { projectId: "p", expectedRevision: 2 }, idempotencyKey: "k" }))
      .resolves.toEqual({ operation: "project.archive", input: { projectId: "p", expectedRevision: 2 }, idempotencyKey: "k" });
  });
});

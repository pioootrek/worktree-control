import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { findAvailablePort } from "@/cli/project-management";
import type { Worktree } from "@/shared/contracts";
import { DEFAULT_GODOT_WEB_CONFIG, godotWebConfigSchema, type GodotWebConfig } from "@/shared/contracts/godot-web";
import type { ProjectRegistrationInput } from "@/shared/contracts/project-mutations";
import { ProjectLaunchCommandResolver, type GodotWebServerLaunch } from "./launch-command";
import {
  AUTOMATIC_PORT_RANGE,
  prepareProjectRegistration,
  RegistrationPreparationError,
  type ConfiguredRegistration,
  type PortAvailabilityProbe,
  type RegistrationPreparationOptions,
  type RegistrationPreparationReason,
} from "./prepare-project-registration";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

type Kind = "node" | "vite" | "django" | "godot" | "node-and-django" | "empty" | "node-without-dev";

/** A worktree directory with the files that preset detection and command resolution read. */
function worktree(kind: Kind): string {
  const path = mkdtempSync(join(tmpdir(), "wtc-prepare-registration-"));
  directories.push(path);
  const write = (name: string, content = "") => writeFileSync(join(path, name), content);
  if (kind === "node" || kind === "node-and-django") write("package.json", JSON.stringify({ scripts: { dev: "next dev" } }));
  if (kind === "vite") write("package.json", JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "7.0.0" } }));
  if (kind === "node-without-dev") write("package.json", JSON.stringify({ scripts: { build: "tsc" } }));
  if (kind === "django" || kind === "node-and-django") write("manage.py");
  if (kind === "godot") write("project.godot");
  return path;
}

function worktreeEntry(path: string): Worktree {
  return { path, head: "0".repeat(40), shortHead: "0000000", branch: "main", detached: false, locked: false, prunable: false, dirty: false };
}

/** Git double: canonicalizes every input to `canonical` and lists the given worktrees. */
function fakeGit(canonical: string, worktrees: string[] = [canonical]) {
  return {
    canonicalRepositoryPath: vi.fn(async (_path: string) => canonical),
    list: vi.fn(async (_repositoryPath: string) => worktrees.map(worktreeEntry)),
  };
}

const godotWebServer: GodotWebServerLaunch = {
  executable: "/opt/wtc/node",
  args: ["/opt/wtc/godot-web-server.js"],
  publicDirectory: (projectId) => `/state/godot-web/${projectId}/public`,
};

/** Records probes; ports in `busy` answer false. */
function probeRecorder(busy: Iterable<number> = []) {
  const occupied = new Set(busy);
  const probed: number[] = [];
  const probe: PortAvailabilityProbe = async (port) => {
    probed.push(port);
    return !occupied.has(port);
  };
  return { probe, probed };
}

function options(path: string, overrides: Partial<RegistrationPreparationOptions> = {}): RegistrationPreparationOptions {
  return {
    registrations: [],
    git: fakeGit(path),
    commands: new ProjectLaunchCommandResolver(godotWebServer),
    isPortAvailable: async () => true,
    ...overrides,
  };
}

function input(repositoryPath: string, fields: Partial<ProjectRegistrationInput> = {}): ProjectRegistrationInput {
  return { repositoryPath, launchPreset: "auto", ...fields };
}

async function refusal(promise: Promise<unknown>): Promise<RegistrationPreparationError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(RegistrationPreparationError);
  return error as RegistrationPreparationError;
}

async function expectReason(promise: Promise<unknown>, reason: RegistrationPreparationReason) {
  const error = await refusal(promise);
  expect(error.reason).toBe(reason);
  return error;
}

const registered = (port: number, repositoryPath = `/registered/${port}`): ConfiguredRegistration => ({ port, repositoryPath });

describe("automatic port selection", () => {
  it("returns the first unconfigured free port and the resolved launch for an auto-detected node worktree", async () => {
    const path = worktree("node");
    const { probe, probed } = probeRecorder([3001]);
    const prepared = await prepareProjectRegistration(input(path), "registration-1",
      options(path, { registrations: [registered(3000)], isPortAvailable: probe }));

    expect(probed).toEqual([3001, 3002]);
    expect(prepared).toEqual({
      repositoryPath: path,
      selectedWorktreePath: path,
      port: 3002,
      portSource: "automatic",
      launchPreset: "node",
      executable: "npm",
      args: ["run", "dev"],
      portMethod: "environment",
      godotWeb: null,
    });
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(prepared).not.toHaveProperty("name");
    expect(prepared).not.toHaveProperty("id");
  });

  it("re-resolves the command for the selected port when the launch carries it as an argument", async () => {
    const path = worktree("vite");
    const { probe } = probeRecorder([3000, 3001]);
    const prepared = await prepareProjectRegistration(input(path), "registration-1", options(path, { isPortAvailable: probe }));
    expect(prepared.port).toBe(3002);
    expect(prepared.args).toEqual(["run", "dev", "--", "--port", "3002"]);
  });

  it("records the first worktree Git lists and the canonical repository path", async () => {
    const canonical = worktree("node");
    const linked = worktree("django");
    const git = fakeGit(canonical, [linked, canonical]);
    const prepared = await prepareProjectRegistration(input(`${canonical}/./`), "registration-1", options(canonical, { git }));
    expect(git.canonicalRepositoryPath).toHaveBeenCalledWith(canonical);
    expect(git.list).toHaveBeenCalledWith(canonical);
    expect(prepared.repositoryPath).toBe(canonical);
    expect(prepared.selectedWorktreePath).toBe(linked);
    expect(prepared.launchPreset).toBe("django");
  });

  it("probes at most every port of the range once and then refuses", async () => {
    const path = worktree("node");
    const probe = vi.fn<PortAvailabilityProbe>(async () => false);
    const configured = [registered(3000), registered(3500), registered(3999)];
    await expectReason(prepareProjectRegistration(input(path), "registration-1",
      options(path, { registrations: configured, isPortAvailable: probe })), "no_available_port");
    const total = AUTOMATIC_PORT_RANGE.last - AUTOMATIC_PORT_RANGE.first + 1;
    expect(probe).toHaveBeenCalledTimes(total - configured.length);
    expect(new Set(probe.mock.calls.map(([port]) => port)).size).toBe(total - configured.length);
    expect(probe.mock.calls.some(([port]) => port === 3500)).toBe(false);
  });

  it("counts a probe that fails as an occupied port", async () => {
    const path = worktree("node");
    const probe = vi.fn<PortAvailabilityProbe>(async (port) => {
      if (port === 3000) throw new Error("EACCES 127.0.0.1:3000");
      return true;
    });
    const prepared = await prepareProjectRegistration(input(path), "registration-1", options(path, { isPortAvailable: probe }));
    expect(prepared.port).toBe(3001);
  });
});

describe("the none preset (an external service)", () => {
  it.each(["explicit none", "auto-detected Godot"] as const)("never probes and never reuses a configured port: %s", async (variant) => {
    const path = worktree("godot");
    const probe = vi.fn<PortAvailabilityProbe>(async () => false);
    const prepared = await prepareProjectRegistration(
      input(path, { launchPreset: variant === "explicit none" ? "none" : "auto" }), "registration-1",
      options(path, { registrations: [registered(3000), registered(3001)], isPortAvailable: probe }));
    expect(probe).not.toHaveBeenCalled();
    expect(prepared).toMatchObject({ port: 3002, launchPreset: "none", executable: "", args: [], portMethod: "none", godotWeb: null });
  });

  it("accepts an explicit port that is busy on the host but refuses a configured one", async () => {
    const path = worktree("godot");
    const probe = vi.fn<PortAvailabilityProbe>(async () => false);
    const prepared = await prepareProjectRegistration(input(path, { launchPreset: "none", port: 8080 }), "registration-1",
      options(path, { isPortAvailable: probe }));
    expect(prepared).toMatchObject({ port: 8080, portSource: "explicit", launchPreset: "none" });
    expect(probe).not.toHaveBeenCalled();
    await expectReason(prepareProjectRegistration(input(path, { launchPreset: "none", port: 8080 }), "registration-1",
      options(path, { registrations: [registered(8080)], isPortAvailable: probe })), "port_assigned");
  });

  it("refuses when every automatic port is configured, without probing", async () => {
    const path = worktree("godot");
    const probe = vi.fn<PortAvailabilityProbe>(async () => true);
    const all = Array.from({ length: 1000 }, (_, index) => registered(3000 + index));
    await expectReason(prepareProjectRegistration(input(path, { launchPreset: "none" }), "registration-1",
      options(path, { registrations: all, isPortAvailable: probe })), "no_available_port");
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("explicit ports", () => {
  it.each([1023, 65536, 3000.5, Number.NaN])("refuses %s outside 1024–65535 before Git", async (port) => {
    const path = worktree("node");
    const git = fakeGit(path);
    await expectReason(prepareProjectRegistration(input(path, { port }), "registration-1", options(path, { git })), "invalid_registration");
    expect(git.canonicalRepositoryPath).not.toHaveBeenCalled();
  });

  it.each([1024, 65535])("accepts the range bound %s", async (port) => {
    const path = worktree("node");
    const prepared = await prepareProjectRegistration(input(path, { port }), "registration-1", options(path));
    expect(prepared).toMatchObject({ port, portSource: "explicit" });
  });

  it("refuses a port another registration configures before any Git work or probe", async () => {
    const path = worktree("node");
    const git = fakeGit(path);
    const probe = vi.fn<PortAvailabilityProbe>(async () => true);
    await expectReason(prepareProjectRegistration(input(path, { port: 4100 }), "registration-1",
      options(path, { git, isPortAvailable: probe, registrations: [registered(4100)] })), "port_assigned");
    expect(git.canonicalRepositoryPath).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it("probes a managed explicit port once and refuses it when the host uses it", async () => {
    const path = worktree("node");
    const { probe, probed } = probeRecorder([4100]);
    await expectReason(prepareProjectRegistration(input(path, { port: 4100 }), "registration-1",
      options(path, { isPortAvailable: probe })), "port_unavailable");
    expect(probed).toEqual([4100]);
  });

  it("selects a free managed explicit port outside the automatic range", async () => {
    const path = worktree("django");
    const { probe, probed } = probeRecorder();
    const prepared = await prepareProjectRegistration(input(path, { port: 8000 }), "registration-1",
      options(path, { isPortAvailable: probe }));
    expect(probed).toEqual([8000]);
    expect(prepared).toMatchObject({ port: 8000, portSource: "explicit", launchPreset: "django", args: ["manage.py", "runserver", "127.0.0.1:8000"] });
  });
});

describe("repository checks", () => {
  it("refuses a canonical path the snapshot already registers, whatever spelling the input uses", async () => {
    const path = worktree("node");
    const probe = vi.fn<PortAvailabilityProbe>(async () => true);
    await expectReason(prepareProjectRegistration(input(`${path}/../${path.split("/").at(-1)}`), "registration-1",
      options(path, { registrations: [registered(3500, path)], isPortAvailable: probe })), "repository_registered");
    expect(probe).not.toHaveBeenCalled();
  });

  it("refuses a Git failure without its diagnostics", async () => {
    const path = worktree("node");
    const git = {
      canonicalRepositoryPath: vi.fn(async () => { throw new Error(`fatal: not a git repository: ${path}/secret`); }),
      list: vi.fn(async () => []),
    };
    const error = await expectReason(prepareProjectRegistration(input(path), "registration-1", options(path, { git })), "repository_unavailable");
    expect(error.message).not.toContain(path);
    expect(error.message).not.toContain("fatal");
    expect(error.cause).toBeUndefined();
  });

  it("refuses a repository without a worktree", async () => {
    const path = worktree("node");
    await expectReason(prepareProjectRegistration(input(path), "registration-1", options(path, { git: fakeGit(path, []) })), "repository_unavailable");
  });
});

describe("launch resolution", () => {
  it.each([
    ["empty", "auto"],
    ["node-and-django", "auto"],
    ["node-without-dev", "auto"],
    ["empty", "node"],
    ["node", "django"],
  ] as const)("refuses %s with preset %s before any port probe", async (kind, launchPreset) => {
    const path = worktree(kind);
    const probe = vi.fn<PortAvailabilityProbe>(async () => true);
    const error = await expectReason(prepareProjectRegistration(input(path, { launchPreset }), "registration-1",
      options(path, { isPortAvailable: probe })), "launch_unresolved");
    expect(probe).not.toHaveBeenCalled();
    expect(error.message).not.toContain("package.json");
  });

  it("refuses a resolver that answers with another preset", async () => {
    const path = worktree("node");
    const commands = { resolve: vi.fn(() => ({ preset: "django" as const, executable: "python", args: [], portMethod: "argument" as const,
      tls: { mode: "off" as const, keyPath: null, certPath: null, caPath: null } })) };
    await expectReason(prepareProjectRegistration(input(path, { launchPreset: "node" }), "registration-1", options(path, { commands })), "launch_unresolved");
  });

  it("refuses an unknown preset or a malformed registration identifier", async () => {
    const path = worktree("node");
    await expectReason(prepareProjectRegistration(input(path, { launchPreset: "rails" as never }), "registration-1", options(path)), "invalid_registration");
    for (const id of ["", "../escape", "a/b", "x".repeat(81)]) {
      await expectReason(prepareProjectRegistration(input(path), id, options(path)), "invalid_registration");
    }
  });
});

describe("Godot Web", () => {
  const validator = () => ({ validate: vi.fn<(config: GodotWebConfig, worktreePath: string) => void>() });

  it("validates the default configuration and resolves the command for the final registration id", async () => {
    const path = worktree("godot");
    const godotWeb = validator();
    const { probe, probed } = probeRecorder([3000]);
    const prepared = await prepareProjectRegistration(input(path, { launchPreset: "godot-web" }), "registration-7",
      options(path, { godotWeb, isPortAvailable: probe }));
    expect(godotWeb.validate).toHaveBeenCalledWith(DEFAULT_GODOT_WEB_CONFIG, path);
    expect(probed).toEqual([3000, 3001]);
    expect(prepared).toMatchObject({ port: 3001, launchPreset: "godot-web", executable: "/opt/wtc/node", portMethod: "environment", godotWeb: DEFAULT_GODOT_WEB_CONFIG });
    expect(prepared.args).toEqual(["/opt/wtc/godot-web-server.js", "--root", "/state/godot-web/registration-7/public",
      "--worktree-key", expect.any(String), "--live-reload", "1", "--isolation", "1"]);
  });

  it("keeps an explicit configuration and its flags", async () => {
    const path = worktree("godot");
    const config = godotWebConfigSchema.parse({ exporter: { kind: "preset", preset: "Web" }, liveReload: false });
    const prepared = await prepareProjectRegistration(input(path, { launchPreset: "godot-web", godotWeb: config }), "registration-7",
      options(path, { godotWeb: validator() }));
    expect(prepared.godotWeb).toEqual(config);
    expect(prepared.args).toContain("0");
  });

  it("is never selected by auto detection", async () => {
    const path = worktree("godot");
    const godotWeb = validator();
    const prepared = await prepareProjectRegistration(input(path), "registration-1", options(path, { godotWeb }));
    expect(prepared.launchPreset).toBe("none");
    expect(godotWeb.validate).not.toHaveBeenCalled();
  });

  it("refuses its settings with another preset, before Git", async () => {
    const path = worktree("godot");
    const git = fakeGit(path);
    await expectReason(prepareProjectRegistration(input(path, { launchPreset: "auto", godotWeb: DEFAULT_GODOT_WEB_CONFIG }), "registration-1",
      options(path, { git, godotWeb: validator() })), "invalid_registration");
    expect(git.canonicalRepositoryPath).not.toHaveBeenCalled();
  });

  it("refuses the preset where no Godot Web runtime is available, before Git", async () => {
    const path = worktree("godot");
    const git = fakeGit(path);
    await expectReason(prepareProjectRegistration(input(path, { launchPreset: "godot-web" }), "registration-1", options(path, { git })), "godot_web_unavailable");
    expect(git.canonicalRepositoryPath).not.toHaveBeenCalled();
  });

  it("refuses a configuration the validator rejects, without its diagnostics and before probing", async () => {
    const path = worktree("godot");
    const godotWeb = { validate: vi.fn(() => { throw new Error(`missing ${path}/export_presets.cfg`); }) };
    const probe = vi.fn<PortAvailabilityProbe>(async () => true);
    const error = await expectReason(prepareProjectRegistration(input(path, { launchPreset: "godot-web" }), "registration-1",
      options(path, { godotWeb, isPortAvailable: probe })), "godot_web_invalid");
    expect(error.message).not.toContain(path);
    expect(probe).not.toHaveBeenCalled();
  });

  it("refuses a worktree without project.godot", async () => {
    const path = worktree("node");
    await expectReason(prepareProjectRegistration(input(path, { launchPreset: "godot-web" }), "registration-1",
      options(path, { godotWeb: validator() })), "launch_unresolved");
  });
});

describe("cancellation", () => {
  it("refuses an already aborted signal without Git work", async () => {
    const path = worktree("node");
    const git = fakeGit(path);
    await expectReason(prepareProjectRegistration(input(path), "registration-1",
      options(path, { git, signal: AbortSignal.abort() })), "registration_cancelled");
    expect(git.canonicalRepositoryPath).not.toHaveBeenCalled();
  });

  it("stops waiting for a Git command that does not settle", async () => {
    const path = worktree("node");
    const controller = new AbortController();
    const git = { canonicalRepositoryPath: vi.fn(() => new Promise<string>(() => undefined)), list: vi.fn(async () => []) };
    const pending = prepareProjectRegistration(input(path), "registration-1", options(path, { git, signal: controller.signal }));
    await vi.waitFor(() => expect(git.canonicalRepositoryPath).toHaveBeenCalled());
    controller.abort();
    await expectReason(pending, "registration_cancelled");
    expect(git.list).not.toHaveBeenCalled();
  });

  it("refuses when the signal fires while Git answers", async () => {
    const path = worktree("node");
    const controller = new AbortController();
    const git = fakeGit(path);
    git.list.mockImplementation(async () => {
      controller.abort();
      return [worktreeEntry(path)];
    });
    const probe = vi.fn<PortAvailabilityProbe>(async () => true);
    await expectReason(prepareProjectRegistration(input(path), "registration-1",
      options(path, { git, isPortAvailable: probe, signal: controller.signal })), "registration_cancelled");
    expect(probe).not.toHaveBeenCalled();
  });

  it("stops waiting for a probe that does not settle and passes it the signal", async () => {
    const path = worktree("node");
    const controller = new AbortController();
    const probe = vi.fn<PortAvailabilityProbe>(() => new Promise<boolean>(() => undefined));
    const pending = prepareProjectRegistration(input(path), "registration-1", options(path, { isPortAvailable: probe, signal: controller.signal }));
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    controller.abort();
    await expectReason(pending, "registration_cancelled");
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(3000, controller.signal);
  });

  it("probes no further port after the signal fires between probes", async () => {
    const path = worktree("node");
    const controller = new AbortController();
    const probe = vi.fn<PortAvailabilityProbe>(async () => {
      controller.abort();
      return false;
    });
    await expectReason(prepareProjectRegistration(input(path), "registration-1",
      options(path, { isPortAvailable: probe, signal: controller.signal })), "registration_cancelled");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("refuses an available explicit port when the signal fires during its probe", async () => {
    const path = worktree("node");
    const controller = new AbortController();
    const probe = vi.fn<PortAvailabilityProbe>(async () => {
      controller.abort();
      return true;
    });
    await expectReason(prepareProjectRegistration(input(path, { port: 4100 }), "registration-1",
      options(path, { isPortAvailable: probe, signal: controller.signal })), "registration_cancelled");
  });
});

describe("equivalence with the legacy project add path", () => {
  // The legacy CLI picked the port with findAvailablePort over the dashboard's configured
  // ports, and ControlService.addProject resolved the command with that port and `auto`.
  const scenarios: Array<{ kind: Kind; configured: number[]; busy: number[] }> = [
    { kind: "node", configured: [], busy: [] },
    { kind: "vite", configured: [3000, 3002], busy: [3001, 3003] },
    { kind: "django", configured: [3001], busy: [3000, 3002, 3004] },
    { kind: "godot", configured: [3000, 3001], busy: [3002] },
  ];

  it.each(scenarios)("matches the legacy port and command for $kind", async ({ kind, configured, busy }) => {
    const path = worktree(kind);
    const commands = new ProjectLaunchCommandResolver(godotWebServer);
    const { probe } = probeRecorder(busy);
    const prepared = await prepareProjectRegistration(input(path), "registration-1",
      options(path, { registrations: configured.map((port) => registered(port)), isPortAvailable: probe, commands }));

    const legacyPreset = commands.resolve(path, 3000, "auto").preset;
    const legacyPort = await findAvailablePort(new Set(configured), legacyPreset === "none" ? async () => true : probe);
    const legacy = commands.resolve(path, legacyPort, "auto", undefined, { godotWeb: null });
    expect(prepared).toMatchObject({
      port: legacyPort,
      launchPreset: legacy.preset,
      executable: legacy.executable,
      args: legacy.args,
      portMethod: legacy.portMethod,
      godotWeb: null,
    });
  });

  it("matches the legacy final Godot Web launch, which re-resolved with the stored id", async () => {
    const path = worktree("godot");
    const commands = new ProjectLaunchCommandResolver(godotWebServer);
    const prepared = await prepareProjectRegistration(input(path, { launchPreset: "godot-web", port: 4200 }), "registration-9",
      options(path, { commands, godotWeb: { validate: () => undefined } }));
    const legacy = commands.resolve(path, 4200, "godot-web", undefined, { projectId: "registration-9", godotWeb: DEFAULT_GODOT_WEB_CONFIG });
    expect(prepared).toMatchObject({ launchPreset: legacy.preset, executable: legacy.executable, args: legacy.args });
  });
});

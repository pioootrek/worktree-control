import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { RETIRED_MCP_SESSION_FLAGS, retiredMcpSessionFlags } from "./mcp-session-options";
import { buildServiceStartArguments } from "./service-install";
import { renderLaunchAgent, renderSystemdUnit, UserServiceManager, type ServiceCommandRunner } from "./service-manager";
import { resolveServiceInstallArguments, serviceSettingChanges, validateServiceCommand } from "./service-options";

const flags = [...RETIRED_MCP_SESSION_FLAGS];
const REMOVED = "(removed; it no longer has any effect)";

describe("retired MCP session options", () => {
  it("covers every option a released service definition can carry", () => {
    expect(flags).toEqual([
      "--mcp-claim-renewal-idle-minutes", "--mcp-session-idle-minutes", "--mcp-open-session-idle-minutes",
      "--mcp-reconnect-grace-seconds", "--mcp-drain-seconds", "--mcp-max-sessions", "--mcp-max-sessions-per-credential",
    ]);
  });

  it.each(flags)("lets start accept %s with any complete value and names it once", flag => {
    for (const value of ["1", "0", "999999", "many"]) expect(retiredMcpSessionFlags(["--port", "47831", flag, value])).toEqual([flag]);
    expect(retiredMcpSessionFlags([flag, "1", flag, "2"])).toEqual([flag]);
    for (const incomplete of [[flag], [flag, ""], [flag, " "], [flag, "--no-open"]]) {
      expect(() => retiredMcpSessionFlags(incomplete)).toThrow(`${flag} requires one value.`);
    }
    expect(() => retiredMcpSessionFlags([flag, "1"], false)).toThrow("accepted only by start");
  });

  it("reports nothing when none is present, and combinations the old limits refused", () => {
    expect(retiredMcpSessionFlags(["--mcp-port", "47832", "--no-mcp"])).toEqual([]);
    expect(retiredMcpSessionFlags(["--mcp-max-sessions", "8", "--mcp-max-sessions-per-credential", "9"]))
      .toEqual(["--mcp-max-sessions", "--mcp-max-sessions-per-credential"]);
  });

  it.each(flags)("refuses a typed %s in service commands and accepts its --unset", flag => {
    for (const args of [["install", flag, "8"], ["install", "--refresh", flag], ["install", "--unset", flag, flag, "8"]]) {
      expect(() => validateServiceCommand(args)).toThrow(`${flag} no longer has any effect`);
    }
    for (const action of ["status", "start", "restart"]) expect(() => validateServiceCommand([action, flag, "8"])).toThrow("Usage: service");
    expect(() => validateServiceCommand(["install", "--unset", flag])).not.toThrow();
    // Unsetting an option the unit does not carry changes nothing.
    expect(resolveServiceInstallArguments(["install", "--unset", flag], ["--host", "127.0.0.1"])).toEqual({ args: ["--host", "127.0.0.1"], changes: [] });
    expect(resolveServiceInstallArguments(["install", "--unset", flag], ["--host", "127.0.0.1", flag, "8"]))
      .toEqual({ args: ["--host", "127.0.0.1"], changes: [`${flag}: ["8"] -> ${REMOVED}`] });
  });
});

describe.each(["linux", "darwin"] as const)("a unit installed with the retired options on %s", platform => {
  /** With `refuseRefreshed`, a definition without the retired options never becomes healthy. */
  function installed(legacy: boolean, refuseRefreshed = false) {
    const root = mkdtempSync(join(tmpdir(), "retired-mcp-options-"));
    const calls: string[][] = [];
    let now = 0;
    const clock = { now: () => now, sleep: (milliseconds: number) => { now += milliseconds; } };
    const unhealthy = () => refuseRefreshed && !readFileSync(manager.definitionPath, "utf8").includes(flags[0]!);
    const healthy = (args: string[]) => args.includes("--property=UnitPath") ? `UnitPath=${JSON.stringify(join(root, ".config/systemd/user"))}\n`
      : args.includes("--property=FragmentPath") ? `FragmentPath=${join(root, ".config/systemd/user", args[2]!)}\nDropInPaths=\nNeedDaemonReload=no\n`
      : args[1] === "show" && unhealthy() ? "ActiveState=failed\nSubState=failed\nMainPID=0\nNRestarts=0\n"
      : args[0] === "print" && unhealthy() ? "state = waiting\n"
      : args[1] === "show" ? "ActiveState=active\nSubState=running\nMainPID=42\nNRestarts=0\n"
      : args[0] === "print" ? "state = running\npid = 42\n" : "";
    const runner: ServiceCommandRunner = { run: (_command, args) => { calls.push([...args]); return { status: 0, stdout: healthy(args), stderr: "" }; } };
    const manager = new UserServiceManager({ platform, homeDirectory: root, environment: { NODE_ENV: "test" }, uid: 123, runner, clock, health: { stableMs: 0 } });
    const startArguments = buildServiceStartArguments({
      host: "127.0.0.1", port: 47831, mcpPort: 47832, browseRoot: root, dataDirectory: join(root, "data"), stateDirectory: join(root, "state"),
      webRoot: join(root, "out"), noMcp: false, memoryWarningMiB: null,
    });
    const options = { nodePath: "/opt/node", entrypointPath: "/opt/old/index.js", workingDirectory: root, stateDirectory: join(root, "state"), refresh: false };
    const old = { ...options, startArguments: [...startArguments, ...flags.flatMap((flag, index) => [flag, String(index + 1)])] };
    const path = legacy ? manager.legacyDefinitionPath : manager.definitionPath;
    mkdirSync(dirname(path), { recursive: true });
    const definition = platform === "linux" ? renderSystemdUnit(old) : renderLaunchAgent(old);
    writeFileSync(path, definition);
    return { root, manager, calls, path, definition, startArguments, options };
  }

  it.each([["refreshes the current unit", false], ["migrates the legacy unit", true]] as const)("%s without them and lists each as a changed setting", (_name, legacy) => {
    const f = installed(legacy);
    try {
      const inherited = f.manager.readInstallStartArguments();
      const resolved = resolveServiceInstallArguments(["install", "--refresh"], inherited);
      expect(resolved.args.filter(value => RETIRED_MCP_SESSION_FLAGS.has(value))).toEqual([]);
      expect(resolved.args).toContain("47831");
      const changes = flags.map((flag, index) => `${flag}: ["${index + 1}"] -> ${REMOVED}`);
      expect(resolved.changes).toEqual(changes);
      // The list the command prints compares with the arguments it really writes.
      expect(serviceSettingChanges(inherited, resolved.args, f.startArguments)).toEqual(changes);
      f.manager.install({ ...f.options, entrypointPath: "/opt/new/index.js", startArguments: f.startArguments, refresh: true });
      expect(f.manager.readInstallStartArguments()).toEqual(f.startArguments);
      expect(readFileSync(f.manager.definitionPath, "utf8")).not.toContain("--mcp-max-sessions");
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it("is restored and started again with them after a refresh that never became healthy, and start still accepts it", () => {
    const f = installed(false, true);
    try {
      expect(() => f.manager.install({ ...f.options, startArguments: f.startArguments, refresh: true })).toThrow();
      expect(readFileSync(f.path, "utf8")).toBe(f.definition);
      expect(f.calls.at(-1)).toEqual(platform === "linux" ? ["--user", "start", "worktree-control.service"] : ["kickstart", "gui/123/dev.worktree-control.controller"]);
      // The restored unit runs whatever the entry point now holds, so the new CLI meets the old arguments.
      expect(retiredMcpSessionFlags(f.manager.readInstallStartArguments()!)).toEqual(flags);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  it("still reports, starts, stops, restarts and removes it, leaving its definition alone until then", () => {
    const f = installed(false);
    try {
      expect(f.manager.status()).toMatchObject({ installed: true });
      f.manager.start(); f.manager.restart(); f.manager.stop();
      expect(readFileSync(f.path, "utf8")).toBe(f.definition);
      expect(f.manager.uninstall()).toMatchObject({ removed: true });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
});

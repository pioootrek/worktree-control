import { describe, expect, it, vi } from "vitest";
import { directAdmission, type DatabaseAdmission } from "../database-admission";
import { projectAdminHandler } from "./project-administration";

function fixture(maintenance = false) {
  const project = { id: "project-1", name: "Fixture" };
  // The retired writers stay on the fixture, so a refusal cannot be a missing method.
  const retired = {
    addProject: vi.fn(async () => project), removeProject: vi.fn(async () => project),
    configureGodotWeb: vi.fn(async () => project), rebuildWebExport: vi.fn(async () => ({ phase: "queued" })),
  };
  const dashboard = vi.fn();
  dashboard.mockResolvedValue({ projects: [] });
  const admitted = { count: 0 };
  const admission: DatabaseAdmission = {
    ...directAdmission,
    run: (operation) => { admitted.count += 1; return directAdmission.run(operation); },
  };
  const execute = projectAdminHandler({ service: { dashboard, ...retired }, admission, maintenance: () => maintenance });
  return { dashboard, retired, admitted, execute };
}

describe("project administration over the admin socket", () => {
  it("refuses every retired action as unknown, with no service call (D3-3b, D3-8a)", async () => {
    const { dashboard, retired, execute } = fixture();
    const input = { name: "Fixture", repositoryPath: "/srv/fixture", port: 3100, launchPreset: "node" };
    // Each with the exact shape it once accepted, so only the action name decides the refusal.
    for (const body of [
      { command: "project", action: "add", input },
      { command: "project", action: "remove", projectId: "project-1" },
      { command: "project", action: "configure-godot-web", projectId: "project-1", config: { exporter: { kind: "preset", preset: "Web" } } },
      { command: "project", action: "configure-godot-web", projectId: "project-1", config: null },
      { command: "project", action: "rebuild-web-export", projectId: "project-1" },
    ]) {
      await expect(execute(body), body.action).rejects.toThrow("Invalid project administration request.");
    }
    for (const [name, spy] of Object.entries(retired)) expect(spy, name).not.toHaveBeenCalled();
    expect(dashboard).not.toHaveBeenCalled();
  });

  it("returns only the fields doctor reads, without history, logs or environment data", async () => {
    const { dashboard, admitted, execute } = fixture();
    const large = "x".repeat(4_000);
    const project = {
      id: "project-1", name: "Fixture", godotWeb: { watch: { paths: Array.from({ length: 16 }, () => "w".repeat(240)) } },
      executable: "private", args: ["secret"], tlsMode: "custom", tlsKeyPath: "/private", selectedEnvironmentProfile: "private",
      environment: { TOKEN: large }, environmentProfiles: Array.from({ length: 150 }, (_, index) => ({ name: `p${index}`, environment: { VALUE: large } })),
      testEnvironmentProfiles: [{ name: "ci", variableNames: ["A"] }], testPresetProfiles: { "node:test": "ci" }, testPresetTimeouts: { "node:test": 1000 },
    };
    const runtime = { phase: "running", error: null, logs: Array.from({ length: 400 }, () => large) };
    const logs = Array.from({ length: 200 }, () => "x".repeat(2_000));
    dashboard.mockResolvedValueOnce({
      projects: [{ project, runtime, reservation: { id: "claimed", owner: "claimed" }, worktrees: [], testRuns: Array.from({ length: 50 }, (_, index) => ({ id: `run-${index}`, logs })), discoveryError: "Discovery failed." }],
    });
    const overview = await execute({ command: "project", action: "dashboard" });
    expect(overview).toEqual({ projects: [{ project: { id: "project-1", name: "Fixture" }, runtime: { phase: "running", error: null }, discoveryError: "Discovery failed." }] });
    expect(JSON.stringify(overview).length).toBeLessThan(1_000);
    expect(admitted.count).toBe(1);
  });

  it("rejects unknown shapes and refuses during maintenance", async () => {
    const { execute } = fixture();
    await expect(execute({ command: "project", action: "dashboard", extra: true })).rejects.toThrow("Invalid project administration request.");
    await expect(execute({ command: "project", action: "start", projectId: "project-1" })).rejects.toThrow("Invalid project administration request.");
    const closed = fixture(true);
    await expect(closed.execute({ command: "project", action: "dashboard" })).rejects.toThrow("maintenance");
    expect(closed.dashboard).not.toHaveBeenCalled();
  });
});

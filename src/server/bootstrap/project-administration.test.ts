import { describe, expect, it, vi } from "vitest";
import { directAdmission, type DatabaseAdmission } from "../database-admission";
import { projectAdminHandler, type ProjectAdministrationService } from "./project-administration";

function fixture(maintenance = false) {
  const project = { id: "project-1", name: "Fixture" };
  // The retired writers stay on the fixture, so a refusal cannot be a missing method.
  const retired = { addProject: vi.fn(async () => project), removeProject: vi.fn(async () => project) };
  const service = {
    dashboard: vi.fn(async () => ({ projects: [] })),
    configureGodotWeb: vi.fn(async () => project),
    rebuildWebExport: vi.fn(async () => ({ phase: "queued" })),
    ...retired,
  } as unknown as ProjectAdministrationService & Record<string, ReturnType<typeof vi.fn>>;
  const publish = vi.fn();
  const admitted = { count: 0 };
  const admission: DatabaseAdmission = {
    ...directAdmission,
    run: (operation) => { admitted.count += 1; return directAdmission.run(operation); },
  };
  const execute = projectAdminHandler({ service, admission, publish, maintenance: () => maintenance });
  return { service, retired, publish, admitted, execute };
}

describe("project administration over the admin socket", () => {
  it("refuses the retired add and remove actions as unknown, with no service call or change event (D3-3b)", async () => {
    const { service, retired, publish, execute } = fixture();
    const input = { name: "Fixture", repositoryPath: "/srv/fixture", port: 3100, launchPreset: "node" };
    // Each with the exact shape it once accepted, so only the action name decides the refusal.
    for (const body of [
      { command: "project", action: "add", input },
      { command: "project", action: "add", input: { ...input, launchPreset: "godot-web", godotWeb: { exporter: { kind: "preset", preset: "Web" } } } },
      { command: "project", action: "remove", projectId: "project-1" },
    ]) {
      await expect(execute(body), body.action).rejects.toThrow("Invalid project administration request.");
    }
    for (const [name, spy] of Object.entries(retired)) expect(spy, name).not.toHaveBeenCalled();
    for (const name of ["dashboard", "configureGodotWeb", "rebuildWebExport"]) expect(service[name], name).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("keeps the Godot Web configuration and rebuild with their change events", async () => {
    const { service, publish, admitted, execute } = fixture();
    const config = { exporter: { kind: "preset", preset: "Web" } };
    expect(await execute({ command: "project", action: "configure-godot-web", projectId: "project-1", config })).toEqual({ project: { id: "project-1", name: "Fixture" } });
    expect(service.configureGodotWeb).toHaveBeenCalledWith("project-1", config);
    expect(publish).toHaveBeenLastCalledWith({ kinds: ["topology", "metadata"], projectIds: ["project-1"] });
    expect(await execute({ command: "project", action: "rebuild-web-export", projectId: "project-1" })).toEqual({ webExport: { phase: "queued" } });
    expect(service.rebuildWebExport).toHaveBeenCalledWith("project-1");
    expect(publish).toHaveBeenLastCalledWith({ kinds: ["runtime", "tests"], projectIds: ["project-1"] });
    expect(admitted.count).toBe(2);
  });

  it("returns only the fields project commands read, without history, logs or environment data", async () => {
    const { service, execute } = fixture();
    const large = "x".repeat(4_000);
    const project = {
      id: "project-1", name: "Fixture", godotWeb: { watch: { paths: Array.from({ length: 16 }, () => "w".repeat(240)) } },
      executable: "private", args: ["secret"], tlsMode: "custom", tlsKeyPath: "/private", selectedEnvironmentProfile: "private",
      environment: { TOKEN: large }, environmentProfiles: Array.from({ length: 150 }, (_, index) => ({ name: `p${index}`, environment: { VALUE: large } })),
      testEnvironmentProfiles: [{ name: "ci", variableNames: ["A"] }], testPresetProfiles: { "node:test": "ci" }, testPresetTimeouts: { "node:test": 1000 },
    };
    const runtime = { phase: "running", error: null, logs: Array.from({ length: 400 }, () => large) };
    const logs = Array.from({ length: 200 }, () => "x".repeat(2_000));
    (service.dashboard as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      projects: [{ project, runtime, reservation: { id: "claimed", owner: "claimed" }, worktrees: [], testRuns: Array.from({ length: 50 }, (_, index) => ({ id: `run-${index}`, logs })), discoveryError: "Discovery failed." }],
    });
    const overview = await execute({ command: "project", action: "dashboard" });
    expect(overview).toEqual({ projects: [{ project: { id: "project-1", name: "Fixture" }, runtime: { phase: "running", error: null }, discoveryError: "Discovery failed." }] });
    expect(JSON.stringify(overview).length).toBeLessThan(1_000);
    (service.configureGodotWeb as ReturnType<typeof vi.fn>).mockResolvedValueOnce(project);
    // A single-project receipt keeps the bounded Godot Web configuration; the overview does not.
    expect(await execute({ command: "project", action: "configure-godot-web", projectId: "project-1", config: project.godotWeb }))
      .toEqual({ project: { id: "project-1", name: "Fixture", godotWeb: project.godotWeb } });
  });

  it("rejects unknown shapes and refuses during maintenance", async () => {
    const { execute } = fixture();
    await expect(execute({ command: "project", action: "dashboard", extra: true })).rejects.toThrow("Invalid project administration request.");
    await expect(execute({ command: "project", action: "start", projectId: "project-1" })).rejects.toThrow("Invalid project administration request.");
    await expect(execute({ command: "project", action: "rebuild-web-export", projectId: "" })).rejects.toThrow("Invalid project administration request.");
    const closed = fixture(true);
    await expect(closed.execute({ command: "project", action: "dashboard" })).rejects.toThrow("maintenance");
    expect(closed.service.dashboard).not.toHaveBeenCalled();
  });
});

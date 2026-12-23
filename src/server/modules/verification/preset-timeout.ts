import type { Project, TestPreset } from "@/shared/contracts";

export function projectTestPreset(project: Project, preset: TestPreset): TestPreset {
  return { ...preset, timeoutMs: project.testPresetTimeouts[preset.id] ?? preset.timeoutMs };
}

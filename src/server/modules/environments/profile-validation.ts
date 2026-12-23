import type { Project, TestEnvironmentProfile, TestPreset } from "@/shared/contracts";
import { BUILT_IN_TEST_PROFILES, defaultTestProfileName } from "./test-environment";

export function testProfileFor(project: Project, preset: TestPreset): TestEnvironmentProfile {
  const assigned = project.testPresetProfiles[preset.id];
  const name = assigned ?? defaultTestProfileName(preset);
  const profile = project.testEnvironmentProfiles.find((candidate) => candidate.name === name)
    ?? BUILT_IN_TEST_PROFILES.find((candidate) => candidate.name === name);
  if (!profile) throw new Error(`Preset ${preset.id} wskazuje nieistniejący profil testowy ${name}.`);
  return profile;
}

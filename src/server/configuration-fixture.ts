import type { StateStore } from "./state-store";
import type { TestEnvironmentProfile } from "@/shared/contracts";

type FixtureStore = Pick<StateStore, "writeConfiguration" | "getProjectConfigurationRevision">;

/** Synthetic SQLite setup only. Use the same split writes and revisions as the configuration operations. */
export function configurationFixture(store: FixtureStore, registrationId: string) {
  const write = (request: Parameters<FixtureStore["writeConfiguration"]>[0]) =>
    store.writeConfiguration(request, "fixture", () => {});
  const revision = () => {
    const current = store.getProjectConfigurationRevision(registrationId);
    if (current === null) throw new Error("Missing fixture registration.");
    return current;
  };
  return {
    profile(name: string, values: Record<string, string>) {
      const variableNames = Object.keys(values);
      write({ operation: "profile.structure_save", input: { registrationId, name, variableNames } });
      if (variableNames.length) write({ operation: "profile.values_set", input: { registrationId, name, values } });
    },
    select(name: string) {
      write({ operation: "profile.select", input: { registrationId, name, expectedRevision: revision() } });
    },
    testProfile({ name, environment, policy, nodeEnv, requiredVariables }: TestEnvironmentProfile) {
      const variableNames = Object.keys(environment);
      write({ operation: "test_profile.structure_save", input: { registrationId, name, variableNames, ...policy, nodeEnv, requiredVariables } });
      if (variableNames.length) write({ operation: "test_profile.values_set", input: { registrationId, name, values: environment } });
    },
    assign(presetId: string, name: string | null) {
      write({ operation: "test_preset.assign_profile", input: { registrationId, presetId, name } });
    },
    timeout(worktreePath: string, presetId: string, timeoutMs: number | null) {
      write({ operation: "preset.timeout_set", input: { registrationId, worktreePath, presetId, timeoutMs, expectedRevision: revision() } });
    },
  };
}

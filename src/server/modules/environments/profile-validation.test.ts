import { describe, expect, it } from "vitest";
import { parseConfigurationInput } from "@/shared/contracts/configuration-operations";

describe("environment profile input policy", () => {
  const target = { registrationId: "fixture", name: "staging-1" };
  const structure = (variableNames: string[]) => parseConfigurationInput("profile.structure_save", { ...target, variableNames });
  const patch = (values: Record<string, string>) => parseConfigurationInput("profile.values_set", { ...target, values });

  it("preserves literal values separately from the structure", () => {
    const values = { Z_FEATURE: "enabled", A_URL: "https://example.test/a?b=c" };
    expect(structure(Object.keys(values))).toEqual({ ...target, variableNames: Object.keys(values) });
    expect(patch(values)).toEqual({ ...target, values });
  });

  it.each(["NODE_OPTIONS", "PORT", "DYLD_INSERT_LIBRARIES", "PYTHONPATH"])("rejects controller-owned %s", (key) => {
    expect(() => structure([key])).toThrow("invalid_configuration_input");
    expect(() => patch({ [key]: "value" })).toThrow("invalid_configuration_input");
  });

  it("keeps accepting temporary-directory names that the queue overrides per run", () => {
    const values = { TMPDIR: "/var/tmp/app", TMP: "/var/tmp/app", TEMP: "/var/tmp/app" };
    expect(structure(Object.keys(values)).variableNames).toEqual(Object.keys(values));
    expect(patch(values).values).toEqual(values);
  });

  it.each([" leading", "trailing ", "line\nbreak", "null\0byte"])("rejects invalid values without trimming them", (value) => {
    expect(() => patch({ APP_VALUE: value })).toThrow("invalid_configuration_input");
  });

  it("rejects profile path syntax and too many variables", () => {
    expect(() => parseConfigurationInput("profile.structure_save", { ...target, name: "../staging", variableNames: [] }))
      .toThrow("invalid_configuration_input");
    expect(() => structure(Array.from({ length: 101 }, (_, index) => "APP_" + index))).toThrow("invalid_configuration_input");
  });
});

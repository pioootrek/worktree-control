import { z } from "zod";
import { isClaimWorktreePath } from "./claims";
import {
  copyConfigurationData, name, nodeEnv, pathsMatchMode, presetId, registrationId, storedPresetId, storedRequirements,
  storedVariableNames, testMode, timeout, tlsMode, tlsPath, valuesRead, variableNames,
} from "./configuration-fields";
import { isConfigurationOperationId, type ConfigurationOperationId } from "./configuration-operations";

const revision = z.number().int().nonnegative();
const base = { registrationId, revision };
const receipt = z.strictObject(base);
const namedReceipt = z.strictObject({ ...base, name });
const valuesReceipt = z.strictObject({ ...base, name, variableNames });
const namedValues = z.strictObject({ ...base, name, values: valuesRead });
const profile = z.strictObject({ name, variableNames: storedVariableNames });
const testProfile = z.strictObject({
  name, variableNames: storedVariableNames, nodeEnv, requiredVariables: storedRequirements,
  policy: z.strictObject({ mode: testMode, serverProfile: name.nullable() })
    .refine(p => (p.mode === "clean") === (p.serverProfile === null)),
});
const environmentProfiles = z.array(profile).max(256);
const testEnvironmentProfiles = z.array(testProfile).max(256);
const testPresetProfiles = z.record(storedPresetId, name);
const tree = z.strictObject({
  worktreePath: z.string().refine(isClaimWorktreePath),
  presets: z.array(z.strictObject({ id: presetId, timeoutMs: timeout, enqueueable: z.boolean() })).max(256),
});

// Enqueueability is advisory, scoped to this discovery response. The count
// and encoded byte limits apply to all trees together.
const discovery = z.strictObject({ registrationId, worktrees: z.array(tree).max(64) })
  .refine(page => page.worktrees.reduce((count, item) => count + item.presets.length, 0) <= 256
    && new TextEncoder().encode(JSON.stringify(page)).byteLength <= 64 * 1024);

/** Only literal reads carry values. Mutation receipts are also the replay DTOs. */
const resultSchemas = {
  "config.read": z.strictObject({
    ...base, launchPreset: z.enum(["auto", "node", "django", "none", "godot-web"]),
    executable: z.string(), args: z.array(z.string()), tlsMode, tlsKeyPath: tlsPath,
    tlsCertPath: tlsPath, tlsCaPath: tlsPath, variableNames: storedVariableNames, selectedEnvironmentProfile: name,
    environmentProfiles, testEnvironmentProfiles, testPresetProfiles,
    testPresetTimeouts: z.record(presetId, timeout).refine(map => Object.keys(map).length <= 256),
    /** Null when the DEV Vault has no usable key. */
    vaultEntries: z.array(z.strictObject({ name, revision: revision.positive() })).nullable(),
  }).refine(c => pathsMatchMode({ mode: c.tlsMode, keyPath: c.tlsKeyPath, certPath: c.tlsCertPath, caPath: c.tlsCaPath })),
  "config.environment_values_read": z.strictObject({ ...base, values: valuesRead }),
  "config.tls_set": receipt,
  "config.environment_structure_set": receipt,
  "config.environment_values_set": z.strictObject({ ...base, name: name.optional(), variableNames }),
  "profile.list": z.strictObject({ ...base, selectedEnvironmentProfile: name, environmentProfiles }),
  "profile.values_read": namedValues,
  "profile.structure_save": namedReceipt,
  "profile.values_set": valuesReceipt,
  "profile.delete": namedReceipt,
  "profile.select": namedReceipt,
  "preset.timeout_set": receipt,
  "test_profile.list": z.strictObject({ ...base, testEnvironmentProfiles, testPresetProfiles }),
  "test_profile.values_read": namedValues,
  "test_profile.structure_save": namedReceipt,
  "test_profile.values_set": valuesReceipt,
  "test_profile.delete": namedReceipt,
  "test_preset.assign_profile": receipt,
  "test_preset.list": discovery,
} satisfies Record<ConfigurationOperationId, z.ZodType>;

type ConfigurationResults = { [K in ConfigurationOperationId]: z.output<(typeof resultSchemas)[K]> };
export type ConfigurationResult<N extends ConfigurationOperationId> = ConfigurationResults[N];

/** Return a fresh, allowlisted DTO. Callers match its target to their request. */
export function decodeConfigurationResult<N extends ConfigurationOperationId>(name: N, raw: unknown): ConfigurationResult<N> {
  try {
    if (isConfigurationOperationId(name)) {
      const schema: z.ZodType = resultSchemas[name];
      const result = schema.safeParse(copyConfigurationData(raw, "result"));
      if (result.success) return result.data as ConfigurationResult<N>;
    }
  } catch {
    // The error must never carry the result or a nested exception.
  }
  throw new Error("malformed_result");
}

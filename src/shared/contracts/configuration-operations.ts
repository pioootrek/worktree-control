import { z } from "zod";
import { isClaimWorktreePath } from "./claims";
import {
  copyConfigurationData, name, nodeEnv, pathsMatchMode, presetId, registrationId,
  requiredVariables, storedPresetId, testMode, timeout, tlsMode, tlsPath, valuesPatch, variableNames,
} from "./configuration-fields";

const read = z.strictObject({ registrationId });
const worktreePath = z.string().refine(isClaimWorktreePath);
const mutation = { registrationId, expectedMappingVersion: z.number().int().positive().optional() };
const expectedRevision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1);
// A caller editing a snapshot can guard it without requiring read access for blind writes.
const edited = { ...mutation, expectedRevision: expectedRevision.optional() };
const namedRead = z.strictObject({ registrationId, name });
const namedMutation = z.strictObject({ ...mutation, name });
const namedPatch = z.strictObject({ ...mutation, name, values: valuesPatch });

/**
 * D3-6, dispositions 3.5 excluding Godot Web, plus the 3.6 discovery query.
 * The runner supplies idempotency and resolves the registration's claim slot.
 * Configuration reads use only stored fields. A timeout write needs the exact
 * worktree in which the caller discovered its preset; discovery may name one.
 */
export const configurationSchemas = Object.freeze({
  "config.read": read,
  "config.environment_values_read": read,
  "config.tls_set": z.strictObject({
    ...mutation, mode: tlsMode, keyPath: tlsPath.default(null), certPath: tlsPath.default(null), caPath: tlsPath.default(null),
  }).refine(pathsMatchMode),
  "config.environment_structure_set": z.strictObject({ ...edited, variableNames }),
  "config.environment_values_set": z.strictObject({ ...edited, values: valuesPatch }),
  "profile.list": read,
  "profile.values_read": namedRead,
  "profile.structure_save": z.strictObject({ ...edited, name, variableNames }),
  "profile.values_set": namedPatch,
  "profile.delete": namedMutation,
  "profile.select": z.strictObject({ ...mutation, name, expectedRevision }),
  "preset.timeout_set": z.strictObject({ ...mutation, worktreePath, presetId, timeoutMs: timeout.nullable(), expectedRevision }),
  "test_profile.list": read,
  "test_profile.values_read": namedRead,
  "test_profile.structure_save": z.strictObject({
    ...edited, name, variableNames, mode: testMode.default("clean"), serverProfile: name.nullable().default(null),
    nodeEnv: nodeEnv.default(null), requiredVariables: requiredVariables.default([]),
  }).refine(value => (value.mode === "clean") === (value.serverProfile === null)),
  "test_profile.values_set": namedPatch,
  "test_profile.delete": namedMutation,
  "test_preset.assign_profile": z.strictObject({ ...mutation, presetId: storedPresetId, name: name.nullable() })
    .refine(input => input.name === null || presetId.safeParse(input.presetId).success),
  "test_preset.list": z.strictObject({ registrationId, worktreePath: worktreePath.optional() }),
});

export type ConfigurationOperationId = keyof typeof configurationSchemas;
export const configurationMutationIds = Object.freeze([
  "config.tls_set", "config.environment_structure_set", "config.environment_values_set",
  "profile.structure_save", "profile.values_set", "profile.delete", "profile.select", "preset.timeout_set",
  "test_profile.structure_save", "test_profile.values_set", "test_profile.delete", "test_preset.assign_profile",
] as const satisfies readonly ConfigurationOperationId[]);
export type ConfigurationMutationId = (typeof configurationMutationIds)[number];
type ConfigurationInputs = { [K in ConfigurationOperationId]: z.output<(typeof configurationSchemas)[K]> };
export type ConfigurationInput<N extends ConfigurationOperationId> = ConfigurationInputs[N];
export type ConfigurationRequest = {
  [N in ConfigurationOperationId]: { operation: N; input: ConfigurationInput<N> }
}[ConfigurationOperationId];

export const configurationOperationIds = Object.freeze(Object.keys(configurationSchemas) as ConfigurationOperationId[]);

export function isConfigurationOperationId(name: unknown): name is ConfigurationOperationId {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(configurationSchemas, name);
}

export const CONFIGURATION_INVALID_INPUT = "invalid_configuration_input";

/** Use this entry point for untrusted input. The schemas also describe MCP tools. */
export function parseConfigurationInput<N extends ConfigurationOperationId>(name: N, raw: unknown): ConfigurationInput<N> {
  try {
    if (isConfigurationOperationId(name)) {
      const schema: z.ZodType = configurationSchemas[name];
      const result = schema.safeParse(copyConfigurationData(raw, "input"));
      if (result.success) return result.data as ConfigurationInput<N>;
    }
  } catch {
    // Never propagate input, including a proxy's exception or a Zod issue.
  }
  throw new Error(CONFIGURATION_INVALID_INPUT);
}

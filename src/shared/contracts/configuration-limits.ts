import type { ConfigurationOperationId } from "./configuration-operations";

// At most 100 values of 8192 UTF-16 units, even with six-byte JSON escapes.
export const CONFIGURATION_VALUE_BYTES = 5 * 1024 * 1024;
export const configurationValueWrites = [
  "config.environment_values_set", "profile.values_set", "test_profile.values_set",
] as const satisfies readonly ConfigurationOperationId[];
export const configurationStructureWrites = [
  "config.environment_structure_set", "profile.structure_save", "test_profile.structure_save", "config.tls_set",
] as const satisfies readonly ConfigurationOperationId[];
export const configurationLargeReads = [
  "config.environment_values_read", "profile.values_read", "test_profile.values_read",
  "config.read", "profile.list", "test_profile.list",
] as const satisfies readonly ConfigurationOperationId[];

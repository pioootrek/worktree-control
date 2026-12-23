/** Independent D3-6 catalogue expectations in operation ID order. */
export const EXPECTED_CONFIGURATION_IDS = [
  "config.environment_structure_set", "config.environment_values_read", "config.environment_values_set",
  "config.read", "config.tls_set", "preset.timeout_set",
  "profile.delete", "profile.list", "profile.select",
  "profile.structure_save", "profile.values_read", "profile.values_set",
  "test_preset.assign_profile", "test_preset.list", "test_profile.delete",
  "test_profile.list", "test_profile.structure_save", "test_profile.values_read",
  "test_profile.values_set",
];
export const CONFIG_TOOLS = EXPECTED_CONFIGURATION_IDS.filter(id => id.startsWith("config.")).map(id => id.replace(".", "_"));
export const PROFILE_TOOLS = EXPECTED_CONFIGURATION_IDS.filter(id => /^(preset|profile)\./.test(id)).map(id => id.replace(".", "_"));
export const TEST_CONFIG_TOOLS = EXPECTED_CONFIGURATION_IDS.filter(id => id.startsWith("test_")).map(id => id.replace(".", "_"));

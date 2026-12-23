import type Database from "better-sqlite3";
import { BUILT_IN_TEST_PROFILES, ConfigurationRefusal, type ConfigurationStore, type ProjectLaunchUpdate } from "@/server/modules/environments";
import { parseConfigurationInput, type ConfigurationRequest } from "@/shared/contracts/configuration-operations";
import { decodeConfigurationResult } from "@/shared/contracts/configuration-results";
import { copyConfigurationData } from "@/shared/contracts/configuration-fields";
import { literals, type ProjectRow, type StoredEnvironment, type StoredProfile, type StoredTestProfile } from "./project-mapping";

type Row = ProjectRow & { configuration_revision: number; mapping_version?: number };
type Changes = Partial<Pick<Row, "tls_mode" | "tls_key_path" | "tls_cert_path" | "tls_ca_path" | "executable" | "args_json"
  | "environment_profiles_json" | "selected_environment_profile" | "environment_json" | "test_environment_profiles_json"
  | "test_preset_profiles_json" | "test_preset_timeouts_json">>;
interface Plan {
  changes: Changes | null;
  name?: string;
  variableNames?: string[];
}

function crossCommit(commit: () => void): void {
  const result: unknown = commit();
  if (result !== null && (typeof result === "object" || typeof result === "function") && "then" in result && typeof result.then === "function") {
    void Promise.resolve(result).catch(() => undefined);
    throw new Error("Configuration commit must be synchronous.");
  }
}

function checked({ operation, input }: ConfigurationRequest): ConfigurationRequest {
  try {
    return { operation, input: parseConfigurationInput(operation, input) } as ConfigurationRequest;
  } catch {
    throw new ConfigurationRefusal("invalid_configuration_input", "invalid_request");
  }
}

function stored<T>(json: string): T {
  try { return JSON.parse(json) as T; }
  catch { throw new ConfigurationRefusal("invalid_stored_configuration"); }
}

function profile<T extends StoredProfile>(profiles: T[], name: string): T {
  const match = profiles.find(candidate => candidate.name === name);
  if (!match) throw new ConfigurationRefusal("profile_not_found", "not_found");
  return match;
}

function upsert<T extends StoredProfile>(profiles: T[], next: T): T[] {
  const others = profiles.filter(candidate => candidate.name !== next.name);
  if (others.length >= 256) throw new ConfigurationRefusal("profile_limit");
  return [...others, next].sort((a, b) => a.name.localeCompare(b.name));
}

function reshape(previous: StoredProfile | undefined, names: string[]): StoredEnvironment {
  const values = previous?.environment ?? {};
  return Object.fromEntries(names.map(name => [name, Object.hasOwn(values, name) ? values[name] : null]));
}

function patch(target: StoredProfile, values: StoredEnvironment): string[] {
  const names = Object.keys(values).sort();
  if (names.some(name => !Object.hasOwn(target.environment, name))) {
    throw new ConfigurationRefusal("unknown_variable", "invalid_request");
  }
  for (const name of names) target.environment[name] = values[name];
  return names;
}

function editableTestProfile(name: string) {
  if (BUILT_IN_TEST_PROFILES.some(candidate => candidate.name === name)) throw new ConfigurationRefusal("built_in_profile");
}

function structure({ name, environment }: StoredProfile) {
  return { name, variableNames: Object.keys(environment).sort() };
}

function testStructure(item: StoredTestProfile) {
  const { mode, serverProfile } = item.policy;
  return { ...structure(item), policy: { mode, serverProfile }, nodeEnv: item.nodeEnv, requiredVariables: item.requiredVariables };
}

function project(row: Row, request: ConfigurationRequest) {
  const base = { registrationId: row.id, revision: row.configuration_revision };
  const selectedEnvironmentProfile = row.selected_environment_profile;
  const development = () => stored<StoredProfile[]>(row.environment_profiles_json);
  const tests = () => stored<StoredTestProfile[]>(row.test_environment_profiles_json);
  // These legacy keys are not representable in a released JSON record.
  // Leave them on disk so an explicit unassignment can still remove them.
  const assignments = () => Object.fromEntries(Object.entries(stored<Record<string, string>>(row.test_preset_profiles_json))
    .filter(([id]) => id !== "__proto__" && id !== "toJSON" && id !== "constructor"));
  switch (request.operation) {
    case "config.read": {
      const profiles = development();
      return {
        ...base, launchPreset: row.launch_preset, executable: row.executable, args: stored<string[]>(row.args_json),
        tlsMode: row.tls_mode, tlsKeyPath: row.tls_key_path, tlsCertPath: row.tls_cert_path, tlsCaPath: row.tls_ca_path,
        variableNames: structure(profile(profiles, selectedEnvironmentProfile)).variableNames,
        selectedEnvironmentProfile, environmentProfiles: profiles.map(structure),
        testEnvironmentProfiles: tests().map(testStructure), testPresetProfiles: assignments(),
        testPresetTimeouts: stored<Record<string, number>>(row.test_preset_timeouts_json),
        vaultEntries: [], // The application obtains safe metadata from the encrypted Vault.
      };
    }
    case "profile.list":
      return { ...base, selectedEnvironmentProfile, environmentProfiles: development().map(structure) };
    case "test_profile.list":
      return { ...base, testEnvironmentProfiles: tests().map(testStructure), testPresetProfiles: assignments() };
    case "config.environment_values_read":
      return { ...base, values: literals(profile(development(), selectedEnvironmentProfile).environment) };
    case "profile.values_read":
    case "test_profile.values_read": {
      const { name } = request.input;
      const profiles = request.operation === "profile.values_read" ? development() : tests();
      return { ...base, name, values: literals(profile(profiles, name).environment) };
    }
    default:
      throw new ConfigurationRefusal("invalid_configuration_read", "invalid_request");
  }
}

function plan(row: Row, request: ConfigurationRequest, launch?: ProjectLaunchUpdate): Plan {
  if ("expectedRevision" in request.input && request.input.expectedRevision !== row.configuration_revision) {
    throw new ConfigurationRefusal("revision_conflict");
  }
  if ("expectedMappingVersion" in request.input && request.input.expectedMappingVersion !== undefined && request.input.expectedMappingVersion !== row.mapping_version) {
    throw new ConfigurationRefusal("mapping_version_conflict");
  }
  const selected = row.selected_environment_profile;
  const development = () => stored<StoredProfile[]>(row.environment_profiles_json);
  const tests = () => stored<StoredTestProfile[]>(row.test_environment_profiles_json);
  const assignments = () => stored<Record<string, string>>(row.test_preset_profiles_json);
  function save(profiles: StoredProfile[], changedName: string): Changes {
    const changes: Changes = { environment_profiles_json: JSON.stringify(profiles) };
    if (changedName === selected) changes.environment_json = JSON.stringify(literals(profile(profiles, selected).environment));
    return changes;
  }

  switch (request.operation) {
    case "config.tls_set": {
      if (!launch || launch.tlsMode !== request.input.mode || (row.launch_preset !== "node" && row.launch_preset !== "auto")) {
        throw new ConfigurationRefusal("invalid_tls_launch", "invalid_request");
      }
      checked({ operation: "config.tls_set", input: { registrationId: row.id, mode: launch.tlsMode,
        keyPath: launch.tlsKeyPath, certPath: launch.tlsCertPath, caPath: launch.tlsCaPath } });
      return { changes: { tls_mode: launch.tlsMode, tls_key_path: launch.tlsKeyPath, tls_cert_path: launch.tlsCertPath,
        tls_ca_path: launch.tlsCaPath, executable: launch.executable, args_json: JSON.stringify(launch.args) } };
    }
    case "config.environment_structure_set":
    case "profile.structure_save": {
      const profiles = development();
      const name = request.operation === "profile.structure_save" ? request.input.name : selected;
      const previous = request.operation === "config.environment_structure_set"
        ? profile(profiles, selected) : profiles.find(item => item.name === name);
      const environment = reshape(previous, request.input.variableNames);
      const changes = save(upsert(profiles, { name, environment }), name);
      return request.operation === "profile.structure_save" ? { changes, name } : { changes };
    }
    case "config.environment_values_set":
    case "profile.values_set": {
      const profiles = development();
      const name = request.operation === "profile.values_set" ? request.input.name : selected;
      const variableNames = patch(profile(profiles, name), request.input.values);
      return { changes: save(profiles, name), name, variableNames };
    }
    case "profile.select": {
      const { name } = request.input;
      const target = profile(development(), name);
      return { name, changes: name === selected ? null : {
        selected_environment_profile: name, environment_json: JSON.stringify(literals(target.environment)),
      } };
    }
    case "profile.delete": {
      const { name } = request.input;
      const profiles = development();
      profile(profiles, name);
      if (name === "default" || name === selected) throw new ConfigurationRefusal("protected_profile");
      if (tests().some(item => item.policy.serverProfile === name)) throw new ConfigurationRefusal("profile_in_use");
      return { name, changes: save(profiles.filter(item => item.name !== name), name) };
    }
    case "test_profile.structure_save": {
      const { name, mode, serverProfile, nodeEnv, requiredVariables, variableNames } = request.input;
      editableTestProfile(name);
      if (serverProfile !== null) profile(development(), serverProfile);
      const profiles = tests();
      const environment = reshape(profiles.find(item => item.name === name), variableNames);
      const next = { name, environment, policy: { mode, serverProfile }, nodeEnv, requiredVariables: requiredVariables.sort() };
      return { name, changes: { test_environment_profiles_json: JSON.stringify(upsert(profiles, next)) } };
    }
    case "test_profile.values_set": {
      const { name, values } = request.input;
      editableTestProfile(name);
      const profiles = tests();
      const variableNames = patch(profile(profiles, name), values);
      return { name, variableNames, changes: { test_environment_profiles_json: JSON.stringify(profiles) } };
    }
    case "test_profile.delete": {
      const { name } = request.input;
      editableTestProfile(name);
      const profiles = tests();
      profile(profiles, name);
      if (Object.values(assignments()).includes(name)) throw new ConfigurationRefusal("profile_in_use");
      return { name, changes: { test_environment_profiles_json: JSON.stringify(profiles.filter(item => item.name !== name)) } };
    }
    case "test_preset.assign_profile": {
      const { name, presetId } = request.input;
      const next = assignments();
      if (name === null) delete next[presetId];
      else next[presetId] = profile(tests(), name).name;
      return { changes: { test_preset_profiles_json: JSON.stringify(next) } };
    }
    case "preset.timeout_set": {
      const { presetId, timeoutMs } = request.input;
      const overrides = stored<Record<string, number>>(row.test_preset_timeouts_json);
      if ((overrides[presetId] ?? null) === timeoutMs) return { changes: null };
      if (timeoutMs === null) delete overrides[presetId];
      else {
        if (!Object.hasOwn(overrides, presetId) && Object.keys(overrides).length >= 256) throw new ConfigurationRefusal("override_limit");
        overrides[presetId] = timeoutMs;
      }
      return { changes: { test_preset_timeouts_json: JSON.stringify(overrides) } };
    }
    default:
      throw new ConfigurationRefusal("invalid_configuration_write", "invalid_request");
  }
}

export class ConfigurationQueries implements ConfigurationStore {
  constructor(private readonly db: Database.Database) {}

  private row(registrationId: string): Row {
    const row = this.db.prepare("SELECT * FROM projects WHERE id=?").get(registrationId) as Row | undefined;
    if (!row) throw new ConfigurationRefusal("registration_not_found", "not_found");
    return row;
  }

  readConfiguration(raw: ConfigurationRequest) {
    const request = checked(raw);
    return decodeConfigurationResult(request.operation, project(this.row(request.input.registrationId), request));
  }

  writeConfiguration(raw: ConfigurationRequest, actor: string, commit: () => void, launch?: ProjectLaunchUpdate) {
    if (this.db.inTransaction) throw new Error("Configuration commit requires an independent transaction.");
    const request = checked(raw);
    const row = this.row(request.input.registrationId);
    const { changes, ...fields } = plan(row, request, launch);
    const revision = row.configuration_revision + (changes ? 1 : 0);
    if (!Number.isSafeInteger(revision)) throw new ConfigurationRefusal("revision_exhausted");
    const receipt = decodeConfigurationResult(request.operation, { registrationId: row.id, revision, ...fields });
    // The runner durably marks the attempt started on this same connection before BEGIN.
    // Even a CAS no-op must cross its declared commit point.
    if (!changes) {
      crossCommit(commit);
      return receipt;
    }
    // Individually valid profiles can together exceed the read projection's
    // budget. Check the prospective structure before marking a write started.
    // Let an operator shrink an oversized legacy row in multiple steps.
    const shrinking = request.operation === "profile.delete" || request.operation === "test_profile.delete"
      || (request.operation === "test_preset.assign_profile" && request.input.name === null)
      || (request.operation === "preset.timeout_set" && request.input.timeoutMs === null);
    if (!shrinking && !("values" in request.input)) {
      const next = project({ ...row, ...changes }, { operation: "config.read", input: { registrationId: row.id } });
      try { copyConfigurationData(next, "storedStructure"); }
      catch { throw new ConfigurationRefusal("configuration_limit"); }
    }
    // Only fixed column names from plan() appear in the statement. All values are bound.
    const columns = Object.keys(changes).map(key => `${key}=?`).join(", ");
    const update = this.db.prepare(`UPDATE projects SET ${columns}, updated_at=?, configuration_revision=?
      WHERE id=? AND configuration_revision=?`);
    const audit = this.db.prepare("INSERT INTO audit_events(project_id,event_type,actor,details_json,created_at) VALUES(?,?,?,?,?)");
    const now = new Date().toISOString();
    const write = this.db.transaction(() => {
      const result = update.run(...Object.values(changes), now, revision, row.id, row.configuration_revision);
      if (result.changes !== 1) throw new Error("Configuration changed during commit.");
      audit.run(row.id, request.operation, actor, JSON.stringify(receipt), now);
    });
    crossCommit(commit);
    write.immediate();
    return receipt;
  }
}

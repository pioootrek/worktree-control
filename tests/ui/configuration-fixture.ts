import type { ConfiguredSnapshot } from "../../src/features/configuration/configuration-model";
import { NO_TEST_ACTIVITY } from "../../src/features/verification/test-activity";
import type { Project, RuntimeResourceMetrics, ServerCapacityStatus, TestEnvironmentPolicy, WorktreeStorageSnapshot, WorktreeTestPresets } from "../../src/shared/contracts";
import {
  configurationMutationIds, isConfigurationOperationId, type ConfigurationInput, type ConfigurationMutationId, type ConfigurationOperationId,
} from "../../src/shared/contracts/configuration-operations";
import { decodeConfigurationResult } from "../../src/shared/contracts/configuration-results";
import type { WebExportStatus } from "../../src/shared/contracts/godot-web";
import type { DiscoveredWorktree, RegistrationFailure, RegistrationPhase, WorktreeInsights } from "../../src/shared/contracts/operations";
import type { McpDiagnosticsDto } from "../../src/shared/contracts/system-results";
import type { FixtureTestQueue, FixtureTestRun } from "./test-run-fixture";

/**
 * The fixture's stored state of one installation, and its configuration store (D3-6). The fixture keeps a
 * registration's configuration on its own snapshot type and answers the nineteen configuration, profile and preset
 * operations from it as the controller's SQLite configuration port and its preparation decide them (`configuration-queries.ts`, `bootstrap/configuration.ts`):
 *
 * - structure and literal values are separate: only the three values reads answer with literals;
 * - a stored name whose value is `null` has no literal (unset), and an empty string is a literal;
 * - a write that changes something advances the registration's configuration revision by one; a select of the
 *   active profile and an unchanged timeout change nothing;
 * - refusals come in the controller's order: preparation (worktree, discovered preset, TLS launch), the mapping
 *   version, then the effect's checks (archived project, another session's claim, a claim pinning another
 *   worktree, a live server), then the store (revision, profiles, variables).
 *
 * Everything here is synthetic: no value resembles a real secret.
 */

/** A stored environment: a name whose value is null has no literal; an empty string is a literal. */
export type FixtureEnvironment = Record<string, string | null>;
export interface FixtureEnvironmentProfile { name: string; environment: FixtureEnvironment }
export interface FixtureTestProfile {
  name: string;
  policy: TestEnvironmentPolicy;
  environment: FixtureEnvironment;
  nodeEnv: "development" | "production" | "test" | null;
  requiredVariables: string[];
}

/** A registration as the fixture's controller stores it. */
export type FixtureProject = Omit<Project, "environment" | "environmentProfiles" | "testEnvironmentProfiles"> & {
  environmentProfiles: FixtureEnvironmentProfile[];
  testEnvironmentProfiles: FixtureTestProfile[];
};
/** The managed server: `project.status` releases all of it but the lines and the samples, which have their own reads. */
export interface FixtureRuntime {
  phase: RegistrationPhase;
  worktreePath: string | null;
  startedAt: string | null;
  /** Why a `failed` server is not running; `unknown` is released when null. */
  failure: RegistrationFailure | null;
  logs: string[];
  resources: RuntimeResourceMetrics;
}
/**
 * A tree as Git lists it. `dirty: null` is a status Git could not read. An omitted insight takes the ordinary answer:
 * `main` is the default branch, nothing is merged and no commit time is known; null is Git's failure to answer.
 */
export type FixtureWorktree = Omit<DiscoveredWorktree, "insights"> & Partial<Omit<WorktreeInsights, "lastLaunchedAt">>;
/**
 * A registration of the fixture: the stored project, its server, what Git lists, the presets each worktree's
 * discovery finds (an `error` fails it) and the retained runs, which only the `test_run.*` operations release (D3-7).
 */
export interface FixtureSnapshot {
  project: FixtureProject;
  runtime: FixtureRuntime;
  worktrees: FixtureWorktree[];
  /** Git cannot list the trees: `project.worktrees` answers `unavailable`. */
  discoveryFails?: boolean;
  /** The controller's last recorded launch by worktree path. */
  lastLaunchedAt?: Record<string, string>;
  storage: WorktreeStorageSnapshot[];
  webExport?: WebExportStatus | null;
  testPresets: WorktreeTestPresets[];
  testRuns: FixtureTestRun[];
}
export interface FixtureDashboard {
  projects: FixtureSnapshot[];
  capacity: ServerCapacityStatus;
  testQueue: FixtureTestQueue;
  /** What `diagnostics.mcp` answers of the MCP listener and of the API listener's address. */
  mcp: McpDiagnosticsDto["server"];
  listen: string;
}

/** Every tree of one registration with its insights, as `project.worktrees` releases them. */
export function discoveredWorktrees({ worktrees, lastLaunchedAt }: Pick<FixtureSnapshot, "worktrees" | "lastLaunchedAt">): DiscoveredWorktree[] {
  return worktrees.map(({ lastCommitAt = null, merged = false, mergedInto = "main", isDefaultBranch, ...tree }) => ({
    ...tree,
    insights: {
      lastCommitAt, merged, mergedInto, isDefaultBranch: isDefaultBranch === undefined ? tree.branch === "main" : isDefaultBranch,
      lastLaunchedAt: lastLaunchedAt?.[tree.path] ?? null,
    },
  }));
}

/** What the installation dashboard composes for the registration once its status, worktrees and storage were read, for unit tests. */
export function browserSnapshot(snapshot: FixtureSnapshot): ConfiguredSnapshot {
  const { project: { id, name, port, repositoryPath, selectedWorktreePath }, runtime: { logs: _logs, ...runtime } } = snapshot;
  const worktrees = discoveredWorktrees(snapshot);
  return structuredClone({
    project: { id, name, port, repositoryPath, selectedWorktreePath }, runtime, detailFailure: null, worktrees,
    discovery: { result: worktrees.some(({ dirty }) => dirty === null) ? "partial" : "complete", truncated: false, receivedAt: Date.parse("2026-01-01T12:00:00.000Z"), loading: false },
    storage: snapshot.storage.map(({ history: _history, topDirectories: _top, error, ...entry }) => ({ ...entry, scanFailed: error !== null })), storageFailure: null,
    godotWeb: null, godotWebFailure: null, configuration: null, configurationFailure: null, presets: null, presetsFailure: null,
    tests: { ...NO_TEST_ACTIVITY },
  });
}

export const isConfigurationOperation = (operation: string): operation is ConfigurationOperationId => isConfigurationOperationId(operation);
export const isConfigurationMutation = (operation: string): operation is ConfigurationMutationId =>
  (configurationMutationIds as readonly string[]).includes(operation);
/** The three reads that answer with literal values. */
export const configurationValueReads = ["config.environment_values_read", "profile.values_read", "test_profile.values_read"] as const;
/** The three writes that carry literal values. */
export const configurationValueWrites = ["config.environment_values_set", "profile.values_set", "test_profile.values_set"] as const;

/** What the store knows about the registration besides its snapshot: the registry's claim, project status and mapping version. */
export interface ConfigurationContext {
  /** Undefined for a registration the registry does not list or the store does not have. */
  snapshot: FixtureSnapshot | undefined;
  revision: number;
  mappingVersion: number | null;
  claim: { relation: "own" | "other"; worktreePath: string } | undefined;
  archived: boolean;
}

export interface ConfigurationDecision { status: number; json: unknown; changed: boolean }

const refusal = (category: string, status: number, reason: string, mutation: boolean, retry = "none"): ConfigurationDecision =>
  ({ status, json: { error: { category, status, reason, retry, effect: mutation ? "not_started" : null } }, changed: false });

/** The controller's built-in test profiles; their names can be neither saved, set nor deleted. */
const BUILT_IN_TEST_PROFILES: readonly FixtureTestProfile[] = [
  { name: "unit", policy: { mode: "clean", serverProfile: null }, environment: {}, nodeEnv: "test", requiredVariables: [] },
  { name: "tooling", policy: { mode: "clean", serverProfile: null }, environment: {}, nodeEnv: null, requiredVariables: [] },
];

const literals = (environment: FixtureEnvironment): Record<string, string> =>
  Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== null));
const structure = ({ name, environment }: { name: string; environment: FixtureEnvironment }) => ({ name, variableNames: Object.keys(environment).sort() });
const testStructure = (profile: FixtureTestProfile) => ({
  ...structure(profile), policy: { mode: profile.policy.mode, serverProfile: profile.policy.serverProfile },
  nodeEnv: profile.nodeEnv, requiredVariables: [...profile.requiredVariables],
});
const LIVE_PHASES = new Set(["starting", "running", "stopping"]);
/** The registration's state changes that need a stopped server, as `requiresStop` decides them. */
function requiresStop(operation: ConfigurationMutationId, input: { name?: unknown }, project: FixtureProject): boolean {
  switch (operation) {
    case "config.environment_structure_set": case "config.environment_values_set": case "config.tls_set": case "profile.select": return true;
    case "profile.structure_save": case "profile.values_set": return input.name === project.selectedEnvironmentProfile;
    default: return false;
  }
}

/** The presets discovery finds in one worktree, or a refusal when the fixture makes its discovery fail. */
function discovered(snapshot: FixtureSnapshot, path: string, mutation: boolean) {
  const entry = snapshot.testPresets.find(candidate => candidate.worktreePath === path);
  if (entry?.error) return refusal("unavailable", 503, "preset_discovery_unavailable", mutation, "retry");
  return entry?.presets ?? [];
}

/** Whether a preset's test profile resolves to a clean environment with every required value, as `eligible` decides. */
function eligible(project: FixtureProject, preset: { id: string; profile?: string }): boolean {
  const name = project.testPresetProfiles[preset.id] ?? preset.profile ?? "tooling";
  const profile = project.testEnvironmentProfiles.find(candidate => candidate.name === name) ?? BUILT_IN_TEST_PROFILES.find(candidate => candidate.name === name);
  if (!profile) return false;
  const inherited = project.environmentProfiles.find(item => item.name === profile.policy.serverProfile);
  if (profile.policy.mode === "inherit-server-profile" && !inherited) return false;
  return profile.requiredVariables.every(variable => typeof (profile.environment[variable] ?? inherited?.environment[variable]) === "string");
}

/** One configuration read, decided over the context. */
function decideRead(operation: Exclude<ConfigurationOperationId, ConfigurationMutationId>, input: { registrationId: string; name?: string }, context: ConfigurationContext): ConfigurationDecision {
  const { snapshot, revision } = context;
  if (!snapshot) return refusal("not_found", 404, "resource_not_found", false);
  const project = snapshot.project;
  const base = { registrationId: project.id, revision };
  const ok = (json: object): ConfigurationDecision => ({ status: 200, json: structuredClone(json), changed: false });
  const profileNotFound = refusal("not_found", 404, "profile_not_found", false);
  const selected = project.environmentProfiles.find(profile => profile.name === project.selectedEnvironmentProfile);
  switch (operation) {
    case "config.read":
      if (!selected) return profileNotFound;
      return ok({
        ...base, launchPreset: project.launchPreset, executable: project.executable, args: project.args,
        tlsMode: project.tlsMode, tlsKeyPath: project.tlsKeyPath, tlsCertPath: project.tlsCertPath, tlsCaPath: project.tlsCaPath,
        variableNames: structure(selected).variableNames, selectedEnvironmentProfile: project.selectedEnvironmentProfile,
        environmentProfiles: project.environmentProfiles.map(structure), testEnvironmentProfiles: project.testEnvironmentProfiles.map(testStructure),
        testPresetProfiles: project.testPresetProfiles, testPresetTimeouts: project.testPresetTimeouts, vaultEntries: [],
      });
    case "profile.list":
      return ok({ ...base, selectedEnvironmentProfile: project.selectedEnvironmentProfile, environmentProfiles: project.environmentProfiles.map(structure) });
    case "test_profile.list":
      return ok({ ...base, testEnvironmentProfiles: project.testEnvironmentProfiles.map(testStructure), testPresetProfiles: project.testPresetProfiles });
    case "config.environment_values_read":
      if (!selected) return profileNotFound;
      return ok({ ...base, values: literals(selected.environment) });
    case "profile.values_read": case "test_profile.values_read": {
      const list: { name: string; environment: FixtureEnvironment }[] = operation === "profile.values_read" ? project.environmentProfiles : project.testEnvironmentProfiles;
      const profile = list.find(candidate => candidate.name === input.name);
      if (!profile) return profileNotFound;
      return ok({ ...base, name: profile.name, values: literals(profile.environment) });
    }
    case "test_preset.list": {
      // Until D3-7 even the holder cannot queue a legacy job while a claim is live.
      const worktrees = [];
      let remaining = 256;
      for (const worktree of snapshot.worktrees.filter(candidate => !candidate.prunable).slice(0, 64)) {
        const presets = discovered(snapshot, worktree.path, false);
        if (!Array.isArray(presets)) return presets;
        const shown = presets.slice(0, remaining);
        remaining -= shown.length;
        const allowed = !context.archived && !context.claim;
        worktrees.push({ worktreePath: worktree.path, presets: shown.map(preset => ({
          id: preset.id, timeoutMs: project.testPresetTimeouts[preset.id] ?? preset.timeoutMs, enqueueable: allowed && eligible(project, preset),
        })) });
      }
      return ok({ registrationId: project.id, worktrees });
    }
  }
}

type AnyMutationInput = ConfigurationInput<ConfigurationMutationId> & {
  name?: string | null; values?: Record<string, string | null>; variableNames?: string[]; expectedRevision?: number;
};

/** One configuration mutation, decided over the context and applied to its snapshot only when it succeeds. */
function decideMutation(operation: ConfigurationMutationId, raw: ConfigurationInput<ConfigurationMutationId>, context: ConfigurationContext): ConfigurationDecision {
  const input = raw as AnyMutationInput;
  const { snapshot, revision } = context;
  const conflict = (reason: string) => refusal("conflict", 409, reason, true);
  if (!snapshot) return refusal("not_found", 404, "resource_not_found", true);
  const project = snapshot.project;

  // Preparation: the discovered worktree the write is bound to, a timeout's discovered preset, and the TLS launch.
  const trees = snapshot.worktrees.filter(worktree => !worktree.prunable).map(worktree => worktree.path);
  const timeout = operation === "preset.timeout_set" ? raw as ConfigurationInput<"preset.timeout_set"> : null;
  const path = timeout ? timeout.worktreePath : context.claim?.worktreePath
    ?? trees.find(tree => tree === project.selectedWorktreePath) ?? trees[0];
  if (!path || !trees.includes(path)) return conflict("worktree_unavailable");
  if (timeout) {
    const presets = discovered(snapshot, path, true);
    if (!Array.isArray(presets)) return presets;
    if (!presets.some(preset => preset.id === timeout.presetId)) return refusal("not_found", 404, "preset_not_found", true);
  }
  if (operation === "config.tls_set") {
    if (project.launchPreset === "none") return conflict("no_managed_server");
    if (project.launchPreset !== "node" && project.launchPreset !== "auto") return conflict("tls_unsupported");
  }
  // The effect: the registry's mapping version, then the slot and the server.
  if (input.expectedMappingVersion !== undefined && context.mappingVersion !== input.expectedMappingVersion) return conflict("mapping_version_conflict");
  if (context.archived) return conflict("project_archived");
  if (context.claim?.relation === "other") return refusal("claim_held", 409, "claim_held_by_another_session", true);
  if (context.claim && context.claim.worktreePath !== path) return conflict("claim_worktree_mismatch");
  if (requiresStop(operation, input, project) && LIVE_PHASES.has(snapshot.runtime.phase)) return conflict("runtime_active");
  // The store.
  if (input.expectedRevision !== undefined && input.expectedRevision !== revision) return conflict("revision_conflict");

  const profiles = structuredClone(project.environmentProfiles);
  const tests = structuredClone(project.testEnvironmentProfiles);
  const notFound = refusal("not_found", 404, "profile_not_found", true);
  const unknownVariable = refusal("invalid_request", 400, "unknown_variable", true);
  const selected = project.selectedEnvironmentProfile;
  const base = { registrationId: project.id };
  const reshape = (previous: { environment: FixtureEnvironment } | undefined, names: readonly string[]): FixtureEnvironment =>
    Object.fromEntries(names.map(name => [name, previous && Object.hasOwn(previous.environment, name) ? previous.environment[name]! : null]));
  const upsert = <T extends { name: string }>(list: T[], next: T): T[] | null => {
    const others = list.filter(candidate => candidate.name !== next.name);
    return others.length >= 256 ? null : [...others, next].sort((a, b) => a.name.localeCompare(b.name));
  };
  /** Patches existing names only; null when a name is not the profile's. */
  const patch = (target: { environment: FixtureEnvironment }, values: Record<string, string | null>): string[] | null => {
    const names = Object.keys(values).sort();
    if (names.some(name => !Object.hasOwn(target.environment, name))) return null;
    for (const name of names) target.environment[name] = values[name]!;
    return names;
  };
  const builtIn = (name: string) => BUILT_IN_TEST_PROFILES.some(profile => profile.name === name);
  const done = (fields: object, apply: (() => void) | null): ConfigurationDecision => {
    apply?.();
    return { status: 200, json: { ...base, revision: revision + (apply ? 1 : 0), ...fields }, changed: apply !== null };
  };

  switch (operation) {
    case "config.tls_set": {
      const tls = raw as ConfigurationInput<"config.tls_set">;
      const args = project.args.filter(arg => !arg.startsWith("--experimental-https"));
      if (tls.mode !== "off") args.push("--experimental-https");
      if (tls.mode === "custom") {
        args.push(`--experimental-https-key=${tls.keyPath}`, `--experimental-https-cert=${tls.certPath}`);
        if (tls.caPath) args.push(`--experimental-https-ca=${tls.caPath}`);
      }
      return done({}, () => Object.assign(project, { tlsMode: tls.mode, tlsKeyPath: tls.keyPath, tlsCertPath: tls.certPath, tlsCaPath: tls.caPath, args }));
    }
    case "config.environment_structure_set": case "profile.structure_save": {
      const name = operation === "profile.structure_save" ? input.name as string : selected;
      const previous = profiles.find(profile => profile.name === name);
      if (operation === "config.environment_structure_set" && !previous) return notFound;
      const next = upsert(profiles, { name, environment: reshape(previous, input.variableNames!) });
      if (!next) return conflict("profile_limit");
      return done(operation === "profile.structure_save" ? { name } : {}, () => { project.environmentProfiles = next; });
    }
    case "config.environment_values_set": case "profile.values_set": {
      const name = operation === "profile.values_set" ? input.name as string : selected;
      const target = profiles.find(profile => profile.name === name);
      if (!target) return notFound;
      const variableNames = patch(target, input.values!);
      if (!variableNames) return unknownVariable;
      return done({ name, variableNames }, () => { project.environmentProfiles = profiles; });
    }
    case "profile.select": {
      const name = input.name as string;
      if (!profiles.some(profile => profile.name === name)) return notFound;
      return done({ name }, name === selected ? null : () => { project.selectedEnvironmentProfile = name; });
    }
    case "profile.delete": {
      const name = input.name as string;
      if (!profiles.some(profile => profile.name === name)) return notFound;
      if (name === "default" || name === selected) return conflict("protected_profile");
      if (tests.some(profile => profile.policy.serverProfile === name)) return conflict("profile_in_use");
      return done({ name }, () => { project.environmentProfiles = profiles.filter(profile => profile.name !== name); });
    }
    case "test_profile.structure_save": {
      const save = raw as ConfigurationInput<"test_profile.structure_save">;
      if (builtIn(save.name)) return conflict("built_in_profile");
      if (save.serverProfile !== null && !profiles.some(profile => profile.name === save.serverProfile)) return notFound;
      const next = upsert(tests, {
        name: save.name, environment: reshape(tests.find(profile => profile.name === save.name), save.variableNames),
        policy: { mode: save.mode, serverProfile: save.serverProfile }, nodeEnv: save.nodeEnv, requiredVariables: [...save.requiredVariables].sort(),
      });
      if (!next) return conflict("profile_limit");
      return done({ name: save.name }, () => { project.testEnvironmentProfiles = next; });
    }
    case "test_profile.values_set": {
      const name = input.name as string;
      if (builtIn(name)) return conflict("built_in_profile");
      const target = tests.find(profile => profile.name === name);
      if (!target) return notFound;
      const variableNames = patch(target, input.values!);
      if (!variableNames) return unknownVariable;
      return done({ name, variableNames }, () => { project.testEnvironmentProfiles = tests; });
    }
    case "test_profile.delete": {
      const name = input.name as string;
      if (builtIn(name)) return conflict("built_in_profile");
      if (!tests.some(profile => profile.name === name)) return notFound;
      if (Object.values(project.testPresetProfiles).includes(name)) return conflict("profile_in_use");
      return done({ name }, () => { project.testEnvironmentProfiles = tests.filter(profile => profile.name !== name); });
    }
    case "test_preset.assign_profile": {
      const assign = raw as ConfigurationInput<"test_preset.assign_profile">;
      if (assign.name !== null && !tests.some(profile => profile.name === assign.name)) return notFound;
      return done({}, () => {
        const next = { ...project.testPresetProfiles };
        if (assign.name === null) delete next[assign.presetId];
        else next[assign.presetId] = assign.name;
        project.testPresetProfiles = next;
      });
    }
    case "preset.timeout_set": {
      const { presetId, timeoutMs } = timeout!;
      if ((project.testPresetTimeouts[presetId] ?? null) === timeoutMs) return done({}, null);
      if (timeoutMs !== null && !Object.hasOwn(project.testPresetTimeouts, presetId) && Object.keys(project.testPresetTimeouts).length >= 256) return conflict("override_limit");
      return done({}, () => {
        const next = { ...project.testPresetTimeouts };
        if (timeoutMs === null) delete next[presetId];
        else next[presetId] = timeoutMs;
        project.testPresetTimeouts = next;
      });
    }
  }
}

/**
 * The store's decision on one parsed configuration operation for full installation authority. A success is checked
 * against the shared result decoder, so a fixture snapshot outside the contract shows as a problem instead of an
 * answer the page would refuse; `problem` names it.
 */
export function decideConfiguration(operation: ConfigurationOperationId, input: ConfigurationInput<ConfigurationOperationId>, context: ConfigurationContext): ConfigurationDecision & { problem: string | null } {
  const decided = isConfigurationMutation(operation)
    ? decideMutation(operation, input as ConfigurationInput<ConfigurationMutationId>, context)
    : decideRead(operation as Exclude<ConfigurationOperationId, ConfigurationMutationId>, input as { registrationId: string; name?: string }, context);
  if (decided.status !== 200) return { ...decided, problem: null };
  try {
    decodeConfigurationResult(operation, decided.json);
    return { ...decided, problem: null };
  } catch {
    return { ...decided, problem: `Configuration answer of ${operation} outside the contract ${JSON.stringify(decided.json).slice(0, 512)}` };
  }
}

/** The literal values a fixture stores for the registration, so a test can prove none of them reached the page unasked. */
export function storedLiterals(snapshot: FixtureSnapshot): string[] {
  const all = [...snapshot.project.environmentProfiles, ...snapshot.project.testEnvironmentProfiles].flatMap(profile => Object.values(profile.environment));
  return all.filter((value): value is string => typeof value === "string" && value.length > 0);
}

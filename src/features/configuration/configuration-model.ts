import type { TranslationKey } from "@/i18n/messages";
import type { AggregateProjectSnapshot, RuntimePhase } from "@/shared/contracts";
import type { ConfigurationResult } from "@/shared/contracts/configuration-results";
import type { ProjectPermission, SessionDescription } from "@/shared/contracts/operations";
import { combineHints, FAILURE_KEYS, reasonKey, type FailureKind, type Hint, type ReadFailure } from "@/features/projects/project-management-model";
import { NO_TEST_ACTIVITY, type TestActivity } from "@/features/verification/test-activity";

/**
 * The pure part of the dashboards' configuration views (D3-6): what one registration's configuration reads give, the
 * snapshot the installation dashboard composes from them, the hints that decide which controls show, and the fixed
 * text of a refusal. Nothing here reads, sends or stores anything.
 *
 * Structure and literal values are separate. `config.read` gives a registration's structure (launch preset, TLS,
 * variable and profile names, test profiles, preset assignments and timeout overrides) and never a literal value;
 * `test_preset.list` gives the presets discovered in each worktree. Literal values are read only on an explicit
 * request in the dialog that shows them, never into a snapshot. Hints come from `session.describe` and are never a
 * decision: the controller decides each request.
 */

export type RegistrationConfiguration = ConfigurationResult<"config.read">;
export type PresetDiscovery = ConfigurationResult<"test_preset.list">;
export type DiscoveredPresets = PresetDiscovery["worktrees"][number];
export type DiscoveredPreset = DiscoveredPresets["presets"][number];
export type ConfiguredLaunchPreset = RegistrationConfiguration["launchPreset"];
export type ConfiguredTestProfile = RegistrationConfiguration["testEnvironmentProfiles"][number];

/**
 * An aggregate snapshot of one registration with what its configuration reads gave, for the installation dashboard's
 * own views. `configuration` and `presets` are null until read and after a refusal; a failure that is not a refusal
 * keeps the last value and names the failure, so a stale value is never shown as current. The aggregate carries no
 * verification data: `tests` is the registration's recent runs as the registry released them (D3-7).
 */
export interface ConfiguredSnapshot extends AggregateProjectSnapshot {
  configuration: RegistrationConfiguration | null;
  configurationFailure: ReadFailure | null;
  presets: PresetDiscovery | null;
  presetsFailure: ReadFailure | null;
  tests: TestActivity;
}

/** A snapshot whose configuration and runs have not been read yet. */
export function unconfigured(snapshot: AggregateProjectSnapshot): ConfiguredSnapshot {
  return { ...snapshot, configuration: null, configurationFailure: null, presets: null, presetsFailure: null, tests: NO_TEST_ACTIVITY };
}

/** The registration's launch preset, or null while it is not known. */
export const launchPresetOf = (snapshot: Pick<ConfiguredSnapshot, "configuration">): ConfiguredLaunchPreset | null =>
  snapshot.configuration?.launchPreset ?? null;

/** Known to have no managed server. An unknown preset keeps the server controls: the controller refuses what does not apply. */
export const withoutServer = (snapshot: Pick<ConfiguredSnapshot, "configuration">): boolean => launchPresetOf(snapshot) === "none";

/** Whether the managed server is live, so the writes that need a stopped server are refused. */
export const serverActive = (phase: RuntimePhase): boolean => phase === "running" || phase === "starting" || phase === "stopping";

/** HTTPS applies to a Node launch, as the controller decides for `config.tls_set` (`tls_unsupported` otherwise). */
export const tlsApplies = (preset: ConfiguredLaunchPreset | null): boolean => preset === "node" || preset === "auto";

/** A preset ID's adapter and script name: `node:test` is the `test` script of the `node` adapter. */
export function presetParts(id: string): { adapter: string; name: string } {
  const separator = id.indexOf(":");
  return separator < 0 ? { adapter: "", name: id } : { adapter: id.slice(0, separator), name: id.slice(separator + 1) };
}

/** The presets discovered in one worktree, or null when the discovery does not cover it. */
export function presetsIn(discovery: PresetDiscovery | null, worktreePath: string): DiscoveredPresets | null {
  return discovery?.worktrees.find(tree => tree.worktreePath === worktreePath) ?? null;
}

/** The project override of a preset's timeout, or null when the discovered default applies. */
export function timeoutOverride(configuration: RegistrationConfiguration | null, presetId: string): number | null {
  if (!configuration || !Object.prototype.hasOwnProperty.call(configuration.testPresetTimeouts, presetId)) return null;
  return configuration.testPresetTimeouts[presetId] ?? null;
}

/** The test profile explicitly assigned to a preset, or null when the controller's automatic choice applies. */
export function assignedTestProfile(configuration: RegistrationConfiguration | null, presetId: string): string | null {
  if (!configuration || !Object.prototype.hasOwnProperty.call(configuration.testPresetProfiles, presetId)) return null;
  return configuration.testPresetProfiles[presetId] ?? null;
}

// Hints ---------------------------------------------------------------------------

/** What the session may try on one registration's configuration. Hints only: the controller decides each request. */
export interface ConfigurationAccess {
  /** `config:read`: names and structure. */
  read: Hint;
  /** `config:write`: names, profiles, TLS, assignments and timeouts. */
  write: Hint;
  /** `secrets:read`: literal values. */
  valuesRead: Hint;
  /** `secrets:write`: literal values. */
  valuesWrite: Hint;
  /** `profiles:select`: the active development profile. */
  select: Hint;
  /** `tests:read`: preset discovery (`test_preset.list`). */
  discover: Hint;
}

export const FULL_ACCESS: ConfigurationAccess = Object.freeze({
  read: "allowed", write: "allowed", valuesRead: "allowed", valuesWrite: "allowed", select: "allowed", discover: "allowed",
});
export const UNKNOWN_ACCESS: ConfigurationAccess = Object.freeze({
  read: "unknown", write: "unknown", valuesRead: "unknown", valuesWrite: "unknown", select: "unknown", discover: "unknown",
});

/** The hints a project's permission set gives; null permissions are unknown. */
export function accessFrom(permissions: ReadonlySet<ProjectPermission> | null): ConfigurationAccess {
  if (permissions === null) return UNKNOWN_ACCESS;
  const hint = (permission: ProjectPermission): Hint => (permissions.has(permission) ? "allowed" : "denied");
  return {
    read: hint("config:read"), write: hint("config:write"), valuesRead: hint("secrets:read"), valuesWrite: hint("secrets:write"),
    select: hint("profiles:select"), discover: hint("tests:read"),
  };
}

/** The hints of `session.describe` for one project: full authority holds everything; a project beyond a truncated list is unknown. */
export function accessOf(description: SessionDescription, projectId: string | null): ConfigurationAccess {
  if (description.fullAuthority) return FULL_ACCESS;
  if (projectId === null) return accessFrom(new Set());
  const entry = description.projects.find(project => project.projectId === projectId);
  if (entry) return accessFrom(new Set(entry.permissions));
  return description.projectsTruncated ? UNKNOWN_ACCESS : accessFrom(new Set());
}

/** Whether a control may be offered: denied hides the action's effect, unknown lets the controller decide. */
export const offered = (...hints: Hint[]): boolean => combineHints(...hints) !== "denied";

// Failures ------------------------------------------------------------------------

/** Explanations of the reasons the configuration operations release; any other reason shows only its kind. */
const REASON_KEYS: Readonly<Record<string, TranslationKey>> = Object.freeze({
  runtime_active: "configuration.reason.runtimeActive",
  revision_conflict: "configuration.reason.revisionConflict",
  resource_changed: "configuration.reason.changed",
  mapping_version_conflict: "projectManage.reason.mappingConflict",
  project_archived: "projectManage.reason.projectArchived",
  claim_held: "registration.reason.claimHeld",
  claim_held_by_another_session: "registration.reason.claimHeld",
  claim_worktree_mismatch: "configuration.reason.claimPinsOther",
  protected_profile: "configuration.reason.protectedProfile",
  built_in_profile: "configuration.reason.builtInProfile",
  profile_in_use: "configuration.reason.profileInUse",
  profile_not_found: "configuration.reason.profileNotFound",
  profile_limit: "configuration.reason.limit",
  override_limit: "configuration.reason.limit",
  unknown_variable: "configuration.reason.unknownVariable",
  preset_not_found: "configuration.reason.presetNotFound",
  no_managed_server: "registration.reason.noManagedServer",
  tls_unsupported: "configuration.reason.tlsUnsupported",
  invalid_tls_launch: "configuration.reason.tlsUnsupported",
  worktree_unavailable: "registration.reason.worktreeUnavailable",
  worktree_discovery_failed: "registration.reason.worktreeDiscovery",
  preset_discovery_unavailable: "configuration.reason.discovery",
  discovery_limit: "configuration.reason.discovery",
  discovery_capacity: "configuration.reason.discovery",
});

function configurationReasonKey(reason: string | null): TranslationKey | null {
  if (reason !== null && Object.prototype.hasOwnProperty.call(REASON_KEYS, reason)) return REASON_KEYS[reason]!;
  return reasonKey(reason);
}

/** What a failed write says: its kind, then its reason when known. Never the controller's text. */
export function writeFailureText(kind: Exclude<FailureKind, "session">, reason: string | null, t: (key: TranslationKey) => string): string {
  const explanation = configurationReasonKey(reason);
  return explanation === null ? t(FAILURE_KEYS[kind]) : `${t(FAILURE_KEYS[kind])} ${t(explanation)}`;
}

const READ_KEYS: Readonly<Record<ReadFailure, TranslationKey>> = Object.freeze({
  access: "configuration.read.access",
  busy: "configuration.read.busy",
  unavailable: "configuration.read.unavailable",
  failed: "configuration.read.failed",
});

/** What a failed configuration read says, in fixed text. */
export const readFailureText = (failure: ReadFailure, t: (key: TranslationKey) => string): string => t(READ_KEYS[failure]);

// Environment drafts --------------------------------------------------------------

/** One variable name per line; blank lines and `#` comments are skipped. The contract decides validity. */
export function parseVariableNames(text: string): string[] {
  const names: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    names.push(line);
  }
  return names;
}

export const sameNames = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((name, index) => name === b[index]);

/**
 * A draft of literal values: a string is the literal to keep or set (an empty string included), `null` asks to
 * unset the literal, and a name without an entry is untouched.
 */
export type ValuesDraft = Readonly<Record<string, string | null>>;

/**
 * The values patch of an edit: only names whose literal changed. An empty string and an unset literal are different
 * states (`""` against `null`), so an untouched empty string is never sent and is never unset, and an edit that
 * leaves a field empty is the empty string, also for a name that had no literal. A name whose field was never
 * edited is unchanged; unsetting is an explicit choice (`null` in the draft).
 */
export function valuesPatch(read: Readonly<Record<string, string>>, draft: ValuesDraft, names: readonly string[]): Record<string, string | null> {
  const patch: Record<string, string | null> = {};
  for (const name of names) {
    if (!Object.prototype.hasOwnProperty.call(draft, name)) continue;
    const before = Object.prototype.hasOwnProperty.call(read, name) ? read[name]! : null;
    const after = draft[name]!;
    if (after !== before) patch[name] = after;
  }
  return patch;
}

/** The part of a values edit that a confirmed write settles: `read` is null when the account writes without reading. */
export interface ValuesEdit { read: Readonly<Record<string, string>> | null; edits: ValuesDraft; draft: string }

/**
 * A values edit once the write of its draft `submitted` is confirmed with the patch `sent`. The literals sent become
 * the literals read (an unset one is gone). The edits are cleared when they are still the draft submitted; an edit
 * made since keeps every change that is not already saved, so a later change is never overwritten by the write that
 * preceded it. `current` tells the caller whether the draft submitted was still the one shown. The result carries a
 * new draft identity either way.
 */
export function settleValues<T extends ValuesEdit>(state: T, submitted: string, sent: Readonly<Record<string, string | null>>): { next: T; current: boolean } {
  const has = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);
  let read: Record<string, string> | null = null;
  if (state.read !== null) {
    read = { ...state.read };
    for (const [name, value] of Object.entries(sent)) { if (value === null) delete read[name]; else read[name] = value; }
  }
  const current = state.draft === submitted;
  const edits: Record<string, string | null> = {};
  if (!current) {
    for (const [name, value] of Object.entries(state.edits)) { if (!(has(sent, name) && sent[name] === value)) edits[name] = value; }
  }
  return { next: { ...state, read, edits, draft: nextValuesDraft() }, current };
}

/** Whether a literal the user typed meets the contract: at most 8192 characters, one line, no surrounding space. */
export const validLiteral = (value: string): boolean => value.length <= 8192 && !/[\0\n\r]/.test(value) && value.trim() === value;

/** The names of a patch whose literal the controller would refuse as input. */
export const invalidLiterals = (patch: Readonly<Record<string, string | null>>): string[] =>
  Object.entries(patch).flatMap(([name, value]) => (value !== null && !validLiteral(value) ? [name] : []));

// Revisions ------------------------------------------------------------------------

/**
 * Whether a write's receipt shows that the write was the only change since `base`, the configuration revision a view
 * shows. A profile structure save, values write or deletion always changes the configuration, so the controller
 * advances its revision by exactly one; only `base + 1` lets the view apply the write to what it shows and keep
 * deciding on the result (an activation carries it as `expectedRevision`). Any other revision means a change made
 * elsewhere that the view has not seen: the view keeps `base`, so a request carrying it is refused
 * (`revision_conflict`), and asks for a reload before such a decision.
 */
export const ownIncrement = (base: number, receipt: number): boolean => receipt === base + 1;

let drafts = 0;
/**
 * A fresh identity of one values edit. A values write is keyed by it, never by its literals, so the idempotency
 * key of an unconfirmed attempt is held without keeping any value: the same unchanged draft retries under the same
 * key, and any change of the draft is a new intent.
 */
export const nextValuesDraft = (): string => `draft-${++drafts}`;

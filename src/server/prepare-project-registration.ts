import { createServer } from "node:net";

import type { LaunchPreset } from "@/shared/contracts";
import { DEFAULT_GODOT_WEB_CONFIG, type GodotWebConfig } from "@/shared/contracts/godot-web";
import type { ProjectRegistrationInput } from "@/shared/contracts/project-mutations";
import type { GitWorktreeReader } from "./git-worktrees";
import { detectLaunchPreset, type LaunchCommand, type LaunchCommandResolver } from "./launch-command";
import { discoverProjectRegistrationTarget } from "./project-registration";

/**
 * Preparation of a machine registration for `project.create` and `registration.attach`.
 *
 * This module is a standalone, unmounted helper. It reads the repository through Git, the
 * worktree files through the launch resolver and the host ports through a probe, and it returns
 * the values a store writer needs. It never writes or opens the database, never starts a
 * process and never takes a lock: the admitted writer rechecks persisted uniqueness of the
 * path and the port inside its transaction, because the snapshot given here can be stale.
 */

/** Ports chosen when the input names none: the range the CLI has always searched. */
export const AUTOMATIC_PORT_RANGE = Object.freeze({ first: 3000, last: 3999 });
/** Ports a caller may name explicitly. */
export const EXPLICIT_PORT_RANGE = Object.freeze({ first: 1024, last: 65535 });

/** The pattern the Godot Web generation store accepts for the identifier in its directory. */
const REGISTRATION_ID = /^[A-Za-z0-9_-]{1,80}$/;
const LAUNCH_PRESETS: ReadonlySet<string> = new Set<LaunchPreset>(["auto", "node", "django", "none", "godot-web"]);

export type RegistrationPreparationReason =
  /** The input or registration identifier is malformed, or Godot Web settings name another preset. */
  | "invalid_registration"
  /** Git could not resolve the repository or it has no worktree. */
  | "repository_unavailable"
  /** The canonical repository path is already registered in the snapshot. */
  | "repository_registered"
  /** The explicit port is configured for another registration in the snapshot. */
  | "port_assigned"
  /** The explicit port of a managed preset is in use on this host. */
  | "port_unavailable"
  /** No automatic port in 3000–3999 is both unconfigured and, for a managed preset, free. */
  | "no_available_port"
  /** The preset could not be detected or its launch command could not be resolved. */
  | "launch_unresolved"
  /** The Godot Web preset was requested where no Godot Web runtime is available. */
  | "godot_web_unavailable"
  /** The Godot Web configuration does not fit the selected worktree. */
  | "godot_web_invalid"
  /** The abort signal fired before preparation finished. */
  | "registration_cancelled";

const MESSAGES: Readonly<Record<RegistrationPreparationReason, string>> = Object.freeze({
  invalid_registration: "The registration input is invalid.",
  repository_unavailable: "The repository is unavailable or has no worktree.",
  repository_registered: "The repository is already registered.",
  port_assigned: "The port is already assigned to another registration.",
  port_unavailable: "The port is in use on this host.",
  no_available_port: "No free project port was found between 3000 and 3999.",
  launch_unresolved: "The launch command for the repository could not be resolved.",
  godot_web_unavailable: "The Godot Web runtime is unavailable in this controller mode.",
  godot_web_invalid: "The Godot Web configuration does not match the selected worktree.",
  registration_cancelled: "The registration was cancelled.",
});

/**
 * A deterministic preparation refusal. The message is fixed per reason and the error carries no
 * cause: Git output, file contents and host paths from the underlying failure are not exposed.
 */
export class RegistrationPreparationError extends Error {
  override readonly name = "RegistrationPreparationError";

  constructor(readonly reason: RegistrationPreparationReason) {
    super(MESSAGES[reason]);
  }
}

/** One persisted registration as the caller read it: its configured port and canonical path. */
export interface ConfiguredRegistration {
  readonly port: number;
  readonly repositoryPath: string;
}

/** Registration-time Godot Web prerequisite check, as `GodotWebService.validate`. */
export interface GodotWebConfigurationValidator {
  validate(config: GodotWebConfig, worktreePath: string): void;
}

/** Resolves `true` when the port can be bound on this host. Must not keep the port bound. */
export type PortAvailabilityProbe = (port: number, signal?: AbortSignal) => Promise<boolean>;

export interface RegistrationPreparationOptions {
  /** A read-only snapshot of every existing registration on this installation. */
  readonly registrations: readonly ConfiguredRegistration[];
  readonly git: Pick<GitWorktreeReader, "canonicalRepositoryPath" | "list">;
  readonly commands: LaunchCommandResolver;
  /** Absent where the controller mode has no Godot Web runtime; the preset is then refused. */
  readonly godotWeb?: GodotWebConfigurationValidator;
  /** Defaults to a loopback bind probe, the check the CLI has used for automatic ports. */
  readonly isPortAvailable?: PortAvailabilityProbe;
  readonly signal?: AbortSignal;
}

/** The values a store writer needs for the new registration. It carries no name or identifier. */
export interface PreparedRegistration {
  /** Canonical repository path, as Git reports it. */
  readonly repositoryPath: string;
  /** The first worktree Git lists, recorded as the selected worktree. */
  readonly selectedWorktreePath: string;
  readonly port: number;
  readonly portSource: "explicit" | "automatic";
  /** The concrete preset; `auto` is resolved and never stored. */
  readonly launchPreset: Exclude<LaunchPreset, "auto">;
  readonly executable: string;
  readonly args: string[];
  readonly portMethod: LaunchCommand["portMethod"];
  /** Present only with the explicit `godot-web` preset. */
  readonly godotWeb: GodotWebConfig | null;
}

/**
 * Validates and resolves a registration without any write.
 *
 * Order of checks, each refused with a {@link RegistrationPreparationError}:
 * 1. input shape, registration identifier, explicit port range and Godot Web pairing;
 * 2. an explicit port already in the snapshot (before any Git work);
 * 3. repository discovery and a canonical path already in the snapshot;
 * 4. preset detection, the Godot Web check and the launch command, before any port probe;
 * 5. port availability: an explicit managed port is probed once; an automatic port is the
 *    first unconfigured port in 3000–3999 that is free, or for the `none` preset simply the
 *    first unconfigured one, since its service runs outside Worktree Control.
 *
 * `registrationId` is the identifier the writer will store. The Godot Web command embeds it in
 * its public directory, so the command returned is already the final one.
 */
export async function prepareProjectRegistration(
  input: ProjectRegistrationInput,
  registrationId: string,
  options: RegistrationPreparationOptions,
): Promise<PreparedRegistration> {
  const { signal } = options;
  throwIfCancelled(signal);

  const requestedPreset = input.launchPreset;
  if (typeof input.repositoryPath !== "string" || input.repositoryPath.length === 0) refuse("invalid_registration");
  if (typeof requestedPreset !== "string" || !LAUNCH_PRESETS.has(requestedPreset)) refuse("invalid_registration");
  if (typeof registrationId !== "string" || !REGISTRATION_ID.test(registrationId)) refuse("invalid_registration");
  const explicitPort = input.port;
  if (explicitPort !== undefined && !inRange(explicitPort, EXPLICIT_PORT_RANGE)) refuse("invalid_registration");
  // Godot Web is explicit opt-in; settings for it never accompany another preset.
  if (input.godotWeb !== undefined && input.godotWeb !== null && requestedPreset !== "godot-web") refuse("invalid_registration");
  const godotWebValidator = options.godotWeb;
  if (requestedPreset === "godot-web" && !godotWebValidator) refuse("godot_web_unavailable");

  const configuredPorts = new Set(options.registrations.map((registration) => registration.port));
  const configuredPaths = new Set(options.registrations.map((registration) => registration.repositoryPath));
  if (explicitPort !== undefined && configuredPorts.has(explicitPort)) refuse("port_assigned");

  let target: Awaited<ReturnType<typeof discoverProjectRegistrationTarget>>;
  try {
    target = await untilCancelled(discoverProjectRegistrationTarget(options.git, input.repositoryPath), signal);
  } catch (error) {
    if (error instanceof RegistrationPreparationError) throw error;
    refuse("repository_unavailable");
  }
  throwIfCancelled(signal);
  const { repositoryPath, selectedWorktree } = target;
  if (configuredPaths.has(repositoryPath)) refuse("repository_registered");
  const worktreePath = selectedWorktree.path;

  let preset: Exclude<LaunchPreset, "auto">;
  try {
    // Auto detection never selects godot-web: a Godot-only worktree becomes `none`.
    preset = requestedPreset === "auto" ? detectLaunchPreset(worktreePath) : requestedPreset;
  } catch {
    refuse("launch_unresolved");
  }

  const godotWeb = preset === "godot-web" ? input.godotWeb ?? DEFAULT_GODOT_WEB_CONFIG : null;
  if (godotWeb) {
    if (!godotWebValidator) refuse("godot_web_unavailable");
    try {
      godotWebValidator.validate(godotWeb, worktreePath);
    } catch {
      refuse("godot_web_invalid");
    }
  }

  const resolveCommand = (port: number): LaunchCommand => {
    let command: LaunchCommand;
    try {
      command = options.commands.resolve(worktreePath, port, preset, undefined,
        godotWeb ? { projectId: registrationId, godotWeb } : { godotWeb: null });
    } catch {
      refuse("launch_unresolved");
    }
    if (command.preset !== preset) refuse("launch_unresolved");
    return command;
  };

  // Resolve once before probing, so an unlaunchable repository costs no port probes.
  const provisionalPort = explicitPort ?? AUTOMATIC_PORT_RANGE.first;
  const provisional = resolveCommand(provisionalPort);

  const managed = preset !== "none";
  const probe = options.isPortAvailable ?? isLoopbackPortAvailable;
  let port: number;
  if (explicitPort !== undefined) {
    if (managed && !await probePort(probe, explicitPort, signal)) refuse("port_unavailable");
    port = explicitPort;
  } else {
    port = await selectAutomaticPort(configuredPorts, managed ? probe : null, signal);
  }
  throwIfCancelled(signal);

  const command = port === provisionalPort ? provisional : resolveCommand(port);
  return Object.freeze({
    repositoryPath,
    selectedWorktreePath: worktreePath,
    port,
    portSource: explicitPort === undefined ? "automatic" : "explicit",
    launchPreset: command.preset,
    executable: command.executable,
    args: [...command.args],
    portMethod: command.portMethod,
    godotWeb,
  });
}

/**
 * The first port in 3000–3999 that no registration configures and, when a probe is given, that
 * is free. A `null` probe is the `none` preset: the port is never probed, never shared.
 * At most 1000 probes run, one at a time, and cancellation is checked before each.
 */
async function selectAutomaticPort(
  configured: ReadonlySet<number>,
  probe: PortAvailabilityProbe | null,
  signal: AbortSignal | undefined,
): Promise<number> {
  for (let port = AUTOMATIC_PORT_RANGE.first; port <= AUTOMATIC_PORT_RANGE.last; port += 1) {
    if (configured.has(port)) continue;
    if (!probe) return port;
    throwIfCancelled(signal);
    if (await probePort(probe, port, signal)) return port;
  }
  refuse("no_available_port");
}

/** A probe that fails or answers anything but `true` counts as an occupied port. */
async function probePort(probe: PortAvailabilityProbe, port: number, signal: AbortSignal | undefined): Promise<boolean> {
  throwIfCancelled(signal);
  let available: boolean;
  try {
    available = await untilCancelled(probe(port, signal), signal);
  } catch (error) {
    if (error instanceof RegistrationPreparationError) throw error;
    available = false;
  }
  throwIfCancelled(signal);
  return available === true;
}

/**
 * Production probe: bind and release the loopback address, as `project add` does. It always
 * runs to the release, so an abort never leaves the port bound; the caller stops waiting.
 */
export function isLoopbackPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolveAvailable) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolveAvailable(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolveAvailable(true)));
  });
}

function inRange(port: number, range: { readonly first: number; readonly last: number }): boolean {
  return Number.isInteger(port) && port >= range.first && port <= range.last;
}

function refuse(reason: RegistrationPreparationReason): never {
  throw new RegistrationPreparationError(reason);
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) refuse("registration_cancelled");
}

/**
 * Settles with the promise, or rejects as cancelled as soon as the signal fires. The underlying
 * work (a Git command) is not interrupted; its later result is observed and discarded.
 */
function untilCancelled<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(new RegistrationPreparationError("registration_cancelled"));
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(new RegistrationPreparationError("registration_cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(error);
      },
    );
  });
}

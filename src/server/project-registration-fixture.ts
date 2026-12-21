import type { ProjectMutationResults, ProjectRegistrationInput } from "@/shared/contracts/project-mutations";
import { AuthenticationRequestBudget } from "./bootstrap/authentication-request-budget";
import type { ControlService } from "./control-service";
import type { GitWorktreeReader } from "./git-worktrees";
import { ProjectLaunchCommandResolver, type LaunchCommandResolver } from "./launch-command";
import type { GodotWebConfigurationValidator, PortAvailabilityProbe } from "./prepare-project-registration";
import type { SqliteStateStore } from "./sqlite-store";

/**
 * Test support (D3-3b): `project.create` and `registration.detach` as the
 * offline operator runs them, on a real store and the `ControlService` under
 * test. The operations runtime is the real composition, wired as controller
 * start wires it (`src/cli/index.ts`): the service's registration hold,
 * settlement and detach cleanup, the given Git reader, launch commands and
 * Godot Web validator. Every write goes through the composition's runner with
 * its shared preflights, commit point and delivery.
 *
 * Only test files may import the composition, so each suite passes
 * `buildOperationsRuntime` in as `build`; this file names neither it nor
 * the operations module. Nothing here writes to the store directly.
 */

/** A refusal as the runner releases it (the public operation error's stable fields). */
export interface RegistrationRefusal { readonly category: string; readonly reason: string }
export type RegistrationOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: RegistrationRefusal };

/** The parts of the composition this helper uses. */
interface Composition {
  readonly supported: boolean;
  mintOffline(lockHeld: () => boolean, admission: object): Promise<{ ok: true; context: unknown } | { ok: false; error: RegistrationRefusal }>;
  readonly registry: { get(id: string): unknown };
  readonly runner: {
    mutationRelease(operation: unknown, context: unknown, raw: unknown, options: {
      eligible(): boolean; connected(): boolean; deadline: number; commit(value: unknown): void; refuse(error: unknown): void;
    }): Promise<{ status: string; error?: RegistrationRefusal }>;
  };
}

export interface ProjectRegistrationFixtureOptions {
  /** `buildOperationsRuntime`, passed in by the test file. */
  build: (options: never) => unknown;
  store: SqliteStateStore;
  service: ControlService;
  git: Pick<GitWorktreeReader, "canonicalRepositoryPath" | "list">;
  commands?: LaunchCommandResolver;
  godotWeb?: GodotWebConfigurationValidator;
  /**
   * The port probe of automatic and explicit ports. Defaults to `true` for
   * every port: these suites use fixed synthetic ports they never bind, and
   * the host's other listeners are not what they verify.
   */
  isPortAvailable?: PortAvailabilityProbe;
  /** Replaces the service's hold, to interleave a test with a held registration; defaults to `tryAcquireRegistration`. */
  acquireRegistration?: (id: string) => Promise<{ release(): void } | null>;
}

const DEADLINE_MS = 30_000;

export function projectRegistrationFixture(options: ProjectRegistrationFixtureOptions) {
  const { store, service } = options;
  let composition: Promise<Composition> | undefined;
  const runtime = () => composition ??= (async () => {
    const activeMode = await store.admission.run(() => store.getAuthenticationPolicy().mode);
    const built = options.build({
      store, activeMode, now: Date.now, logs: { controller() { /* The service under test keeps its own log. */ } },
      listeners: {}, provider: null, accountProvider: null,
      eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
      requestBudget: new AuthenticationRequestBudget(16, 4),
      projectReads: {
        placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) },
        git: { listTrees: async () => [], worktreeDirty: async () => false },
      },
      projectMutations: {
        git: options.git,
        commands: options.commands ?? new ProjectLaunchCommandResolver(),
        ...(options.godotWeb ? { godotWeb: options.godotWeb } : {}),
        isPortAvailable: options.isPortAvailable ?? (async () => true),
        acquireRegistration: options.acquireRegistration ?? (async (id: string) => service.tryAcquireRegistration(id)),
        registrationSettled: (id: string) => service.registrationSettled(id),
        registrationDetached: (id: string, repositoryPath: string) => service.registrationDetached(id, repositoryPath),
        changed: () => undefined,
      },
    } as never) as Composition;
    if (!built.supported) throw new Error(`The stored authentication mode ${activeMode} has no operations runtime.`);
    return built;
  })();

  const release = async <N extends keyof ProjectMutationResults>(operation: N, input: unknown): Promise<RegistrationOutcome<ProjectMutationResults[N]>> => {
    const c = await runtime();
    const minted = await c.mintOffline(() => true, {});
    if (!minted.ok) throw new Error(`Offline operator refused: ${minted.error.reason}`);
    const registered = c.registry.get(operation);
    if (!registered) throw new Error(`${operation} is not registered.`);
    let delivered: RegistrationOutcome<ProjectMutationResults[N]> | undefined;
    const result = await c.runner.mutationRelease(registered, minted.context, input, {
      eligible: () => true, connected: () => true, deadline: Date.now() + DEADLINE_MS,
      commit(value) { delivered = { ok: true, value: structuredClone(value) as ProjectMutationResults[N] }; },
      refuse(error) {
        const { category, reason } = error as RegistrationRefusal;
        delivered = { ok: false, error: { category, reason } };
      },
    });
    if (result.status !== "committed") return { ok: false, error: { category: result.error!.category, reason: result.error!.reason } };
    if (!delivered) throw new Error(`${operation} committed without a delivery.`);
    return delivered;
  };

  /** The registration's stored mapping version, read in admission; null when no registration has the ID. */
  const mappingVersion = (registrationId: string) =>
    store.admission.run(() => store.projectDirectoryReader().registration(registrationId as never)?.mappingVersion ?? null);

  return {
    /** `project.create` exactly as given. */
    create: (input: { name: string; registration?: Partial<ProjectRegistrationInput> }) => release("project.create", input),
    /** `project.create` with one registration: its ID, or a thrown refusal. Setup only. */
    async register(name: string, registration: Partial<ProjectRegistrationInput> & { repositoryPath: string }): Promise<string> {
      const created = await release("project.create", { name, registration });
      if (!created.ok) throw new Error(`project.create refused: ${created.error.category}/${created.error.reason}`);
      return created.value.registration!.registrationId;
    },
    /** `registration.detach` at the stored mapping version, or at `expectedMappingVersion` when given. */
    async detach(registrationId: string, expectedMappingVersion?: number) {
      const version = expectedMappingVersion ?? await mappingVersion(registrationId) ?? 1;
      return release("registration.detach", { registrationId, expectedMappingVersion: version });
    },
    mappingVersion,
  };
}

export type ProjectRegistrationFixture = ReturnType<typeof projectRegistrationFixture>;
